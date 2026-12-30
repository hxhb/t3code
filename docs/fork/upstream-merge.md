# 将上游版本合并进 Fork

这个 Fork 是一个便于 rebase 的分支：Fork 提交位于上游 Release tag 之上，触及的上游文件都是几行的
小改动而不是重写，也没有数据库迁移。可以逐提交 rebase，也可以在新基线移植净补丁。

## 一次性配置

```bash
git remote add upstream https://github.com/pingdotgg/t3code.git   # origin 是 Fork
git fetch --tags upstream
```

## 每个版本

先检查目标提交与 Fork 的文件合并结果。支持 `git replay` 的 Git 版本还可逐提交演练；
演练结果不等于最终合并结果。`--ref-action=print` 只输出拟更新的引用，不改变工作区或分支。
请勿执行输出中的引用更新命令。
如果只想更新 `FETCH_HEAD` 而不改跟踪分支，用
`git fetch --no-tags --refmap= upstream main`。

```bash
git fetch --no-tags upstream main
git merge-tree --write-tree --name-only HEAD upstream/main
git replay --ref-action=print --onto upstream/main v0.1.17..HEAD
```

本次从 `fork/v0.1.17` 的 `1b52cc173` 移植到正式 `v0.1.18`（`54edf6af83e7`）。
旧分支的 56 个提交包含多轮中间实现和发布号，故在相邻工作树用三方合并保留净补丁，
不移动旧分支或标签。后续选择目标稳定 tag 后，先核验其提交及共同祖先。

```bash
git fetch --no-tags upstream refs/tags/v0.1.18:refs/tags/v0.1.18
git merge-tree --write-tree --name-only v0.1.18 1b52cc173
git worktree add -b fork/v0.1.18 ../t3code-fork-v0.1.18 v0.1.18
cd ../t3code-fork-v0.1.18
git merge --squash --no-commit 1b52cc173
```

解决冲突后，先校验再构建：

```bash
pnpm exec vp run check:changed v0.1.18
node scripts/release-fork.ts all --targets npm,win --dev
```

