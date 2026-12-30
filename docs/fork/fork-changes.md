# Fork 相对上游的改动

基底：上游 `v0.1.18`。分支：`fork/v0.1.18`。改动面主要由新文件组成：peer 反向代理、保留其
base path 的 URL helper、Hub 的 profile 同步与 SSH 扩展、Windows Desktop / Hub 的原生懒加载
「历史」标签、Chrome 大文件原生下载、SSH MCP 同步计数修复，以及独立的 SSH broker。除此之外，每个
上游文件都只是几行的编辑。数据库 schema 没有任何变化：迁移头仍然是上游的，因此数据目录可以在这个
构建和官方构建之间直接移动。

每个被编辑的上游文件、准确行数、为什么无法外置、以及 rebase 时的冲突风险：
[intrusion-audit.md](intrusion-audit.md)。

分支按五个职责层组织——URL helper 与 origin 凭证、服务端代理与 Hub 扩展、Web 扩展与 Labs UI、
独立 broker、打包与文档。移植时按层复核净补丁。[intrusion-audit.md](intrusion-audit.md)
第 4 节列出了每一层包含的文件。

## 新增内容

**1. Hub 上的 peer 反向代理**

Hub 链接了其他环境后，会通过自己对外提供 `/proxy/env/<environmentId>/*`。代理在 Effect handler
之前直接响应原始 Node 请求，因此流式 body 和 WebSocket upgrade 可以原样通过；Hub 自己的请求头
（cookie、host、连接帧等）会被剥离，peer 保留自己的凭证。

- `apps/server/src/peer/PeerReverseProxy.ts`（新增，852 行）：请求解析、带 15 s 缓存的 peer origin
  解析、请求头重写、流式 body 与 upgrade 处理，以及把 Effect 服务带进原始 listener 的 bridge。
- `apps/server/src/server.ts`：把代理挂到为 `NodeHttpServer` 创建的 `node:http` server 上，并在
  路由层旁边注册它的 runtime。
- `/proxy/env/_enabled` 返回 Hub 是否提供已链接环境，Web 客户端可以先探测再尝试配对。
- 通过 `T3CODE_PEER_PROXY=1`（或 `true`）启用（`isPeerReverseProxyEnabled`）。

安全与稳定性加固：

- **路径与 SSRF 防护**：路径以 `//` 或包含反斜杠时直接拒绝——WHATWG URL 会把反斜杠当作斜杠，
  两者都可能把请求解析到另一台主机。environment id 不允许包含 `/` 或 `..`。转发前还会校验
  最终 URL 的 origin 与解析出的 peer origin 完全一致，并拒绝以 `/proxy/env/` 开头的 upstream
  路径，避免绝对 URL 越界和代理自环。
- **请求头隔离**：发往 peer 前剥离 `cookie`、`host`、`connection`、`keep-alive`、
  `transfer-encoding`、`proxy-connection`，以及 `x-forwarded-*` 等外层代理头；返回时剥离
  hop-by-hop 头，包括 `set-cookie`，peer 无法覆盖 Hub 的会话 cookie。
- **签名资产放行**：`GET`/`HEAD /api/assets/<token>/<file>` 由 peer 在 URL 里签名，代理跳过
  Hub Cookie 检查，沙盒 iframe 没有 Cookie 也能取图；其余路径仍要求会话。
- **长上传**：POST 到 attachments upload、preview-stream upload、voice transcribe 与 cloud 语音时
  调用 `allowLongUpload`，避免慢链路上 Node 的请求超时提前断开。
- **3xx 重写**：peer 返回的站内 `location` 重写为 `/proxy/env/<id>/...`；另一 origin
  （例如 OAuth 回调）保持原样。
- **地址校验**：私有 HTTP peer 还会拒绝 link-local（`169.254/16`、`fe80::/10`）与
  `0.0.0.0`，即使代理已开启。
- **descriptor 处理**：`/.well-known/t3/environment` 只有在 `200`、JSON 且未压缩时才重写，并把
  `accept-encoding` 固定为 `identity`；响应上限为 64 KiB，超出返回 502。压缩响应原样透传。
  重写时还会关闭 peer 的 `accessTokenRenewal`，因为浏览器无法为代理前缀生成 peer 需要的 DPoP 证明。
- **Upgrade 保护**：upgrade 只允许代理目标；上游返回非 101 响应时，向客户端写一个带
  `Connection: close` 的握手并把响应体透传；握手阶段有 30 s 超时，超时或任一端出错都会销毁两端
  socket。握手头同样跳过 `set-cookie`。超时只覆盖建立连接与握手：连接建立后清除定时器并把
  socket timeout 归零，语音下载、长转写与 SSE 流可以一直保持，deadline 交给 peer 自己。
- **关闭清理**：Hub 关闭时 `disposeBuiltinSshBroker` 结束内置 broker 的进程组并丢弃缓存实例；
  代理响应在 shutdown 开始后释放自己的 socket，不会留下挂起的连接。
- **Hub 扩展鉴权**：`/proxy/hub/*` 不再只检查“有没有浏览器会话”，而是按真实 Scope 授权：
  `GET /profile` 需要会话，`PUT /profile` 需要 settings 写权限，`GET /ssh/hosts` 需要会话，
  其余管理路由需要 providers 管理权限。`/proxy/hub/ssh/mcp` 是例外：它使用调用方自己的 MCP
  token，不要求浏览器 cookie。

**2. Web 自动连接已链接环境**

`apps/web/src/extensions/LinkedEnvironmentAutoConnector.tsx`（新增）：当 Hub 对探测作出响应，并且
以 full access 提供链接时，浏览器会自行通过代理与每个候选环境配对。已经显示的机器、低权限链接、
以及本会话已经尝试过的 id 都会跳过；用户手动关闭的机器、正在重连或离线的机器也保持原状，不会被
自动配对覆盖。候选资格通过 `useEnvironmentsWithScope` 响应式订阅
`AuthAccessReadScope`，会话权限到达或变化后无需刷新页面。`pruneAttemptedIds` 会在机器重新可达或
成功配对后掉线时清掉旧的尝试记录，让它有机会再次配对。

组件通过 `extensions/HubRootExtensions.tsx` 挂载，而 `apps/web/src/routes/__root.tsx` 只用
一行 import 和一个元素接入（相对上游 +2 行）。

**3. URL helper 保留代理 base path**

`packages/shared/src/proxyBasePath.ts`（新增）导出 `extractProxyBasePath`、
`normalizeBasePathname`、`joinBasePathname` 和 `joinWsPathname`。重建 URL 时保留
`/proxy/env/<id>` 前缀，而不是重置为 `/`：

- `packages/client-runtime/src/environment/endpoint.ts`：endpoint URL 在 base path 下拼接。
- `packages/client-runtime/src/authorization/remote.ts`：RPC socket 保留前缀并追加 `/ws`。
- `packages/client-runtime/src/rpc/http.ts`、`state/assetUrlMinter.ts`、
  `packages/shared/src/advertisedEndpoint.ts`：HTTP 调用、资源 URL 和 advertised endpoint
  使用同一套处理。
- `packages/shared/src/remote.ts`：`normalizeRemoteBaseUrl` 保留前缀而不是折叠为 `/`；此前正是
  这里导致经代理的配对丢失路径。
