# Fork 开发约束与规范

这份手册写给两类读者：继续在这个 Fork 上加功能的开发者，以及执行这些改动的 AI Agent。目标不是
功能数量，而是让每次改动都能在上游发布新版本时干净地 rebase，并且随时可以退回官方构建。基底是
上游 `v0.1.17`，分支是 `fork/v0.1.17`。

配套文档：逐文件行数与改动面见 [intrusion-audit.md](intrusion-audit.md)，逐版本合并步骤见
[upstream-merge.md](upstream-merge.md)，现有功能说明见 [fork-changes.md](fork-changes.md) 与
[ssh-broker.md](ssh-broker.md)。本文规定“怎么做”，那几份记录“已经做了什么”。

## 一、最小化上游侵入（可无痛 Rebase 红线）

### 最小钩子原则

上游文件只允许出现极简的挂载点或调用点，理想是 1–20 行：

- 业务逻辑、状态机、数据转换一律放进新文件，上游文件只负责 import 和一行挂载。
- 严禁在上游文件里堆砌业务逻辑，也严禁为了“顺手”重构周边代码。上游 diff 越小，下一次 rebase
  的冲突越少，静默回归也越容易定位。
- 任何新增的上游改动都必须给出「为何无法外置」的理由，并写进提交说明和
  [intrusion-audit.md](intrusion-audit.md) 第 2 节。理由只有“放在这里更方便”时，说明它应该外置。
- 优先复用已有挂载点（`__root.tsx`、`LabsSettingsPanel.tsx`、composer 的 item union），而不是
  新造一层扩展框架。

### 三条绝对红线

1. **零数据库迁移。** 严禁修改或新增 schema、migration 与迁移头。数据目录必须能在 Fork 与官方
   构建之间无损来回切换，回滚时不能要求用户导出或重建数据。
2. **零 Lockfile / 额外依赖侵入。** 优先使用 Node 内置模块和仓库已有依赖，不轻易改动
   `pnpm-lock.yaml` 与 `package.json` 的依赖段。新增依赖需要说明内置模块或现有依赖为何做不了，
   并确认它能进入 npm 发布包。
3. **零上游翻译污染。** 禁止修改 `apps/web/src/i18n/translations/*.json`。所有 Fork UI 文案放在
   `apps/web/src/extensions/i18n/`：由 `gt.fork.config.json` 扫描生成 `en.json`，人工补全
   `zh.json`，再由 `loadForkTranslations.ts` 在上游 catalog 之上合并。这样上游翻译文件可以整份
   采用，rebase 不会产生语言文件冲突。

### 侵入度登记

每次触及上游文件后，必须同步更新两份文档：

- [intrusion-audit.md](intrusion-audit.md)：第 2 节逐文件表（Δ、改动内容、无法外置的理由、风险、
  需要保留的片段），以及第 1、3 节的统计数字。
- [upstream-merge.md](upstream-merge.md)：冲突热点表与 rebase 后核对清单。

只改代码不改登记，等于把下一次 rebase 的排查成本留给别人。

## 二、独立模块拆分、复用性与严谨性

### 固定隔离目录

Fork 代码只落在下列位置，不要为单个功能另起目录：

| 目录                           | 职责                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| `apps/server/src/peer/`        | 服务端扩展：peer 反向代理与 Hub 扩展路由；SSH broker 核心在 `sshBroker/`            |
| `apps/web/src/extensions/`     | 前端扩展，统一由 `HubRootExtensions.tsx` 与 `HubExtensionsSettingsSection.tsx` 挂载 |
| `packages/shared/src/`         | 跨端纯函数，新增能力用独立文件并显式导出（如 `proxyBasePath.ts`）                   |
| `packages/client-runtime/src/` | 连接与运行时 helper，独立文件加导出（如 `rpc/originCredentials.ts`）                |
| `scripts/`                     | 打包、接管与运维脚本（`publish-npm-fork.ts`、`t3-proxy.sh`、`install-fork.sh`）     |

