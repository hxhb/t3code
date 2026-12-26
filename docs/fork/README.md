# @ahzknarf/t3code

这是 [T3 Code](https://github.com/pingdotgg/t3code) 的 Fork，基于上游 `v0.1.18`，新增可选的 peer
反向代理、Hub 侧客户端设置同步，以及面向 Agent 的内置 SSH broker（也可作为独立进程运行）。发布包包含
服务端与 Web 客户端、用于接管（或归还）本机后台服务的 `t3-proxy`，以及 `t3-ssh-broker`。

`t3` 是 CLI。`t3-proxy` 管理本机后台服务：接管、升级，或交还给官方版本。`t3-ssh-broker` 是下文
介绍的可选独立 SSH MCP broker。

## 聊天框的文件和目录补全

在项目中输入 `@` 可查看工作区文件和目录，继续输入名称筛选。`@ssh:` 单独匹配 SSH 主机。
如果 npm 安装的 `0.1.17-proxy.41` 搜索为空，日志出现 `watchAsync is not a function` 或
`mixedSearchAsync is not a function`，需要更新提供该项目的 Server。使用远端机器时仅更新本地界面无效。
检查安装时没有省略可选依赖，且当前连接具有读取工作区文件的权限。

## 桌面网络

在 Windows 桌面端打开 **设置 → 实验功能 → 桌面网络**。可以同时修改「服务监听端口」（1–65535）和「额外局域网网段」，
然后点击一次「保存并重启」。确认前请先保存正在进行的工作。若端口不可用或网段格式错误，两项都不会写入。
网络访问开关和二维码仍在 **设置 → 共享与访问**。
选择「恢复默认」再保存可恢复从 3773 开始自动选端口。`T3CODE_PORT` 优先，设置了该环境变量时需先移除并重启才能编辑。
更改端口或重试原端口时会检查宿主机端口。「仅 WSL」模式还会检查目标发行版。
临时回退期间也能单独修改网段，原端口仍被占用不会阻止这次保存。
启动时若端口不可用，WSL 后端会从 3773 开始寻找双方可用的临时端口。桌面网络设置显示实际端口和冲突来源，
保留原有偏好。释放原端口后重启即可重新尝试，不需要卸载原有服务。

端口用于主后端（Windows 或仅 WSL），双后端模式的 WSL 副后端仍单独分配端口。
出现端口回退时，在「共享与访问」重新生成配对码，检查防火墙和转发规则是否允许新端口。
端口回退无法解决另一实例占用同一数据目录的问题。

## 通过公司 VPN 配对

在 **设置 → 实验功能 → 桌面网络** 的「额外局域网网段」填写可信的 IPv4 网络地址和前缀，
多个网段用英文逗号分隔。保存并重启后，去「共享与访问」开启「网络访问」，确认二维码中的地址是手机能访问的公司网卡地址，再扫码。
已在默认内网范围内的地址不用重复填写。VPN 做了 NAT 时，以服务端实际看到的来源为准。
仅需指定一台主机时可使用 `/32`。清空并保存会恢复桌面端原有的全网卡访问行为。

Windows 桌面版开启网络访问后，Windows 和 WSL 后端共用额外网段设置，包括「仅 WSL」模式。
双后端各有自己的端口和配对凭据，配对 Windows 不会自动授权 WSL。若只需操作 WSL 项目，
可以选择「仅 WSL」并重新生成配对码。手机仍需能通过 VPN 到达该端口。WSL 使用 NAT 时可能需要
单独配置端口转发，镜像网络也需要防火墙允许入站。桌面端不会自动修改这些系统设置。

以下示例使用文档保留地址，使用时换成实际网段。前台和后台两种方式任选一种。

```sh
t3 serve --lan --lan-extra-cidr 203.0.113.0/24 --lan-extra-cidr 198.51.100.0/24
t3 up --lan --lan-extra-cidr 203.0.113.0/24 --lan-extra-cidr 198.51.100.0/24
```

前台也可设置 `T3CODE_LAN_EXTRA_CIDRS`，多个网段用英文逗号分隔。后台服务通过 `t3 up --lan --lan-extra-cidr none`
清空附加网段。使用 `t3 pair` 生成配对链接。显式指定 `--host` 或 `T3CODE_HOST` 会覆盖 CLI 的 LAN 监听策略。

附加网段会参与配对地址选择和 HTTP 直连发现。借用公网地址时，请确保 VPN 断开后设备不会向公网同址发送请求，
并通过防火墙限制访问来源。无法保证路由隔离时请使用可信的 HTTPS 入口。

## 一条指令安装（推荐）

```bash
curl -fsSL https://unpkg.com/@ahzknarf/t3code/dist/install.sh | sh
```

脚本会依次完成：

- 校验 `node`、`npm`、`bash`，并要求 Node `>= 22.16`。
- 按 npm 版本处理依赖生命周期脚本：npm 11+ 自动附加
  `--allow-scripts=koffi,node-pty,onnxruntime-node`；旧版 npm 不接受该参数时自动省略。
- 全局安装 `@ahzknarf/t3code@latest`。
- 执行 `t3-proxy install`，写入 runtime、shim 和 `service.env`，并接管用户级后台服务。

脚本参数会原样传给 `t3-proxy`，例如换端口：

```bash
curl -fsSL https://unpkg.com/@ahzknarf/t3code/dist/install.sh | sh -s -- --port 3774
```

也可以用环境变量覆盖默认值；命令行参数排在环境变量之后，优先级更高：

| 变量                | 作用                                        |
| ------------------- | ------------------------------------------- |
| `T3CODE_VERSION`    | 要安装的版本，默认 `latest`。               |
| `T3CODE_HOME`       | T3 数据目录，默认 `~/.t3`。                 |
| `T3CODE_HOST`       | 写入 `service.env` 的监听地址。             |
| `T3CODE_PORT`       | 写入 `service.env` 的监听端口。             |
| `T3CODE_NODE`       | 后台服务使用的 Node 可执行文件。            |
| `T3CODE_BIN_DIR`    | `t3` shim 的目录，默认 `~/.local/bin`。     |
| `T3CODE_NO_SERVICE` | 设为 `1` 时只写文件，不安装或重启后台服务。 |

## 手动两步安装

需要离线安装、自定义 npm 流程，或不想让安装脚本接管服务时，可以手动执行：

```bash
npm install -g @ahzknarf/t3code@latest --allow-scripts=koffi,node-pty,onnxruntime-node
t3-proxy install
```

npm 11 默认跳过依赖的生命周期脚本，而 koffi、node-pty 和 onnxruntime-node 需要在这些脚本里解包或
构建原生二进制；缺少 `--allow-scripts` 时，终端、PTY 和本地语音功能会在运行时失败。旧版 npm 不支持
该参数时去掉它即可。

同一个上游基底内的替换（例如 `0.1.18` → `0.1.18-proxy.N`）现在会自动允许，不需要手敲
`--allow-downgrade`。只有跨版本降级（例如已在 `0.1.18` 上安装 fork 的 `0.1.17-proxy.N`）才需要
显式传入。固定版本时用 `@<version>` 代替 `@latest`，避免意外升级。

## 接管官方服务

无论本机是否已经安装官方 T3 Code 都可以执行；数据目录格式保持不变，因为这个构建没有新增数据库迁移。

```bash
t3-proxy          # 只读预览
t3-proxy install  # 写入文件并安装服务
```

`install`（等价于旧的 `--apply`）会在 T3 home（`~/.t3` 或 `$T3CODE_HOME`）下写入：

- `runtime/versions/<version>/t3` —— 调用 npm 安装的 `dist/bin.mjs` 的包装脚本。上游会从同版本的
  GitHub Release 下载这个文件，而 Fork 版本没有对应的 Release，因此安装时跳过下载，直接写入 service
  unit。
- `~/.local/bin/t3` —— 指向该包装脚本的 shim。已存在且不是本工具生成的 `t3` 会先备份为
  `t3.bak-<timestamp>`。
  `t3-proxy` 是 npm 自己的 bin 链接，每次安装都会重新链接，因此 runtime shim 不会遮住它。
- `service.env` —— 写入 `T3CODE_PEER_PROXY=1`，让服务端为已链接环境响应
  `/proxy/env/<id>/`。已有的 `T3CODE_HOST` 和 `T3CODE_PORT` 保持不变；需要修改时传
  `--host`/`--port`。
- 用户级 service unit —— 通过 Fork CLI 自己的 `service install` 安装。
- `${XDG_CONFIG_HOME:-$HOME/.config}/t3-proxy/active-runtime` —— 记录当前接管的 runtime，npm 的
  `t3` 入口和 shim 都读取它。

常用参数：`--base-dir`、`--bin-dir`、`--node <path>`（当 `node` 解析到
`/run/user/…/fnm_multishells/…` 这类重启后失效的版本管理器 shim 时必须显式指定）、`--no-service`
（只写文件）和 `--no-shim`（不动现有 `t3` shim）。

接管不依赖每次命令手工加环境变量：

- `runtime/versions/<version>/t3` 默认 `T3CODE_PEER_PROXY=1`，因此所有经过它的命令都带代理；
  显式设置 `T3CODE_PEER_PROXY=0` 仍然优先。使用非默认 `--base-dir` 时，包装脚本也会以同样方式
  默认 `T3CODE_HOME`，显式值同样优先。
- npm 的 `t3` 入口（`dist/t3-cli.sh`）读取 `active-runtime` 并转发到记录的 runtime。无论 PATH
  先解析到 npm 全局的 `t3` 还是 `~/.local/bin/t3`，最终都会落到同一个接管后的 runtime，因此
  `t3 environment link`、`t3 serve` 等命令都不需要手写环境变量。
- 在已安装版本上重复执行 `t3-proxy install` 时，只要包装脚本或 `service.env` 发生变化就会重启服务，
  新的 `--port`、`--host` 或 runtime 因此能到达正在运行的服务；没有任何变化时不动服务。

## 命令总览

```bash
t3-proxy status              # 只读诊断：包、Node、runtime、service.env、PATH、服务状态
t3-proxy plan                # 只读预览（等同于直接运行 t3-proxy）
t3-proxy install             # 写入 runtime、shim、service.env 并安装服务
t3-proxy upgrade [version]   # 先 npm 安装指定版本（默认 latest），再执行 install
t3-proxy uninstall           # 停止 Fork 服务并恢复官方服务
t3-proxy uninstall --dry-run # 只预览恢复过程
```

原有的 `--apply`、`--upgrade`、`--uninstall`、`--version`、`--dry-run`、`--official` 等
flag 仍然 100% 兼容；子命令只是更清晰的别名。

## 升级

```bash
t3-proxy upgrade                          # 最新发布版本
t3-proxy upgrade 0.1.18-proxy.1           # 指定版本
```

升级会执行 `npm install -g <package>@<version> --allow-scripts=<detected>`，然后从新安装的构建重新
接管，因此记录的版本、runtime 目录和 service unit 会保持一致。也可以分两步手动完成：

```bash
npm install -g @ahzknarf/t3code@latest --allow-scripts=koffi,node-pty,onnxruntime-node
t3-proxy install
```

升级前脚本会先把自身复制到临时目录再执行，避免 npm 在运行中替换脚本导致读取到半截文件。

## 回滚官方版

```bash
t3-proxy uninstall
t3-proxy uninstall --official 0.1.18   # 指定要恢复的 runtime
```

它会停止 Fork 服务、从 `service.env` 移除 `T3CODE_PEER_PROXY`、把 `t3` shim 指回官方 runtime
（`runtime/versions` 下最新的非预发布版本，或一个 `t3.bak-*` 备份），然后执行该构建的
`service install`。

它还会删除 `active-runtime` 指针，npm 的 `t3` 入口因此停止转发。如果 npm 的 `t3` 仍在 PATH
最前面，脚本会明确提示并打印修复命令 `npm uninstall -g <package>`；否则每个 `t3` 仍会通过 Fork
自带的 CLI 运行在恢复后的官方 runtime 上。

本机没有任何官方 runtime 时，脚本不会猜测，而是提示：

```bash
curl -fsSL https://t3.codes/install.sh | sh
t3 service install
```

## SSH broker

发布包还安装 `t3-ssh-broker`：一个独立的 HTTP MCP 服务，让 Agent 在没有见过密码或私钥的情况下操作
远程主机。它支持密码或密钥认证、跳板机链式连接，并按主机执行三种权限模式之一：`read-only`
（检查类命令白名单）、`standard`（除破坏性命令黑名单外的全部操作）或 `full`；输出会脱敏，每个动作
都会写入审计日志。它是单文件 `dist/t3-ssh-broker.mjs`，运行在纯 Node 上，不需要 T3 Code 服务端
同时运行。

```bash
t3-ssh-broker --help                                               # Usage: t3-ssh-broker [options]
t3-ssh-broker --state-dir /var/lib/t3-ssh-broker --print-tokens   # 打印 admin 与 MCP token
t3-ssh-broker --state-dir /var/lib/t3-ssh-broker                  # 监听 127.0.0.1:3790
```

默认情况下 Hub 自己运行 broker（`mode: builtin`），无需安装或启动额外进程：
`Settings → Labs → SSH hosts` 打开时 broker 已经在线，`Add host` 立即可用，Hub 会把当前 token
作为 `t3-ssh` MCP server 注册到每台已连接机器上，包括在该功能之前就已完成链接的机器。Agent 不需要
手工填写 broker URL 或 token，也不需要暴露 broker 端口。

仍然支持独立进程：把 `Settings → Labs → SSH hosts → Connection and advanced settings` 切换为
`External t3-ssh-broker`，指向 loopback broker 并粘贴 admin token；自动探测也能找到本机实例。
两种模式都提供相同的 `https://<hub>/proxy/hub/ssh/mcp` 端点。

仓库内的 `docs/fork/ssh-broker.md` 提供了 systemd unit、Proxmox VE 部署步骤和 `@ssh:<alias>`
的 Agent Skill 模板。

## 注意事项

- 用 `t3 serve` 启动服务，不要用 `t3-proxy serve`：`t3-proxy` 现在是管理工具，代理来自
  `service.env` 中的 `T3CODE_PEER_PROXY=1`，由 `t3-proxy install` 写入。
- 不要运行 `t3 update` 或应用内更新器。二者都从上游解析版本：`t3 update` 读取
  `pingdotgg/t3code` 的 Release 索引，应用内检查读取 npm 包 `t3`；任一方式都会用官方构建覆盖
  这个 Fork。
- npm 包内置已打补丁的 `@ff-labs/fff-node` JavaScript 适配器，原生库由 npm 按目标平台选择。
  `@cursor/sdk` 和 `node-pty` 仍使用注册表版本。
- `t3-proxy` 是 bash 脚本，因此 systemd/launchd 部分只支持 Unix。Windows 安装使用计划任务，
  需要单独处理。

开发规范、与上游的差异和合并手册都在仓库的 `docs/fork/` 下：`development-guide.md`、
`fork-changes.md`、`intrusion-audit.md`、`upstream-merge.md` 和 `ssh-broker.md`。