- `packages/client-runtime/src/voice-input/environment.ts`：ASR 流式 WebSocket `/ws/voice` 与 TTS
  朗读音频 `/api/voice/synthesis/audio` 经 `environmentEndpointUrl` 拼接，保留代理前缀；
  OpenRouter 回调在代理路径下返回 `null`，改用粘贴授权码。
- `packages/shared/src/preview.ts`、`packages/shared/src/filePreview.ts`：PDF 与 EPUB 预览先
  剥离代理前缀做 `/api/assets/` 校验，再在当前连接 base 下重建资产 URL，viewer 仍留在页面 origin。
- `packages/client-runtime/src/connection/presentation.ts`：`mcpUrlFromBase` 对代理路径返回
  `null`，不把 Hub 自己的 `/mcp` 复制给代理机器。
- Hub 代理依赖当前浏览器的会话，不能用作另一台设备的配对地址或外部 Webhook 地址。
  配对继续列出对端的直连与中继地址；定时任务优先展示服务端提供的公开 URL，
  只有代理连接时显示相对路径和 T3 Connect 提示，不提供错误的复制链接。
- `apps/web/src/browser/browserTargetResolver.ts`：代理 URL 视为非直连，内网 Hub 不会把对端的
  `localhost:<port>` 预览改写成 Hub IP。
- `apps/web/src/components/settings/providerSignInRouting.ts`：`isLocalConnection` 排除代理路径，
  本地 Hub 下的 Provider OAuth 不再把对端误判为本机。
- `packages/shared/package.json`：导出 `./proxyBasePath`。

**4. 仅在代理开启时允许私有 HTTP peer**

`apps/server/src/peer/PeerLinks.ts` 原本拒绝所有非 loopback 的 `http://` peer，除非它是 tailnet
主机。现在 `allowsPrivateHttpPeerLink` 也会放行私有网段地址，但仅在
`T3CODE_PEER_PROXY=1` 或 `T3CODE_ALLOW_PRIVATE_HTTP_PEER_LINKS=1` 时生效。HTTPS 规则不变。

**5. 跨域请求跟随页面自身 origin**

打包后的服务端对任何 origin 都返回 `Access-Control-Allow-Origin: *`，浏览器不会把这种响应交给带凭证
的调用方。Web 应用此前对每个请求强制 `credentials: "include"`，因此 Hub 页面永远读不到另一 origin
上的机器：即使 `curl` 得到 200，页面仍报
`Transport error (GET http://<peer>:3773/.well-known/t3/environment)`。

`environmentRequestCredentials`（`packages/client-runtime/src/rpc/originCredentials.ts`，新增）
在页面自身 origin 上保留 `include`，跨 origin 时改为 `omit`；
`withEnvironmentRequestInit`（`state/environmentHttpAuth.ts`）和 descriptor 获取
（`environment/descriptor.ts`）都会调用它。桌面 renderer 运行在非 http scheme 上，保持原有凭证
模式不变。

设备截图与预览上传在无凭证分支同样从 `"omit"` 改为 `"same-origin"`：请求仍发往页面自身
origin，浏览器会带上 Hub Cookie，代理下的设备截图与文件选择器上传不再 401。

这也是两条路径能共存的原因：经代理的链接保持同源并继续使用 cookie 会话；按地址添加的机器走跨域，
用 bearer 或 DPoP 凭证认证，而不是 cookie。

**6. Hub profile 同步：服务端与浏览器**

Hub 可以保存一份 profile，供所有登录它的浏览器共享。它属于服务端而不是某个 thread：
`apps/server/src/peer/HubExtensions.ts`（新增）在 `/proxy/hub/profile` 提供它——`GET` 返回文档
和 `exists` 标志，`PUT` 递增 `revision`，当 `expectedRevision` 过期时返回 `409` 和当前
profile。请求经过 `PeerReverseProxy`，因此代理浏览器保留自己的 cookie 会话。profile 和
`hub-ssh-broker.json` 都通过 `writeFileAtomic` 原子写入，避免进程中断留下半截 JSON。

`apps/web/src/extensions/HubClientProfileSync.tsx`（新增）在 `autoSync` 开启时让页面与 Hub 保持
同步：

- 本地客户端设置、主题键或共享 `ServerSettings` 发生变化后等待 1.2 s 再推送；从 Hub 拉取时只在
  revision 更新时应用，并在重载后重新记录指纹，避免页面把刚应用的内容再回声推回去。
- 同标签页的修改不会触发可信的 `StorageEvent`，因此组件分别订阅客户端设置、服务端设置、
  渲染外观（`subscribeRenderedAppearance`）、自定义主题（`subscribeToCustomThemes`）和排版键
  （`subscribeLocalStorageKey(TYPOGRAPHY_ADVANCED_STORAGE_KEY)`）；跨标签页的主题变化仍走可信
  `storage` 事件。
- 首次同步前会等待 `ensureClientSettingsHydrated()`，并且要求 `primary.serverConfig !== null`；
  否则浏览器默认值会被当成“本地修改”，覆盖 Hub 的 profile。
- 推送前用 `onlyChangedSharedSettings` 和 `changedClientSettingsPatch` 裁剪出最小差异；对每台
  机器再经过 `filterHubServerPatchForEnvironment`，只发送目标机器确实需要的键。
- 拉取旧版或外部写入的 profile 时同样检查共享白名单和 MCP 脱敏规则，不能覆盖本机工具调用清理、
  MCP 预启动策略。客户端遥测档位和选择时间一起留在本机，不通过 Hub profile 传播。
- `409` 冲突时不会用旧快照覆盖别人：直接应用 Hub 返回的新 revision，下一次本地修改再推送合并后的
  状态。新连接的机器会从 `lastAppliedSharedRef` 补上已应用的共享设置，并用每机器的 revision 书签
  避免重复写入。

- `extensions/hubProfileSync.ts`（新增）保存纯逻辑：共享 `ServerSettings` 白名单及其 local-only
  补集、`mcpServers` 脱敏（密钥永不同步，`t3-ssh` 完全排除）、通过 `StorageEvent` 重放主题键
  以便 `useTheme` 响应、`localStorage` 中的 revision 记账，以及 profile 和 SSH 路由的 `fetch`
  包装。
- 白名单包含两台机器可以共享的 56 个设置——模型及选择模型的偏好、运行时与 Agent 行为、侧边栏
  结算与 snooze、压缩、Labs 开关、worktree、分支命名、源码控制、review guide、后台活动、
  使用历史，以及每台机器都安装的工具——外加 8 个主题键，覆盖外观、halves、自定义主题、排版、按环境
  主题和会话自动清理配置。local-only 补集包含其余 49 个 `ServerSettings` 键：语音模型与加速
  （按机器下载，GPU id 不能跨机）、连接与预览隧道、访客分享、workflows、设备批准与 simlock 策略、
  项目脚本、工具调用清理、预启动 MCP 名单与遥测档位及时间戳等由主机自行决定的项。
  `hubProfileSync.test.ts` 会在两个列表不互斥、或没有精确划分
  `ServerSettings.fields` 时失败，因此上游新增设置不会悄悄漏出同步范围。
