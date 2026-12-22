# 将上游版本合并进 Fork

这个 Fork 是一个便于 rebase 的分支：Fork 提交位于上游 Release tag 之上，触及的上游文件都是几行的
小改动而不是重写，也没有 schema 变化。合并新版本本质上就是一次 rebase 加一次重新构建。

## 一次性配置

```bash
git remote add upstream https://github.com/pingdotgg/t3code.git   # origin 是 Fork
git fetch --tags upstream
```

## 每个版本

先检查目标提交与 Fork 的文件合并结果。支持 `git replay` 的 Git 版本还可逐提交试回放。
`--ref-action=print` 只输出拟更新的引用，不改变工作区或分支。请勿执行输出中的引用更新命令。

```bash
git fetch --no-tags upstream main
git merge-tree --write-tree --name-only HEAD upstream/main
git replay --ref-action=print --onto upstream/main v0.1.17..HEAD
```

2026 年 12 月 22 日在 `f0836ddf1` 上试回放通过。文本合并无法验证新版运行行为。升级时重点检查
官方动态 LAN 监听器是否仍受默认私网策略保护、WSL 启动参数是否保留上游的 `SHELL` 处理，以及就绪回调和退出是否串行。
发布标签使用 `fork-v0.1.17-proxy.N`，避免被 `v[0-9]*` 匹配为官方基线。

```bash
git fetch --tags upstream
git switch -c fork/v0.1.18 fork/v0.1.17
git rebase v0.1.18                      # Fork 提交按层回放到新 tag
```

解决冲突后，先校验再构建：

```bash
pnpm exec vp run check:changed v0.1.18  # 对触及的包做 typecheck、lint 和测试
```

确认 `version` 识别出目标稳定标签。升级基线后 `bump` 会将新基线正式号重置为 1。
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

桌面端口选择在 `DesktopApp` 启动时执行。保留 `desktopNetwork` 探测、`DesktopAppSettings` 持久化、
`serverExposure` IPC 和实验功能中的统一保存入口，检查 `DesktopWslBackend` 在主端口为 65535 时的分配。
保留 `bin.ts` 中独立于完整 CLI 的端口探测、`serverCommand.ts` 的冲突退出码与 `DesktopBackendManager` 的有限重试。
`DesktopBackendPool`、`DesktopLocalEnvironmentAuth` 和 `DesktopServerExposure` 必须使用同一实际端口。

额外 LAN 网段贯穿 Server 的 `cli`、`startupAccess`、`serverRuntimeState`、`DirectEndpoints`，
Desktop 的 `DesktopAppSettings`、`DesktopServerExposure`、`DesktopBackendConfiguration`、
preload、IPC 与 bootstrap 契约。`HubExtensionsSettingsSection` 挂载 `DesktopNetworkSettings`。
合并时保持网段策略只作用于 LAN。桌面表单只在本地客户端出现，不能依赖 Hub 代理开关。

下面是 Fork 编辑的全部上游文件；其余文件应当干净回放。逐文件行数、为什么无法外置以及冲突风险见
[intrusion-audit.md](intrusion-audit.md)。那张表是权威：如果 rebase 触及的上游文件不在表中，说明
rebase 引入了 Fork 不该拥有的改动。

翻译 catalog 是生成产物，绝不手工合并：`apps/web/src/extensions/i18n/` 是 Fork 扩展字符串的唯一
位置，其中的 `gt.fork.config.json` 是模板配置。上游的
`apps/web/src/i18n/translations/*.json` 保持不动，因此 rebase 可以整份采用。rebase 后重新生成并
手工翻译新键：

```bash
cd apps/web
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check
```