确认 `version` 识别出目标基线；稳定 tag 就绪后用该 tag 重新确认。升级基线后 `bump` 会将新基线
正式号重置为 1。
提交版本文件，执行 `plan`，再按 [发布步骤](development-guide.md#文档与发版) 推送对应标签并构建。

```bash
node scripts/release-fork.ts version
node scripts/release-fork.ts bump --dry-run
node scripts/release-fork.ts bump
```

然后升级各宿主；这一步会安装新构建并重新接管：

```bash
t3-proxy upgrade
```

## 冲突热点

长 Markdown：`MessagesTimeline.tsx` 只调整未测量行的初始估算，不把估算当作固定高度。
`ChatMarkdown.tsx` 保留普通代码和表格的渐进增强分支，`packages/client-runtime/package.json`
保留 `./long-markdown`。升级列表组件时复查是否已有逐行估算接口，升级 Markdown 工具栏时对齐预留高度。

Web 本地服务预览：`ChatMarkdown.tsx`、`chat/V2ItemInspector.tsx` 在浏览器处理 `_blank` 前判断
普通点击；`browser/useOpenLink.ts` 按会话发起预览；`ThreadTerminalDrawer.tsx` 处理独立终端入口。
保留 `packages/client-runtime/package.json` 的 `./local-service-link` 导出。不要把这些判断移到
通用系统浏览器或代理层，否则会改变用户显式选择外部浏览器时的行为。

| 仓库与共享客户端入口                               | 合并时保留                                                       |
| -------------------------------------------------- | ---------------------------------------------------------------- |
| `.gitignore`                                       | 与上游规则取并集，保留 `.ai/` 目录规则。                         |
| `packages/client-runtime/src/environmentAccess.ts` | 判断配对候选和当前页面时，在改写为 `/pair` 前排除 Hub 代理路径。 |
| `packages/client-runtime/src/webhookAddress.ts`    | 已有公开 URL 优先；需要 Hub 会话的地址按无外部地址处理。         |

桌面端口选择在 `DesktopApp` 启动时执行。保留 `desktopNetwork` 探测、`DesktopAppSettings` 持久化、
`serverExposure` IPC 和实验功能中的统一保存入口，检查 `DesktopWslBackend` 在主端口为 65535 时的分配。
保留 `bin.ts` 中独立于完整 CLI 的端口探测、`serverCommand.ts` 的冲突退出码与 `DesktopBackendManager` 的有限重试。
`DesktopBackendPool`、`DesktopLocalEnvironmentAuth` 和 `DesktopServerExposure` 必须使用同一实际端口。

额外 LAN 网段贯穿 Server 的 `cli`、`startupAccess`、`serverRuntimeState`、`DirectEndpoints`，
Desktop 的 `DesktopAppSettings`、`DesktopServerExposure`、`DesktopBackendConfiguration`、
preload、IPC 与 bootstrap 契约。`HubExtensionsSettingsSection` 挂载 `DesktopNetworkSettings`。
合并时保持网段策略只作用于 LAN。桌面表单只在本地客户端出现，不能依赖 Hub 代理开关。

下面是需要重点保留的上游文件；完整逐文件表见 [intrusion-audit.md](intrusion-audit.md) 第 2 节。
与旧基线相比，双方同时改动 81 个文件，其中 17 个发生文本冲突。其余 64 个仍需核对语义。

- `DesktopBackendConfiguration.ts` / `DesktopServerExposure.ts` / `DirectEndpoints.ts`：保留
  Fork 的端口/网段分支，采纳上游 `hostEnv`、`isHostOnlyInterface`、`isBenchmarkingAddressHost`。
- 遥测沿用官方分级机制，在 `packages/contracts/src/settings.ts` 将唯一默认值改为 `off`；
  保留管理员锁、环境变量与用户显式选择。Hub 不同步遥测、工具调用清理或预启动 MCP。
- `voice-input/environment.ts`：上游改成 `new URL(SPEECH_STREAM_PATH, endpoint)` /
  `urls.startSynthesis`；Fork 的 `environmentEndpointUrl` 调用需要重写，不能只留 import。
- `packages/shared/package.json`：导出表取并集，保留 `./proxyBasePath`。
- `RightPanelSurfaceContent.tsx`、`LabsSettingsPanel.tsx`、`providerSignInRouting.ts`、
  `assetUrlMinter.ts` 与桌面 IPC 保留新 import 和扩展挂载。契约包只支持子路径；
  `case "git-history"` 仍落入 `SelectedSurface` switch。
- `useFileDownload.ts`：上游已用 `useFileUrl` 重写并加进度 toast；合并时用
  `useFileUrl(cwd, path)` 的结果调用 `startNativeDownload(url, name)`，失败回退
  `downloadMedia`，不要恢复旧的 `assetEnvironment` / `readPreparedConnection` /
  `useAtomQueryRunner` import。
- 下载保留 `downloadWithRetry`、`useOpenAssetUrlState`、`saveOverChangedFile` 和 `copyFile`；
  `FilePreviewPanel` 的大文件保存沿用 `WorkspaceFileSaveAction`；批量下载的 HTTP 失败测试
  显式走 Blob 回退，原生下载只确认交给浏览器，无法从页面获知最终 HTTP 状态。

翻译 catalog 是生成产物，绝不手工合并：`apps/web/src/extensions/i18n/` 是 Fork 扩展字符串的唯一
位置，其中的 `gt.fork.config.json` 是模板配置。上游的
`apps/web/src/i18n/translations/*.json` 保持不动，因此 rebase 可以整份采用。rebase 后重新生成并
手工翻译新键：

```bash
cd apps/web
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check
```

Git 历史由所属环境自己的 `POST /api/git-history` 提供，Hub 只通过现有的
`/proxy/env/<environmentId>/*` 转发。路由要求 `filesystem:read`，每页 50 条；首屏返回的
`headSha` 是后续页的快照，分支移动/删除返回 409。搜索按 subject/author/SHA 匹配，搜索并发 2、
20 s，页面 2 MiB / 15 s，搜索流式解析不保留整份输出；按环境 session 限流 30 次容量、5 次/秒。
上游若重排差异工具栏，保留其右侧的 `headerActions` 插槽；若重写 HTTP 路由或 VCS 服务层装配，
保留 `GitHistoryHttp.layer` 与 `GitHistoryService.layer`。`ChatView` 用 `useGitHistoryAction` 一次计算动作，
传给 `RightPanelTabs` 的 `+` 菜单及 `RightPanelSurfaceContent` 的 Diff 分支。后者仍保留
`LazyGitHistoryPanelHost` 分支（React `lazy`，首次打开才加载）
和 `rightPanelStore` 的 singleton kind。无项目或草稿项目时隐藏快捷按钮、保留但禁用菜单项，
Labs「仓库历史」关闭时两个入口都不渲染。该功能默认开启，显式关闭后保留；不新增环境变量、Scope、契约或数据库迁移。

| 文件                                                                      | 需要保留的内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts`            | 跨域 cookie 场景：页面 origin 固定为 `CURRENT_ORIGIN`，对 `DIRECT_ORIGIN` 的请求使用 `fetchCredentials: "omit"`。上游已经用 story 替换过旧的 mock 套件；如果认证 story 再次改形，把该场景迁进新结构。                                                                                                                                                                                                                                                                                               |
| `apps/web/src/components/chat/ChatComposer.tsx`                           | 页脚中的 `HubComposerFooterExtensions` 挂载（内部再挂 `ThreadAutoResetControl` 与 `SshHostQuickInsert`，并透传 `linkedEnvironments`、`addedEnvironmentIds` 与复用 `environmentContextRecord`、`addComposerDraftEnvironmentContexts` 的 `onInsertEnvironment` 回调），以及 `item.type === "ssh-host"` 分支。分支必须用完整项调用 `formatSshHostMentionReplacement(item)`，并保持 `extendReplacementRangeForTrailingSpace` + `applyPromptReplacement` + `setComposerHighlightedItemId(null)` 的顺序。 |
| `apps/web/src/components/ChatView.tsx`                                    | 用 `useGitHistoryAction` 将差异可用性、活动项目及非草稿条件合并为一个动作，传给 `RightPanelTabs` 与 `RightPanelSurfaceContent`。                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/web/src/components/DiffPanel.tsx`                                   | 在「更改／分支／自动」同一工具栏右侧保留 `headerActions`，不在 Diff 内重新判断历史可用性。                                                                                                                                                                                                                                                                                                                                                                                                          |
| `apps/web/src/components/RightPanelTabs.tsx`                              | `+` 菜单消费 `gitHistoryAction`；保留 `SurfaceMenuItem` 的可选 shortcut 和 `git-history` 的标题与图标，不在标签栏挂独立历史按钮。                                                                                                                                                                                                                                                                                                                                                                   |
| `apps/web/src/components/chat/RightPanelSurfaceContent.tsx`               | 仅给可见 Diff 的 `headerActions` 注入 `GitHistoryToolbarButton`；保留 `LazyGitHistoryPanelHost` 的 `Suspense` 分支。                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/web/src/rightPanelStore.ts`                                         | `RIGHT_PANEL_KINDS`、`RightPanelSurface` 成员与 `singletonSurface` 的 `git-history` 分支。丢失后标签无法持久化或打开。                                                                                                                                                                                                                                                                                                                                                                              |
| `apps/web/src/components/files/useFileDownload.ts`                        | 上游已用 `useFileUrl` 重写；保留原生下载调用：`fileUrl(cwd, path)` 后 `startNativeDownload`，失败 `downloadMedia`。                                                                                                                                                                                                                                                                                                                                                                                 |
| `apps/web/src/components/files/AttachmentFilePreview.tsx`                 | 附件保存用 `asDownloadResource` + `startNativeDownload`；上游新增 `downloadWithRetry`，保留回退路径。                                                                                                                                                                                                                                                                                                                                                                                               |
| `apps/web/src/components/files/FilePreviewPanel.tsx`                      | PDF/大文件保存不再 `fetch`→`blob`；上游改用 `useOpenAssetUrlState`，按新 API 保留。                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `apps/web/src/components/media/MediaActions.tsx`                          | 图片/视频保存用 `asDownloadResource` / `canDownloadNatively`；上游新增 `canCopyFile` / `copyFile`，不要覆盖。                                                                                                                                                                                                                                                                                                                                                                                       |
| `apps/web/src/components/composerContextPresentation.tsx`                 | 编辑器与 `apps/web/src/components/chat/UserMessageContextChips.tsx` 两个渲染入口在未知类型回退前挂载 `SshHostContextChip`。                                                                                                                                                                                                                                                                                                                                                                         |
| `apps/web/src/lib/composerContextRecords.ts`                              | 从消息文本收集 `sshHostRecords`，保留上游 `UnknownContextRecord` 投影和去重。                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `apps/web/src/components/chat/useQueuedRunEdit.ts`                        | 保存编辑时移除旧 SSH 记录并按当前文本重新绑定，保留 `useQueuedRunEdit.browser.test.tsx` 的混合附件删除测试。                                                                                                                                                                                                                                                                                                                                                                                        |
| `packages/client-runtime/src/state/environmentHttpAuth.ts`                | `withEnvironmentRequestInit` 中的 `environmentRequestCredentials` 调用。丢失它会恢复跨 origin 的 `credentials: "include"`，而 `Access-Control-Allow-Origin: *` 会拒绝这种请求。                                                                                                                                                                                                                                                                                                                     |
| `packages/client-runtime/src/environment/descriptor.ts`                   | descriptor 获取按目标 URL 计算 `environmentRequestCredentials`，并把 `credentials` 合并进 `FetchHttpClient.RequestInit`，必须放在 `hedgeIdempotentRequest` 之前，使重试携带相同凭证。缺失时报 `Transport error (GET http://<peer>/.well-known/t3/environment)`。                                                                                                                                                                                                                                    |
| `apps/server/src/server.ts`                                               | 用 `createHttpServer()` 包装 `NodeHttp.createServer()` 并接入 `attachPeerReverseProxy`，以及路由层的 `registerPeerReverseProxyRuntime`；同时保留 `./peer/gitHistory/*` 的 import、VCS 层中的 `GitHistoryService.layer` 和路由层中的 `GitHistoryHttp.layer`。上游已把 `layerMakeServer` 改名 `layerApplication`、把 `runServer` 移到 `serverStartup.ts`，并新增 `PrivateNetworkListener`；保留挂载时复核它与 Fork 的 `closeNonPrivateNetworkConnections` 不会重复执行私网策略。                      |
| `packages/client-runtime/src/state/assetUrlMinter.ts`                     | `joinBasePathname` 调用。                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps/web/src/components/chat/useComposerMenuItems.ts`                    | `useSshComposerHosts(isPathTrigger)` 和 environment 匹配之后的 `matchComposerSshHostItems(...)` spread，仍以 `questionAttachmentTarget === null` 为条件。                                                                                                                                                                                                                                                                                                                                           |
| `apps/web/src/components/chat/ComposerCommandMenu.tsx`                    | `SshHostComposerCommandItem` union 成员和 `ssh-host` 图标分支；图标本身来自扩展模块的 `SshHostMenuIcon`。                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps/web/src/i18n/initializeI18n.ts`                                     | `loadForkTranslations` import 和 `loadTranslations` 中的合并：`zh` 在 upstream chunk 上展开 Fork catalog，`en` 用 Fork catalog 作为源文本（+7 −3）。上游重构 loader 时也要保留合并，否则 `zh` 会丢掉一半字符串。                                                                                                                                                                                                                                                                                    |
| `packages/shared/package.json`                                            | `./proxyBasePath` 导出及其 `types`/`default` 对。                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `packages/shared/src/remote.ts`                                           | `normalizeRemoteBaseUrl` 中的 `normalizeBasePathname` 调用。丢失它会让经代理的配对丢掉 `/proxy/env/<id>`。                                                                                                                                                                                                                                                                                                                                                                                          |
| `packages/client-runtime/src/voice-input/environment.ts`                  | 上游已改用 `new URL(SPEECH_STREAM_PATH, endpoint)` 与 `urls.startSynthesis`；保留 Fork 的 `extractProxyBasePath(callback.pathname) === null` 语义，并把 `environmentEndpointUrl` 调用迁移到新结构，不能只留旧 import。                                                                                                                                                                                                                                                                              |
| `packages/shared/src/preview.ts`                                          | `previewPdfAssetUrl` 中的 `extractProxyBasePath` 与 `joinBasePathname`：先剥离前缀校验，再在当前连接 base 下重建 PDF/画中画资产 URL。                                                                                                                                                                                                                                                                                                                                                               |
| `packages/shared/src/filePreview.ts`                                      | `stripProxyPrefix` 的两处调用：EPUB 预览要能识别代理前缀下的 `/api/assets/`，viewer 仍从页面 origin 加载。                                                                                                                                                                                                                                                                                                                                                                                          |
| `apps/web/src/components/settings/providerSignInRouting.ts`               | `isLocalConnection` 中的 `extractProxyBasePath(url.pathname) === null`。丢失它会让本地 Hub 把代理对端当成本机，Provider OAuth 回调指到错误端口。                                                                                                                                                                                                                                                                                                                                                    |
| `apps/web/src/browser/browserTargetResolver.ts`                           | 代理 URL 走非直连分支：`extractProxyBasePath(environmentUrl.pathname) !== null`。丢失它会把对端的 `localhost:<port>` 预览改写成 Hub IP。                                                                                                                                                                                                                                                                                                                                                            |
| `packages/client-runtime/src/connection/presentation.ts`                  | `mcpUrlFromBase` 对代理路径返回 `null` 的早退。丢失它会把 Hub 自己的 `/mcp` 复制给代理机器。                                                                                                                                                                                                                                                                                                                                                                                                        |
| `packages/client-runtime/src/device/screenshot.ts`                        | 无凭证分支的 `"same-origin"`。改回 `"omit"` 会让代理设备截图丢掉 Hub Cookie 并报 401。                                                                                                                                                                                                                                                                                                                                                                                                              |
| `packages/client-runtime/src/preview/serverBrowserStream.ts`              | 上传的无凭证分支同样是 `"same-origin"`。改回 `"omit"` 会让代理页面的文件选择器上传被拒绝。                                                                                                                                                                                                                                                                                                                                                                                                          |
| `apps/server/src/peer/PeerLinks.ts`                                       | `peerOrigin` 的纯 HTTP 守卫中的 `allowsPrivateHttpPeerLink(hostname)` 项。                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `packages/client-runtime/src/environment/endpoint.ts`                     | endpoint URL 的 `joinBasePathname` 调用。                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `packages/shared/src/advertisedEndpoint.ts`                               | advertised endpoint 的 `joinBasePathname` 调用。                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/web/src/components/settings/LabsSettingsPanel.tsx`                  | 页面末尾的 `HubExtensionsSettingsSection` 挂载，使 Hub profile 同步和 SSH broker 设置位于 `Settings → Labs`。该 section 在非 Hub 页面不渲染任何内容。                                                                                                                                                                                                                                                                                                                                               |
| `apps/web/src/routes/__root.tsx`                                          | 一行 import 和一处挂载：`{primaryEnvironmentAuthenticated ? <HubRootExtensions /> : null}`。保留门控，未认证页面不应挂载任何 Hub 组件。                                                                                                                                                                                                                                                                                                                                                             |
| `packages/client-runtime/src/authorization/remote.ts`                     | RPC socket 的 `joinWsPathname` 调用，保留前缀并追加 `/ws`。                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `packages/client-runtime/src/rpc/http.ts`                                 | `remoteApiBaseUrl` 中的 `normalizeBasePathname` 调用。丢失它会把每次 RPC 重置到 `/`，代理页面会丢掉 `/proxy/env/<id>`。                                                                                                                                                                                                                                                                                                                                                                             |
| `docs/README.md`                                                          | 文档索引中的 Fork 导航行。                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `package.json`                                                            | `publish:npm-fork` 与 `release:fork` script 别名。                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `packages/contracts/src/settings.ts`                                      | `DEFAULT_TELEMETRY_TIER` 为 `off`，统一覆盖客户端、服务端与未配置时的中继追踪。                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `apps/server/src/serverSettings.test.ts`                                  | 首次启动与不可读状态均为 `off`，明确保存的 `full` 仍可读取。                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `apps/server/src/environment/PrivateNetworkListener.ts`                   | 动态监听器与主监听器共用同一额外网段匹配规则，检查连接两端。                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `apps/web/src/components/files/FilePreviewPanel.browser.test.tsx`         | 批量下载失败时继续下一项的机制只在可读 HTTP 状态的回退路径验证。                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/server/src/telemetry/AnalyticsService.test.ts`                      | “`T3CODE_TELEMETRY_ENABLED` 未设置时 `record` + `flush` 不产生批次”的用例。                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `packages/shared/src/otelEnvironment.test.ts`                             | 空环境默认 false，以及带显式 `T3CODE_TELEMETRY_ENABLED` 才开启的断言。                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `apps/server/src/cloud/relayTracing.test.ts`                              | `allowedFor({}, undefined)` 为 false、显式 `T3CODE_TELEMETRY_ENABLED: "true"` 才为 true 的断言。                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/desktop/src/ipc/methods/window.test.ts`                             | 空环境返回 `beforeDiscovery: false`/`afterDiscovery: false`；只有显式开启才询问 login shell。                                                                                                                                                                                                                                                                                                                                                                                                       |
| `apps/web/src/cloud/publicConfig.ts`                                      | `serverRelayTelemetry ?? false`。不要恢复 `isHostedStaticApp() ? true : null`。                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `apps/web/src/appInit.tsx`                                                | 不恢复 `startGitHubStarPromptSync` 的 import 和调用。                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `apps/web/src/components/chat/useComposerSend.ts`                         | 不恢复 `recordPromptSent`。普通发送和侧聊快照保留 `bindComposerSshHosts`，把 `messageText` 传给 `buildMessageContext`。                                                                                                                                                                                                                                                                                                                                                                             |
| `apps/mobile/src/features/observability/diagnosticsSetting.ts`            | 初始连接追踪使用 `preferences.connectionTracesEnabled === true`。                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `apps/mobile/src/features/observability/observe.ts`                       | Crash reports 使用 `preferences.crashReportsEnabled === true`，读不到时保持关闭。                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `apps/mobile/src/features/diagnostics/SettingsDiagnosticsRouteScreen.tsx` | Crash reports 开关使用 `=== true` 与 `: false` fallback。                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps/mobile/src/features/observability/ConnectionTracesSwitch.tsx`       | 连接追踪开关使用 `=== true` 与 `: false` fallback。                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `apps/mobile-nitro/src/state/preferences.logic.ts`                        | `DEFAULT_PREFERENCES.connectionTracesEnabled` 保持 `false`。                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `apps/mobile-nitro/src/state/preferences.logic.test.ts`                   | 默认 false 以及显式 true/false 被保留的断言。                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## rebase 后核对清单

- [ ] `git log --oneline v0.1.18..HEAD` 只包含 Fork 提交，没有上游提交或其他临时提交。
- [ ] 检查托盘驻留和退出、WSL `SHELL`、就绪回调与退出串行、文件弹窗和剪贴板、`/secret` 与 `@ssh`、
      按需 MCP 和 Copilot；核对 `ServerSettings.fields` 的完整划分及本机遥测/托盘偏好。
- [ ] `docs/fork/fork-changes.md` 仍与代码一致：文件名、环境变量、端口和 Scope 名称匹配。
- [ ] 配置双网段后验证连接两端、二维码地址、直连发现和清空后的默认行为，确认无配置时仍兼容原有 IPC。
- [ ] 核对 Windows、WSL 副后端和仅 WSL 的启动配置，确认附加网段一致且端口各自独立。
- [ ] 核对端口优先级、保存时占用检查、启动时回退及恢复默认。
- [ ] 确认端口和网段一起验证、一次落盘、一次重启，取消或预检失败时两项均不变。
- [ ] 模拟 Windows 空闲但 WSL 已占用，以及预检通过后被抢占，检查就绪地址与二维码一致且不覆盖保存值。
- [ ] 验证 SSH 机器同步不会因旧快照重复下发，重连、令牌轮换和手动同步仍能触发更新。
- [ ] `ChatComposer.tsx` 的 `insertMachineAtCursor` 复用 `insertComposerText` 的 `cursor` 分支，测试句中搜索插入及关闭弹窗后的焦点。
- [ ] 从右上角直接展开当前为 Diff 的侧栏时，下方工具栏最右侧显示「历史」，顶层标签栏无独立按钮。Diff 的文件权限或仓库查询未就绪时也不额外隐藏按钮；真正读取仍由历史面板和服务端检查。显式关闭 Labs「仓库历史」后没有快捷按钮、`+` 菜单项或历史请求。
- [ ] `ChatView.tsx` 用 `diffAvailable && activeProject !== null && !activeProjectIsScratch` 做项目门控；Diff 工具栏与 `+` 菜单共用动作。无项目/草稿项目时工具栏按钮隐藏、菜单项保留但禁用；两入口打开或聚焦同一个 `git-history` 标签。
- [ ] `RightPanelSurfaceContent.tsx` 仍用 `LazyGitHistoryPanelHost`（React `lazy`）挂载历史面板；Labs 关闭时 `GitHistoryPanelHost` 关闭已打开标签，首次打开前不加载面板 chunk。
- [ ] 历史接口仍要求 `filesystem:read`：首屏返回 `headSha`，后续页带同一快照；分支移动/删除返回 409（`snapshot-not-found`），旧服务端 404 显示“需要更新服务端”。搜索并发 2、20 s，页面 2 MiB / 15 s，搜索流式解析不保留整份输出；按环境 session 限流 30/5 每秒。
- [ ] Windows Fork 桌面仍通过 `windowsForkDesktopGitHistoryActive` 获得 Labs 与右侧栏入口：仅 `win32` 且 `APP_VERSION` 含 `-proxy.` 时放行，不要求本地环境启用；普通网页和上游版本不走这条分支。桌面主环境的 Bearer 由 prepared connection 提供，`fetchGitHistory` 必须继续发送 `Authorization: Bearer`。
- [ ] 在 Hub 页面（提供已链接环境）打开 Labs 开关后，`POST /proxy/env/<environmentId>/api/git-history` 携带所属环境的 bearer 并剥离 Hub cookie；分支切换不改变 checkout，搜索匹配 subject/author/SHA，每页 50 条，Load more 不重复请求。StrictMode 首次挂载只发一个首屏请求，筛选变化中止旧请求并把 `AbortSignal` 传到 `fetch`；刷新把列表滚回顶部。旧服务端返回 404 时显示“需要更新服务端”，而不是空历史。
- [ ] 历史文件行左箭头可独立多行展开/折叠内联 diff，点击文件名仍打开预览；仅文件行缩进，内联 diff 接近满宽，窄栏不产生列表级横向滚动。状态列只显示一个图标（保留悬停 tooltip 与无障碍说明），窄栏搜索图标不与输入重叠。预览与内联 diff 跟随共享 `diffLayout`、`wordWrap` 与 `--font-size-code`；返回列表时恢复滚动位置、焦点与已展开的内联 diff。
- [ ] 大文件原生下载：local/same-origin 用隐藏 anchor；cross-origin 用 `sandbox="allow-downloads"` 的隐藏 iframe；Electron 跨 origin 网络 URL 保留 Blob 回退；`javascript:`/`file:` 被拒绝；image/video/audio attachment 不强制 disposition。
- [ ] 真实 Hub 双层本地转发 16 MiB：转发首块后人为暂停 10 秒；本次新版实测原生链接触发 8 ms，代理写出首块 15 ms，发送完毕 10035 ms；没有测旧版首块。该数据来自隔离环境，不宣称已在用户实际机器重现。
- [ ] SSH MCP 同步计数：只有 `sshMcpProvisionApplied` 为真才计入成功；`updateSettings` 抛错计入 `failed` 并用 error toast；隔离 Hub+2 peer 模拟 localStorage 配额失败，修复前提示 3 台成功仍 0/3，修复后 3/3。该数据来自隔离环境，不宣称已在用户实际机器重现。
- [ ] `DesktopBackendConfiguration.ts` 在 Windows 原生和 WSL 的 `WSLENV` 传递 `T3CODE_DESKTOP_SSH`。测试主后端会话、SSH 专用探测、权限检查和非 SSH 路径隔离。
- [ ] 保留 `apps/web/gt.config.json` 中的扩展目录排除项，以及 `knip.jsonc` 的独立 broker CLI 入口。
- [ ] 验证 SSH 补全和快捷插入、队列删除、引用弹窗、跨 broker 同名拒绝、旧 broker 文本降级。若上游已定义 `ssh-host`，先核对类型和历史记录解码兼容性。
- [ ] 保留 `.gitignore` 的 `.ai/`，用 `git check-ignore .ai/tasks/probe` 验证过程文件不进入变更集。
- [ ] 当前基线核对：`git diff --numstat v0.1.18` 只列出 106 个被 Fork 编辑的上游文件和
      90 个 Fork 专属文件（尚未提交的新文件由
      `git ls-files --others --exclude-standard | rg -v '^\.ai/'` 列出），没有多出的路径；
      文件集合应与 [intrusion-audit.md](intrusion-audit.md) 第 2、3 节一致。这是**合并前**的
      工作树统计，不是合入后的结果；真正 rebase 后必须重新运行 `git diff --numstat <新基线>`
      与未跟踪文件统计，不要复用 106/90 作为合入数量。发布分支切出前
      `git status --porcelain` 不应有未提交的 Fork 文件（`.ai/` 草稿除外）。
- [ ] Analytics / Relay Tracing 默认仍为关闭：上游已改为 `resolveTelemetryStatus`，
      `DEFAULT_TELEMETRY_TIER = "off"`；`AnalyticsService.ts` 与 `otelEnvironment.ts` 沿用上游分级机制，
      `publicConfig.ts` 保留 `serverRelayTelemetry ?? false`；只有显式开启才上报。
- [ ] Web Star 弹窗触发点未恢复：`appInit.tsx` 没有 `startGitHubStarPromptSync` 调用，
      `useComposerSend.ts` 没有 `recordPromptSent` 调用。
- [ ] 移动端诊断与连接追踪默认仍为关闭：`diagnosticsSetting.ts`、`observe.ts`、
      `SettingsDiagnosticsRouteScreen.tsx`、`ConnectionTracesSwitch.tsx` 使用 `=== true`，
      `apps/mobile-nitro/src/state/preferences.logic.ts` 的 `connectionTracesEnabled` 为 `false`。
- [ ] `(cd apps/web && ./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check)`
      退出 0，且 `git diff -- apps/web/src/i18n/translations` 为空。本轮下载/同步 toast 文案
      已进入 catalog，`en.json`/`zh.json` 需保持同步；当前 435/420（`Added` 已按 `context: "git file status"` 拆为「已添加」与「新增」）。
- [ ] `npm pack --dry-run` 列出 `dist/install.sh`、`dist/t3-cli.sh`、`dist/t3-proxy.sh` 和
      `dist/t3-ssh-broker.mjs`；`bin` 保留 `t3`、`t3-proxy` 和 `t3-ssh-broker`；
      `node dist/t3-ssh-broker.mjs --help` 打印 `Usage: t3-ssh-broker [options]` 并以 0 退出。
- [ ] 对照上游 `fff-node` 补丁核验 `stageFileFinder`，从 npm 压缩包在空目录安装，确认 `projects.searchEntries`
      空查询包含目录和文件，文件名查询能命中。不要用仓库的 `node_modules` 代替安装测试。
- [ ] Web 直接点击远端回环链接选中对应环境右栏，禁用、无权限、修饰键及 Electron 分支分别验证。
- [ ] 回看多条长回复，检查滚动恢复、代码块搜索和引用定位，不应一次创建所有高亮和工具栏。
- [ ] 全部 32 个 Fork 测试文件通过：

      ```bash
      pnpm exec vp test run \
        packages/client-runtime/src/localServiceLink.test.ts \
        packages/client-runtime/src/longMarkdown.test.ts \
        apps/web/src/extensions/ProgressiveMarkdown.browser.test.tsx \
        apps/web/src/extensions/HubExtensionsSettingsSection.browser.test.tsx \
        apps/web/src/extensions/DesktopNetworkSettings.browser.test.tsx \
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

- [ ] 遥测与移动端默认值测试通过：

      ```bash
      pnpm exec vp test run \
        apps/server/src/telemetry/AnalyticsService.test.ts \
        packages/shared/src/otelEnvironment.test.ts \
        apps/server/src/cloud/relayTracing.test.ts \
        apps/desktop/src/ipc/methods/window.test.ts \
        apps/mobile-nitro/src/state/preferences.logic.test.ts
      ```

- [ ] 设置 `T3CODE_PEER_PROXY=1` 后，带 Hub 会话 cookie 请求
      `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:<port>/proxy/env/_enabled`
      返回 200；不带会话时返回 401 而不是 200。
- [ ] 已链接环境仍能通过 Hub 配对，终端仍能通过 WebSocket 流式输出。
- [ ] 代理连接不生成指向 Hub 的对端配对码链接或 Webhook；直连和公开链接仍可分享。
- [ ] 旧 profile 不覆盖本机遥测选择时间、预启动 MCP 和工具调用清理策略，敏感请求头不跨机。
- [ ] `/proxy/hub/profile` 返回带 revision 的文档；在 `Settings → Labs → SSH hosts` 配置 broker
      后，`/proxy/hub/ssh/health` 返回 broker 版本。
- [ ] 启用内置 broker 时，`/proxy/hub/ssh/mcp-provision` 返回
      `serverName: "t3-ssh"`、token 和指纹；`/proxy/hub/ssh/rotate-mcp-token` 返回新指纹；
      已连接机器无需 profile 推送就能收到 `t3-ssh` server。
- [ ] 版本带有 `-proxy.N` 后缀。发布纯上游版本号（如 `0.1.18`）会与官方
      `runtime/versions/<version>` 目录冲突，并覆盖回滚所需的二进制。
- [ ] 数据库迁移头仍与上游一致，回滚到官方构建后仍能打开数据目录。