- 客户端设置另有 17 个 local-only 键：麦克风、朗读音色、onboarding 状态、Labs 警告确认、浏览器
  profile、截图快捷键、退出确认、托盘驻留和遥测档位。它们从不推送，拉取时也不会覆盖本机值，因为对端的硬件与同意状态在这里没有
  意义。共享的客户端字段逐字段用 `ClientSettingsSchema` 解码，当前构建不认识的坏值在写入 Hub
  或 localStorage 之前就被丢弃。
- 设置补丁按字段检查 Scope：一项需要 `providers:manage` 或 `access:write` 的字段不再拖累整批
  写入，无法写入的字段留在待办里；只有整批都成功才推进 revision 书签，等 Scope 到达后重试。
- 值以规范 JSON 通过 `ClientServerSettingsPatch` 跨 Hub 传输：`Duration`（
  `backgroundActivity.overrides` 间隔）编码为毫秒而不是字符串化为 `{}`；为 `null` 的
  `favorites` 或 `providerModelPreferences` 会被丢弃而不是发送（patch schema 不接受）；当前构建
  无法编码或解码的字段会单独跳过，而不是让整个 profile 失败。`sharedSettingsMatch` 比较编码后的
  形式，因此 `Duration` 和 Hub 存储的毫秒数不会永远看起来像“有变化”而反复推送。
- 共享服务端设置按已连接环境分别应用，并且只在会话持有 patch 所需 Scope 时写入；目标机器没有的
  provider 实例对应的模型选择会被丢弃（全部六个选择字段），机器已经运行的 MCP server 保留自己的
  密钥。
- `extensions/HubExtensionsSettingsSection.tsx`（新增）提供 `Settings → Labs → Hub profile
  sync`：自动同步开关、推送/拉取，以及“sync shared server settings to all machines”。

**7. SSH broker 及其设置面板**

broker 核心位于 `apps/server/src/peer/sshBroker/`（6 个模块），独立入口在
`scripts/ssh-broker/`（`cli.ts` 与 `broker.test.ts`）。它与应用不共享运行时代码：
`cli.ts` 解析参数，`server.ts` 是 `node:http` 的 MCP 与 admin 接口，`store.ts` 保存加密的
主机记录，`crypto.ts` 提供 AES-256-GCM 和原子写入，`policy.ts` 决定主机允许什么，
`executor.ts` 构建 OpenSSH 调用。发布脚本把 `cli.ts` 及其依赖打包成
`dist/t3-ssh-broker.mjs`，npm 包以 `t3-ssh-broker` bin 安装它。

- 两个 token：`/mcp` 给 Agent，`/admin/*` 给 Hub，任一 token 都不能用于另一条路由。
- 主机使用密码或私钥（可选 passphrase）认证，并可通过 `jumpHostId` 链式跳转；每一跳都在临时
  目录里获得自己的 `SSH_ASKPASS` helper 和 `ProxyCommand` 脚本，因此密钥不会出现在命令行或进程表。
- 权限模式：`read-only`（检查类命令白名单，禁止命令替换、重定向和提权）、`standard`
  （破坏性命令黑名单）和 `full`（只受主机自己的 `blockedPatterns` 限制）。
  `ssh_write_file` 在 read-only 下拒绝，在 `standard` 下还会拒绝 `authorized_keys`、
  `/etc/sudoers*`、`/etc/shadow` 和 `/etc/ssh/sshd_config`。
- 输出会脱敏 PEM 私钥、已存储的密钥和常见凭证 token 形状，按调用的字节预算截断，每个决定都写入
  `audit.jsonl`。
- Hub 侧：`HubExtensions.ts` 用 `hub-ssh-broker.json` 中的 admin token 把
  `/proxy/hub/ssh/{config,health,hosts,audit}` 转发到 broker 的 `/admin/*`，浏览器永远不持有
  admin token；`POST /proxy/hub/ssh/mcp` 把任意机器的 MCP 调用连同调用方自己的 MCP token 转发到
  loopback broker 的 `/mcp`，因此不需要暴露端口。
- `POST /proxy/hub/ssh/hosts/test` 用尚未保存的主机草稿打开一次连接
  （`testSshHostDraft`），因此错误的 key、端口或 host-key 策略会在写入前失败。草稿测试的错误会
  同时脱敏已存储密钥和草稿密钥；Hub 侧超时为 40 s，broker executor 默认测试超时为 35 s。新建主机
  只有在探测成功后才保存；失败时保留对话框和 broker 的完整诊断（包括 `[t3-ssh hint]`），并为
  确实离线的机器提供 `Save anyway`。编辑时 `Test connection` 与 `Save host` 分离，草稿可以在
  替换已保存凭证之前测试。
- 主机列表的 `Test all` 每次并发测试 4 台已保存主机，逐行显示 `Testing…`，结束后留下绿色的
  `Connected · <n> ms` 或红色的 `Connection failed` 及 broker 错误，最后弹出一个汇总提示。

面板的 MCP 端点默认是页面自身 origin 加 `/proxy/hub/ssh/mcp`，并提供 `Use Hub URL` 按钮恢复，
因此 PVE、WSL 或 Mac 上的 Agent 只需添加一个 URL 和 broker 的 MCP token，不需要任何网络配置。

**7b. 内置 SSH broker 与 `t3-ssh` 自动注册**

broker 默认是 Hub 的一部分（`mode: "builtin"`）：不需要独立进程，也不需要粘贴 admin token。
`Settings → Labs → SSH hosts` 打开时 broker 已在运行，显示主机数量和 MCP 端点；`Add host`
立即可用，自动注册开关会持续为每台已连接机器提供配置，每机器摘要中的
`Sync to all connected machines` 可以强制修复在该选项出现之前就完成链接的机器。`external` 模式
保留独立的 `t3-ssh-broker` 进程，其 URL、admin token、自动探测和端点字段折叠在
`Connection and advanced settings` 下。

- `GET /proxy/hub/ssh/mcp-provision` 返回 `serverName: "t3-ssh"`、MCP 端点、MCP token、
  12 字符的 `tokenFingerprint` 和 `autoProvisionMcp`；不可用时返回 `available: false`，并给出
  `disabled`、`not-configured` 或 `mcp-token-unavailable`。
- `POST /proxy/hub/ssh/rotate-mcp-token` 替换 token 并返回新的指纹。
- `extensions/HubSshMcpSync.tsx`（新增）与 `HubClientProfileSync` 并排挂载，让每台已连接机器使用
  当前 token。它等待 `connected` 和第一份设置快照，用 `planSshMcpProvisionPatch` 规划，跳过会话
  无法写入的机器，并且只在 `t3code:hub-ssh-mcp-sync:v1` 中按环境保存
  `{url, tokenFingerprint}`；token 只留在内存。机器写入失败后会在重连或配置变化时重试；token 轮换
  时，已经看到新指纹但写入仍在途的机器会再获得一次尝试。成功写入会保留其 `enabled` 标志和自定义
  请求头，同名的 stdio server 不会被改动。
- 每台机器在一次连接中对同一 Hub、服务名、端点和令牌指纹只自动尝试一次。旧快照和无关状态推送不会重复写入。
  手动同步仍可强制下发。相同书签不重复通知，机器同步行只订阅书签变化。离线、尚未加载、同名冲突、不可写
  或无法使用回环端点的机器单独计入「暂不参与同步」，不再显示为待同步。
