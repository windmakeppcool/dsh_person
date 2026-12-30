# 上游升级适配记录（Upstream Compatibility）

- 上游：`@deepseek-ai/dsh`（npm，`deepseek-ai/deepseek-harness`）
- 当前基线：`0.4.0-rc.1`（精确 pin 于根 `package.json`，无 `^`/`~`）
- 运行要求：Node `^24.22.3 || >=26.13.1`；`pnpm@11.28.5`；client 子包版本与 dsh 对齐为 `0.4.0-rc.1`
- 原则：上游依赖只读；升级只改版本号与自有包（`packages/workbench-bundle`、`packages/workbench-ui`、`apps/desktop`、`scripts/`）。升级后必须重跑 `pnpm run test:contract` 与 `pnpm run smoke:host`。

## 1. 基线与契约事实（0.4.0-rc.1）

| 主题 | 事实 | 依据 |
| --- | --- | --- |
| CLI 入口 | `node_modules/@deepseek-ai/dsh/lib/bin.js`（`package.json#bin.dsh`）；launcher 语法 `dsh [--profile] <name> [options] [app-args...]`、`dsh plugin --profile <name> <pnpm-args...>` | `@deepseek-ai/dsh/README.md`、`src/args.ts`、本仓库 `scripts/smoke-host.mjs` |
| 就绪信号 | stdout 出现 `dsh web: http://127.0.0.1:<port>/?token=...`；只在 Loader 树稳定且 required-startup 审计通过后发布 | P0-3 实测；`dsh-web-app` README「Readiness」 |
| `--port 0` | 由 OS 分配端口；`--no-open` 不自动开浏览器；`--host` 只接受具体本地地址（拒绝通配） | `dsh --profile workbench --help`，P0-3 实测 |
| profile 初始化 | `dsh --profile workbench --from-default-profile web --help` 新建 profile 后打印 help 退出；`dsh profile` 子命令不存在 | P0-2 实测（`docs/technical-solution.md` §5.1） |
| profile 安装 bundle | `dsh plugin --profile workbench add <工作区包绝对路径>` 以 `link:` 写入 profile `dependencies`，并把包名追加到 `dsh.profile.bundles` | P0-2 实测；本仓库 `profile.rs`、`scripts/lib/dsh.mjs` |
| bundle 依赖写法 | 自有 bundle 依赖自有 UI 必须用 `link:../workbench-ui`；`workspace:*` 在 profile 自身的 pnpm workspace 中不可解析 | P2-1/P2-4 实测 |
| patch 目标 | `cordis.patch.yml` 的 `- id:` 目标必须存在于上游组合树；本仓库仅用 `- insert:` 插入自有行 `{ id: workbench-ui, name: '@dsh-person/workbench-ui' }` | `dsh --profile workbench --dump-default-config` / `--dump-config` |
| `dsh.client` 清单 | 字段 `platform`（`"web"`）、`inject`（客户端包依赖边）、可选 `immediately`/`external`；格式错误会抛错 | `@deepseek-ai/dsh-package-manifest` 的 `parseDshClient`；`docs/technical-solution.md` §7.5 |
| 客户端产物形态 | 浏览器包不是普通 ESM：`lib/client.js` 为 `window.__ModuleLoader__.load({ id, factory: require => { var module = {exports:{}}; ... return module.exports } })` 包装的 CJS；`react` 等基线模块由宿主提供 | 上游 `ui-sidebar/lib/client.js`；自有 `packages/workbench-ui/scripts/build.mjs` |
| 客户端资源路由 | 真实服务地址是启动清单 `window.__DSH_BOOT__.entries[]` 的 `url`，形如 `plugins/??<pkg>/client.js&rev=<hash>`（application 批次组合资源）；`/plugins/<package>/client.js` 单数路径在本版本对自有包与上游包均为 404 | P2-4 实测（`__DSH_BOOT__` 与 200/404 响应） |
| 客户端服务注入 | `dsh.client.inject` 只表达工厂到达顺序/组合边，不是 Cordis 服务注入；Cordis 服务（`slots`/`locale`/`sidebarRight` 等）仍由插件 `export const inject = [...]` 声明 | `ui-sidebar`、`ui-conversation` 源码 |
| 三个 slot | 左栏 `ui-sidebar` 的 `sidebar.panellist`（list，`{ id, order, label }`）；中栏 `ui-layout` 的 `main`（keyed，`conversation` 为保留 key）；右栏 `ui-sidebar-right` 的 `sidebarRightTabs.register(...)` + `sidebar.right.pane.tab`（keyed，session scope，两段式） | P0-5 + P2-4/P3 实测 |
| 右栏对话（路径 A） | `conversation.content` Component Factory 支持 `variant: 'embedded'`；右栏 tab body 已由 `RightbarRoot` 包在 `SessionProvider` 中；用 `renderFactorySlot('conversation.content', {...}, { slots: { views: FixedChatConversationView } })` 复用上游对话 | `ui-subagent/src/client/sidebar-chat/index.tsx`；本仓库 `packages/workbench-ui/src/client/chat.tsx` |
| 右栏绑定条件 | `ui-sidebar-right` 仅在 `ctx.layout.panelInfo.activePanelId === null`（中栏为 Conversation）且存在当前 Session 时绑定 surface；中栏为全局工作台面板时右栏列收起（`RightbarRoot` `visible = activePanelId === null`） | `ui-sidebar-right/src/client/index.ts` L165–186、`RightbarRoot.tsx` L44–50、README「No surface without a session」；P3 实测 |
| 右栏 tab 标题 | `title(address)` 在打开时捕获；实时语言跟随依赖 `sidebar.right.pane.tab.title` seat（本仓库已注册 `key=CHAT_TAB_ID`） | P3 实测 |
| 会话头部 utilities | 空白 hero 阶段不渲染 `conversation.session.header.*`；会话 active 后出现（本仓库的「AI 对话」重开按钮依赖此 seat） | P3 实测 |
| Remote 面 | `ctx.remote.<namespace>` 具体函数（P0-5 清单：`session`、`skills.list`、`workspace`、`directoryPicker`）；事件订阅 `ctx.remote.$on(...)`；访问前 `ctx.remoteAccess.whenAccess(...)` 守卫。todo/notes 暂无已确认的专用 Remote 命名空间 | P0-5；P3-2 实现现状 |
| 组合资源鉴权 | 实测 `/plugins/??...` 组合资源不带 Cookie 也返回 200，而 `/` 不带 Cookie 返回 401；当前记录为上游现状，不在自有包内绕过或放大 | P2-4 实测 |
| `profile-boot` 导出 | `initializeProfileFromDefault`、`prepareProfile`、`runProfile`、`homePatchPath`、`userAgentProfile`、`INSTALL_ANCHOR`、`PROFILE_ROOT_FILENAME`（仅备查；应用内走 CLI，不自建启动树） | P0-2 |
| 桌面壳与运行时 | 2026-12-30 用户决策：桌面壳由 Tauri 2 改回 **Electron 45.0.0**（`apps/desktop/src/main.mjs` + `dsh-host.mjs` + preload）。Electron 45.0.0 内置 Node 为 **24.22.0**，低于 dsh engines 下界 24.22.3，不能充当 dsh 运行时；开发期用系统 Node（本机 v26.15.1），发布期用 `runtime/node/node[.exe]`（Node 24.22.3）。主窗口无 preload、`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`；仅加载页 preload 暴露 `host:start`/`host:stop` | Electron 实测；`electron -e process.versions.node`；Tauri/WebView2 相关约束已随代码移除 |

