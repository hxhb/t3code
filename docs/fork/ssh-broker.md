# SSH broker

broker 让 Agent 在没有见过密码或私钥的情况下操作远程主机。它通过 HTTP 接收 MCP 调用，解析 Agent
指定的主机别名，自己构建 OpenSSH 命令行（包括跳板链），应用主机的权限策略，对输出脱敏，并写入审计
记录。它随发布包以 `t3-ssh-broker` 提供，运行在纯 Node 上，与 T3 Code 服务端不共享代码，因此 Hub
重启时仍能继续运行。

源码位于 `scripts/ssh-broker/` 和 `apps/server/src/peer/sshBroker/`；在检出目录中可以用
`node scripts/ssh-broker/cli.ts` 运行。

## Windows Desktop

在设置 → 实验功能 → SSH 主机中添加目标，先测试连接再保存。在输入框把光标放到目标位置，
打开机器菜单并搜索主机，选中后从标签后继续输入。也可直接输入 `@ssh:`。

原生 Windows 后端优先查找 Git for Windows 的 `usr/bin/ssh.exe`。密码、私钥口令与跳板机
需要它附带的 shell 工具，安装后重启 Desktop。没有 Git 时可使用系统 OpenSSH 和无口令密钥。
仅 WSL 模式使用发行版内的 SSH 客户端和 Linux 路径。主机配置归当前主后端所有，切换后端不会复制凭证。

Desktop 的管理请求从 preload 读取主后端地址并使用本地会话。默认 MCP 地址指向主后端的
`127.0.0.1` 和实际端口，仅同步到该后端。浏览器 Hub 的代理和同步开关保持独立。

## 架构

```
Agent ──POST https://<hub>/proxy/hub/ssh/mcp (Bearer <mcpToken>)──► Hub
      Hub ──POST http://127.0.0.1:3790/mcp ──► t3-ssh-broker ──► OpenSSH ──► jump hop(s) ──► target host
Settings UI ──/proxy/hub/ssh/* (Hub 会话 + providers 管理权限)──► Hub ──/admin/* (Bearer <adminToken>)──► t3-ssh-broker
```

broker 本身永远不需要可访问的端口。Hub 上的 `POST /proxy/hub/ssh/mcp` 是 broker `/mcp` 路由在
Hub 自身 HTTPS origin 上的延伸：Hub 把调用、请求头和 body 原样转发给 loopback broker，broker 像
本地调用一样校验 MCP token。因此 PVE、WSL 或笔记本上的机器只需要访问
`https://<hub-host>/proxy/hub/ssh/mcp`，而 `t3-ssh-broker` 始终监听 `127.0.0.1:3790`。

### 内置模式（默认）

默认情况下 Hub 自己运行 broker（`mode: builtin`），全新安装不需要手动准备状态目录、service unit
或 admin token：`Settings → Labs → SSH hosts` 显示 broker 正在运行、主机数量和 MCP 端点，`Add host`
立即可用。`GET /proxy/hub/ssh/mcp-provision` 把 MCP token 及其指纹交给页面，
`HubSshMcpSync` 再把该 token 作为 `t3-ssh` HTTP MCP server 注册到每台已连接机器。

内置 broker 的状态目录是 `<base-dir>/ssh-broker`，与独立 broker 使用相同的文件和布局。Hub 按
base dir 缓存进程内实例，因此同一 Hub 的多次请求不会重复创建 store 或 executor。

### 独立模式

独立进程仍是可选方案：把面板切换为 `External t3-ssh-broker`，指向 loopback broker 并粘贴
admin token。两种模式都提供相同的 `/proxy/hub/ssh/mcp` 端点，因此 Agent 的配置不需要改变。

OpenSSH 作为 broker 的子进程运行：每一跳一个 `SSH_ASKPASS` helper 和一个 `ProxyCommand` 脚本，
密码或 passphrase 通过它们到达 `ssh`，从不出现在命令行上。

### 双令牌与权限边界

首次启动时生成两个 token，保存在状态目录：

- **MCP token** 认证 `/mcp`，这是 Agent 唯一需要的路由；它不能调用 `/admin/*`。
- **admin token** 认证 `/admin/*`（health、hosts、audit）；它不能调用 `/mcp`。

内置模式下 Hub 自己创建并保存两个 token；独立模式下由独立 broker 创建。两种模式都可以从面板重置
MCP token。

浏览器永远不持有 admin token：Hub 把它保存在自己 base dir 下的 `hub-ssh-broker.json`，并在转发
`/proxy/hub/ssh/*` 时附加到 broker 的 `/admin/*`。这也是 broker URL 必须是 loopback 或私有地址
的原因。

