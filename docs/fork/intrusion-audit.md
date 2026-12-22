# Fork 侵入度审计

这个 Fork 对上游代码的侵入有多深、每处改动换来什么，以及如何把它带过新版本。基底：上游
`v0.1.17`。分支：`fork/v0.1.17`。

下面每个数字都来自实测，不是估算：

- `git diff --numstat v0.1.17` 配合 `git ls-files --others --exclude-standard` 统计已跟踪和新增文件。
- `wc -l` —— 每个 Fork 文件的行数，用于第 3 节的文件清单。

以上数据取自当前工作树，包含第 4 节描述的 Fork 提交与尚未提交的改动，包括 Hub/SSH 面板重构、SSH broker 模块拆分、
会话自动清理、Fork catalog、经代理的语音、预览与凭证兼容修复，以及默认关闭的 Analytics / Relay
Tracing / 移动端诊断上报、Star 弹窗触发点移除与 ONNX runtime 安装跳过。改动 Fork 表面后，用第 5 节
的命令重新核对。

## 1. 总览

| 层级          | 文件数 | 新增行 | 删除行 |
| ------------- | ------ | ------ | ------ |
| 上游文件修改  | 86     | 1,132  | 173    |
| Fork 新增文件 | 64     | 25,776 | 0      |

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