- 手动下发会列出目标机器并要求确认。展示层只接收指纹和端点等摘要。令牌请求会取消过期响应，
  关闭页面时清理临时凭据。Hub JSON 请求有超时和响应大小限制，禁止跟随重定向。
- broker 还没有主机时 `mcp-provision` 返回 `available: false, reason: "no-hosts"`，客户端不提前
  下发，也不会在从未添加主机的 Hub 上创建 broker 文件；添加第一台主机后通过
  `SSH_HOSTS_UPDATED_EVENT` 重新拉取。端点是 loopback 时只写入 Hub 自己，远端机器保持自己的
  设置，面板会说明跳过了几台。
- `t3-ssh` 从 `sanitizeMcpServersForSync` 和 `filterHubServerPatchForEnvironment` 中排除，
  因此共享 profile 永远不会携带一份没有 header 的副本，profile 同步也既看不到这次写入，也不会被它
  触发（不会额外推送、不会 409、不会覆盖 secret header）。

部署、token 和 Agent Skill 模板见 [ssh-broker.md](ssh-broker.md)。

**8. composer 中的 `@` SSH 主机提及**

页脚快捷菜单按编辑器当前光标插入 SSH 主机和已链接环境，搜索框取得焦点后仍保留原位置。
Windows Desktop 在本地主后端可用时显示 SSH 设置和快捷菜单。原生及仅 WSL 模式使用各自的主后端，
`T3CODE_DESKTOP_SSH=1` 只启用 SSH 路由，不打开完整的环境反向代理或浏览器 profile 同步。

`@` 菜单会像列出 thread 和已链接机器一样列出 Hub SSH broker 管理的主机，但只有显式 SSH 查询
才触发：`@ssh`、`@ssh:` 和 `@ssh:prod`。裸 `@` 与单个字母仍交给上游文件选择器，输入
`@src/` 或 `@s` 不会被劫持。启用 Hub SSH broker 后，选择主机或使用页脚快捷插入会生成
`ssh-host` 标签。点击标签可查看当前权限、跳板机，复制纯文本别名或打开主机设置。仅在打开时
请求最新列表，不探测 SSH 连接。未提供 `targetRef` 的旧 broker 继续插入 `@ssh:<hostId>`。

草稿和暂存保留原生链接，普通发送、侧聊和队列编辑从文本重建去重的扩展记录，删除链接即移除引用。
手输别名仅在已加载列表中精确匹配，代码和 Markdown 链接内保持原文。纯文本复制不保留目标绑定，
粘贴后按当前 Hub 解析。历史消息不回填。旧客户端与原生移动端沿用未知类型回退，标签是可读别名。
模型收到目标标识、选择时的权限及每条消息一份 MCP 工具指引。引用不授权操作，详见 [SSH broker](ssh-broker.md)。

`extensions/sshComposerMentions.tsx`（新增，285 行）承载该功能：`useSshComposerHosts`（模块级
一次 fetch，由 `SSH_HOSTS_UPDATED_EVENT` 失效；页面不是 Hub 时静默）、
`matchComposerSshHostItems`（显式 ssh 查询才列出；前缀匹配排在包含匹配之前；搜索 id、
label、host、username、tags，两个字母起也匹配 `ssh`；上限 8 行）、
`formatSshHostMentionReplacement` 和 `SshHostMenuIcon`。菜单行
从不携带凭证：label 为 `label (@ssh:<id>)`，description 为
`SSH · [Jump: <label> ·] <mode> · user@host[:port]`，不读取密码、密钥、passphrase 或 key path；
`sshComposerMentions.test.ts` 会断言这一点。

上游只保留菜单、插入、发送和两处展示调用，逐文件说明见 [侵入度审计](intrusion-audit.md)。在
`Settings → Labs → SSH hosts` 中，jump-host 选择器现在显示 `label (id · user@host)`，因此即使
label 很模糊也能识别主机。

**9. Fork 翻译，与上游 catalog 并排合并**

扩展 UI 的字符串由 `gt` 生成到 `apps/web/src/extensions/i18n/`
（`gt.fork.config.json` → `en.json`、`zh.json`），绝不写入上游的
`apps/web/src/i18n/translations/*.json`。只有一个上游文件读取它们：
`apps/web/src/i18n/initializeI18n.ts`（+7 −3）在已加载的 chunk 上合并
`loadForkTranslations(locale)`，因此 `zh` 同时拥有上游字符串和扩展字符串，`en` 则用 Fork
catalog 作为源文本。

在 `apps/web` 下重新生成并校验：

```bash
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check
```

新增或修改扩展文件中的 `gt` 模板后，先运行第一条命令，再手工翻译 `zh.json` 中的新键，并保留两份
catalog。`zh.json` 缺键、空值或丢失 placeholder 时 `forkTranslations.test.ts` 会失败；
`en.json` 过期时 `--check` 会失败。

Git 历史的开关、分支、搜索、错误与提交列表文案也走同一流程；当前 `en.json` 430 行、
`zh.json` 415 行，`zh.json` 已补齐新键与 placeholder；其中 `Added` 已通过
`context: "git file status"` 拆开（SSH 等场景保留「已添加」，文件状态用「新增」）。本轮下载/同步 toast 文案已进入
catalog；若源码再改文案，重新生成并补 `zh.json`。

**10. 会话自动清理上下文（Web / Desktop）**

`Settings → Labs → Thread auto-reset` 是全局总开关，默认关闭；关闭时输入框不渲染任何按钮，也不改变
原生行为。打开后可以设置新会话的默认策略：`daily`（默认本地时间 04:00）或 `idle`（默认 12 小时
无新消息），每个会话都能在输入框工具栏单独开关并覆盖默认值。

- `extensions/threadAutoReset.ts`（新增）保存规则解析与求值：`daily` 以本地时间边界判断，
  `idle` 以最后一条消息或已完成 run 的时间加超时；全局关闭、服务端不支持 `freshContext`、
  没有活动、正在运行和本周期已取消分别有独立状态。配置写入 `t3code:thread-auto-reset:v1`，
  同一标签页通过自定义事件通知订阅者。
- `extensions/ThreadAutoResetControl.tsx`（新增）在输入框页脚渲染三态图标：关闭时是低对比度的
  `TimerResetIcon`，没有圆点和附加文字；开启后图标改为主题色，右上角带圆点（已武装时更大并带
  背景描边，监测中更小），右侧紧跟 `04:00` 或 `12h` 的紧凑短标识。Popover 内可以切换模式、
  选择时间或超时、恢复本周期或关闭该会话。
- 到点后复用原生的 `armFreshSession` 与 `freshContext`：下一条消息由上游现有逻辑开启新上下文。
  用户点原生 `/clear` 提示条的「取消」时，扩展根据模块级、按会话保存的自武装记录识别本周期取消，
  写入 `dismissAutoResetPeriod`，切换会话再回来也不会误重新武装。
- `threadAutoReset.test.ts`（新增）覆盖时间窗、`daily`/`idle` 求值、取消周期、配置解析与
  持久化，以及跨会话的 owned-arm 记录和一次性清空。
- `HubComposerFooterExtensions.tsx`（新增）统一挂载自动清理按钮与 `SshHostQuickInsert`，上游
  输入框只保留一处页脚挂载点。自动清理配置键加入 `THEME_STORAGE_KEYS`，因此随 Hub profile
  在浏览器间自动同步。