两条 Hub 路由严格分离 token：`/proxy/hub/ssh/mcp` 只携带调用方已经发送的 MCP token；
`/proxy/hub/ssh/*` 只承载 admin 调用。因此 admin token 从不参与 `/mcp` 交换，Agent 也永远
不会获得管理权限。管理路由本身还要求 Hub 浏览器会话持有 providers 管理权限；只有
`GET /proxy/hub/ssh/hosts` 允许普通会话读取主机列表。

## 状态目录

所有内容位于 `--state-dir`（默认 `~/.t3-ssh-broker`），目录权限为 `0700`：

| 文件          | 内容                                                                        |
| ------------- | --------------------------------------------------------------------------- |
| `master.key`  | 用于 `hosts.enc` 的 32 字节 AES-256-GCM 密钥，权限 `0600`。                 |
| `tokens.json` | MCP 与 admin token，权限 `0600`。                                           |
| `hosts.enc`   | 主机记录，包含密码、密钥和 passphrase，静态加密。                           |
| `audit.jsonl` | 每次策略决定和 SSH 运行一行 JSON，权限 `0600`。                             |
| `known_hosts` | broker 自己的 OpenSSH known-hosts 文件，仅用于 `accept-new` 和 `yes` 主机。 |

写入 `hosts.enc`、`tokens.json` 和 `hub-ssh-broker.json` 时使用临时文件加原子 rename，避免
进程中断留下半截 JSON。

## 主机

主机记录包含 host、port、username、认证方式（密码，或带可选 passphrase 的私钥）、可选的
`jumpHostId`（通过另一条记录链式跳转）以及权限模式。别名同时是 Agent 使用的 id：保存为 `web-1`
的主机在提示词中写作 `@ssh:web-1`，id 必须匹配 `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`。

| 模式        | 命令                                                                                                                                                                      | 文件                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `read-only` | 检查类命令白名单（`ls`、`cat`、`grep`、`journalctl`、`docker logs`、`kubectl get`、`git status` 等），以及主机配置的 `allowedCommands` 前缀。禁止命令替换、重定向和提权。 | 只读。                                                |
| `standard`  | 除黑名单外的全部操作：fork bomb、把下载内容管道进 shell、磁盘格式化、直接写块设备、关机、清空防火墙、修改账户凭证、编辑 SSH/sudo 访问。                                   | 可读写，但保护 `/etc/sudoers`、`/etc/shadow` 等路径。 |
| `full`      | 全部操作，只受主机自己的 `blockedPatterns` 限制。                                                                                                                         | 可读写。                                              |

每条记录还可以携带 `blockedPatterns`（所有模式下都会检查的正则）和 `defaultCwd`（Agent 未传
`cwd` 时 `ssh_exec` 使用的工作目录）。

### 严格只读与路径防护

`read-only` 不是简单的命令名前缀匹配，而是逐段解析：

- 拒绝多行命令、反引号和 `$(` 命令替换，以及 `>`、`<` 重定向。
- 拒绝 `sudo` 和 `su`；按 `|`、`&&`、`;` 等分隔符拆分后，每一段都必须命中白名单或
  `allowedCommands`。
- 检查命令参数中的写操作：`find -exec/-delete`、`top` 非批处理模式、`sort -o`、
  `curl` 的写方法/输出参数、`ip` 的写动作等都会被拒绝。
- 读取路径会先用 `path.posix.normalize` 规范化，再相对 `cwd` 解析，因此 `..` 无法绕过保护；
  `/etc/shadow`、`.ssh/id_*` 等敏感路径在 token 和 `cwd` 中都会被识别。`cwd` 指向受保护
  文件时直接拒绝。
- `standard` 写入同样先规范化路径，阻止 `authorized_keys`、`/etc/sudoers*`、
  `/etc/shadow` 和 `/etc/ssh/sshd_config`；递归删除关键根目录（`/`、`~`、`/etc`、
  `/usr`、`/home` 等）也会被拒绝。

远程路径中的 `~` 和 `~/rest` 由远端 shell 展开为 `$HOME`，因此 Agent 可以自然地使用
`~/app` 或 `~/.ssh/config`，而不需要知道目标用户的绝对 home 路径。

### 预检与批量测试