- 新文件命名直接描述职责，不做通用工具桶；一个模块只解决一个问题。
- 跨端共享的规则只写一次。URL 保留 base path、origin 凭证这类逻辑，上游文件只调用导出函数。
- 前端扩展的入口保持单一：路由级组件由 `HubRootExtensions.tsx` 汇总，设置面板由
  `HubExtensionsSettingsSection.tsx` 汇总，新功能挂到这两个文件内部，而不是再改上游组件。

### 纯逻辑与副作用分离

校验、序列化、差异计算、策略判定与路径规范化抽成纯函数模块，副作用留在薄薄的 adapter 里：

- 服务端核心 `apps/server/src/peer/sshBroker/` 同时被 Hub 内置 broker 与独立
  `t3-ssh-broker` 进程加载，因此不能出现只对某一种运行方式成立的假设。
- 前端把同步规则放在 `hubProfileSync.ts`，React 组件只负责订阅与渲染，测试直接打纯函数。
- 纯函数入参完整、返回值可预测，不读环境变量、不碰时钟与随机数；需要时由调用方注入。

### 默认静默退化（Opt-in）

Hub 专属能力必须按需激活：

- 服务端由 `T3CODE_PEER_PROXY=1` 开启；Web 端先探测 `/proxy/env/_enabled`，确认 Hub 可用后
  再发起配对与同步。
- 普通单机或非 Hub 环境下不渲染多余 UI、不发起无效请求、不改变官方默认行为。
- 新增能力默认关闭，开启方式写进 [fork-changes.md](fork-changes.md)，并确认关闭状态下没有任何
  可见副作用。

### 工程严谨性检查项

- 网络请求与流必须有超时、断连清理和体积上限；路径与 URL 先规范化再使用，拒绝 `//`、反斜杠和
  `..` 之类的越界写法。
- 敏感文件（token、主机配置）使用原子写入并设置 `0o600`；日志与报错只输出指纹或掩码。
- 前端异步流程处理卸载中止、并发竞态、水合顺序与冲突合并；同一份设置被多处写入时保留 revision
  语义，冲突按 409 重试而不是覆盖。
- 修改前后都跑 `pnpm exec effect-tsgo vp check <paths>`，并遵守 React Compiler 规则：不在渲染
  中产生副作用，effect 只用于与外部系统同步。

## 三、界面扩展归口与交互规范

### 统一收口到设置 → 实验功能

- Fork 的配置入口只有一处：`Settings → Labs`，由 `HubExtensionsSettingsSection.tsx` 挂载在
  `LabsSettingsPanel.tsx` 末尾。
- 不在官方常规设置页分散入口，不改上游设置页的布局与文案；需要开关时放进 Labs 内部的分组。
- 非 Hub 环境下整个 section 不渲染任何内容，官方安装看到的 Labs 页面保持原样。

### 高频主界面克制

聊天输入框等高频区域只允许极轻量的非侵入增强：

- 当前允许的形态是 `@ssh:` 补全与一个快捷插入按钮，两者都通过扩展模块接入 composer 的
  item union，而不是重写输入框。
- 必须复用 `apps/web/src/components/ui` 的原生组件，不引入新的视觉语言，不覆盖官方设计体系。
- 新增图标、按钮或菜单项前先问：去掉它功能是否仍然可用？能放进弹窗或 Labs 的，不要占用主界面。

### 双语同步流程

新增或修改 `gt` 文案后按顺序执行：

```bash
(cd apps/web && ./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json)
# 人工补全 apps/web/src/extensions/i18n/zh.json 中新增的键
(cd apps/web && ./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check)
pnpm exec vp test run apps/web/src/extensions/i18n/forkTranslations.test.ts
```

`forkTranslations.test.ts` 校验键集一致、值非空与 placeholder 完整。`en.json` 是生成产物，
不要手改；`zh.json` 是唯一手写文件。上游的 `apps/web/src/i18n/translations/` 始终保持不动。

## 四、安全与权限边界

### 服务端权威鉴权

- `/proxy/hub/*` 的管理与写接口必须基于真实的 Hub Session Scope 校验，不能只判断“已登录”。
  例如读取 profile 需要会话，写入 profile 需要 settings 写权限，管理 SSH 主机与 broker 需要
  providers 管理权限。