## 2. 升级检查清单

升级 `@deepseek-ai/dsh` 时按顺序执行（对应任务清单 P5-2/P5-3）：

1. 根 `package.json` 改为新版精确版本；`packages/workbench-ui` 的 `devDependencies` 中 `@deepseek-ai/dsh-*` 同步为同版本；`pnpm install`。
2. `pnpm run build:packages`（`workbench-ui`/`workbench-bundle` 构建 + `tsc --noEmit` 类型检查）通过。
3. `pnpm run smoke:host`：60s 内 `dsh web: http://127.0.0.1:<port>/?token=...`，认证后 `./` 返回 200 `text/html`。
4. `scripts/contract.mjs` 全项通过，重点：
   - `dsh --version` 等于 pin；`@deepseek-ai/dsh/profile-boot` 导出仍存在；
   - `dsh --profile workbench --help` 仍接受 `--no-open`/`--host`/`--port`/`--trusted-host`；
   - `--dump-default-config` 可解析；自有 `cordis.patch.yml` 的 `- id:` 目标仍存在（缺失即失败）；`--dump-config` 含自有 `workbench-ui` 行；
   - `workbench-ui` 的 `dsh.client.inject` 每个包名可解析且声明 `./client`；构建产物存在；启动清单 `__DSH_BOOT__.entries` 含 `@dsh-person/workbench-ui`，其 `url` 返回 200 且以 `__ModuleLoader__.load` 开头；
   - 三栏渲染冒烟（左栏工作台条目、点选后中栏 `[data-workbench-panel]`、原生会话回落、右栏 `AI 对话` 流式回复；模型凭据缺失时可显式 `CONTRACT_SKIP_CHAT=1` 跳过并在输出中标记 SKIP，CI 需提供凭据或 mock provider）。