`POST /admin/hosts/test` 接收一条尚未保存的主机记录，按 `jumpHostId` 解析已存储的跳板链，打开
一次连接并返回 `{ ok, latencyMs, banner?, error? }`。不会写入任何内容：草稿永远不会进入
`hosts.enc`，尝试会以 `admin.host.test-draft` 写入 `audit.jsonl`。错误信息同时脱敏已存储密钥
和草稿中的密钥。Hub 把它暴露为 `POST /proxy/hub/ssh/hosts/test`，设置面板调用的就是它。

- 新建主机先运行该草稿测试，只有连接成功才保存，因此地址、端口、密钥或 host-key 策略的拼写错误会在
  凭证落盘前暴露。失败时保留对话框和 broker 的错误，`error` 中会带 `[t3-ssh hint]`；对确实离线
  的机器可以选择 `Save anyway`。
- 创建和编辑模式下都可以随时用 `Test connection` 测试对话框中的草稿；编辑已保存主机时，可以在
  替换已存密钥之前先测试新草稿。
- `Test all` 每次并发测试 4 台已保存主机，逐行显示最新结果，最后给出一个汇总。
- Hub 侧 `/proxy/hub/ssh/hosts/test` 的超时是 40 s，broker executor 的默认测试超时是 35 s，
  两者为网络与进程启动留出了余量。

### 凭证与可选字段

密码主机保存一个密码。私钥主机可以保存 PEM 内容，或 `privateKeyPath`（Hub 本机上的密钥文件路径）。
粘贴的密钥优先；没有保存密钥内容时才使用路径，broker 会把该文件直接交给 OpenSSH，而不是写临时副本。
加密密钥使用 `passphrase`；编辑时留空会保留已保存的值。

管理 API 用 `null` 明确清空一个可选字段，用 `undefined` 表示“保持不变”。因此面板可以清空
passphrase、key path、jump host、description 或 tags，而不会误删未提交的字段。返回浏览器的只有
`hasPassword`、`hasPrivateKey` 和 `hasPassphrase` 三个布尔值，以及非秘密的
`privateKeyPath`；密码、密钥内容和 passphrase 本身从不回传，面板显示徽标而不是秘密。

### 主机密钥

`strictHostKeyChecking` 决定 broker 的 OpenSSH 调用如何处理主机指纹：

| 值           | 行为                                                                     |
| ------------ | ------------------------------------------------------------------------ |
| `no`（默认） | 自动信任：忽略 known-host 文件，任何指纹都接受且不提示——跳板机同样如此。 |
| `accept-new` | 信任主机的首个指纹，写入 `known_hosts`，之后指纹变化时拒绝。             |
| `yes`        | 严格模式：只连接已经存在于 `known_hosts` 中的指纹。                      |

自动信任适合首次安装、需要访问从未连接过机器的场景，面板为新主机选择的也是它。要收紧某台主机，先用
`accept-new` 连接一次，让指纹写入 broker 自己的 `known_hosts`（位于状态目录，绝不是登录用户的
`~/.ssh/known_hosts`），再切换为 `yes`。

### 进程清理

每次执行都会把 SSH 子进程放入独立进程组（Windows 除外）；超时、调用结束或 broker 收到 SIGINT/
SIGTERM 时，`killProcessTree` 会向整个进程组发送 `SIGKILL`，并删除该次执行的临时目录。因此
`ProxyCommand`、`SSH_ASKPASS` 和跳板链不会留下孤儿进程或临时密钥文件。

### Agent 工具

从 Hub 选择主机时，输入框会附带 `ssh-host` 上下文。`ssh_list_hosts` 和管理列表提供相同的
`targetRef`，绑定当前 broker、别名、创建时间、连接目标及跳板链。权限变化、重启和 MCP token 轮换
不会改变标识。Agent 应先匹配 `id` 与 `targetRef`，再将两者作为 `host`、`targetRef` 传给工具。
broker 在打开连接前拒绝不匹配的标识。为兼容旧调用，省略该参数仍按别名查找，权限始终按当前配置执行。
引用不会安装 MCP 或发起连接。旧 broker 未返回目标标识时只能插入普通别名，可使用下方可选 Skill。

Agent 获得四个工具：`ssh_list_hosts`（id、label、权限模式、description；绝不返回地址或用户名）、
`ssh_exec`、`ssh_read_file` 和 `ssh_write_file`。输出会脱敏 PEM 私钥、已存储的秘密和常见凭证
token，并按调用请求的字节预算截断。

## 在 Proxmox VE 主机上部署

在一台能访问目标机器的机器上运行 broker——通常是 PVE 主机本身，位于管理网络——并使用独立的非特权
用户，使其持有的凭证不属于其他任何服务。

