# Fork 侵入度审计

这个 Fork 对上游代码的侵入有多深、每处改动换来什么，以及如何把它带过新版本。基底：上游
`v0.1.17`。分支：`fork/v0.1.17`。

下面每个数字都来自实测，不是估算；统计排除 `.ai/` 等本地草稿：

- `git diff --numstat v0.1.17` 统计已跟踪的上游文件改动。
- `git diff --name-only --diff-filter=A v0.1.17` 配合
  `git ls-files --others --exclude-standard | rg -v '^\.ai/'` 统计 Fork 新增文件。
- `wc -l` —— 每个 Fork 文件的行数，用于第 3 节的文件清单。

以上数据取自当前工作树，包含第 4 节描述的 Fork 提交与尚未提交的改动，包括 Hub/SSH 面板重构、SSH broker 模块拆分、
会话自动清理、Windows Desktop / Hub 的原生懒加载「历史」标签、Fork catalog、经代理的语音、预览与凭证兼容修复，以及默认关闭的 Analytics / Relay
Tracing / 移动端诊断上报、Star 弹窗触发点移除与 ONNX runtime 安装跳过。本次按已收尾源码复核，行数是当前工作树快照；
改动 Fork 表面后，用第 5 节的命令重新核对。

本次三方模拟同时使用 `196c184f2` 与 `a7224e4`（后者多 22 个提交），两者结果相同；复核时远端
`main` 已继续前进，下一次合并前需重新跑。未写跟踪分支，也未实际合入。

## 1. 总览

| 层级          | 文件数 | 新增行 | 删除行 |
| ------------- | ------ | ------ | ------ |
| 上游文件修改  | 95     | 1,254  | 216    |
| Fork 新增文件 | 83     | 32,455 | 0      |

整个 Fork 可以压缩成四个数字：

- **0 个数据库迁移。** 迁移头仍然是上游的，因此数据目录可以在这个构建和官方构建之间直接打开，无需
  转换。
- **0 个 lockfile 改动。** `pnpm-lock.yaml` 与 `v0.1.17` 没有任何差异；SSH broker 和接管脚本
  只使用 Node 内置模块和仓库已有的依赖。
- **0 次重写。** LAN 的网段校验与界面分别放在共享模块和前端扩展内。
- **0 份上游业务逻辑复制。** Fork 新增的功能逻辑仍位于新文件：
  `apps/web/src/extensions/`、`apps/server/src/peer/`、
  `packages/shared/src/proxyBasePath.ts`、
  `packages/client-runtime/src/rpc/originCredentials.ts` 或 `scripts/`。上游文件只增加调用这些
  文件的几行代码；只有遥测默认关闭、Star 弹窗摘除和移动端诊断默认值在上游文件做了行级覆盖。

无法避免的上游编辑在第 2 节说明原因；完全外置的内容在第 3 节列出。

## 2. 上游文件逐文件说明

### 自定义 LAN 网段与监听端口

以下增量仅计算网段和端口功能。服务端和桌面端必须在各自的启动入口传递配置，不能扩大全局私网判定。

| 文件（相对各应用的 `src`）                                                        | Δ                  | 合并时保留的行为与原因                               | 风险 |
| --------------------------------------------------------------------------------- | ------------------ | ---------------------------------------------------- | ---- |
| Server `cli/serverFlags.ts`、`cli/config.ts`、`config.ts`                         | +8、+32 −8、+1     | CLI 和桌面启动参数在这里汇合，保留校验和监听开关     | 高   |
| Server `cli/config.test.ts`                                                       | +34                | 防止清空桌面网段后再次继承 CLI 环境变量              | 低   |
| Server `cli/up.ts`                                                                | +26 −6             | 后台服务的持久化、重启判断和回滚必须同步             | 高   |
| Server `server.ts`、`startupAccess.ts`、`startupAccess.test.ts`                   | +1 −1、+25 −8、+30 | 在 TCP 入口检查连接两端并验证网段边界                | 高   |
| Server `serverRuntimeState.ts`、`cli/pair.ts`                                     | +3 −1、+1          | 独立配对进程从运行状态读取网段                       | 中   |
| Server `environment/DirectEndpoints.ts` 及测试                                    | +14 −4、+13        | 直连发布独立枚举网卡，保留云主机过滤                 | 高   |
| Server `bin.ts`、`cli/serverCommand.ts`                                           | +25 −1、+23 −1     | 内置运行时直接探测绑定，实际冲突返回专用退出码       | 高   |
| Desktop `backend/DesktopServerExposure.ts` 及测试                                 | +35 −5、+34        | 二维码采用实际端口并保留冲突来源                     | 中   |
| Desktop `settings/DesktopAppSettings.ts` 及测试                                   | +37 −1、+34        | 复用原子写入和串行更新，保留旧设置文件兼容性         | 高   |
| Desktop `app/DesktopApp.ts` 及测试                                                | +20 −18、+18       | 主窗口等 WSL 就绪后读取最终端口                      | 高   |
| Desktop `app/DesktopStartupRecovery.ts`、`wsl/DesktopWslBackend.ts`               | +2 −2、+4 −4       | 连续冲突后主副后端都显示停止原因                     | 中   |
| Desktop `wsl/DesktopWslEnvironment.ts`                                            | +22                | 在指定发行版内使用现有超时与子进程清理               | 中   |
| Desktop `backend/DesktopBackendManager.ts` 及测试                                 | +44 −2、+94 −1     | 只在当前实例内记录端口冲突，复用重启生命周期         | 高   |
| Desktop `backend/DesktopBackendPool.ts`、`backend/DesktopLocalEnvironmentAuth.ts` | +7 −3、+5 −1       | 刷新旧地址，认证使用就绪实例地址                     | 高   |
| Desktop `ipc/DesktopIpcHandlers.ts`、`ipc/channels.ts`                            | +2、+1             | 注册端口设置通道                                     | 低   |
| Desktop `updates/updatesTestHarness.ts`、`window/DesktopWindow.test.ts`           | +1、+1             | 为设置服务的测试替身补齐端口方法                     | 低   |
| Desktop `backend/DesktopBackendConfiguration.ts` 及测试                           | +33 −12、+64 −16   | 启动器独占双端环境注入，保留 SSH、发行版及各自的端口 | 高   |
| Desktop `preload.ts`、`ipc/methods/serverExposure.ts`                             | +2、+42 −2         | 主进程读取策略、探测、保存并重启                     | 高   |
| Contracts `ipc.ts`、`desktopBootstrap.ts`                                         | +31、+2            | 约束网络设置、回退来源和端口冲突退出码               | 中   |
| Shared `package.json`                                                             | +2                 | 导出 `./lanCidrs` 和 `./desktopNetwork`              | 低   |

### 其他改动

| 文件                      | Δ   | 原因与合并约束                                          | 风险 |
| ------------------------- | --- | ------------------------------------------------------- | ---- |
| `apps/web/gt.config.json` | +1  | 只有官方扫描配置能排除 Fork 扩展目录，防止双重收录      | 低   |
| `knip.jsonc`              | +1  | 独立 broker 由 esbuild 按文件路径打包，需要登记真实入口 | 低   |

`Δ` 是该文件在 `git diff --numstat v0.1.17` 中的结果。风险指下一次上游 rebase 时发生冲突，或
出现静默行为回归的可能性。