**11. 一条指令安装与 `t3-proxy` 子命令**

`scripts/install-fork.sh`（发布为 `dist/install.sh`）是 npm 包的一键安装入口：

```bash
curl -fsSL https://unpkg.com/@ahzknarf/t3code/dist/install.sh | sh
```

它校验 Node `>= 22.16`、npm 和 bash，根据 npm 版本决定是否附加
`--allow-scripts=koffi,node-pty,onnxruntime-node`，全局安装 `@ahzknarf/t3code`，然后执行
`t3-proxy install`。额外参数会原样传给 `t3-proxy`（例如 `sh -s -- --port 3774`），并优先于
`T3CODE_HOST`、`T3CODE_PORT`、`T3CODE_NODE`、`T3CODE_BIN_DIR`、`T3CODE_HOME` 和
`T3CODE_NO_SERVICE=1` 推导出的值。

`scripts/t3-proxy.sh` 现在同时接受子命令和原有 flag：

```bash
t3-proxy status
t3-proxy plan
t3-proxy install
t3-proxy upgrade [version]
t3-proxy uninstall [--dry-run]
```

`--apply`、`--upgrade`、`--uninstall`、`--version`、`--dry-run`、`--official` 等旧写法
仍然 100% 兼容。`upgrade` 会先把自身复制到临时目录再执行，避免 npm 在运行中替换脚本导致读取到
半截文件；它根据 npm 主版本决定是否传 `--allow-scripts`，并从当前安装推断需要运行生命周期脚本的
依赖。接管时只为“非本工具生成”的 `t3` 创建备份，避免反复升级堆积 fork 自己的 shim。同一上游
基底内的替换（`0.1.18` → `0.1.18-proxy.N`）会自动追加 `--allow-downgrade`，跨版本降级仍要求
显式传入；同版本重跑时，只要 runtime 或 `service.env` 变化就会重启服务。

**12. 桌面网络与企业 VPN**

桌面端在「设置 → 实验功能 → 桌面网络」中合并编辑主后端端口和额外 IPv4 网段，复用原有桌面设置文件。
只有本机桌面桥接可用且用户有维护权限时才加载，不依赖 Hub。端口和网段均默认留空。开启网络访问和生成配对码
仍在「共享与访问」中操作。端口在保存和启动时检查，端口冲突、无效网段或过期表单不会覆盖已保存配置。
Windows 和两种 WSL 启动方式都从桌面启动参数读取网段。双后端的 WSL 端口仍单独分配。

WSL 后端使用目标发行版内同一运行时执行 `__desktop-port-probe`，无需另外安装网络工具。
宿主机和发行版分别检查可用性，副后端排除主端口。探测超时会在启动时交由实际绑定确认，设置保存时则保留原配置。
启动后端只在监听目标端口出现 `EADDRINUSE` 时返回专用退出码 75。WSL 管理器排除失败端口，连续三次绑定冲突后停止。
临时端口同步到连接地址、就绪探测和主后端的配对入口，不写回用户偏好。