如果这台机器还需要运行 Hub 或接管 T3 Code 服务，可以使用推荐的一条命令：

```bash
curl -fsSL https://unpkg.com/@ahzknarf/t3code/dist/install.sh | sh
```

如果只需要 broker 依赖、不希望接管本机 T3 Code 服务，则手动安装（npm 11+ 需要显式允许生命周期
脚本；旧版 npm 去掉该参数）：

```bash
useradd --system --home-dir /var/lib/t3-ssh-broker --create-home \
  --shell /usr/sbin/nologin t3-ssh-broker
chmod 0700 /var/lib/t3-ssh-broker
npm install -g @ahzknarf/t3code@latest --allow-scripts=koffi,node-pty,onnxruntime-node
```

发布包的 `t3-ssh-broker` bin 是打包后的 `dist/t3-ssh-broker.mjs`；`command -v t3-ssh-broker`
应返回 `/usr/local/bin/t3-ssh-broker`。系统需要安装 OpenSSH 客户端（Debian/Proxmox 上是
`openssh-client`）；如果 `ssh` 不在常规位置，设置 `T3_SSH_BIN`。

`/etc/systemd/system/t3-ssh-broker.service`：

```ini
[Unit]
Description=T3 Code SSH broker (HTTP MCP)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=t3-ssh-broker
Group=t3-ssh-broker
ExecStart=/usr/local/bin/t3-ssh-broker --state-dir /var/lib/t3-ssh-broker
Environment=HOME=/var/lib/t3-ssh-broker
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
ReadWritePaths=/var/lib/t3-ssh-broker

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now t3-ssh-broker
journalctl -u t3-ssh-broker -f        # "t3 ssh broker listening on http://127.0.0.1:3790"
```

`--host` 默认 `127.0.0.1`，`--port` 默认 `3790`；`T3_SSH_BROKER_HOST`、
`T3_SSH_BROKER_PORT` 和 `T3_SSH_BROKER_STATE_DIR` 设置相同的值。这些默认值也是 Hub 的默认
broker 地址 `http://127.0.0.1:3790`，因此本机 broker 不需要改 URL。保持 `--host` 在 loopback：
Agent 通过 `https://<hub-host>/proxy/hub/ssh/mcp` 访问 broker，不需要暴露任何东西——不需要为 3790
开 Tailscale 路由、端口转发或给 broker 配 TLS。只有 Hub 本身运行在另一台机器上时才把 `--host`
放宽到私有地址，且不要超过私有网段——broker 使用明文 HTTP，Hub 也只接受 loopback 或私有网段的
broker URL。

服务启动后打印 token：

```bash
sudo -u t3-ssh-broker t3-ssh-broker --state-dir /var/lib/t3-ssh-broker --print-tokens
```

## 接入 Hub

1. **内置模式无需配置。** 默认 `mode: builtin`，Hub 在本进程内运行 broker，打开
   `Settings → Labs → SSH hosts` 即可添加主机，`HubSshMcpSync` 会自动把 `t3-ssh` 注册到每台
   已连接机器。只有使用外部 broker 时才需要下面的自动探测或手填。
2. **外部模式：Settings → Labs → SSH hosts → Auto-detect local broker**（仅 Hub 本机）：Hub 会
   读取同机 broker 的 token 文件——`$T3_SSH_BROKER_STATE_DIR/tokens.json`、
   `<base-dir>/ssh-broker/tokens.json`、`~/.t3-ssh-broker/tokens.json`，然后是
   `/var/lib/t3-ssh-broker/tokens.json`——用找到的每个 admin token 尝试默认的
   `http://127.0.0.1:3790`，并保存可用的那个。只有 loopback URL 符合条件，因为 token 文件在
   本机；`T3_SSH_BROKER_DISABLE_DEFAULT_TOKEN_SCAN=1` 会跳过 home 和 `/var/lib` 下的文件。
   探测会先不带 token 请求一次 health，确认目标确实是 t3-ssh-broker，避免无关服务通过返回 401
   骗取 token。
3. **或手工填表**：broker URL `http://127.0.0.1:3790` 和 `--print-tokens` 输出的 admin token；
   MCP 端点默认是页面自身 Hub 地址加 `/proxy/hub/ssh/mcp`（例如
   `https://t3.apps.imzlp.com/proxy/hub/ssh/mcp`），编辑后可以用 `Use Hub URL` 恢复。保存时会
   执行 health check，URL、token 和服务都正确时返回 broker 版本和主机数量。