| 文件                                                                      | 需要保留的内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts`            | 跨域 cookie 场景：页面 origin 固定为 `CURRENT_ORIGIN`，对 `DIRECT_ORIGIN` 的请求使用 `fetchCredentials: "omit"`。上游已经用 story 替换过旧的 mock 套件；如果认证 story 再次改形，把该场景迁进新结构。                                                                                                                                                                                                                                                                                               |
| `apps/web/src/components/chat/ChatComposer.tsx`                           | 页脚中的 `HubComposerFooterExtensions` 挂载（内部再挂 `ThreadAutoResetControl` 与 `SshHostQuickInsert`，并透传 `linkedEnvironments`、`addedEnvironmentIds` 与复用 `environmentContextRecord`、`addComposerDraftEnvironmentContexts` 的 `onInsertEnvironment` 回调），以及 `item.type === "ssh-host"` 分支。分支必须用完整项调用 `formatSshHostMentionReplacement(item)`，并保持 `extendReplacementRangeForTrailingSpace` + `applyPromptReplacement` + `setComposerHighlightedItemId(null)` 的顺序。 |
| `apps/web/src/components/composerContextPresentation.tsx`                 | 编辑器与 `apps/web/src/components/chat/UserMessageContextChips.tsx` 两个渲染入口在未知类型回退前挂载 `SshHostContextChip`。                                                                                                                                                                                                                                                                                                                                                                         |
| `apps/web/src/lib/composerContextRecords.ts`                              | 从消息文本收集 `sshHostRecords`，保留上游 `UnknownContextRecord` 投影和去重。                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `apps/web/src/components/chat/useQueuedRunEdit.ts`                        | 保存编辑时移除旧 SSH 记录并按当前文本重新绑定，保留 `useQueuedRunEdit.browser.test.tsx` 的混合附件删除测试。                                                                                                                                                                                                                                                                                                                                                                                        |
| `packages/client-runtime/src/state/environmentHttpAuth.ts`                | `withEnvironmentRequestInit` 中的 `environmentRequestCredentials` 调用。丢失它会恢复跨 origin 的 `credentials: "include"`，而 `Access-Control-Allow-Origin: *` 会拒绝这种请求。                                                                                                                                                                                                                                                                                                                     |
| `packages/client-runtime/src/environment/descriptor.ts`                   | descriptor 获取按目标 URL 计算 `environmentRequestCredentials`，并把 `credentials` 合并进 `FetchHttpClient.RequestInit`，必须放在 `hedgeIdempotentRequest` 之前，使重试携带相同凭证。缺失时报 `Transport error (GET http://<peer>/.well-known/t3/environment)`。                                                                                                                                                                                                                                    |
| `apps/server/src/server.ts`                                               | 用 `createHttpServer()` 包装 `NodeHttp.createServer()` 并接入 `attachPeerReverseProxy`，以及路由层的 `registerPeerReverseProxyRuntime`。如果上游改变 HTTP server 的构建方式或中间件位置，重新确认 `/proxy/env/*` 仍在 Effect handler 之前响应，且 upgrade 仍能流式转发。                                                                                                                                                                                                                            |
| `packages/client-runtime/src/state/assetUrlMinter.ts`                     | `joinBasePathname` 调用。                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps/web/src/components/chat/useComposerMenuItems.ts`                    | `useSshComposerHosts(isPathTrigger)` 和 environment 匹配之后的 `matchComposerSshHostItems(...)` spread，仍以 `questionAttachmentTarget === null` 为条件。                                                                                                                                                                                                                                                                                                                                           |
| `apps/web/src/components/chat/ComposerCommandMenu.tsx`                    | `SshHostComposerCommandItem` union 成员和 `ssh-host` 图标分支；图标本身来自扩展模块的 `SshHostMenuIcon`。                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps/web/src/i18n/initializeI18n.ts`                                     | `loadForkTranslations` import 和 `loadTranslations` 中的合并：`zh` 在 upstream chunk 上展开 Fork catalog，`en` 用 Fork catalog 作为源文本（+7 −3）。上游重构 loader 时也要保留合并，否则 `zh` 会丢掉一半字符串。                                                                                                                                                                                                                                                                                    |
| `packages/shared/package.json`                                            | `./proxyBasePath` 导出及其 `types`/`default` 对。                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `packages/shared/src/remote.ts`                                           | `normalizeRemoteBaseUrl` 中的 `normalizeBasePathname` 调用。丢失它会让经代理的配对丢掉 `/proxy/env/<id>`。                                                                                                                                                                                                                                                                                                                                                                                          |
| `packages/client-runtime/src/voice-input/environment.ts`                  | ASR WebSocket 与 TTS 音频的两处 `environmentEndpointUrl` 调用；OpenRouter 回调上的 `extractProxyBasePath(callback.pathname) === null`。丢失它们会把语音请求发到 Hub 根路径，或让代理下的回调永远等不到。                                                                                                                                                                                                                                                                                            |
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
| `apps/server/src/telemetry/AnalyticsService.ts`                           | `enabledByDefault = false`。环境与托管策略只能显式开启，不要改回 `!isCiEnvironment(...)`。                                                                                                                                                                                                                                                                                                                                                                                                          |
| `apps/server/src/telemetry/AnalyticsService.test.ts`                      | “`T3CODE_TELEMETRY_ENABLED` 未设置时 `record` + `flush` 不产生批次”的用例。                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `packages/shared/src/otelEnvironment.ts`                                  | `isRelayTracingEnabled` 中的 `(telemetry.value ?? false) && !isDoNotTrackSet(env) && !(t3.value ?? spec.value ?? false)`。                                                                                                                                                                                                                                                                                                                                                                          |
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
- [ ] `docs/fork/fork-changes.md` 仍与代码一致：文件名、环境变量、端口和 Scope 名称匹配。
- [ ] 配置双网段后验证连接两端、二维码地址、直连发现和清空后的默认行为，确认无配置时仍兼容原有 IPC。
- [ ] 核对 Windows、WSL 副后端和仅 WSL 的启动配置，确认附加网段一致且端口各自独立。
- [ ] 核对端口优先级、保存时占用检查、启动时回退及恢复默认。
- [ ] 确认端口和网段一起验证、一次落盘、一次重启，取消或预检失败时两项均不变。
- [ ] 模拟 Windows 空闲但 WSL 已占用，以及预检通过后被抢占，检查就绪地址与二维码一致且不覆盖保存值。
- [ ] 验证 SSH 机器同步不会因旧快照重复下发，重连、令牌轮换和手动同步仍能触发更新。
- [ ] `ChatComposer.tsx` 的 `insertMachineAtCursor` 复用 `insertComposerText` 的 `cursor` 分支，测试句中搜索插入及关闭弹窗后的焦点。
- [ ] `DesktopBackendConfiguration.ts` 在 Windows 原生和 WSL 的 `WSLENV` 传递 `T3CODE_DESKTOP_SSH`。测试主后端会话、SSH 专用探测、权限检查和非 SSH 路径隔离。
- [ ] 保留 `apps/web/gt.config.json` 中的扩展目录排除项，以及 `knip.jsonc` 的独立 broker CLI 入口。
- [ ] 验证 SSH 补全和快捷插入、队列删除、引用弹窗、跨 broker 同名拒绝、旧 broker 文本降级。若上游已定义 `ssh-host`，先核对类型和历史记录解码兼容性。
- [ ] `git diff --numstat v0.1.18` 只列出 86 个被 Fork 编辑的上游文件和 64 个 Fork 专属文件
      （尚未提交的新文件由 `git ls-files --others` 列出），没有多出的路径；行数可以随上游版本
      变化，文件集合应与 [intrusion-audit.md](intrusion-audit.md) 第 2、3 节一致。发布分支
      切出前 `git status --porcelain` 不应有未提交的 Fork 文件。
- [ ] Analytics / Relay Tracing 默认仍为关闭：`AnalyticsService.ts` 保留
      `enabledByDefault = false`，`otelEnvironment.ts` 保留 `telemetry.value ?? false`，
      `publicConfig.ts` 保留 `serverRelayTelemetry ?? false`；只有显式
      `T3CODE_TELEMETRY_ENABLED` 才能开启。
- [ ] Web Star 弹窗触发点未恢复：`appInit.tsx` 没有 `startGitHubStarPromptSync` 调用，
      `useComposerSend.ts` 没有 `recordPromptSent` 调用。
- [ ] 移动端诊断与连接追踪默认仍为关闭：`diagnosticsSetting.ts`、`observe.ts`、
      `SettingsDiagnosticsRouteScreen.tsx`、`ConnectionTracesSwitch.tsx` 使用 `=== true`，
      `apps/mobile-nitro/src/state/preferences.logic.ts` 的 `connectionTracesEnabled` 为 `false`。
- [ ] `(cd apps/web && ./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check)`
      退出 0，且 `git diff -- apps/web/src/i18n/translations` 为空。
- [ ] `npm pack --dry-run` 列出 `dist/install.sh`、`dist/t3-cli.sh`、`dist/t3-proxy.sh` 和
      `dist/t3-ssh-broker.mjs`；`bin` 保留 `t3`、`t3-proxy` 和 `t3-ssh-broker`；
      `node dist/t3-ssh-broker.mjs --help` 打印 `Usage: t3-ssh-broker [options]` 并以 0 退出。
- [ ] 对照上游 `fff-node` 补丁核验 `stageFileFinder`，从 npm 压缩包在空目录安装，确认 `projects.searchEntries`
      空查询包含目录和文件，文件名查询能命中。不要用仓库的 `node_modules` 代替安装测试。
- [ ] 全部 18 个 Fork 测试文件通过：

      ```bash
      pnpm exec vp test run \
        apps/web/src/extensions/HubExtensionsSettingsSection.browser.test.tsx \
        apps/web/src/extensions/DesktopNetworkSettings.browser.test.tsx \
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
- [ ] `/proxy/hub/profile` 返回带 revision 的文档；在 `Settings → Labs → SSH hosts` 配置 broker
      后，`/proxy/hub/ssh/health` 返回 broker 版本。
- [ ] 启用内置 broker 时，`/proxy/hub/ssh/mcp-provision` 返回
      `serverName: "t3-ssh"`、token 和指纹；`/proxy/hub/ssh/rotate-mcp-token` 返回新指纹；
      已连接机器无需 profile 推送就能收到 `t3-ssh` server。
- [ ] 版本带有 `-proxy.N` 后缀。发布纯 `0.1.18` 会与官方 `runtime/versions/0.1.18` 目录冲突，
      并覆盖回滚所需的二进制。
- [ ] 数据库迁移头仍与上游一致，回滚到官方构建后仍能打开数据目录。