5. 记录破坏性变更与适配改动到本文件「变更记录」；更新 `docs/technical-solution.md` §13 的新假设与限制。
6. 若失败只能通过改上游解决：停止实现，按 `AGENTS.md` §6 告知用户，不 fork、不 patch 上游。

## 3. 变更记录

| 日期 | 上游版本 | 变更/破坏性 | 适配改动 |
| --- | --- | --- | --- |
| 2026-12-30 | 0.4.0-rc.1 | 建立基线；G0 探针结论回写技术方案 §5/§7/§13 | 无（基线） |
| 2026-12-30 | 0.4.0-rc.1 | P1/P2/P3 实现期间发现：客户端资源真实路由为 `__DSH_BOOT__.entries[].url` 组合 URL；右栏仅在 `activePanelId === null` 时绑定；bundle 依赖需 `link:` | 契约测试与文档使用组合 URL；工作台面板激活时接受上游右栏收起行为并在技术方案记录；`workbench-bundle` 依赖改 `link:../workbench-ui` |
| 2026-12-30 | 0.4.0-rc.1 | 破坏性演练（本地模拟，见第 5 节） | 见第 5 节记录 |

## 4. 本地验证记录（本机环境）

- 环境：Windows（Node v26.15.1 系统、`pnpm@11.28.5`、`@deepseek-ai/dsh@0.4.0-rc.1`、Electron 45.0.0）。历史：迁移前用 Rust 1.101.0 + Tauri 2.13.1 完成阶段 1–3；2026-12-30 起桌面壳改为 Electron，Rust/Tauri 代码与依赖已移除（cargo/rustup 配置不影响本仓库）。
- 说明：本仓库文档 §13 探针环境为 Node v24.22.3；开发期系统 Node 26.15.1 在 `engines.node` 范围内；发布期使用 Node 24.22.3 sidecar/runtime。
- 冒烟：`pnpm run smoke:host` 在临时 DSH_HOME 与真实 DSH_HOME 均 PASS（端口每次不同，token 已打码）。
- 应用（Electron 45.0.0）：开发态实测加载页→Host 就绪→主窗口加载 loopback Web UI（受限宿主需 `--no-sandbox` 与工作区内可写的 `DSH_PERSON_USER_DATA`/`TEMP`）；staging runtime（`apps/desktop/runtime`，745.5 MB，Node 24.22.3 + dsh 0.4.0-rc.1 + bundles）+ 全新 `DSH_HOME` 实测：模板初始化→bundles 直接复制（不调用 pnpm/网络）→Host 就绪→主窗口加载。**打包产物实测**：`electron-builder --dir` 生成 `win-unpacked`（1102.2 MB），`dsh-person.exe`（app.isPackaged=true）从 `resources/runtime` 解析运行时，全新 `DSH_HOME` 下首次启动约 30–39s 完成模板初始化并打开主窗口（页面标题 “DeepSeek Harness”）；整树 taskkill 后无残留 Host。NSIS 目标构建成功：`dsh-person Setup 0.1.0.exe` 303.9 MB（未签名；本机默认 `dist-electron` 输出目录被系统锁占用，改用同内容临时配置输出到 `dist-electron-nsis`），**未执行安装与安装后启动实测**。Electron 正常退出/整树终止会清理 Host；只强杀 main 不带 `/T` 可能遗留 Host（已知限制，见技术方案 §5.2）。

## 5. 破坏性变更演练（P5-4）

目的：确认契约测试在模拟破坏下非零退出并给出明确失败项，而非静默通过。

演练方式（不修改上游文件、不提交破坏）：

1. 在临时副本/临时注入环境变量下运行契约脚本的破坏场景（脚本支持 `CONTRACT_DRILL=patch-target|launch-arg` 等本地自检开关；详见 `scripts/contract.mjs` 头部注释与实际实现）。
2. 场景 A（patch 目标失效）：将自有 `cordis.patch.yml` 临时副本中追加一个不存在的 `- id: __missing_upstream_row__` 目标，契约测试应在「patch 目标 id 存在性」检查失败并非零退出；删除临时副本后恢复全绿。
3. 场景 B（启动参数文法变化）：模拟 `dsh --profile workbench --help` 输出缺少 `--no-open`（通过临时包装脚本/受控 PATH 注入），契约测试应在「web-app 参数文法」检查失败并非零退出。
4. 记录演练输出到本节（日期、场景、失败项、恢复后结果）。

演练结果：见本文件末尾「演练记录」小节（已回填）。

## 6. 演练记录

### 2026-12-30 破坏性演练（本地，P5-4）