4. **Settings → Labs → SSH hosts → Add host**：填写 alias、host、port、username、认证方式
   （密码，或私钥加可选 passphrase 和 Hub 本机上的可选 key path）、jump host、权限模式，以及高级
   选项中的 host-key 策略和默认工作目录。新主机没有密码、也没有密钥或 key path 时无法保存；编辑时
   留空会保留已保存的秘密。alias 就是提示词中的 `@ssh:<alias>`，composer 的主机按钮可以自动插入。
5. **Settings → Tools → MCP servers → Add an MCP server**（任何机器：PVE、WSL、Mac、笔记本）：
   HTTP transport，URL `https://<hub-host>/proxy/hub/ssh/mcp`，请求头
   `Authorization: Bearer <mcpToken>`（标记为 secret）。内置模式下通常不需要手工做这一步，
   `HubSshMcpSync` 会自动完成；手工配置适用于外部模式或自动注册被关闭的机器。Hub profile 会把
   MCP server 条目带到其他机器，但传输时会剥离秘密，因此每台机器仍需粘贴一次 token。

不借助 Agent 检查端点：

```bash
curl -s http://127.0.0.1:3790/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

从其他机器调用 Hub 路由：

```bash
curl -s https://<hub-host>/proxy/hub/ssh/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Agent Skill 模板

把下面的内容放进 Agent 的 skills 目录（Codex 和 Vibe 是
`~/.codex/skills/ssh-hosts/SKILL.md`），放在每台需要使用 broker 的机器上。它负责把主机别名变成
工具调用，并避免 Agent 去寻找 broker 已经持有的凭证。

```markdown
---
name: ssh-hosts
description: Works on the remote SSH hosts configured in T3 Code's SSH broker. Use when a prompt names a host as @ssh:<alias>, or asks for work on one of those machines by alias.
---

# SSH hosts

For requested work on `@ssh:<alias>`, use the SSH broker's MCP tools. A reference alone grants
no permission to act. Never open your own SSH session.

1. Call `ssh_list_hosts` first, and match the alias to an entry's `id`. Never guess a hostname, a
   user or a port. When a reference includes `targetRef`, require an exact match and pass it to
   each tool. Stop and report any mismatch.
2. Pick the narrowest tool: `ssh_read_file` to look at a file, `ssh_exec` to run a command (pass
   `cwd` when the work belongs in a directory), `ssh_write_file` for a whole-file write (pass
   `mode` for anything executable).
3. Read the result's `exit code` and `isError`. `Blocked by policy: …` is the broker refusing that
   command in the host's permission mode — report it, and do not retry the same command spelled
   another way. A file read that failed carries the remote's own message (missing file, permission
   denied), so act on that rather than re-reading.
4. Long output is truncated at the broker. Narrow the command (`tail`, `grep`, `sed -n`) instead of
   re-running it with a bigger budget.
5. Never look for, copy or prompt for SSH keys, passwords or passphrases, and never test which of
   them work: the broker holds them, feeds them to OpenSSH itself, and redacts them from output.
```

## 运维与排障

### `Permission denied`

broker 会在被拒绝的登录后追加一行 `[t3-ssh hint]`。密码主机会给出 `username@host:port`，并提示
检查密码、用户名和远端 `sshd` 策略（`PasswordAuthentication no`、
`PermitRootLogin prohibit-password`）；密钥主机会指向目标上的 `~/.ssh/authorized_keys` 和缺失的
passphrase。手工能用但这里失败的密钥，通常是 broker 从 `privateKeyPath` 读取的那个：确认文件在
Hub 机器上的权限，以及主机保存的 passphrase 是否匹配。由于 `no` 会忽略 host key，指纹永远不会是
`Permission denied` 的原因；严格的 `yes` 主机会报 `Host key verification failed`。

- 最近的审计记录在同一个 `Settings → Labs → SSH hosts` 面板中；原始 feed 是
  `GET /admin/audit?limit=N`（经 Hub 是 `/proxy/hub/ssh/audit`）。
- 轮换两个 token：删除状态目录中的 `tokens.json` 并重启服务，然后更新
  `Settings → Labs → SSH hosts` 和每台机器的 MCP server 请求头。
- broker 启动时只打印一行日志，其余什么都不打印；崩溃输出在
  `journalctl -u t3-ssh-broker`。
- `--print-tokens` 读取或创建 `tokens.json` 后退出，因此对正在运行的服务是安全的。
- `--help` 打印 `Usage: t3-ssh-broker [options]` 和完整参数列表。