`t3 serve --lan` 与 `t3 up --lan` 可重复传入 `--lan-extra-cidr`，传 `none` 清空。
服务端检查 TCP 连接两端，配对优先选择匹配网卡，直连发现保留云主机和虚拟网卡过滤。
全局私网判定及 Hub、SSH broker 的网络信任边界不变。使用前请阅读 [VPN 配对说明](README.md#通过公司-vpn-配对)。

**13. 统一构建版本与 npm 搜索适配器**

`scripts/fork-version.json` 保存官方基线和正式发布号。两个发布入口都使用 `scripts/lib/fork-version.ts`。
开发包追加 `.dev.N`，同一次联合构建共享编号。新基线未正式递增时，开发版使用下一正式号作为前缀，
不写版本文件。正式构建检查工作区、基线、远端标签和 npm 历史，
已发布的同版本只能从原提交补齐其他平台。操作步骤见 [开发规范](development-guide.md#文档与发版)。

官方文件索引调用仓库补丁提供的异步方法。旧 Fork npm 包只安装注册表原版，导致 `projects.searchEntries`
在启动文件监听时失败。新脚本通过 `bundleDependencies` 携带仓库中的适配器，把原生可选依赖交给目标平台，
并在打包时检查方法和 tarball 文件清单。未改动上游文件搜索和 `@ssh` 匹配逻辑。

**14. Windows Desktop / Hub 默认开启的原生懒加载「历史」右侧标签**

Git 历史是所属环境自己的只读接口，前端通过该环境的连接读取；Hub 只负责把请求转发到对应环境。
它在 Windows Fork 桌面和提供已链接环境的 Hub 页面默认开启；用户在
「设置 → 实验功能 → 仓库历史」显式关闭「Git 提交历史」后，会保留关闭状态。它不新增环境变量、Scope、契约或
数据库迁移。

从右上角展开右侧栏且当前为「差异」时，可点下方「更改／分支／自动」同一工具栏的「历史」图标；
也可用 `+` →「历史」，两处都打开或聚焦同一标签。顶层标签栏没有独立历史按钮。
没有活动项目或项目是草稿项目时，工具栏按钮隐藏、菜单项保留但禁用；Labs 关闭时两处入口都隐藏。

上游已拆分契约入口和右侧面板渲染。历史动作仍由 `ChatView` 传给菜单和 Diff 工具栏；
`SelectedSurface` 保留按需加载分支，不影响其他标签的保活与文件预览。

- `apps/server/src/peer/gitHistory/GitHistoryService.ts`（新增，631 行）把 `cwd` 绑定到
  `KnownWorkspaces` 已登记的工作区或 `ServerConfig` 启动目录；启动目录是文件系统根或用户主目录
  时必须在 `KnownWorkspaces` 中登记，不能把整机当成可读。复用 `GitVcsDriver` /
  `VcsDriverRegistry`，每页 50 条、新的在前；支持 `HEAD`、本地分支和 `origin/main` 这类
  远端跟踪分支，读取时不切换 checkout。搜索大小写不敏感地匹配 subject、author 与 SHA；
  offset 上限 10,000,000，页面输出上限 2 MiB / 15 s，搜索 20 s、最多 2 个并发，流式解析
  不保留整份输出；过长的 subject 与 author 会截断。限流按 environment session 独立计数
  （30 次容量、5 次/秒），空仓库返回空页。
- 首屏返回 `headSha`；客户端把同一 `headSha` 带到后续页，形成分页快照。分支在翻页期间移动或
  删除时返回 `snapshot_not_found`（HTTP 409），不会把不同快照的页拼在一起。
- `apps/server/src/peer/gitHistory/http.ts`（新增，147 行）注册 `POST /api/git-history`，
  要求 `filesystem:read`；请求体上限 16 KiB，整个读取 20 s 超时，响应带
  `cache-control: no-store`，并映射 400/401/403/409/413/429/504。旧服务端没有该路由时，
  前端按 404/405/501 显示“需要更新服务端”，而不是把错误当成空历史。
- `apps/server/src/server.ts` 只增加 import、`GitHistoryService.layer` 与
  `GitHistoryHttp.layer` 的挂载（+10 行）。Hub 没有新增转发路由：浏览器把
  `POST /proxy/env/<environmentId>/api/git-history` 连同该环境的 bearer 发给 Hub，
  `PeerReverseProxy` 原样转发 body 并剥离 Hub cookie；`PeerReverseProxy.test.ts` 新增了这条
  转发断言。
- `apps/web/src/extensions/gitHistory.ts`（新增，582 行）保存 Labs 开关
  `t3code:git-history:v1`：缺失、损坏或无法解析时默认开启，只有显式写入 `enabled: false`
  才关闭。它按所属环境的 base path 构造 URL，只接受 Bearer（DPoP 连接显示不支持），并设置
  20 s 超时、2 MiB 响应上限和响应校验。`useGitHistoryPager` 负责首屏、加载更多、刷新、
  竞态取消与跨页去重；分页把 `headSha` 作为快照，StrictMode 首次挂载只在清理检查后发一个
  首屏请求，`AbortSignal` 一路透传到 `fetch`，分支或搜索变化会中止旧请求并从 offset 0 重新
  加载。`windowsForkDesktopGitHistoryActive` 只要求 `win32` 且 `APP_VERSION` 包含 `-proxy.`，
  不要求本地环境启用；上游版本和普通网页返回 false。
- `apps/web/src/extensions/gitHistoryRepository.ts`（新增，119 行）+ `.test.ts`（62 行）按
  Diff panel 的同一套规则解析仓库：持久化选择、线程/草稿工作区、tracked folders 与
  `threadGitRepositories`，不再复制一份状态；`shouldWaitForGitHistoryRepository` 只在缺少
  所需答案时等待，已有数据的刷新不会卸载面板。
- `apps/web/src/extensions/gitHistoryPanelLazy.ts`（新增，8 行）用 React
  `lazy(() => import("./gitHistoryPanelHost"))` 把历史面板移出右侧面板主 chunk，标签第一次
  打开时才加载。
- `apps/web/src/extensions/gitHistoryPanelHost.tsx`（新增，77 行）是原生右侧「历史」标签的
  宿主：Labs 关闭时立即关闭已打开的标签；解析 prepared connection、
  `useFilesystemReadAccess` 与 `useGitHistoryRepository`，连接/权限/仓库未就绪时显示对应
  提示，就绪后挂载共享面板。
- `apps/web/src/extensions/gitHistorySurface.tsx`（新增，94 行）提供
  `GitHistoryToolbarButton` 与两处入口共用的 `useGitHistoryAction(threadRef, diffAvailable)`：
  配置开启、存在所属环境连接，并且
  当前是提供已链接环境的 Hub 页面，或 Windows Fork 桌面时才可用；无项目或草稿项目时
  `available: false`，菜单项保留但禁用，Labs 关闭时动作不返回；点击只打开或聚焦右侧原生
  `git-history` 标签。
- `apps/web/src/extensions/GitHistoryEntry.tsx`（新增，1189 行）渲染历史面板：分支选择、
  搜索、加载更多、提交展开与文件列表；折叠提交只读 metadata，展开后才通过原生
  `reviewEnvironment.diffPreview` 请求文件列表，不会切换当前 checkout。文件行左箭头可独立
  多行展开/折叠内联 diff（从预览返回后保持展开状态）。只有文件行缩进，内联 diff 使用接近满栏的宽度；
  点击文件名仍打开原生全幅预览。右侧
  状态列只显示一个图标（去掉可见状态文字与短字母，保留悬停 tooltip 与无障碍读屏标签），
  搜索框使用 `InputGroup` 图标避免窄面板重叠。预览与内联 diff 都跟随全局 `diffLayout`
  （stacked/unified 与 split）、`wordWrap`（wrap/scroll）与 `--font-size-code`；预览内的
  布局切换写回共享客户端设置，换行按钮只覆盖当前预览。刷新会把列表滚回顶部，返回预览前的
  滚动位置与焦点。
- `apps/web/src/components/ChatView.tsx`（+7）、`DiffPanel.tsx`（+12 −1）、
  `RightPanelTabs.tsx`（+24 −5）、`chat/RightPanelSurfaceContent.tsx`（+10）与
  `rightPanelStore.ts`（+4）只增加原生标签接线：`+` 菜单新增「历史」项（`gt` 文案
  `History`），使用历史图标且没有快捷键；`ChatView` 按差异可用性及项目类型计算一次历史动作，再同时传给
  菜单和 Diff 工具栏。工具栏不重复探测 Hub，也不依赖 Diff 读取时的权限/仓库加载状态；
  `LazyGitHistoryPanelHost` 渲染 singleton `git-history` 标签，在真正读取前仍检查文件权限及仓库。Hub 仍复用现有
  `/proxy/env/<environmentId>/*`，没有新增服务端转发路由。
- `apps/web/src/extensions/HubExtensionsSettingsSection.tsx` 在 Labs 的「仓库历史」下提供「Git 提交历史」
  开关；Windows Fork 桌面或提供已链接环境的 Hub 页面才显示。默认开启，显式关闭后保留，
  普通非 Hub 网页和上游版本没有入口。

**15. 大文件原生下载（Web / Chrome）**

下载按钮不再先把整个文件读进 Blob：`startNativeDownload` 把受信任的 URL 直接交给浏览器下载
管线，Chrome 可以流式写入磁盘。它只处理 local/same-origin/带 attachment disposition 的
cross-origin URL；不安全协议返回 false，Electron 的跨 origin 网络 URL 仍走 Blob 回退。

- `apps/web/src/extensions/downloads/nativeDownload.ts`（新增，90 行）负责：
  - local（`blob:`/`data:`）和 same-origin URL 用隐藏 `<a download>` 直接点击；
  - cross-origin HTTP(S) 用隐藏、`sandbox="allow-downloads"` 的 iframe 承载 anchor，避免
    错误页替换应用；
  - `javascript:`、`file:` 等协议返回 false；Electron 的跨 origin 网络 URL 返回 false，
    保留 Blob 回退；
  - `asDownloadResource` 只给 `media-file`、`draft-workspace-file` 和非 image/video/audio
    的 `attachment` 加 `disposition: "attachment"`；`canDownloadNatively` 只信任
    local/same-origin。
- 四个官方挂载点都只负责调用新模块并保留回退：
  - `useFileDownload.ts`（+3 −1）在 `downloadMedia` 前调用 `startNativeDownload`；
  - `AttachmentFilePreview.tsx`（+24 −15）在附件保存时使用 `asDownloadResource` +
    `startNativeDownload`，失败回退 `downloadMedia`；
  - `FilePreviewPanel.tsx`（+15 −10）复用 `WorkspaceFileSaveAction`，保留新文件弹窗的复制、保存与覆盖确认；
  - `MediaActions.tsx`（+16 −4）让图片/视频保存使用 `asDownloadResource` /
    `canDownloadNatively`。
- 旧基线的 Hub 测试（双层本地转发，16 MiB）：转发首块后人为暂停 10 秒；实测原生链接触发
  8 ms，代理写出首块 15 ms，发送完毕 10035 ms；没有测旧版首块。数据来自隔离 Hub 实测，不宣称已在用户实际机器重现。
- `apps/web/src/extensions/downloads/nativeDownload.browser.test.ts`（186 行）覆盖隐藏
  frame、same-origin anchor、blob、非法协议、Electron 回退与 attachment 判定；
  `downloads/attachmentDownload.browser.test.ts`（87 行）由上游附件测试迁出，覆盖远程附件
  保存不再 `fetch` 成 Blob。

**16. SSH MCP 同步计数与 localStorage 配额修复**

同步结果不再只看 `updateSettings` 的 `Success`：只有服务端设置真的包含目标 MCP server
（enabled、HTTP URL、已存 auth）才计入成功。localStorage 写入失败时，书签保留在内存中继续
合并，但另一个标签页已写入的新值优先。

- `hubProfileSync.ts`（1638 行）新增 `sshMcpProvisionApplied(settings, plan)`，校验
  `mcpServers[serverName]` 的 enabled、`transport.url` 与 `hasStoredHttpAuth`；
  `writeSshMcpSyncBookmark` 在配额失败时保留 pending 书签，`readSshMcpSyncState` /
  `readSshMcpBookmarkSnapshot` 合并 pending，且不同 tab 的持久化值胜出。
- `HubSshMcpSync.tsx`（243 行）在写书签前用 `sshMcpProvisionApplied` 校验实际应用结果；
  `HubExtensionsSettingsSection.tsx`（2439 行）在读取当前 endpoint 后再计算目标，捕获
  `updateSettings` 抛错并计入 `failed`，任一失败用 error toast，成功才计数。
- 隔离 Hub + 2 peer 模拟 localStorage 配额失败：修复前提示 3 台成功但实际 0/3；修复后 3/3。
  该数据来自隔离环境实测，不宣称已在用户实际机器重现。
- `hubProfileSync.test.ts`（1505 行）与 `HubExtensionsSettingsSection.browser.test.tsx`
  （144 行）覆盖 applied 判定、配额失败后的 pending 合并、另一 tab 优先、失败计数与 toast。

**17. 默认关闭遥测**

客户端和服务端使用上游分级设置，`DEFAULT_TELEMETRY_TIER` 改为 `off`。显式设置仍有效，
管理策略、环境变量和禁止跟踪标记仍按官方优先级生效。Hub 不同步遥测选择。移动端诊断默认关闭，
Web 不启动 Star 弹窗。

**18. Web 本地服务链接自动预览**

普通 Web 和 Hub Web 默认开启（本次明确指定的默认值）。在「设置 → 实验功能 → 浏览器增强」
关闭后立即恢复官方链接行为。开关按浏览器保存，不经 Hub profile 同步，不修改官方 `browserLinkTarget`。
这是 Web 客户端打开远端回环服务的适配，不改变 Electron 的端口转发、移动客户端或服务端鉴权。

会话、工具详情及终端中的普通 HTTP(S) 服务链接使用会话所属环境的内置浏览器。`localhost`、
`127.0.0.0/8`、`[::1]` 保留原主机，`0.0.0.0` 和 `[::]` 分别替换为 `127.0.0.1` 和 `[::1]`。
`0.0.0.1` 仅按原地址尝试，不视作通配地址。保留路径、查询与片段。修饰键、中键、普通外链及
官方专用链接操作不变。没有预览权限或预览失败时不自动打开访问者的本机地址。

**19. 长回复首屏渲染**

Web、桌面及只读时间线展示已完成的超长 Markdown 回复时，先保留完整代码文本和表格内容，
靠近视口再挂载高亮、工具栏和表格菜单。保留统一的 Markdown 语义树、滚动容器和行标识，
不分割消息或裁剪服务端历史。流式回复、图表和可切换预览的 Markdown 围栏沿用原渲染器。

## 新增的配置

| 变量                                              | 作用                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------ |
| `T3CODE_PEER_PROXY=1` / `true`                    | 提供 `/proxy/env/<id>/*`，并允许私有 HTTP peer 链接。                    |
| `T3CODE_ALLOW_PRIVATE_HTTP_PEER_LINKS=1` / `true` | 不启用代理也允许私有 HTTP peer 链接。                                    |
| `T3CODE_LAN_EXTRA_CIDRS`                          | CLI LAN 模式的附加 IPv4 网段，以英文逗号分隔。桌面端只读自己的网段设置。 |
| `T3CODE_PORT`                                     | 原有端口环境变量，优先于桌面保存值，其次自动从 3773 开始查找。           |

`t3-proxy install` 接管启动服务时会把 `T3CODE_PEER_PROXY=1` 写入 `service.env`，因此服务安装
无需编辑 unit 就能获得代理。

Git 历史不读取环境变量；Labs 开关只写浏览器 `localStorage` 的
`t3code:git-history:v1`，默认开启，显式关闭后保留，并与 Hub profile 的其他客户端设置分开保存。
分页快照由首屏 `headSha` 携带，服务端按 `filesystem:read` 校验；两者都不写入环境变量。

大文件原生下载与 SSH 同步也不新增环境变量；下载策略由 URL/资源类型决定，同步书签只写浏览器
`localStorage`。

## 新增的测试

- `longMarkdown.test.ts` 保护短时间线的首屏预算；`ProgressiveMarkdown.browser.test.tsx`
  检查离屏搜索、引用定位、代码和表格工具按需挂载以及增强前后的高度。

- `packages/client-runtime/src/localServiceLink.test.ts` 检查地址范围、通配地址、端口、凭证及外链；
  `HubExtensionsSettingsSection.browser.test.tsx` 检查 Web 开关及修饰键。

桌面网络、历史、下载与 SSH 同步新增测试，其他场景沿用上游测试文件。

- `scripts/lib/fork-version.test.ts` 和 `scripts/release-fork.test.ts` 覆盖正式号、开发号、补发、同源校验和搜索适配器打包。
- `packages/shared/src/lanCidrs.test.ts` 覆盖格式、保留地址和网段边界。
- `packages/shared/src/desktopNetwork.test.ts` 覆盖预检、并发冲突、策略和环境变量优先级。
- `apps/web/src/extensions/DesktopNetworkSettings.browser.test.tsx` 覆盖一次提交、确认取消、占用重试和恢复默认。

- `apps/server/src/peer/PeerReverseProxy.test.ts`（687 行）：路径解析、请求头剥离、origin 缓存、
  路径与 SSRF 防护、descriptor 大小限制、流式 body、upgrade、代理关闭时的行为，以及握手超时不
  掐断已建立的流、签名资产、3xx 重写、外层代理头与 link-local 拒绝，以及
  `POST /proxy/env/<id>/api/git-history` 的 body 与环境 bearer 转发。
- `apps/server/src/peer/gitHistory/GitHistoryService.test.ts`（757 行）：分页、`headSha`
  快照、跨 subject/author/SHA 搜索、本地与远端分支读取、空仓库、文件系统根/主目录拒绝、
  越界路径/非法分支/非仓库，以及按 session 限流。
- `apps/server/src/peer/gitHistory/http.test.ts`（183 行）：`filesystem:read` 鉴权、
  401/403/409、200 响应契约、`no-store` 与参数校验。
- `apps/server/src/peer/HubExtensions.test.ts`（1324 行）：profile revision 与冲突、Scope 鉴权、
  SSH relay、broker URL 校验、admin token 处理、原子写入、`ssh/detect` 的无 token 预检，
  以及无主机时的 `no-hosts` 与 broker 释放。
- `packages/shared/src/proxyBasePath.test.ts`（210 行）：前缀识别与拼接，以及 PDF/EPUB 预览
  在代理与普通 origin 下的行为。
- `packages/client-runtime/src/rpc/originCredentials.test.ts`（27 行）：
  `environmentRequestCredentials` 在页面自身 origin 保留 `include`，跨 origin 发送 `omit`。
- `packages/client-runtime/src/rpc/proxyCompatibility.test.ts`（223 行）：代理前缀下的语音
  ASR/TTS URL、OpenRouter 回调、descriptor 的 `RequestInit` 与 `environmentMcpUrl`，
  以及普通 origin 不受影响。
- `apps/web/src/extensions/LinkedEnvironmentAutoConnector.test.ts`（203 行）：候选选择、Scope 变化
  后的重试与 `pruneAttemptedIds` 恢复逻辑，以及手动关闭、重连与离线机器不会被重新配对。
- `apps/web/src/extensions/HubExtensionsSettingsSection.browser.test.tsx`（144 行）覆盖重复通知、
  中文计数、按钮位置、配额失败和失败计数。
- `apps/web/src/extensions/hubProfileSync.test.ts`（1505 行）：共享/本地设置的精确划分、编解码
  往返（Duration 转毫秒、null map 丢弃、单个不可读字段跳过）、设备本地偏好隔离、stdio 与
  loopback MCP server 不外发、主题重放、客户端设置差异、乐观锁冲突合并与 revision 记账；
  配额失败时 pending 书签合并，另一 tab 的持久化值优先。
- `apps/web/src/extensions/sshComposerMentions.test.ts`（298 行）：`@`/`@ssh:`/`@ssh`
  查询形式与裸 `@` 留给文件选择器、前缀优先排序、8 行上限、`@ssh:<id> ` 替换，以及
  菜单行中不存在密码、密钥或 passphrase 字段。
- `apps/web/src/extensions/sshHostContext.test.ts`（56 行）与
  `SshHostContextChip.browser.test.tsx`（148 行）：过滤手输别名、构建原生链接和模型上下文，
  验证协议降级、光标插入和目标。
- `apps/web/src/extensions/gitHistory.test.ts`（302 行）：Labs 开关默认开启且显式 `false`
  被保留、保留所属环境的代理 base path、POST 契约、`headSha` 快照分页、
  旧服务端/鉴权失败/DPoP 降级、响应校验与分页去重，以及取消信号是否传到 `fetch`；Windows 例外只对
  `win32 + APP_VERSION 含 -proxy.` 生效，不要求本地环境启用。
- `apps/web/src/extensions/GitHistoryEntry.browser.test.tsx`（892 行）：分页只在按需时加载、
  并发 Load more 去重、切换分支或搜索后重置、StrictMode 首次挂载只发一个首屏请求、旧请求的
  AbortSignal 被中止、快照分页、文件左箭头多行内联展开/折叠与预览返回后保持展开、文件名/
  统计/状态图标列对齐与字体缩放、窄面板搜索图标不重叠，以及展开文件进入原生 diff 预览并在返回时恢复滚动位置。
- `apps/web/src/extensions/GitHistoryEntry.diffLayout.browser.test.tsx`（188 行）：预览与内联
  diff 跟随共享 `diffLayout` 的 stacked/split 与 `wordWrap` 的 wrap/scroll、raw patch 与内联
  diff 使用全局 `--font-size-code`，并验证面板内布局切换和换行按钮。
- `apps/web/src/extensions/gitHistoryMenu.browser.test.tsx`（139 行）：验证 Files 标签激活时仍可从
  `+` 菜单用鼠标或键盘打开历史、顶层没有独立按钮、无项目或草稿项目时菜单项禁用、Labs 关闭时菜单项隐藏。
- `apps/web/src/extensions/gitHistoryRepository.test.ts`（62 行）：仓库解析与
  `shouldWaitForGitHistoryRepository` 的等待/不卸载边界。
- `apps/web/src/extensions/downloads/nativeDownload.browser.test.ts`（186 行）：隐藏 frame、
  same-origin anchor、blob、非法协议、Electron 回退与 attachment 判定。
- `apps/web/src/extensions/downloads/attachmentDownload.browser.test.ts`（87 行）：远程附件
  保存由上游测试迁出，验证直接点击原生下载而不 `fetch` 成 Blob。
- `apps/web/src/extensions/i18n/forkTranslations.test.ts`（46 行）：两份 catalog 共享同一键集、
  `zh` 条目非空且保留 placeholder、loader 只对 `zh` 返回内容。
- `apps/web/src/extensions/threadAutoReset.test.ts`（486 行）：`daily` 与 `idle` 的求值、
  本周期取消、配置解析与持久化、跨会话 owned-arm 记录，以及一次性清空全部已武装会话。
- `scripts/ssh-broker/broker.test.ts`（1409 行）：静态加密、密钥脱敏、跳板链规划、`/bin/sh`
  引号处理、权限模式、严格只读与路径穿越防护、输出脱敏、进程组清理，以及带两种 token 的 HTTP 接口。
- `scripts/t3-proxy.test.ts`（719 行）：在临时 `HOME` 中验证接管、`t3` bin 入口、包装脚本的
  环境默认值、配置变化后的重启、卸载，以及 `scripts/install-fork.sh` 的沙盒安装流程。

上游的 `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts` 仍被 Fork 扩展，但它是上游
测试文件，不计入这 32 个 Fork 测试文件。

## Fork 专属工具（非上游行为）

`scripts/t3-proxy.sh`（发布为 `t3-proxy`）、`scripts/t3-cli.sh`（发布为 `t3` bin 入口）、
`scripts/install-fork.sh`（发布为 `dist/install.sh`）、`scripts/ssh-broker/`（打包为
`dist/t3-ssh-broker.mjs` 并发布为 `t3-ssh-broker` bin）、`scripts/publish-npm-fork.ts` 和
`docs/fork/`。这些文件从不在服务端进程内运行；它们只负责播种固定版本的 runtime、写入 service
unit、按调用选择 runtime、通过 SSH 提供 MCP，以及发布包。

接管无需编辑 service unit 就能长期生效：

- `runtime/versions/<version>/t3` 是 npm 安装的 `dist/bin.mjs` 的包装脚本。它默认
  `T3CODE_PEER_PROXY=1`，因此所有经过它的命令都带代理，显式 `T3CODE_PEER_PROXY=0` 仍然优先。
  使用非默认 `--base-dir` 时，它也会以同样方式默认 `T3CODE_HOME`。
- `${XDG_CONFIG_HOME:-$HOME/.config}/t3-proxy/active-runtime` 记录该包装脚本。npm 的 `t3`
  入口（`dist/t3-cli.sh`）读取记录、通过符号链接解析并 exec 它——除非记录指向入口自身，此时直接
  运行打包的 `bin.mjs`，避免递归。因此 PATH 解析到 npm 全局 `t3` 和 `~/.local/bin/t3` 时
  会落到同一个 runtime。
- `t3-proxy install` 会比较包装脚本和 `service.env` 与即将写入的内容，只有发生变化时才执行
  `service restart`，因此同版本重跑仍能应用新的 `--port`、`--host` 或 runtime。