- 命令：`node scripts/contract.mjs --drill`（`scripts/contract.mjs` 的 `--drill` 模式；只把破坏后的副本写进 `.cache/contract-drill/`，不修改上游文件、不修改仓库里的 `cordis.patch.yml` 或 `dsh` 安装）。
- 场景 A（patch 目标失效）：在被测 patch 副本追加 `- id: __contract_drill_missing_row__`；子进程运行 `contract.mjs --only patch-targets`，结果 **非零退出**，输出 `FAIL patch-targets — cordis.patch.yml 的 patch 目标 id 在上游不存在：__contract_drill_missing_row__`；演练器判定 **PASS（被阻断）**。
- 场景 B（启动参数文法变化）：把 `dsh --profile workbench --help` 输出中的 `--no-open` 替换为 `--open-by-default` 写入副本，通过 `CONTRACT_HELP_OVERRIDE` 注入；子进程运行 `contract.mjs --only args-grammar`，结果 **非零退出**，输出 `FAIL args-grammar — web-app --help 缺少参数：--no-open`；演练器判定 **PASS（被阻断）**。
- 恢复：不修改真实 patch/上游，直接再跑正常检查即可（无需清理上游状态）；`.cache/contract-drill/` 为 gitignore 临时文件。
- 结论：两类模拟破坏均被契约测试正确阻断（非零退出 + 明确失败项），符合 P5-4 验收。真实上游破坏的适配流程：按 §2 升级检查清单定位失败项 → 只改自有包/文档 → 重跑 contract 与 smoke → 记录本文件。

### 2026-12-30 升级 CI（P5-3，本地可验证部分）

- 工作流：`.github/workflows/upgrade.yml`（每周一 02:00 UTC 定时 + `workflow_dispatch`）：setup pnpm 11.28.5 / Node 24.22.3 → `node scripts/upgrade.mjs --apply` 查询 npm `latest` 并仅在有更高版本时改精确版本、文档变更记录与 PR 正文 → `pnpm install` → `pnpm run build:packages` → `CONTRACT_SKIP_CHAT=1 pnpm run test:contract` → `pnpm run smoke:host` → 任一步失败则不创建 PR；全部通过后推到 `chore/upgrade-dsh-<version>` 并用 `gh pr create` 创建 PR（人工审查后合入）。
- 本地验证：`node scripts/upgrade.mjs`（不带 `--apply`）输出 `current=0.4.0-rc.1`、`latest=0.4.0-rc.2`、`upgrade=true` 且不改文件；在 `.cache/upgrade-sim` 隔离副本执行 `--apply` 验证根/自有包版本号被改写、`docs/upstream-compat.md` 变更记录追加一行、`.cache/upgrade-pr-body.md` 生成。**未执行**真实 GitHub Actions 手动触发与真实 PR 创建（本环境无 GitHub 推送/PR 凭据，且 push 需用户授权）；合入前需在有权限的环境手动触发一次核对。

### 2026-12-30 契约测试执行记录（P5-2）

- 命令：`pnpm run test:contract`（真实 `DSH_HOME`（用户主目录 `~/.dsh`），`workbench` profile 已装自有 bundle）。结果：**9 PASS / 0 FAIL / 0 SKIP**，exit 0。
- 覆盖：`version`（dsh 0.4.0-rc.1 == pin）、`profile-boot`（导出仍在）、`args-grammar`（`--no-open/--host/--port/--trusted-host/--public-url` 文法 + `host.rs` HOST_ARGS 固定且无禁止参数）、`patch-targets`（上游行 240；自有 insert 行进入组合树）、`own-build-types`（两包构建 + `workbench-ui tsc --noEmit`）、`client-inject`（11 项可解析且有 `./client`；构建产物为 `__ModuleLoader__`；运行期 require 仅 `react`、`react/jsx-runtime`）、`smoke-host`（PASS 且无未打码 token）、`host-http-boot`（303→Cookie→200；启动清单 entries=100 且含 `@dsh-person/workbench-ui`；其组合 URL 200 `text/javascript`）、`ui-smoke`（`scripts/contract-ui.mjs`：左栏三入口、点待办/定时任务/笔记切换、回落原生 Conversation、右栏自动打开、真实发消息观察到「深度求索中」→「已完成」+ 回复「收到」、关闭右栏后头部按钮重开；8 项 UI 子检查全 PASS）。
- 无凭据模式：`CONTRACT_SKIP_CHAT=1` 时 `ui-smoke` 中 `right-chat-stream` 打印 SKIP（隔离空白会话时 `header-reopen` 也因上游 hero 不渲染 header 而 SKIP）；不会把跳过当 PASS。
- 说明：真实 `DSH_HOME` 下运行会在用户默认工作区产生测试会话（本次测试会话由 UI 验证创建，未删除）；`contract-ui.mjs` 不打印 token，失败截图/诊断位于 `.cache/contract-ui-fail-*`（gitignore）。