| 文件                                                                      | Δ      | 改动内容                                                                                                                                                                                                                              | 为什么不能外置                                                                                                                                                                              | 风险 | 需要保留                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/client-runtime/src/state/environmentHttpAuth.ts`                | +38 −6 | `withEnvironmentRequestInit` 把按请求 URL 计算的 `environmentRequestCredentials` 合并进调用方的 `RequestInit`（保留 `cache: "no-store"` 等选项），不再强制 `include`。                                                                | 这是带认证重试路径的同一个咽喉点；凭证必须按每个请求的 URL 判定。                                                                                                                           | 中   | `provideRequestInit` 的合并与 `environmentRequestCredentials` 调用。丢失它会恢复跨 origin 的 `include`，而 `Access-Control-Allow-Origin: *` 下浏览器会拒绝该响应。                                                                               |
| `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts`            | +30 −0 | 新增跨域 cookie 场景：页面 origin 固定为 `CURRENT_ORIGIN`，对 `DIRECT_ORIGIN` 的 `session` 请求必须带 `credentials: "omit"`。                                                                                                         | 该场景通过真实 runtime 验证 `withEnvironmentRequestInit`，而旧的 mock 套件已被上游移除，harness 就是上游的 story 文件。                                                                     | 低   | 新增的 story；上游自己的 story 保持不动。上游重构认证 story 时，把该场景迁移到新结构，而不是丢掉。                                                                                                                                               |
| `apps/web/src/components/chat/ChatComposer.tsx`                           | +45 −0 | 导入并挂载 `HubComposerFooterExtensions`（透传 `linkedEnvironments`、`addedEnvironmentIds` 与原生 `environmentContextRecord` 插入回调），在 `environment` 分支旁增加 `item.type === "ssh-host"` 分支。                                | `onSelectComposerItem` 是组件内按 item union 分支的闭包；从底部快捷引用已链接环境需要复用组件内的 `insertMachineAtCursor`、`composerDraftTarget` 与 `addComposerDraftEnvironmentContexts`。 | 中   | 挂载点、原生环境引用回调，以及调用 `formatSshHostMentionReplacement` 后复用 `extendReplacementRangeForTrailingSpace` + `applyPromptReplacement` + `setComposerHighlightedItemId(null)` 顺序的分支。                                              |
| `packages/client-runtime/src/environment/descriptor.ts`                   | +20 −2 | descriptor 获取按目标 URL 计算凭证，并在 `hedgeIdempotentRequest` 之前把 `credentials` 合并进 `FetchHttpClient.RequestInit`；runtime 级默认跟随主环境 origin，跨域机器必须声明自己的规则。                                            | descriptor 由独立函数获取，不在 RPC wrapper 内。                                                                                                                                            | 低   | `environmentRequestCredentials` 调用和 `FetchHttpClient.RequestInit` 服务，放在 hedge 之前，使 hedged retry 携带相同凭证。缺失时报 `Transport error (GET http://<peer>/.well-known/t3/environment)`。                                            |
| `packages/shared/src/preview.ts`                                          | +11 −3 | `previewPdfAssetUrl` 先剥离代理前缀做 `/api/assets/` 与 `.pdf` 校验，再用 `joinBasePathname` 在当前连接 base 下重建 PDF 与画中画资产 URL。                                                                                            | PDF 资产 URL 只在这里重写，调用方拿不到连接信息。                                                                                                                                           | 低   | `extractProxyBasePath` 与 `joinBasePathname` 调用；丢失会让代理页面把资产请求发到 Hub 根路径。                                                                                                                                                   |
| `packages/shared/src/filePreview.ts`                                      | +11 −3 | EPUB 预览用 `stripProxyPrefix` 识别代理前缀下的 `/api/assets/`，viewer 仍从提供页面的 origin 加载。                                                                                                                                   | `epubPreviewUrl` 与 `epubPreviewRequest` 是唯一识别 EPUB 资产的位置。                                                                                                                       | 低   | `stripProxyPrefix` 的两处调用；否则代理下的 EPUB 直接返回 `null`。                                                                                                                                                                               |
| `apps/server/src/server.ts`                                               | +20 −2 | 通过 `createHttpServer()` 构建 `node:http` server，使 `attachPeerReverseProxy` 能看到每个请求，并在路由层注册 `registerPeerReverseProxyRuntime`；同时把 `GitHistoryService.layer` 合入 VCS 层、把 `GitHistoryHttp.layer` 合入路由层。 | 代理在 Effect handler 之前响应原始 Node 请求；上游在 `NodeHttp.createServer()` 与 `NodeHttpServer.layer` 之间、以及路由合并处都没有接缝。Git 历史路由也必须和现有 VCS 服务共用同一层装配。  | 中   | `createHttpServer` 包装、`peerReverseProxy` bridge、`registerPeerReverseProxyRuntime` 入口，以及 `./peer/gitHistory/*` 的 import 与两个 layer 挂载。上游重构 server 构建方式时，在相同位置重新挂载，并确认 `/proxy/env/*` 仍在 Effect 之前响应。 |
| `apps/web/src/components/ChatView.tsx`                                    | +6 −0  | 调用 `useGitHistoryMenuAction(activeThreadRef, activeProject !== null && !activeProjectIsScratch)`，把 `gitHistoryAction` 传给 `RightPanelTabs`；无项目或草稿项目时动作返回 `available: false`，菜单项保留但禁用。                    | `+` 菜单动作需要活动线程的 `threadRef` 与项目状态；上游没有菜单动作扩展点。                                                                                                                 | 低   | `useGitHistoryMenuAction` import、`const gitHistoryAction = ...`（含项目门控）与 `gitHistoryAction={...}` prop。                                                                                                                                 |
| `apps/web/src/components/DiffPanel.tsx`                                   | +7 −0  | 在 Diff panel 工具栏挂载 `GitHistoryEntry`，传入 `threadRef`、活动环境的 `environmentId`、`gitCwd` 与 `visible && canReadFiles && isGitRepo`。                                                                                        | 按钮位于原生工具栏的内联 JSX 中，需要组件内计算的活动会话与 Git 状态；按钮只负责打开右侧原生标签。                                                                                          | 中   | 这段 7 行挂载。丢失后 Labs 开关和 `+` 菜单仍然存在，但 Diff toolbar 没有「历史」入口。                                                                                                                                                           |
| `apps/web/src/components/RightPanelTabs.tsx`                              | +28 −5 | 给 `RightPanelTabs` 增加带 `available` 的 `gitHistoryAction`，在 `+` 菜单渲染「历史」项（History 图标、无快捷键）；无项目/草稿项目时沿用 Diff 的 disabled reason，Labs 关闭时不渲染该项，并为 `git-history` 提供标题。                | surface 列表、菜单项和标题 switch 都在这里内联；没有外部 surface 注册表。                                                                                                                   | 中   | `gitHistoryAction` 的 `available`、`SurfaceMenuItem` 的可选 shortcut、`git-history` 的标题/图标与菜单项。                                                                                                                                        |
| `apps/web/src/components/chat/RightPanelSurfaceContent.tsx`               | +7 −0  | 新增 `case "git-history"`，在 `Suspense` 中挂载 `LazyGitHistoryPanelHost`；面板按需加载，connection/cwd/仓库解析在扩展内完成。                                                                                                        | 右侧面板的 surface switch 在这里内联，扩展无法注册渲染器。                                                                                                                                  | 中   | `LazyGitHistoryPanelHost` import 与 `case "git-history"` 的 `Suspense` 渲染。                                                                                                                                                                    |
| `apps/web/src/rightPanelStore.ts`                                         | +4 −0  | 把 `git-history` 加入右侧面板 kind、singleton surface 与持久化解析。                                                                                                                                                                  | kind 白名单和 singleton surface 是 store 内部契约，外部无法追加。                                                                                                                           | 中   | `RIGHT_PANEL_KINDS`、`RightPanelSurface` 成员与 `singletonSurface` 分支。                                                                                                                                                                        |
| `packages/client-runtime/src/state/assetUrlMinter.ts`                     | +9 −0  | 资源 URL 在 base path 下拼接。                                                                                                                                                                                                        | 资源 URL 只在这里构建；上游把 `resolveAssetUrl` 移出了 `state/assets.ts`，后者现在只做 re-export。                                                                                          | 低   | `joinBasePathname` 调用。                                                                                                                                                                                                                        |
| `apps/web/src/components/chat/useComposerMenuItems.ts`                    | +8 −0  | 调用 `useSshComposerHosts(isPathTrigger)`，并在 environment 匹配之后 spread `matchComposerSshHostItems(...)`。                                                                                                                        | `@` 列表在一个函数内联构建，没有列表扩展点。                                                                                                                                                | 低   | hook 调用和 spread，仍与 environment 条目一样以 `questionAttachmentTarget === null` 为条件。                                                                                                                                                     |
| `apps/web/src/components/chat/ComposerCommandMenu.tsx`                    | +7 −1  | 给 `ComposerCommandItem` 增加 `SshHostComposerCommandItem` 成员，并为它渲染 `SshHostMenuIcon`。                                                                                                                                       | 行渲染器按 `item.type` 分支，union 定义在这个文件里。                                                                                                                                       | 低   | union 成员和一行图标分支。图标本身位于扩展模块。                                                                                                                                                                                                 |
| `apps/web/src/i18n/initializeI18n.ts`                                     | +7 −3  | `loadTranslations` 先取 `loadForkTranslations(locale)`：`zh` 在 upstream chunk 上合并 Fork catalog，`en` 用 Fork catalog 作为源文本。                                                                                                 | loader 在 `initializeGT` 内注册，没有可从其他模块扩展的 locale hook。                                                                                                                       | 低   | `loadForkTranslations` 调用和合并。上游重构 `loadTranslations` 时，保留 Fork catalog 在 upstream chunk 上的展开，使 `zh` 同时拥有两部分。                                                                                                        |
| `apps/web/src/components/settings/providerSignInRouting.ts`               | +6 −4  | `isLocalConnection` 排除代理路径：本地 Hub 不再把代理对端误判为本机，Provider OAuth 回调因此走正确的粘贴或远端路径。                                                                                                                  | `isLocalConnection` 是该判断的唯一实现。                                                                                                                                                    | 低   | `extractProxyBasePath(url.pathname) === null` 条件。丢失它会让 Hub 把 OAuth 回调指到自己的 loopback。                                                                                                                                            |
| `packages/client-runtime/src/voice-input/environment.ts`                  | +6 −3  | ASR 流式 WebSocket `/ws/voice` 与 TTS 朗读音频 `/api/voice/synthesis/audio` 改用 `environmentEndpointUrl` 拼接，保留代理前缀；OpenRouter 回调在代理路径下返回 `null`，退回粘贴授权码。                                                | 两个 URL 在这里用 `new URL(path, endpoint)` 构建，会直接丢掉前缀；回调可达性也只在这里判断。                                                                                                | 低   | 两处 `environmentEndpointUrl` 调用，以及回调的 `extractProxyBasePath(callback.pathname) === null` 条件。                                                                                                                                         |
| `apps/web/src/browser/browserTargetResolver.ts`                           | +5 −1  | 代理 URL 视为非直连，内网 Hub 不再把对端的 `localhost:<port>` 预览改写为 Hub IP。                                                                                                                                                     | 端口预览目标只在这里解析，调用方拿不到代理标志。                                                                                                                                            | 低   | `extractProxyBasePath(environmentUrl.pathname) !== null` 分支。                                                                                                                                                                                  |
| `packages/shared/package.json`                                            | +4 −0  | 声明 `./proxyBasePath` 导出。                                                                                                                                                                                                         | 子路径 import 需要显式 export 项。                                                                                                                                                          | 低   | 导出项及其 `types`/`default` 对。                                                                                                                                                                                                                |
| `packages/shared/src/remote.ts`                                           | +4 −3  | `normalizeRemoteBaseUrl` 保留 base path，而不是折叠为 `/`。                                                                                                                                                                           | 这个 normalizer 是唯一重写 remote URL 的地方；wrapper 最终仍要由它调用。                                                                                                                    | 低   | `normalizeBasePathname` 调用。丢失它会让经代理的配对丢掉 `/proxy/env/<id>`。                                                                                                                                                                     |
| `apps/server/src/peer/PeerLinks.ts`                                       | +3 −1  | 在 `peerOrigin` 的纯 HTTP 白名单中增加 `allowsPrivateHttpPeerLink(hostname)`。                                                                                                                                                        | 守卫是私有闭包，没有策略 hook；判断需要代理标志，而该标志只存在于 Fork 模块。                                                                                                               | 低   | 新增的单个条件项。`peerOrigin` 其余部分保持上游。                                                                                                                                                                                                |
| `packages/client-runtime/src/environment/endpoint.ts`                     | +3 −1  | 环境 endpoint URL 在 base path 下拼接。                                                                                                                                                                                               | 同样是单调用点。                                                                                                                                                                            | 低   | `joinBasePathname` 调用。                                                                                                                                                                                                                        |
| `packages/shared/src/advertisedEndpoint.ts`                               | +3 −1  | Advertised endpoint 在 base path 下拼接。                                                                                                                                                                                             | 同上。                                                                                                                                                                                      | 低   | `joinBasePathname` 调用。                                                                                                                                                                                                                        |
| `apps/web/src/components/settings/LabsSettingsPanel.tsx`                  | +2 −0  | 在 Labs 页面末尾挂载 `HubExtensionsSettingsSection`，使 Hub profile 同步和 SSH broker 设置位于 `Settings → Labs`。                                                                                                                    | 页面的 section 列表是内联的。                                                                                                                                                               | 低   | 挂载点。非 Hub 页面不渲染任何内容，因此独立安装的 Labs 页面保持不变。                                                                                                                                                                            |
| `apps/web/src/routes/__root.tsx`                                          | +2 −0  | 一行 import 和一处挂载：`{primaryEnvironmentAuthenticated ? <HubRootExtensions /> : null}`。                                                                                                                                          | 根路由是上游的路由树根，没有为路由级宿主组件提供插件槽。                                                                                                                                    | 低   | 两行都保留。门控与之前一致，未认证页面不渲染任何内容。                                                                                                                                                                                           |
| `packages/client-runtime/src/connection/presentation.ts`                  | +2 −0  | `mcpUrlFromBase` 对代理路径返回 `null`，避免把 Hub 自己的 `/mcp` 复制给代理机器。                                                                                                                                                     | MCP URL 只在这里推导。                                                                                                                                                                      | 低   | `extractProxyBasePath` 早退。远端机器会拿到一个指回 Hub 的地址。                                                                                                                                                                                 |
| `packages/client-runtime/src/authorization/remote.ts`                     | +2 −3  | RPC socket 保留前缀并追加 `/ws`。                                                                                                                                                                                                     | socket URL 只在这里构建。                                                                                                                                                                   | 低   | `joinWsPathname` 调用。                                                                                                                                                                                                                          |
| `packages/client-runtime/src/rpc/http.ts`                                 | +2 −1  | `remoteApiBaseUrl` 保留 base path —— 使用 `url.pathname = normalizeBasePathname(url.pathname)` 而不是 `/`。                                                                                                                           | RPC base URL 在这里计算；wrapper 最终仍要由它调用。                                                                                                                                         | 低   | `normalizeBasePathname` 调用。丢失它会把每次 RPC 重置到 `/`，代理页面会丢掉 `/proxy/env/<id>`。                                                                                                                                                  |
| `packages/client-runtime/src/device/screenshot.ts`                        | +1 −1  | 无凭证分支 `"omit"` → `"same-origin"`，代理设备截图保留 Hub Cookie，不再 401。                                                                                                                                                        | 截图请求的 `fetch` 在这里发起，凭证模式是单点决定。                                                                                                                                         | 低   | `"same-origin"`。改回 `"omit"` 会让代理页面的设备截图失败。                                                                                                                                                                                      |
| `packages/client-runtime/src/preview/serverBrowserStream.ts`              | +1 −1  | 浏览器文件上传的无凭证分支同样改为 `"same-origin"`，代理下的预览上传不再 401。                                                                                                                                                        | 上传 `fetch` 只在这里发起。                                                                                                                                                                 | 低   | `"same-origin"`。丢失它会让文件选择器上传被 Hub 拒绝。                                                                                                                                                                                           |
| `docs/README.md`                                                          | +1 −0  | 在文档索引中增加 Fork 文档导航。                                                                                                                                                                                                      | 纯文本。                                                                                                                                                                                    | 低   | 该导航行。                                                                                                                                                                                                                                       |
| `package.json`                                                            | +2 −0  | 增加 `publish:npm-fork` 与 `release:fork` script 别名。                                                                                                                                                                               | 根 scripts 是扁平对象。                                                                                                                                                                     | 低   | 该行。                                                                                                                                                                                                                                           |
| `apps/server/src/telemetry/AnalyticsService.ts`                           | +2 −2  | 当前仍是 `enabledByDefault = false`；`196c184f2` 已删除该变量并改用 `resolveTelemetryStatus`，合并时要把默认关闭迁移到 `configuredTier`。                                                                                             | 默认值在 `make` 内与策略、环境覆盖合并，模块外拿不到这个决策点；新上游的默认 tier 在 contracts。                                                                                            | 高   | 合并后不得依赖 `enabledByDefault`；在 `resolveStatus` 里把未配置 tier 显式落为 `"off"`，并保留 `TelemetryEnvConfig` / `policyAllows` 门控。                                                                                                      |
| `apps/server/src/telemetry/AnalyticsService.test.ts`                      | +17 −0 | 当前新增 “T3CODE_TELEMETRY_ENABLED is not set” 用例；`196c184f2` 的分层遥测重写已删除旧 flush 测试块，合并时按新 tier API 重做默认关闭断言。                                                                                          | 默认关闭必须通过服务真实的 record/flush 路径验证，测试位于上游套件。                                                                                                                        | 高   | 在新的 `resolveTelemetryStatus`/tier 测试结构里保留“未显式开启不产生批次”的断言，不能简单保留旧块。                                                                                                                                              |
| `packages/shared/src/otelEnvironment.ts`                                  | +3 −4  | 当前仍用 `telemetry.value ?? false` 关闭默认中继追踪；`196c184f2` 改为 `resolveTelemetryStatus(...).effectiveTier !== "off"`，默认 tier 是 `"minimal"`。                                                                              | relay tracing 的环境判定集中在这个函数，调用方无法在外部覆盖上游默认。                                                                                                                      | 高   | 合并后把未配置 tier 显式落为 `"off"`；保留 DNT 与 OTEL SDK kill switch。                                                                                                                                                                         |
| `packages/shared/src/otelEnvironment.test.ts`                             | +24 −5 | 当前覆盖 CI 和普通安装默认关闭、显式启用、DNT 及 SDK 开关；`196c184f2` 的 tier 重写后需按新 API 迁移断言。                                                                                                                            | 只有这里直接测试上游判定与 Fork 的上报默认值。                                                                                                                                              | 中   | 保留“未配置默认 off、显式开启才上报”的断言，按新 tier API 重写。                                                                                                                                                                                 |
| `apps/server/src/cloud/relayTracing.test.ts`                              | +4 −1  | `allowedFor` 空配置改判 false，只有 `T3CODE_TELEMETRY_ENABLED: "true"` 才为 true；policy 测试补上 `HostProcess` 环境。                                                                                                                | relay tracing 策略对外报告的上游测试必须跟着生产默认值走。                                                                                                                                  | 低   | 默认 false 与显式 true 两条断言。                                                                                                                                                                                                                |
| `apps/desktop/src/ipc/methods/window.test.ts`                             | +19 −5 | 桌面 IPC 测试把空环境即 opt-in 的断言改为显式 `T3CODE_TELEMETRY_ENABLED: "true"`，并新增空环境默认 false。                                                                                                                            | 生产默认值已改，测试必须同步；没有外部测试 hook。                                                                                                                                           | 低   | 空环境 false、显式 true 才进入 discovery 的断言。                                                                                                                                                                                                |
| `apps/web/src/cloud/publicConfig.ts`                                      | +1 −3  | `relayTelemetryEnabled` 在无 server/desktop 覆盖时，由 hosted app 的 `true`/`null` 改为 `false`，并删除 `isHostedStaticApp` import。                                                                                                  | 渲染端 relay 遥测的最终 fallback 只在这里合成，外部无法抑制 hosted static 分支。                                                                                                            | 中   | `serverRelayTelemetry ?? false`。丢失会让 app.t3.codes 恢复默认开启。                                                                                                                                                                            |
| `apps/web/src/appInit.tsx`                                                | +0 −2  | 移除 `startGitHubStarPromptSync` 的 import 与启动调用，Web 不再初始化 Star 弹窗同步。                                                                                                                                                 | 上游 app service 启动列表是内联的，没有可关闭该服务的扩展点；只能删除调用。                                                                                                                 | 低   | 保持这两个调用点不存在；rebase 后若上游重新加回，需再次移除。                                                                                                                                                                                    |
| `apps/web/src/components/chat/useComposerSend.ts`                         | +4 −4  | 删除 Star 计数，普通发送和侧聊绑定 SSH 引用                                                                                                                                                                                           | 只有发送闭包持有最终正文与快照                                                                                                                                                              | 中   | 不恢复 `recordPromptSent`，保留 `bindComposerSshHosts` 和 `messageText`                                                                                                                                                                          |
| `apps/web/src/components/chat/useQueuedRunEdit.ts`                        | +4 −2  | 编辑时替换 SSH 记录                                                                                                                                                                                                                   | 队列单独合并旧记录                                                                                                                                                                          | 中   | `isDraftOwnedRecord` 和新正文绑定                                                                                                                                                                                                                |
| `apps/web/src/components/chat/useQueuedRunEdit.browser.test.tsx`          | +10 −2 | 混合附件删除 SSH 标签                                                                                                                                                                                                                 | 复用上游私有队列测试装置                                                                                                                                                                    | 低   | 设置模块局部 mock 与删除断言                                                                                                                                                                                                                     |
| `apps/web/src/lib/composerContextRecords.ts`                              | +3 −0  | 从链接构建扩展记录                                                                                                                                                                                                                    | 发送和编辑在此汇总消息记录                                                                                                                                                                  | 低   | `sshHostRecords`                                                                                                                                                                                                                                 |
| `apps/web/src/components/composerContextPresentation.tsx`                 | +2 −0  | 编辑器 SSH 标签                                                                                                                                                                                                                       | 原生草稿注册表仅支持已知类型                                                                                                                                                                | 低   | `SshHostContextChip`                                                                                                                                                                                                                             |
| `apps/web/src/components/chat/UserMessageContextChips.tsx`                | +2 −0  | 已发消息的 SSH 标签                                                                                                                                                                                                                   | 消息渲染器独立处理未知类型                                                                                                                                                                  | 低   | `SshHostContextChip`                                                                                                                                                                                                                             |
| `apps/mobile/src/features/observability/diagnosticsSetting.ts`            | +1 −1  | 启动时连接追踪设置从 `!== false` 改为 `=== true`，缺省或不可读时不再开启。                                                                                                                                                            | 设置发送初始化在这里决定，调用方没有默认值参数。                                                                                                                                            | 低   | `preferences.connectionTracesEnabled === true`。                                                                                                                                                                                                 |
| `apps/mobile/src/features/observability/observe.ts`                       | +1 −1  | Crash reports 的初始启用判断改为 `crashReportsEnabled === true`，缺省或读失败保持关闭。                                                                                                                                               | Observe 初始化在这里，SDK 开关是单点。                                                                                                                                                      | 中   | `=== true`；丢失会恢复崩溃上报默认开启。                                                                                                                                                                                                         |
| `apps/mobile/src/features/diagnostics/SettingsDiagnosticsRouteScreen.tsx` | +2 −2  | 诊断页的 Crash reports 开关在偏好未就绪或缺失时显示为关闭，并用 `=== true` 判定。                                                                                                                                                     | 该 UI 直接读取偏好默认，没有外部默认值。                                                                                                                                                    | 低   | `=== true` 与 `: false` fallback，保持 UI 与实际上报一致。                                                                                                                                                                                       |
| `apps/mobile/src/features/observability/ConnectionTracesSwitch.tsx`       | +2 −2  | 连接追踪开关同样改为 `=== true` 与 `: false`，未加载完成时显示关闭。                                                                                                                                                                  | 同上。                                                                                                                                                                                      | 低   | `=== true` 与 `: false` fallback。                                                                                                                                                                                                               |
| `apps/mobile-nitro/src/state/preferences.logic.ts`                        | +1 −1  | Nitro 默认偏好 `connectionTracesEnabled` 从 true 改为 false。                                                                                                                                                                         | 默认偏好对象是唯一来源。                                                                                                                                                                    | 低   | `connectionTracesEnabled: false`。                                                                                                                                                                                                               |
| `apps/mobile-nitro/src/state/preferences.logic.test.ts`                   | +11 −0 | 新增默认 false 与显式 true/false 保留的断言。                                                                                                                                                                                         | 测试锁住 Nitro 偏好的默认值。                                                                                                                                                               | 低   | 新增的默认值与显式选择用例。                                                                                                                                                                                                                     |

### 大文件原生下载挂载点

下载策略全部在 `apps/web/src/extensions/downloads/nativeDownload.ts`；下列上游文件只保留调用点与
Blob 回退，不能把 `startNativeDownload` 的判断复制回组件：

| 文件                                                      | Δ       | 触发的行为                                                                          | 为什么不能外置                                    | 风险                            |
| --------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------- |
| `apps/web/src/components/files/useFileDownload.ts`        | +3 −1   | 工作区文件保存前先尝试原生下载                                                      | 这是工作区文件下载的唯一入口，没有下载 hook       | 高（上游已重写为 `useFileUrl`） |
| `apps/web/src/components/files/AttachmentFilePreview.tsx` | +24 −15 | 附件保存使用 `asDownloadResource` + `startNativeDownload`，失败回退 `downloadMedia` | 保存按钮在组件内，需要资源 disposition 与文件 URL | 中                              |
| `apps/web/src/components/files/FilePreviewPanel.tsx`      | +17 −18 | PDF 保存与大文件下载不再 `fetch`→`blob`                                             | 这两个动作是唯一内联构建 Blob 下载的位置          | 中                              |
| `apps/web/src/components/media/MediaActions.tsx`          | +16 −4  | 图片/视频保存使用 `asDownloadResource` / `canDownloadNatively`                      | 媒体保存动作在这里，资源与文件名都在闭包内        | 中                              |

上游 `AttachmentFilePreview.browser.test.tsx` 已恢复；对应测试迁到
`downloads/attachmentDownload.browser.test.ts`（87 行，Fork 新文件）。

有五个文件曾经被 Fork 编辑，现在已恢复为上游自己的副本，因此不在表中：
`packages/client-runtime/src/rpc/http.test.ts`，因为凭证 helper 移到 `originCredentials.ts`，
测试也一起移走；`packages/client-runtime/src/state/assets.ts`，因为上游把 `resolveAssetUrl`
移到 `assetUrlMinter.ts`，编辑也随之移动；以及曾经承载 Hub section 的设置页，因为挂载点移到了
Labs 页面的 `LabsSettingsPanel.tsx`；还有 `apps/web/src/components/RightPanelTabs.browser.test.tsx`，
菜单用例已移到独立的 `gitHistoryMenu.browser.test.tsx`；以及
`apps/web/src/components/files/AttachmentFilePreview.browser.test.tsx`，下载用例已移到
`downloads/attachmentDownload.browser.test.ts`。

`v0.1.17` 中 `apps/`、`packages/`、`scripts/` 或根 manifest 下的其他文件都与 tag 一致。

## 3. 100% 外部文件

这些文件是新增的，永远不会被上游 rebase 编辑。其中发生冲突说明 rebase 出了问题，而不是上游移动了
代码。

下面的数字是当前工作树的 `wc -l`，只重排代码的 formatter 也会改变它们；第 2 节的 `Δ` 才是契约，
这些数字用于追溯来源。总计 83 个文件。

**服务端扩展**（`apps/server/src/peer/`，14 个文件，8,679 行）

- `PeerReverseProxy.ts`（851）—— Desktop SSH 路由与会话隔离、请求解析、带 15 s 缓存的 peer origin 解析、
  请求头重写、流式 body 与 WebSocket upgrade，以及把服务带进原始 listener 的 bridge；同时负责
  `/proxy/hub/*` 的 Scope 鉴权和 `/proxy/hub/ssh/mcp` 的转发。只对握手施加 30 s 超时，
  已建立的下载与 SSE 不会被掐断；带签名的 `/api/assets/` 可免 Cookie 读取，长上传走
  `allowLongUpload`，3xx 的 `location` 会重写回代理前缀，并拒绝 link-local 与 unspecified 地址。
- `HubExtensions.ts`（1236）—— `/proxy/hub/profile` 文档与 revision/409 冲突、
  `/proxy/hub/ssh/*` 的 admin token 中继、`/proxy/hub/ssh/mcp` 透传、内置 broker 生命周期，
  以及 profile 和 broker 配置的原子写入、`ssh/detect` 的无 token 预检。没有主机时
  `mcp-provision` 返回 `no-hosts` 且不创建 broker 文件；Hub 关闭时释放内置 broker 的进程组。
- `PeerReverseProxy.test.ts`（687）和 `HubExtensions.test.ts`（1324）。前者新增
  `POST /proxy/env/<id>/api/git-history` 的 body 与环境 bearer 转发断言。
- `gitHistory/`（4 个文件，1,716 行）—— `GitHistoryService.ts`（631）负责 50 条分页、
  `headSha` 快照、跨 subject/author/SHA 搜索、分支解析、工作区绑定、按 session 限流
  （30 次容量、5 次/秒）与输出上限；搜索最多 2 个并发、20 s，页面 2 MiB / 15 s，
  搜索流式解析且不保留整份输出。`http.ts`（145）提供要求 `filesystem:read` 的
  `POST /api/git-history`，限制 16 KiB 请求体、20 s 读取超时，并把 401/403/409/413/429/504
  等状态映射出来；`GitHistoryService.test.ts`（757）与 `http.test.ts`（183）覆盖分页、快照、
  搜索、分支、空仓库、根目录/家庭目录拒绝、限流与鉴权。该目录不新增契约或数据库迁移。
- `sshBroker/`（6 个文件，2,865 行）—— Hub 内置 broker 在进程内运行、独立 `t3-ssh-broker`
  进程加载的同一套核心模块：`server.ts`（747）、`policy.ts`（714）、
  `executor.ts`（671）、`store.ts`（503）、
  `crypto.ts`（133）、`types.ts`（97）。

**前端扩展**（`apps/web/src/extensions/`，41 个文件，14,740 行）

- `DesktopNetworkSettings.tsx`（212）和 `.browser.test.tsx`（96）—— 实验功能中的桌面网络表单及确认、重试、恢复默认测试。
- `downloads/`（3 个文件，363 行）—— `nativeDownload.ts`（90）保存 local/same-origin/cross-origin
  的原生下载策略与 `asDownloadResource`/`canDownloadNatively`；`nativeDownload.browser.test.ts`
  （186）覆盖隐藏 frame、same-origin anchor、blob、非法协议、Electron 回退与 attachment 判定；
  `attachmentDownload.browser.test.ts`（87）由上游附件测试迁出，覆盖远程附件保存不 fetch 成 Blob。

- `HubRootExtensions.tsx`（17）—— `__root.tsx` 挂载的唯一组件。
- `LinkedEnvironmentAutoConnector.tsx`（251）+ `.test.ts`（203）—— 通过代理与 full access
  的已链接机器配对；响应式订阅 `AuthAccessReadScope`，并在重连后恢复尝试。用户手动关闭的机器、
  正在重连或离线的机器不会被它重新配对。
- `HubClientProfileSync.tsx`（429）—— 页面打开期间推送/拉取 Hub profile；订阅同标签页的主题、
  外观和排版变化，处理水合与 `serverConfig` 守卫、最小差异裁剪和 409 冲突合并。只推送可共享的
  客户端设置，并按字段检查 Scope；拉取只忽略自己刚应用的那份指纹，同一窗口内的本地编辑仍会推送。
- `HubSshMcpSync.tsx`（245）—— 让每台已连接机器保持 Hub 当前的 `t3-ssh` MCP server；按
  `AuthProvidersManageScope` 过滤可写机器，每台机器一个请求，token 轮换或重连后重试。broker
  没有主机时不下发配置；loopback 端点只写入 Hub 自己，远端机器保持原设置。写书签前用
  `sshMcpProvisionApplied` 校验服务端设置真的包含目标 server。
- `hubProfileSync.ts`（1635）+ `.test.ts`（1495）—— Desktop 主后端请求、共享设置白名单、MCP 脱敏、
  主题重放、revision 记账、每机器同步书签、最小差异 patch 和 fetch 包装。硬件相关的语音与设备
  偏好按字段排除，客户端设置逐字段用 Schema 解码，坏值在写入前丢弃；localStorage 配额失败时
  书签保留在内存并合并，另一个标签页的持久化新值优先。
- `HubExtensionsSettingsSection.browser.test.tsx`（143）验证重复同步通知、三台机器计数、按钮位置、
  配额失败和失败计数。
- `HubExtensionsSettingsSection.tsx`（2439）—— `Settings → Labs → Hub profile sync`、
  `Git history`（Windows Fork 桌面与提供已链接环境的 Hub 默认开启，显式关闭后保留）和
  `Settings → Labs → SSH hosts`（broker 配置、主机编辑器、连接测试与审计）；主机编辑器的
  jump-host 选择器为其他每台已保存主机显示 `label (id · user@host)`。MCP 端点旁会说明
  loopback 地址只在本机生效；SSH 同步在读取当前 endpoint 后计算目标，捕获 `updateSettings`
  抛错并计入 `failed`，任一失败用 error toast。
- `gitHistory.ts`（582）+ `.test.ts`（302）—— Labs 开关（默认开启，显式关闭后保留，键
  `t3code:git-history:v1`）、按所属环境 base path 构造 `POST /api/git-history` 的 URL、
  Bearer-only 鉴权、20 s 超时与 2 MiB 响应上限、响应校验，以及 `useGitHistoryPager` 的
  首屏/加载更多/刷新/竞态取消与跨页去重。分页把首屏返回的 `headSha` 作为快照带到后续页，
  分支被移动或删除时得到 `snapshot-not-found`，不会把不同快照的页拼在一起；StrictMode
  首次挂载经清理检查后只发一个首屏请求，`AbortSignal` 透传到 `fetch`，分支/搜索变化中止旧请求
  并从 offset 0 重载。`windowsForkDesktopGitHistoryActive` 只在 `win32` 且 `APP_VERSION`
  含 `-proxy.` 时放行，不要求本地环境启用；普通网页和上游版本仍只走 Hub。
- `gitHistorySurface.tsx`（122）—— `useGitHistoryAvailability` 汇总配置、所属环境连接与
  Hub/Windows 可用性；`GitHistoryEntry` 是 Diff panel 工具栏的「历史」按钮，
  `useGitHistoryMenuAction(threadRef, projectAvailable)` 是 `+` 菜单动作，无项目或草稿项目时
  返回 `available: false`（菜单项保留但禁用）；Labs 关闭时动作直接不返回。
- `gitHistoryRepository.ts`（118）+ `.test.ts`（62）—— 按 Diff panel 的同一套规则解析
  仓库：持久化选择、线程/草稿工作区、tracked folders 与 `threadGitRepositories`，不再复制一份
  状态；`shouldWaitForGitHistoryRepository` 只在缺少所需答案时等待，已有数据的刷新不会卸载面板。
- `gitHistoryPanelLazy.ts`（8）—— 用 React `lazy(() => import("./gitHistoryPanelHost"))`
  把历史面板移出右侧面板主 chunk；标签第一次打开时才加载面板。
- `gitHistoryPanelHost.tsx`（76）—— 原生右侧「历史」标签的宿主：Labs 关闭时立即关闭已打开的
  标签；解析 prepared connection、`useFilesystemReadAccess` 与
  `useGitHistoryRepository`，连接/权限/仓库未就绪时显示对应提示，就绪后挂载共享面板。
- `GitHistoryEntry.tsx`（1188）—— 右侧原生「历史」标签：分支选择、搜索（`InputGroup` 图标
  防窄面板重叠）、加载更多、提交展开、文件左箭头独立多行展开/折叠内联 diff、仅图标状态列
  （去掉文字与短字母，保留悬停 tooltip 与无障碍读屏标签）和
  原生 `reviewEnvironment.diffPreview` 文件预览，不切换 checkout；折叠提交只读 metadata，
  展开后才请求文件列表；点击文件名仍打开预览，返回后保持已展开的内联 diff。预览与内联 diff
  跟随共享 `diffLayout`（stacked/split）、`wordWrap`（wrap/scroll）与 `--font-size-code`，
  预览内布局切换写回共享设置，换行按钮只覆盖当前预览；刷新把列表滚回顶部，返回时恢复滚动位置与焦点。
- `GitHistoryEntry.browser.test.tsx`（891）—— 按需分页、并发 Load more 去重、切换过滤条件
  重置、StrictMode 单次首屏请求、取消信号传播、快照分页、多行内联展开/折叠与预览返回后保持、
  文件名/统计/状态图标列对齐与字体缩放、窄面板搜索图标不重叠，以及文件预览返回后恢复列表滚动位置。
- `GitHistoryEntry.diffLayout.browser.test.tsx`（188）—— 验证预览与内联 diff 的 stacked/wrap、
  split/scroll、全局 `--font-size-code`、共享布局控件与本地换行切换。
- `gitHistoryMenu.browser.test.tsx`（132）—— 覆盖「历史」排在 Diff 之后、鼠标/键盘都能打开、
  无项目时显示但禁用且忽略鼠标/键盘、草稿项目即使 Diff 可用也禁用，以及 Labs 不提供动作时
  整个菜单项不渲染；原上游 `RightPanelTabs.browser.test.tsx` 已恢复，菜单用例独立在外。
- `HubComposerFooterExtensions.tsx`（31）—— 输入框页脚统一挂载 `ThreadAutoResetControl` 与
  `SshHostQuickInsert`（紧凑 `gap-0.5` 分组），并透传已链接环境与原生插入回调，上游
  `ChatComposer.tsx` 只保留一处挂载点。
- `SshHostQuickInsert.tsx`（360）—— composer 页脚中统一的「已链接环境 + SSH 主机」快捷引用弹层：
  顶部固定搜索框并按实际存在类型切换文案，两组同时有结果时显示分组标题与细分隔线，支持键盘导航与
  `scrollIntoView`，已链接环境走原生 context record 插入并标注 `已添加`。
- `threadAutoReset.ts`（363）+ `.test.ts`（486）—— 自动清理配置解析与求值、模块级按会话
  owned-arm 记录；测试覆盖 `daily`/`idle` 边界、取消周期与一次性清空。
- `ThreadAutoResetControl.tsx`（415）—— 输入框工具栏三态图标与 Popover 配置，复用原生
  `armFreshSession` / `freshContext`，关闭全局开关时清理所有已武装会话；时间与空闲下拉限制高度。
- `sshHostContext.ts`（72）+ `.test.ts`（56）—— 过滤手输别名、构建原生链接和模型上下文，验证协议降级。
- `SshHostContextChip.tsx`（116）+ `.browser.test.tsx`（148）—— 复用编辑器与已发消息标签，验证光标插入和目标。
- `sshComposerMentions.tsx`（284）+ `.test.ts`（298）—— `@` 菜单的 SSH 部分与快捷引用环境列表
  helper：共享主机 hook、匹配器、`@ssh:<id>` 格式化、菜单图标与 `listQuickInsertEnvironments`。
  只有裸 `@` 之后输入了 `ssh` 或至少两个字母才列出主机，列表上限 8 行。
- **Fork 翻译**（`i18n/`，5 个文件，913 行）：`gt.fork.config.json`（14）扫描
  `src/extensions/**` 并生成 `en.json` 和 `zh.json`；`en.json`（428）是 `gt` 生成的源文本，
  `zh.json`（413）是手写翻译（`Added` 已按 `context: "git file status"` 拆为「已添加」与「新增」）；`loadForkTranslations.ts`（12）通过 `loadOptionalChunk` 加载
  `zh.json`，其他 locale 返回 `null`；`forkTranslations.test.ts`（46）校验键集、非空值和
  placeholder。上游的 `apps/web/src/i18n/translations/` 完全不碰。
  本轮新增的下载/同步 toast 文案已进入 catalog；若源码再改文案，重新生成 `en.json`/`zh.json`
  并补 `zh.json`。

**共享 helper**（`packages/shared/src/`，6 个文件，543 行）

- `lanCidrs.ts`（43）和 `.test.ts`（31）—— IPv4 CIDR 解析和地址匹配。
- `desktopNetwork.ts`（129）和 `.test.ts`（89）—— 双端口预检、网段校验和冲突检测。

- `proxyBasePath.ts`（41）—— `extractProxyBasePath`、`normalizeBasePathname`、
  `joinBasePathname`、`joinWsPathname`。四个函数在重建 URL 时保留 `/proxy/env/<id>` 前缀。
- `proxyBasePath.test.ts`（210）—— 前缀识别与拼接，以及 PDF、EPUB 预览在代理与普通 origin 下的行为。

**Client-runtime helper**（`packages/client-runtime/src/rpc/`，3 个文件，271 行）

- `originCredentials.ts`（21）—— `environmentRequestCredentials`：页面自身 origin 用
  `include`，跨 origin 用 `omit`，非浏览器或非 http 页面返回 `undefined`。多个上游文件调用它，
  规则本身只在这里。
- `originCredentials.test.ts`（27）—— 同源、跨源、无页面 origin、非 http 页面和不可解析 URL。
- `proxyCompatibility.test.ts`（223）—— 代理前缀下的语音 ASR/TTS URL、OpenRouter 回调、
  descriptor 的 `RequestInit` 与 `environmentMcpUrl`，并确认普通 origin 不受影响。

**独立 SSH broker**（`scripts/ssh-broker/`，2 个文件，1,566 行）

- `cli.ts`（157）和 `broker.test.ts`（1409）。两者都从
  `apps/server/src/peer/sshBroker/` 导入 broker 核心，Hub 的内置 broker 也运行同一套模块。发布
  脚本把 `cli.ts` 及其到达的六个模块打包成 `dist/t3-ssh-broker.mjs`。

**打包与接管**（`scripts/`，10 个文件，4,390 行）

- `fork-version.json`（5）、`lib/fork-version.ts`（262）和 `.test.ts`（75）统一正式号、开发号和发布预检。
- `publish-npm-fork.ts`（721）—— 随包携带打补丁的文件搜索适配器，包含 `dist/install.sh`、
  `dist/t3-cli.sh`、`dist/t3-proxy.sh` 和 `dist/t3-ssh-broker.mjs`。
- `install-fork.sh`（69）—— 发布为 `dist/install.sh` 的一条指令安装入口；默认以
  `ONNXRUNTIME_NODE_INSTALL=skip` 安装，避开 onnxruntime-node postinstall 的 302 重定向失败。
- `t3-proxy.sh`（744）—— 播种固定 runtime、写 service unit、安装/升级/卸载，并提供子命令和旧的
  flag 写法；安装与升级同样默认 `ONNXRUNTIME_NODE_INSTALL=skip`，并允许调用方覆盖。
- `t3-cli.sh`（44）—— `t3` bin 入口，exec 记录下来的 runtime。
- `t3-proxy.test.ts`（719）—— 接管、安装脚本沙盒、shim、重启、卸载与 ONNX runtime 安装跳过。
- `release-fork.ts`（1338）—— 统一封装 `version`、`bump`、`plan`、`npm`、`win`、`mac`、`all`：
  统一锁定各平台版本与源码提交，按 `.env.example` 回退公开 T3 Connect 配置，Linux 下
  通过 `cargo-xwin` 与 WSL runtime 交叉构建 Windows NSIS 包，非 macOS 上明确提示 macOS DMG
  要求，并默认禁用上游自动更新器；`rustup target list` 为空时从 `rustc --version --verbose`
  的 `host:` 读取本机 triple，使 Homebrew Rust 也能识别 macOS arm64。
- `release-fork.test.ts`（413）—— 覆盖参数解析、版本解析、公开配置回退优先级、PATH 注入、
  更新器环境变量剔除、manifest 备份还原、Mac 提示、Rust host triple 解析与流式 SHA-256。

**文档**（`docs/fork/`，7 个文件，2,266 行）：`development-guide.md`、`README.md`、
`npm-README.md`、`fork-changes.md`、`upstream-merge.md`、`ssh-broker.md` 和本文。

## 4. 升级到新的上游版本

Fork 按五个职责层组织提交，因此回放顺序固定，冲突可以直接定位到所属层：

1. **shared/client-runtime 代理兼容** —— `packages/shared/src/proxyBasePath.ts` 及其测试、
   `./proxyBasePath` 导出、`packages/shared` 与 `packages/client-runtime` 中的所有
   `join*` / `normalizeBasePathname` / `extractProxyBasePath` 调用点（资源 URL、endpoint、
   advertised endpoint、remote、RPC base、socket、语音 ASR/TTS、PDF/EPUB 预览、MCP URL、
   descriptor 凭证、设备截图与浏览器上传的 `same-origin`）、`rpc/originCredentials.ts`
   及其测试、`rpc/proxyCompatibility.test.ts`，以及
   `stories/EnvironmentHttpAuth.story.ts` 中的跨域场景；Web 侧的端口预览与 Provider OAuth
   判定（`browserTargetResolver.ts`、`providerSignInRouting.ts`）同属这一层。
2. **服务端 peer 代理与 Hub 扩展** —— `apps/server/src/peer/PeerReverseProxy.ts` 及其测试、
   `HubExtensions.ts` 及其测试、`sshBroker/` 下的六个 broker 模块、`gitHistory/` 下的四个
   Git 历史模块、`PeerLinks.ts` 的白名单条件，以及 `server.ts` 中的代理与 Git 历史路由挂载。
3. **Web 扩展、Labs UI、Git 历史与 @ssh 提及** —— `apps/web/src/extensions/` 下的全部内容、
   `LabsSettingsPanel.tsx` 挂载、`DiffPanel.tsx` 的 `GitHistoryEntry` 挂载、`ChatView.tsx` /
   `RightPanelTabs.tsx` / `chat/RightPanelSurfaceContent.tsx` / `rightPanelStore.ts` 的
   原生 `git-history` 标签接线、`__root.tsx`、四个 composer 调用点，以及
   `i18n/initializeI18n.ts` 中与上游 catalog 并排加载 Fork catalog 的合并。
4. **独立 t3-ssh-broker** —— `scripts/ssh-broker/cli.ts` 及其基于第 2 层 broker 核心的测试套件；
   它不依赖其他层，发布脚本单独打包它。
5. **打包、t3-proxy 接管与文档** —— `scripts/publish-npm-fork.ts`、`scripts/release-fork.ts`、
   `scripts/release-fork.test.ts`、`scripts/t3-proxy.sh`、`scripts/install-fork.sh`、
   `scripts/t3-cli.sh`、`scripts/t3-proxy.test.ts`、`package.json`、`docs/README.md` 和
   `docs/fork/`。

同时属于两层的文件放在更早的层，因此回放严格增量。发布分支上只应有 Fork 提交；
[fork-changes.md](fork-changes.md) 中引用的开发 hash 只用于追溯，不是回放契约。

本次同时复核 `196c184f2` 与 `a7224e4`，两者结果相同；复核时远端 `main` 已继续前进，
下一次合并前需重新跑。稳定 `v0.1.18` 尚未发布（远端只有 `v0.1.18-nightly.*`），因此下面的
命令用提交号；稳定 tag 发布后可整体替换为同名 tag。

```bash
git fetch --tags upstream
git switch -c fork/v0.1.18 fork/v0.1.17
git rebase 196c184f2
```

在 `196c184f2` 与 `a7224e4` 上实测：59 个上游文件与 Fork 同时改动。8 个是已提交 HEAD 就存在
的冲突；工作区 Git-history 新增 0 个；下载挂载点新增 1 个（`useFileDownload.ts`），共 9 个。
其余 50 个文本干净。

- 已有冲突：`DesktopBackendConfiguration.ts`、`DesktopServerExposure.ts`、
  `DirectEndpoints.ts`、`AnalyticsService.test.ts`、`AnalyticsService.ts`、
  `voice-input/environment.ts`、`packages/shared/package.json`、`otelEnvironment.ts`。
  前三者保留 Fork 的端口/网段分支并采纳上游的 `hostEnv` / `isHostOnlyInterface` /
  `isBenchmarkingAddressHost`；`package.json` 取导出并集并保留 `./proxyBasePath`。
- 语义漂移（不是文本冲突）：上游遥测改为 `resolveTelemetryStatus`，默认
  `DEFAULT_TELEMETRY_TIER = "minimal"`，Fork 必须在已触及的文件里显式把未配置项落为
  `"off"`，不能继续找 `enabledByDefault`；语音改用 `new URL(SPEECH_STREAM_PATH, endpoint)` /
  `urls.startSynthesis`，`environmentEndpointUrl` 需要重写；`server.ts` 的
  `layerMakeServer` 已改名 `layerApplication`，`runServer` 移到 `serverStartup.ts`，
  并与上游新增的 `PrivateNetworkListener` 复核私网策略是否重复执行。
- Git-history 未新增文本冲突：`RightPanelSurfaceContent.tsx` 的
  `LazyGitHistoryPanelHost` import 在文件第 2 行，与上游 `rightPanelKeptDocuments.logic`
  的 import 块分开；`case "git-history"` 仍落入 `SelectedSurface` switch。历史功能本身新增
  0 个冲突。`ChatView.tsx`、
  `DiffPanel.tsx`、`RightPanelTabs.tsx`、`rightPanelStore.ts` 和 `server.ts` 在两个基线上都
  文本干净。
- 下载挂载冲突：`useFileDownload.ts` 上游已用 `useFileUrl` 重写并加进度 toast；Fork 的
  `startNativeDownload` 改动落在同一 body。合并时保留上游的 `useFileUrl` 与进度 toast，在
  `fileUrl(cwd, path)` 后调用 `startNativeDownload(url, name)`，失败回退 `downloadMedia`；
  不要恢复旧的 `assetEnvironment` / `readPreparedConnection` / `useAtomQueryRunner` import。
- 下载语义漂移（文本干净但需复核）：`AttachmentFilePreview` 的上游 `downloadWithRetry` /
  `readFilePreviewResponse`、`FilePreviewPanel` 的 `useOpenAssetUrlState` /
  `saveOverChangedFile`、`MediaActions` 的 `canCopyFile` / `copyFile` 都与本轮保存路径相邻；
  保留原生下载调用并确认回退仍走新的上游 API。

然后按顺序检查：

- 在当前分支上，`git diff --numstat v0.1.17` 列出第 2 节的 95 个文件，同时
  结合未跟踪文件核对第 3 节的 83 个 Fork 文件。这是**合并前**的工作树统计；真正 rebase 后
  必须重新运行 `git diff --numstat <新基线>` 与未跟踪文件统计，合入后的文件集合和行数都会
  变化，不要复用 95 + 83 作为合入结果。
  两边都没有的路径，说明 rebase 引入了不属于 Fork 的改动。
- 发布分支切出前，`git status --porcelain` 在 `apps/`、`packages/` 或 `scripts/` 下没有
  `??` 条目。
- `apps/web/src/routes/__root.tsx` 仍然只差 +2 行。
- `DiffPanel.tsx` 仍挂载 `GitHistoryEntry`；配置默认开启，显式关闭后没有「历史」按钮、`+`
  菜单项或任何历史请求。
- `ChatView.tsx` 仍把「历史」项传给 `RightPanelTabs` 的 `+` 菜单；无项目或草稿项目时
  `useGitHistoryMenuAction` 返回 `available: false`，菜单项保留但禁用；Labs 关闭时菜单项不出现。
  点击只打开/聚焦 `git-history` 标签，不会顺带打开 Diff。
- `POST /api/git-history` 要求 `filesystem:read`；经 `/proxy/env/<id>/api/git-history` 转发时
  使用所属环境的 bearer 并剥离 Hub cookie，50 条一页；首屏返回的 `headSha` 作为后续页快照，
  分支移动/删除返回 409，搜索/offset 与旧服务端 404 降级均符合 `fork-changes.md` 第 14 节。
- 历史面板由 `LazyGitHistoryPanelHost` 按需加载；Labs 关闭时关闭已打开标签。StrictMode 首次
  挂载只发一个首屏历史请求；`Load more` 才取下一页，筛选变化中止旧请求并从 offset 0 重载；
  `AbortSignal` 传到 `fetch`，展开提交后才请求文件统计。刷新把列表滚回顶部；原生标签的
  「历史」按钮可直接打开/聚焦。文件左箭头独立多行展开/折叠内联 diff，点击文件名仍打开预览；
  状态列只显示一个图标（保留悬停 tooltip 与无障碍说明）；搜索图标不与输入重叠。预览与内联 diff 跟随共享 `diffLayout`、
  `wordWrap` 与 `--font-size-code`，返回时恢复滚动位置、焦点和展开状态。
- Fork 的 29 个测试文件通过：

```bash
pnpm exec vp test run \
  apps/web/src/extensions/DesktopNetworkSettings.browser.test.tsx \
  apps/web/src/extensions/HubExtensionsSettingsSection.browser.test.tsx \
  packages/shared/src/desktopNetwork.test.ts \
  packages/shared/src/lanCidrs.test.ts \
  apps/web/src/extensions/i18n/forkTranslations.test.ts \
  apps/web/src/extensions/sshComposerMentions.test.ts \
  apps/web/src/extensions/SshHostContextChip.browser.test.tsx \
  apps/web/src/extensions/sshHostContext.test.ts \
  apps/web/src/extensions/hubProfileSync.test.ts \
  apps/web/src/extensions/threadAutoReset.test.ts \
  apps/web/src/extensions/LinkedEnvironmentAutoConnector.test.ts \
  apps/server/src/peer/HubExtensions.test.ts \
  apps/server/src/peer/PeerReverseProxy.test.ts \
  apps/server/src/peer/gitHistory/GitHistoryService.test.ts \
  apps/server/src/peer/gitHistory/http.test.ts \
  apps/web/src/extensions/gitHistory.test.ts \
  apps/web/src/extensions/gitHistoryMenu.browser.test.tsx \
  apps/web/src/extensions/gitHistoryRepository.test.ts \
  apps/web/src/extensions/downloads/nativeDownload.browser.test.ts \
  apps/web/src/extensions/downloads/attachmentDownload.browser.test.ts \
  apps/web/src/extensions/GitHistoryEntry.browser.test.tsx \
  apps/web/src/extensions/GitHistoryEntry.diffLayout.browser.test.tsx \
  scripts/ssh-broker/broker.test.ts \
  scripts/t3-proxy.test.ts \
  scripts/release-fork.test.ts \
  scripts/lib/fork-version.test.ts \
  packages/shared/src/proxyBasePath.test.ts \
  packages/client-runtime/src/rpc/originCredentials.test.ts \
  packages/client-runtime/src/rpc/proxyCompatibility.test.ts
```

- 对 Fork 新增文件做 lint 和 typecheck：

```bash
pnpm exec effect-tsgo vp lint \
  apps/server/src/peer/PeerReverseProxy.ts \
  apps/server/src/peer/HubExtensions.ts \
  apps/server/src/peer/sshBroker \
  apps/server/src/peer/gitHistory \
  apps/web/src/extensions/HubRootExtensions.tsx \
  apps/web/src/extensions/HubExtensionsSettingsSection.tsx \
  apps/web/src/extensions/GitHistoryEntry.tsx \
  apps/web/src/extensions/gitHistory.ts \
  apps/web/src/extensions/gitHistorySurface.tsx \
  apps/web/src/extensions/HubClientProfileSync.tsx \
  apps/web/src/extensions/HubSshMcpSync.tsx \
  apps/web/src/extensions/hubProfileSync.ts \
  apps/web/src/extensions/HubComposerFooterExtensions.tsx \
  apps/web/src/extensions/ThreadAutoResetControl.tsx \
  apps/web/src/extensions/threadAutoReset.ts \
  apps/web/src/extensions/SshHostQuickInsert.tsx \
  apps/web/src/extensions/sshComposerMentions.tsx \
  packages/shared/src/proxyBasePath.ts \
  packages/client-runtime/src/rpc/originCredentials.ts \
  packages/client-runtime/src/rpc/proxyCompatibility.test.ts
node scripts/node_modules/typescript-legacy/bin/tsc -p apps/web/tsconfig.json --noEmit
```

- 迁移头仍等于上游，回滚到官方构建后仍能打开同一数据目录。

先按 [开发规范](development-guide.md#文档与发版) 准备版本提交和标签，再构建、发布并核验：

```bash
node scripts/release-fork.ts plan
node scripts/release-fork.ts all --targets npm,win
npm view @ahzknarf/t3code@latest version
```

纯 `0.1.18` 会与官方 `runtime/versions/0.1.18` 目录冲突，并覆盖回滚所需的二进制。逐文件合并
说明见 [upstream-merge.md](upstream-merge.md)，Fork 的功能说明见
[fork-changes.md](fork-changes.md)。

## 5. 保持本文档准确

改动 Fork 表面后重新运行两条命令，并与第 2、3 节核对；`.ai/` 等本地草稿不计入统计：

```bash
git diff --numstat v0.1.17
git ls-files --others --exclude-standard | rg -v '^\.ai/'
```

第一条输出中属于上游文件却不在第 2 节的路径，要么是未记录的编辑，要么是 rebase 时混入的上游改动。
任一输出中不在第 3 节的路径，是审计尚未跟上的新 Fork 文件。发布前两者都值得检查。