| 文件                                                                      | Δ      | 改动内容                                                                                                                                                                                               | 为什么不能外置                                                                                                                                                                              | 风险 | 需要保留                                                                                                                                                                                              |
| ------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/client-runtime/src/state/environmentHttpAuth.ts`                | +38 −6 | `withEnvironmentRequestInit` 把按请求 URL 计算的 `environmentRequestCredentials` 合并进调用方的 `RequestInit`（保留 `cache: "no-store"` 等选项），不再强制 `include`。                                 | 这是带认证重试路径的同一个咽喉点；凭证必须按每个请求的 URL 判定。                                                                                                                           | 中   | `provideRequestInit` 的合并与 `environmentRequestCredentials` 调用。丢失它会恢复跨 origin 的 `include`，而 `Access-Control-Allow-Origin: *` 下浏览器会拒绝该响应。                                    |
| `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts`            | +30 −0 | 新增跨域 cookie 场景：页面 origin 固定为 `CURRENT_ORIGIN`，对 `DIRECT_ORIGIN` 的 `session` 请求必须带 `credentials: "omit"`。                                                                          | 该场景通过真实 runtime 验证 `withEnvironmentRequestInit`，而旧的 mock 套件已被上游移除，harness 就是上游的 story 文件。                                                                     | 低   | 新增的 story；上游自己的 story 保持不动。上游重构认证 story 时，把该场景迁移到新结构，而不是丢掉。                                                                                                    |
| `apps/web/src/components/chat/ChatComposer.tsx`                           | +45 −0 | 导入并挂载 `HubComposerFooterExtensions`（透传 `linkedEnvironments`、`addedEnvironmentIds` 与原生 `environmentContextRecord` 插入回调），在 `environment` 分支旁增加 `item.type === "ssh-host"` 分支。 | `onSelectComposerItem` 是组件内按 item union 分支的闭包；从底部快捷引用已链接环境需要复用组件内的 `insertMachineAtCursor`、`composerDraftTarget` 与 `addComposerDraftEnvironmentContexts`。 | 中   | 挂载点、原生环境引用回调，以及调用 `formatSshHostMentionReplacement` 后复用 `extendReplacementRangeForTrailingSpace` + `applyPromptReplacement` + `setComposerHighlightedItemId(null)` 顺序的分支。   |
| `packages/client-runtime/src/environment/descriptor.ts`                   | +20 −2 | descriptor 获取按目标 URL 计算凭证，并在 `hedgeIdempotentRequest` 之前把 `credentials` 合并进 `FetchHttpClient.RequestInit`；runtime 级默认跟随主环境 origin，跨域机器必须声明自己的规则。             | descriptor 由独立函数获取，不在 RPC wrapper 内。                                                                                                                                            | 低   | `environmentRequestCredentials` 调用和 `FetchHttpClient.RequestInit` 服务，放在 hedge 之前，使 hedged retry 携带相同凭证。缺失时报 `Transport error (GET http://<peer>/.well-known/t3/environment)`。 |
| `packages/shared/src/preview.ts`                                          | +11 −3 | `previewPdfAssetUrl` 先剥离代理前缀做 `/api/assets/` 与 `.pdf` 校验，再用 `joinBasePathname` 在当前连接 base 下重建 PDF 与画中画资产 URL。                                                             | PDF 资产 URL 只在这里重写，调用方拿不到连接信息。                                                                                                                                           | 低   | `extractProxyBasePath` 与 `joinBasePathname` 调用；丢失会让代理页面把资产请求发到 Hub 根路径。                                                                                                        |
| `packages/shared/src/filePreview.ts`                                      | +11 −3 | EPUB 预览用 `stripProxyPrefix` 识别代理前缀下的 `/api/assets/`，viewer 仍从提供页面的 origin 加载。                                                                                                    | `epubPreviewUrl` 与 `epubPreviewRequest` 是唯一识别 EPUB 资产的位置。                                                                                                                       | 低   | `stripProxyPrefix` 的两处调用；否则代理下的 EPUB 直接返回 `null`。                                                                                                                                    |
| `apps/server/src/server.ts`                                               | +9 −1  | 通过 `createHttpServer()` 构建 `node:http` server，使 `attachPeerReverseProxy` 能看到每个请求，并在路由层注册 `registerPeerReverseProxyRuntime`。                                                      | 代理在 Effect handler 之前响应原始 Node 请求；上游在 `NodeHttp.createServer()` 与 `NodeHttpServer.layer` 之间、以及路由合并处都没有接缝。                                                   | 中   | `createHttpServer` 包装、`peerReverseProxy` bridge 和 `registerPeerReverseProxyRuntime` 入口。上游重构 server 构建方式时，在相同位置重新挂载，并确认 `/proxy/env/*` 仍在 Effect 之前响应。            |
| `packages/client-runtime/src/state/assetUrlMinter.ts`                     | +9 −0  | 资源 URL 在 base path 下拼接。                                                                                                                                                                         | 资源 URL 只在这里构建；上游把 `resolveAssetUrl` 移出了 `state/assets.ts`，后者现在只做 re-export。                                                                                          | 低   | `joinBasePathname` 调用。                                                                                                                                                                             |
| `apps/web/src/components/chat/useComposerMenuItems.ts`                    | +8 −0  | 调用 `useSshComposerHosts(isPathTrigger)`，并在 environment 匹配之后 spread `matchComposerSshHostItems(...)`。                                                                                         | `@` 列表在一个函数内联构建，没有列表扩展点。                                                                                                                                                | 低   | hook 调用和 spread，仍与 environment 条目一样以 `questionAttachmentTarget === null` 为条件。                                                                                                          |
| `apps/web/src/components/chat/ComposerCommandMenu.tsx`                    | +7 −1  | 给 `ComposerCommandItem` 增加 `SshHostComposerCommandItem` 成员，并为它渲染 `SshHostMenuIcon`。                                                                                                        | 行渲染器按 `item.type` 分支，union 定义在这个文件里。                                                                                                                                       | 低   | union 成员和一行图标分支。图标本身位于扩展模块。                                                                                                                                                      |
| `apps/web/src/i18n/initializeI18n.ts`                                     | +7 −3  | `loadTranslations` 先取 `loadForkTranslations(locale)`：`zh` 在 upstream chunk 上合并 Fork catalog，`en` 用 Fork catalog 作为源文本。                                                                  | loader 在 `initializeGT` 内注册，没有可从其他模块扩展的 locale hook。                                                                                                                       | 低   | `loadForkTranslations` 调用和合并。上游重构 `loadTranslations` 时，保留 Fork catalog 在 upstream chunk 上的展开，使 `zh` 同时拥有两部分。                                                             |
| `apps/web/src/components/settings/providerSignInRouting.ts`               | +6 −4  | `isLocalConnection` 排除代理路径：本地 Hub 不再把代理对端误判为本机，Provider OAuth 回调因此走正确的粘贴或远端路径。                                                                                   | `isLocalConnection` 是该判断的唯一实现。                                                                                                                                                    | 低   | `extractProxyBasePath(url.pathname) === null` 条件。丢失它会让 Hub 把 OAuth 回调指到自己的 loopback。                                                                                                 |
| `packages/client-runtime/src/voice-input/environment.ts`                  | +6 −3  | ASR 流式 WebSocket `/ws/voice` 与 TTS 朗读音频 `/api/voice/synthesis/audio` 改用 `environmentEndpointUrl` 拼接，保留代理前缀；OpenRouter 回调在代理路径下返回 `null`，退回粘贴授权码。                 | 两个 URL 在这里用 `new URL(path, endpoint)` 构建，会直接丢掉前缀；回调可达性也只在这里判断。                                                                                                | 低   | 两处 `environmentEndpointUrl` 调用，以及回调的 `extractProxyBasePath(callback.pathname) === null` 条件。                                                                                              |
| `apps/web/src/browser/browserTargetResolver.ts`                           | +5 −1  | 代理 URL 视为非直连，内网 Hub 不再把对端的 `localhost:<port>` 预览改写为 Hub IP。                                                                                                                      | 端口预览目标只在这里解析，调用方拿不到代理标志。                                                                                                                                            | 低   | `extractProxyBasePath(environmentUrl.pathname) !== null` 分支。                                                                                                                                       |
| `packages/shared/package.json`                                            | +4 −0  | 声明 `./proxyBasePath` 导出。                                                                                                                                                                          | 子路径 import 需要显式 export 项。                                                                                                                                                          | 低   | 导出项及其 `types`/`default` 对。                                                                                                                                                                     |
| `packages/shared/src/remote.ts`                                           | +4 −3  | `normalizeRemoteBaseUrl` 保留 base path，而不是折叠为 `/`。                                                                                                                                            | 这个 normalizer 是唯一重写 remote URL 的地方；wrapper 最终仍要由它调用。                                                                                                                    | 低   | `normalizeBasePathname` 调用。丢失它会让经代理的配对丢掉 `/proxy/env/<id>`。                                                                                                                          |
| `apps/server/src/peer/PeerLinks.ts`                                       | +3 −1  | 在 `peerOrigin` 的纯 HTTP 白名单中增加 `allowsPrivateHttpPeerLink(hostname)`。                                                                                                                         | 守卫是私有闭包，没有策略 hook；判断需要代理标志，而该标志只存在于 Fork 模块。                                                                                                               | 低   | 新增的单个条件项。`peerOrigin` 其余部分保持上游。                                                                                                                                                     |
| `packages/client-runtime/src/environment/endpoint.ts`                     | +3 −1  | 环境 endpoint URL 在 base path 下拼接。                                                                                                                                                                | 同样是单调用点。                                                                                                                                                                            | 低   | `joinBasePathname` 调用。                                                                                                                                                                             |
| `packages/shared/src/advertisedEndpoint.ts`                               | +3 −1  | Advertised endpoint 在 base path 下拼接。                                                                                                                                                              | 同上。                                                                                                                                                                                      | 低   | `joinBasePathname` 调用。                                                                                                                                                                             |
| `apps/web/src/components/settings/LabsSettingsPanel.tsx`                  | +2 −0  | 在 Labs 页面末尾挂载 `HubExtensionsSettingsSection`，使 Hub profile 同步和 SSH broker 设置位于 `Settings → Labs`。                                                                                     | 页面的 section 列表是内联的。                                                                                                                                                               | 低   | 挂载点。非 Hub 页面不渲染任何内容，因此独立安装的 Labs 页面保持不变。                                                                                                                                 |
| `apps/web/src/routes/__root.tsx`                                          | +2 −0  | 一行 import 和一处挂载：`{primaryEnvironmentAuthenticated ? <HubRootExtensions /> : null}`。                                                                                                           | 根路由是上游的路由树根，没有为路由级宿主组件提供插件槽。                                                                                                                                    | 低   | 两行都保留。门控与之前一致，未认证页面不渲染任何内容。                                                                                                                                                |
| `packages/client-runtime/src/connection/presentation.ts`                  | +2 −0  | `mcpUrlFromBase` 对代理路径返回 `null`，避免把 Hub 自己的 `/mcp` 复制给代理机器。                                                                                                                      | MCP URL 只在这里推导。                                                                                                                                                                      | 低   | `extractProxyBasePath` 早退。远端机器会拿到一个指回 Hub 的地址。                                                                                                                                      |
| `packages/client-runtime/src/authorization/remote.ts`                     | +2 −3  | RPC socket 保留前缀并追加 `/ws`。                                                                                                                                                                      | socket URL 只在这里构建。                                                                                                                                                                   | 低   | `joinWsPathname` 调用。                                                                                                                                                                               |
| `packages/client-runtime/src/rpc/http.ts`                                 | +2 −1  | `remoteApiBaseUrl` 保留 base path —— 使用 `url.pathname = normalizeBasePathname(url.pathname)` 而不是 `/`。                                                                                            | RPC base URL 在这里计算；wrapper 最终仍要由它调用。                                                                                                                                         | 低   | `normalizeBasePathname` 调用。丢失它会把每次 RPC 重置到 `/`，代理页面会丢掉 `/proxy/env/<id>`。                                                                                                       |
| `packages/client-runtime/src/device/screenshot.ts`                        | +1 −1  | 无凭证分支 `"omit"` → `"same-origin"`，代理设备截图保留 Hub Cookie，不再 401。                                                                                                                         | 截图请求的 `fetch` 在这里发起，凭证模式是单点决定。                                                                                                                                         | 低   | `"same-origin"`。改回 `"omit"` 会让代理页面的设备截图失败。                                                                                                                                           |
| `packages/client-runtime/src/preview/serverBrowserStream.ts`              | +1 −1  | 浏览器文件上传的无凭证分支同样改为 `"same-origin"`，代理下的预览上传不再 401。                                                                                                                         | 上传 `fetch` 只在这里发起。                                                                                                                                                                 | 低   | `"same-origin"`。丢失它会让文件选择器上传被 Hub 拒绝。                                                                                                                                                |
| `docs/README.md`                                                          | +1 −0  | 在文档索引中增加 Fork 文档导航。                                                                                                                                                                       | 纯文本。                                                                                                                                                                                    | 低   | 该导航行。                                                                                                                                                                                            |
| `package.json`                                                            | +2 −0  | 增加 `publish:npm-fork` 与 `release:fork` script 别名。                                                                                                                                                | 根 scripts 是扁平对象。                                                                                                                                                                     | 低   | 该行。                                                                                                                                                                                                |
| `apps/server/src/telemetry/AnalyticsService.ts`                           | +2 −2  | `enabledByDefault` 改为 `false`，并删除不再使用的 `isCiEnvironment` import；只有 `T3CODE_TELEMETRY_ENABLED` 显式开启且策略允许时才上报。                                                               | 默认值在 `make` 内与策略、环境覆盖合并，模块外拿不到这个决策点。                                                                                                                            | 中   | `const enabledByDefault = false;` 与 `TelemetryEnvConfig` / `policyAllows` 门控；丢失会恢复默认上报。                                                                                                 |
| `apps/server/src/telemetry/AnalyticsService.test.ts`                      | +17 −0 | 新增 “T3CODE_TELEMETRY_ENABLED is not set” 用例，断言 `record` 后 `flush` 产生零批次。                                                                                                                 | 默认关闭必须通过服务真实的 record/flush 路径验证，测试位于上游套件。                                                                                                                        | 低   | `sends nothing when T3CODE_TELEMETRY_ENABLED is not set` 用例。                                                                                                                                       |
| `packages/shared/src/otelEnvironment.ts`                                  | +3 −4  | `isRelayTracingEnabled` 由“非 CI 默认开启”改为 `telemetry.value ?? false`，DNT 与 OTEL SDK kill switch 仍优先。                                                                                        | relay tracing 的环境判定集中在这个函数，调用方无法在外部覆盖上游默认。                                                                                                                      | 中   | `(telemetry.value ?? false) && !isDoNotTrackSet(env) && !(t3.value ?? spec.value ?? false)`。丢失会恢复默认出站 trace。                                                                               |
| `packages/shared/src/otelEnvironment.test.ts`                             | +24 −5 | 覆盖 CI 和普通安装默认关闭、显式启用、DNT 及 SDK 开关。                                                                                                                                                | 只有这里直接测试上游 CI 判定与 Fork 的上报默认值。                                                                                                                                          | 低   | 保留两种环境的默认关闭断言。                                                                                                                                                                          |
| `apps/server/src/cloud/relayTracing.test.ts`                              | +4 −1  | `allowedFor` 空配置改判 false，只有 `T3CODE_TELEMETRY_ENABLED: "true"` 才为 true；policy 测试补上 `HostProcess` 环境。                                                                                 | relay tracing 策略对外报告的上游测试必须跟着生产默认值走。                                                                                                                                  | 低   | 默认 false 与显式 true 两条断言。                                                                                                                                                                     |
| `apps/desktop/src/ipc/methods/window.test.ts`                             | +19 −5 | 桌面 IPC 测试把空环境即 opt-in 的断言改为显式 `T3CODE_TELEMETRY_ENABLED: "true"`，并新增空环境默认 false。                                                                                             | 生产默认值已改，测试必须同步；没有外部测试 hook。                                                                                                                                           | 低   | 空环境 false、显式 true 才进入 discovery 的断言。                                                                                                                                                     |
| `apps/web/src/cloud/publicConfig.ts`                                      | +1 −3  | `relayTelemetryEnabled` 在无 server/desktop 覆盖时，由 hosted app 的 `true`/`null` 改为 `false`，并删除 `isHostedStaticApp` import。                                                                   | 渲染端 relay 遥测的最终 fallback 只在这里合成，外部无法抑制 hosted static 分支。                                                                                                            | 中   | `serverRelayTelemetry ?? false`。丢失会让 app.t3.codes 恢复默认开启。                                                                                                                                 |
| `apps/web/src/appInit.tsx`                                                | +0 −2  | 移除 `startGitHubStarPromptSync` 的 import 与启动调用，Web 不再初始化 Star 弹窗同步。                                                                                                                  | 上游 app service 启动列表是内联的，没有可关闭该服务的扩展点；只能删除调用。                                                                                                                 | 低   | 保持这两个调用点不存在；rebase 后若上游重新加回，需再次移除。                                                                                                                                         |
| `apps/web/src/components/chat/useComposerSend.ts`                         | +4 −4  | 删除 Star 计数，普通发送和侧聊绑定 SSH 引用                                                                                                                                                            | 只有发送闭包持有最终正文与快照                                                                                                                                                              | 中   | 不恢复 `recordPromptSent`，保留 `bindComposerSshHosts` 和 `messageText`                                                                                                                               |
| `apps/web/src/components/chat/useQueuedRunEdit.ts`                        | +4 −2  | 编辑时替换 SSH 记录                                                                                                                                                                                    | 队列单独合并旧记录                                                                                                                                                                          | 中   | `isDraftOwnedRecord` 和新正文绑定                                                                                                                                                                     |
| `apps/web/src/components/chat/useQueuedRunEdit.browser.test.tsx`          | +10 −2 | 混合附件删除 SSH 标签                                                                                                                                                                                  | 复用上游私有队列测试装置                                                                                                                                                                    | 低   | 设置模块局部 mock 与删除断言                                                                                                                                                                          |
| `apps/web/src/lib/composerContextRecords.ts`                              | +3 −0  | 从链接构建扩展记录                                                                                                                                                                                     | 发送和编辑在此汇总消息记录                                                                                                                                                                  | 低   | `sshHostRecords`                                                                                                                                                                                      |
| `apps/web/src/components/composerContextPresentation.tsx`                 | +2 −0  | 编辑器 SSH 标签                                                                                                                                                                                        | 原生草稿注册表仅支持已知类型                                                                                                                                                                | 低   | `SshHostContextChip`                                                                                                                                                                                  |
| `apps/web/src/components/chat/UserMessageContextChips.tsx`                | +2 −0  | 已发消息的 SSH 标签                                                                                                                                                                                    | 消息渲染器独立处理未知类型                                                                                                                                                                  | 低   | `SshHostContextChip`                                                                                                                                                                                  |
| `apps/mobile/src/features/observability/diagnosticsSetting.ts`            | +1 −1  | 启动时连接追踪设置从 `!== false` 改为 `=== true`，缺省或不可读时不再开启。                                                                                                                             | 设置发送初始化在这里决定，调用方没有默认值参数。                                                                                                                                            | 低   | `preferences.connectionTracesEnabled === true`。                                                                                                                                                      |
| `apps/mobile/src/features/observability/observe.ts`                       | +1 −1  | Crash reports 的初始启用判断改为 `crashReportsEnabled === true`，缺省或读失败保持关闭。                                                                                                                | Observe 初始化在这里，SDK 开关是单点。                                                                                                                                                      | 中   | `=== true`；丢失会恢复崩溃上报默认开启。                                                                                                                                                              |
| `apps/mobile/src/features/diagnostics/SettingsDiagnosticsRouteScreen.tsx` | +2 −2  | 诊断页的 Crash reports 开关在偏好未就绪或缺失时显示为关闭，并用 `=== true` 判定。                                                                                                                      | 该 UI 直接读取偏好默认，没有外部默认值。                                                                                                                                                    | 低   | `=== true` 与 `: false` fallback，保持 UI 与实际上报一致。                                                                                                                                            |
| `apps/mobile/src/features/observability/ConnectionTracesSwitch.tsx`       | +2 −2  | 连接追踪开关同样改为 `=== true` 与 `: false`，未加载完成时显示关闭。                                                                                                                                   | 同上。                                                                                                                                                                                      | 低   | `=== true` 与 `: false` fallback。                                                                                                                                                                    |
| `apps/mobile-nitro/src/state/preferences.logic.ts`                        | +1 −1  | Nitro 默认偏好 `connectionTracesEnabled` 从 true 改为 false。                                                                                                                                          | 默认偏好对象是唯一来源。                                                                                                                                                                    | 低   | `connectionTracesEnabled: false`。                                                                                                                                                                    |
| `apps/mobile-nitro/src/state/preferences.logic.test.ts`                   | +11 −0 | 新增默认 false 与显式 true/false 保留的断言。                                                                                                                                                          | 测试锁住 Nitro 偏好的默认值。                                                                                                                                                               | 低   | 新增的默认值与显式选择用例。                                                                                                                                                                          |

有三个文件曾经被 Fork 编辑，现在已恢复为上游自己的副本，因此不在表中：
`packages/client-runtime/src/rpc/http.test.ts`，因为凭证 helper 移到 `originCredentials.ts`，
测试也一起移走；`packages/client-runtime/src/state/assets.ts`，因为上游把 `resolveAssetUrl`
移到 `assetUrlMinter.ts`，编辑也随之移动；以及曾经承载 Hub section 的设置页，因为挂载点移到了
Labs 页面的 `LabsSettingsPanel.tsx`。

`v0.1.17` 中 `apps/`、`packages/`、`scripts/` 或根 manifest 下的其他文件都与 tag 一致。

## 3. 100% 外部文件

这些文件是新增的，永远不会被上游 rebase 编辑。其中发生冲突说明 rebase 出了问题，而不是上游移动了
代码。

下面的数字是当前工作树的 `wc -l`，只重排代码的 formatter 也会改变它们；第 2 节的 `Δ` 才是契约，
这些数字用于追溯来源。总计 64 个文件。

**服务端扩展**（`apps/server/src/peer/`，10 个文件，6,934 行）

- `PeerReverseProxy.ts`（851）—— Desktop SSH 路由与会话隔离、请求解析、带 15 s 缓存的 peer origin 解析、
  请求头重写、流式 body 与 WebSocket upgrade，以及把服务带进原始 listener 的 bridge；同时负责
  `/proxy/hub/*` 的 Scope 鉴权和 `/proxy/hub/ssh/mcp` 的转发。只对握手施加 30 s 超时，
  已建立的下载与 SSE 不会被掐断；带签名的 `/api/assets/` 可免 Cookie 读取，长上传走
  `allowLongUpload`，3xx 的 `location` 会重写回代理前缀，并拒绝 link-local 与 unspecified 地址。
- `HubExtensions.ts`（1236）—— `/proxy/hub/profile` 文档与 revision/409 冲突、
  `/proxy/hub/ssh/*` 的 admin token 中继、`/proxy/hub/ssh/mcp` 透传、内置 broker 生命周期，
  以及 profile 和 broker 配置的原子写入、`ssh/detect` 的无 token 预检。没有主机时
  `mcp-provision` 返回 `no-hosts` 且不创建 broker 文件；Hub 关闭时释放内置 broker 的进程组。
- `PeerReverseProxy.test.ts`（658）和 `HubExtensions.test.ts`（1324）。
- `sshBroker/`（6 个文件，2,865 行）—— Hub 内置 broker 在进程内运行、独立 `t3-ssh-broker`
  进程加载的同一套核心模块：`server.ts`（747）、`policy.ts`（714）、
  `executor.ts`（671）、`store.ts`（503）、
  `crypto.ts`（133）、`types.ts`（97）。

**前端扩展**（`apps/web/src/extensions/`，27 个文件，10,236 行）

- `DesktopNetworkSettings.tsx`（212）和 `.browser.test.tsx`（96）—— 实验功能中的桌面网络表单及确认、重试、恢复默认测试。

- `HubRootExtensions.tsx`（17）—— `__root.tsx` 挂载的唯一组件。
- `LinkedEnvironmentAutoConnector.tsx`（251）+ `.test.ts`（203）—— 通过代理与 full access
  的已链接机器配对；响应式订阅 `AuthAccessReadScope`，并在重连后恢复尝试。用户手动关闭的机器、
  正在重连或离线的机器不会被它重新配对。
- `HubClientProfileSync.tsx`（429）—— 页面打开期间推送/拉取 Hub profile；订阅同标签页的主题、
  外观和排版变化，处理水合与 `serverConfig` 守卫、最小差异裁剪和 409 冲突合并。只推送可共享的
  客户端设置，并按字段检查 Scope；拉取只忽略自己刚应用的那份指纹，同一窗口内的本地编辑仍会推送。
- `HubSshMcpSync.tsx`（244）—— 让每台已连接机器保持 Hub 当前的 `t3-ssh` MCP server；按
  `AuthProvidersManageScope` 过滤可写机器，每台机器一个请求，token 轮换或重连后重试。broker
  没有主机时不下发配置；loopback 端点只写入 Hub 自己，远端机器保持原设置。
- `hubProfileSync.ts`（1526）+ `.test.ts`（1413）—— Desktop 主后端请求、共享设置白名单、MCP 脱敏、
  主题重放、revision 记账、每机器同步书签、最小差异 patch 和 fetch 包装。硬件相关的语音与设备
  偏好按字段排除，客户端设置逐字段用 Schema 解码，坏值在写入前丢弃。
- `HubExtensionsSettingsSection.browser.test.tsx`（82）验证重复同步通知、三台机器计数和按钮位置。
- `HubExtensionsSettingsSection.tsx`（2382）—— `Settings → Labs → Hub profile sync` 和
  `Settings → Labs → SSH hosts`（broker 配置、主机编辑器、连接测试与审计）；主机编辑器的
  jump-host 选择器为其他每台已保存主机显示 `label (id · user@host)`。MCP 端点旁会说明
  loopback 地址只在本机生效。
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
- **Fork 翻译**（`i18n/`，5 个文件，752 行）：`gt.fork.config.json`（14）扫描
  `src/extensions/**` 并生成 `en.json` 和 `zh.json`；`en.json`（351）是 `gt` 生成的源文本，
  `zh.json`（329）是手写翻译；`loadForkTranslations.ts`（12）通过 `loadOptionalChunk` 加载
  `zh.json`，其他 locale 返回 `null`；`forkTranslations.test.ts`（46）校验键集、非空值和
  placeholder。上游的 `apps/web/src/i18n/translations/` 完全不碰。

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

**文档**（`docs/fork/`，6 个文件，1,836 行）：`development-guide.md`、`README.md`、
`fork-changes.md`、`upstream-merge.md`、`ssh-broker.md` 和本文。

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
   `HubExtensions.ts` 及其测试、`sshBroker/` 下的六个 broker 模块、`PeerLinks.ts` 的白名单
   条件，以及 `server.ts`。
3. **Web 扩展、Labs UI 与 @ssh 提及** —— `apps/web/src/extensions/` 下的全部内容、
   `LabsSettingsPanel.tsx` 挂载、`__root.tsx`、四个 composer 调用点，以及
   `i18n/initializeI18n.ts` 中与上游 catalog 并排加载 Fork catalog 的合并。
4. **独立 t3-ssh-broker** —— `scripts/ssh-broker/cli.ts` 及其基于第 2 层 broker 核心的测试套件；
   它不依赖其他层，发布脚本单独打包它。
5. **打包、t3-proxy 接管与文档** —— `scripts/publish-npm-fork.ts`、`scripts/release-fork.ts`、
   `scripts/release-fork.test.ts`、`scripts/t3-proxy.sh`、`scripts/install-fork.sh`、
   `scripts/t3-cli.sh`、`scripts/t3-proxy.test.ts`、`package.json`、`docs/README.md` 和
   `docs/fork/`。

同时属于两层的文件放在更早的层，因此回放严格增量。发布分支上只应有 Fork 提交；
[fork-changes.md](fork-changes.md) 中引用的开发 hash 只用于追溯，不是回放契约。

```bash
git fetch --tags upstream
git switch -c fork/v0.1.18 fork/v0.1.17
git rebase v0.1.18
```

预期冲突按以下顺序出现：

1. `apps/server/src/server.ts` —— HTTP server 在上游自己的 `NodeHttp.createServer()` 之上多包
   了一层；保留 wrapper 和路由层入口。
2. `apps/web/src/components/chat/ChatComposer.tsx` —— `onSelectComposerItem` 的 switch 多一个
   分支，页脚多一个 `HubComposerFooterExtensions` 挂载；上游重命名 helper 时，分支内也要跟着改名。
3. `packages/*` 的 URL 构建器与凭证判定 —— 上游移动 URL 构造位置时，把 `proxyBasePath` 的调用
   一起迁移，包括资源、endpoint、socket、语音、预览、MCP URL，以及 descriptor 中位于 hedge
   之前的 `FetchHttpClient.RequestInit`。干净 rebase 却丢掉其中一个，比冲突更糟：经 Hub 的
   配对会在运行时失败，而且没有编译错误。

然后按顺序检查：

- 在当前分支上，`git diff --numstat v0.1.17` 列出第 2 节的 86 个文件，同时
  结合未跟踪文件核对第 3 节的 64 个 Fork 文件。rebase 到新 tag 后改用 `git diff --numstat v0.1.18`，文件集合应保持
  86 + 64，行数可以随上游版本变化。两边都没有的路径，说明 rebase 引入了不属于 Fork 的改动。
- 发布分支切出前，`git status --porcelain` 在 `apps/`、`packages/` 或 `scripts/` 下没有
  `??` 条目。
- `apps/web/src/routes/__root.tsx` 仍然只差 +2 行。
- Fork 的 18 个测试文件通过：

```bash
pnpm exec vp test run \
  apps/web/src/extensions/DesktopNetworkSettings.browser.test.tsx \
  apps/web/src/extensions/HubExtensionsSettingsSection.browser.test.tsx \
  packages/shared/src/desktopNetwork.test.ts \
  packages/shared/src/lanCidrs.test.ts \
  apps/web/src/extensions/i18n/forkTranslations.test.ts \
  apps/web/src/extensions/sshComposerMentions.test.ts \
  apps/web/src/extensions/hubProfileSync.test.ts \
  apps/web/src/extensions/threadAutoReset.test.ts \
  apps/web/src/extensions/LinkedEnvironmentAutoConnector.test.ts \
  apps/server/src/peer/HubExtensions.test.ts \
  apps/server/src/peer/PeerReverseProxy.test.ts \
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
  apps/web/src/extensions/HubRootExtensions.tsx \
  apps/web/src/extensions/HubExtensionsSettingsSection.tsx \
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

改动 Fork 表面后重新运行两条命令，并与第 2、3 节核对：

```bash
git diff --numstat v0.1.17
git ls-files --others --exclude-standard
```

第一条输出中属于上游文件却不在第 2 节的路径，要么是未记录的编辑，要么是 rebase 时混入的上游改动。
任一输出中不在第 3 节的路径，是审计尚未跟上的新 Fork 文件。发布前两者都值得检查。