- 前端只做展示层门控（`permissionAtom`），服务端始终是权威；两者不一致时以服务端返回为准。
- 外部免 Cookie 通道只有一个：`/proxy/hub/ssh/mcp`，且调用方必须持独立 MCP token。不要为方便
  调试再开别的免 Cookie 路径。

### 密钥三不原则

- 不落浏览器：token、私钥、密码不写进 localStorage、URL 或前端状态。
- 不进日志：请求头、命令输出与错误信息统一脱敏，只保留指纹。
- 不进跨机 Profile 同步：Hub profile 只同步可共享的设置，SSH server 的每机 secret 由
  `HubSshMcpSync` 单独写入。

### 高危操作防误触

- 保存前提供预检：连接测试、路径校验、冲突检测都在写入之前完成。
- 只读预览先行：接管、升级、卸载等操作提供 `plan` / `--dry-run`，默认行为是只读。
- 破坏性动作需要二次确认，并在 UI 上说明影响范围；批量操作先展示将要改动的对象清单。

## 五、测试守卫、工具链与文档发版规范

### 回归测试与穷举守卫

- 每个扩展模块配备回归测试，覆盖正常路径与至少一条失败路径；测试放在模块旁边，命名与模块一致。
- 涉及上游结构同步的逻辑必须保留穷举守卫单测。例如 `hubProfileSync.test.ts` 中的
  “covers every key of ServerSettings between the two lists” 会把共享与本地字段的并集与
  `ServerSettings.fields` 对齐，上游新增字段时第一时间失败，而不是静默漏同步。
- 修 bug 时先写能复现的用例；无法稳定复现的，至少在提交说明里写清验证方式。

### 工具链

- 宿主服务管理统一通过 `t3-proxy`，子命令为 `status`、`plan`、`install`、`upgrade`、
  `uninstall`，旧的 `--apply`、`--upgrade` 等 flag 保持兼容。
- 新机安装提供单指令入口 `dist/install.sh`；发布脚本负责把它和 `dist/t3-proxy.sh`、
  `dist/t3-cli.sh`、`dist/t3-ssh-broker.mjs` 一起打进 npm 包。
- 不运行 `t3 update` 或应用内更新器：它们会从上游解析版本并覆盖 Fork 构建。

### 文档与发版

- `docs/fork/` 下所有文档使用简体中文，术语保持一致（环境、链接、接管、broker 等按现有译法）。
- 版本号严格采用 `<upstream>-proxy.<N>`，例如 `0.1.17-proxy.2`。纯 `<upstream>` 会与官方
  `runtime/versions/<version>` 目录冲突，并覆盖回滚所需的二进制。
- 功能、环境变量、端口或 Scope 名称变化时同步更新 [fork-changes.md](fork-changes.md)；行数与
  文件集合变化时同步更新 [intrusion-audit.md](intrusion-audit.md)。

## 六、开发前与合并前速查清单

- [ ] 新增行为是否全部落在 `apps/web/src/extensions/`、`apps/server/src/peer/`、
      `packages/*/src/` 或 `scripts/` 的独立文件里？
- [ ] 上游文件改动是否只有挂载点，且在审计表里写清了无法外置的理由？
- [ ] `git diff --numstat v0.1.17` 的上游文件集合是否与
      [intrusion-audit.md](intrusion-audit.md) 第 2 节一致，schema 与 lockfile 是否零差异？
- [ ] 是否同步了 [intrusion-audit.md](intrusion-audit.md) 与 [upstream-merge.md](upstream-merge.md)？
- [ ] 是否重新生成 `gt` 文案、补齐 `zh.json`，并跑过 `--check` 与 `forkTranslations.test.ts`？
- [ ] 新扩展在非 Hub 环境是否完全静默：不渲染 UI、不发请求、不改变官方默认行为？
- [ ] 网络、文件与异步路径是否处理了超时、体积上限、断连清理、竞态与原子写入？
- [ ] 高危操作是否有预检、只读预览与二次确认？
- [ ] 新模块是否有回归测试，触及上游结构的逻辑是否保留穷举守卫？
- [ ] `pnpm exec effect-tsgo vp check <paths>` 与 `git diff --check` 是否通过，版本号是否带
      `-proxy.N` 后缀？
