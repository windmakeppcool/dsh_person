# 任务拆分（Task Breakdown）

- 依据：`AGENTS.md`（硬约束与完成标准）、`docs/technical-solution.md`（§3 决策、§4 目录、§9 契约、§12 阶段、§13 待验证假设）
- 状态：阶段 0–3 已完成并实测；**2026-12-30 用户变更目标：桌面壳由 Tauri 2 改回 Electron（方便开发）**，桌面端任务（P1-2..P1-6、P4-2..P4-5）改为按 Electron 交付；阶段 4 的 Electron 运行时 staging 与发布路径已验证、安装包待构建；阶段 5 契约测试/升级 CI 工作流/本地破坏演练完成（真实 GitHub 触发待做）
- 原则：每个任务都可独立验收；阶段 0 是风险闸门，未出结论前不进入阶段 1–3 的实现细节

> 措辞说明：下方原始任务表（P1-2..P1-6、P4-2..P4-5 等）保留了最初「Tauri 2 / Rust」的写法；2026-12-30 用户决策将桌面壳改回 Electron，桌面端实现与验收以 `docs/technical-solution.md` §0 及本页「当前进展」表为准（Tauri 代码已移除，dsh Host/UI/契约/冒烟机制保留）。

## 当前进展（2026-12-30 回写）

| 任务 | 状态 | 证据/备注 |
| --- | --- | --- |
| P0-1..P0-5 / G0 | 完成 | 结论已回写 `docs/technical-solution.md` §13 |
| P1-1 | 完成 | 根 package；额外脚本 `build:packages`/`smoke:host`/`sidecar:node`/`test:contract`；允许 esbuild 构建 |
| P1-2 | 完成（Electron） | `apps/desktop` 为 Electron 45.0.0（`src/main.mjs`、`requestSingleInstanceLock`）；Tauri 版已按用户决策移除 |
| P1-3 | 完成（Electron） | 内置加载页 `apps/desktop/src/loading/index.html`；仅加载页 preload 暴露 `host:start`/`host:stop`；主窗口无 preload/nodeIntegration，contextIsolation+sandbox；加载页 CSP meta |
| P1-4 | 完成（Electron） | `apps/desktop/src/dsh-host.mjs`：固定 argv、就绪行解析、60s 超时/早退错误、token 打码、环境白名单、profile 引导；原 Rust 单测随 Tauri 移除，改由 smoke/contract 与 Electron 启动实测验证 |
| P1-5 | 完成（Electron） | 实测 Electron 开发态：加载页→Host 就绪（约 5–8s）→主窗口加载 loopback Web UI；staging runtime + 全新 DSH_HOME 发布路径同样通过 |
| P1-6 | 完成（Electron，部分限制） | 主窗口关闭/before-quit/window-all-closed 终止 Host 进程树（Windows `taskkill /T /F`）；测试中杀整棵 Electron 树后无残留。**限制**：只强杀 Electron main（不带 `/T`）可能遗留 Host（Electron 无 Rust Job Object 等价物） |
| P1-7 | 完成 | 以 Node 跨平台脚本实现 `scripts/smoke-host.mjs`（任务原写 `.ps1/.sh`，等价替换并跨平台）；`pnpm run smoke:host` PASS，token 打码 |
| G1 | 通过（Electron 开发态） | smoke PASS；Electron 启动并加载 Web UI；正常退出/整树终止无残留。受限宿主可用 `DSH_PERSON_USER_DATA`/`DSH_PERSON_LOG`/`DSH_PERSON_RUNTIME_DIR`/`DSH_HOME`（仅排障用） |
| P2-1 | 完成 | `workbench-bundle`：仅 `- insert:` 自有 `workbench-ui` 行；依赖 `link:../workbench-ui`；build 通过 |
| P2-2 | 完成（Electron） | `dsh-host.mjs::ensureProfile` 自动初始化 + 安装 bundle（开发态 pnpm link；发布态直接复制 resources/bundles，不调用 pnpm/网络）；失败返回打码日志与修复命令；smoke 同序列 |
| P2-3 | 完成 | `workbench-ui`：inject 11 项、`./client` 导出、esbuild→`__ModuleLoader__` 包装 CJS、tsc 类型；build/typecheck 通过 |
| P2-4 | 完成 | 插件在启动清单与组合 URL 中被服务（200）；三处 slot 渲染实测；`/plugins/<id>/client.js` 为 404 已勘误 |
| P2-5 | 完成 | 带 bundle 与 UI 的 profile 下 `smoke:host` PASS（开发文档 `docs/upstream-compat.md` 已建立） |
| G2 | 通过 | 两个自有包构建通过；profile 引导自动化可用；三栏 slot 渲染成功 |
| P3-1 | 完成 | 左栏 `sidebar.panellist` 配置化注册待办/笔记/定时任务，保留上游入口；无新增布局键 |
| P3-2 | 完成（有偏差） | `main` keyed slot 注册三面板，左→中切换与原生会话回落实测通过。**偏差**：待办/笔记为 localStorage、定时任务占位，尚未走 `ctx.remote.*`（无已确认 todo/notes Remote 命名空间），不猜 API |
| P3-3 | 完成（有上游限制） | 路径 A：`sidebarRightTabs` + 自有 `workbenchchat` 资源 + `sidebar.right.pane.tab` + `conversation.content` embedded；真实模型发消息流式回复实测通过。**限制**：中栏为工作台面板时 `ui-sidebar-right` 不绑定 surface、右栏收起（仅原生会话在主区时可见右栏 AI 对话），详见技术方案 §7.2/§13.2 |
| P3-4 | 完成 | 主题仅用 `--dsw-alias-*`；locale zh/en；浅/深色与中↔英实测跟随；右栏标签实时切换 |
| G3 | 通过（按三条验收路径） | 左选中→中切换、右栏流式对话、原生会话可用均通过；`smoke:host` PASS。三栏同时并存不成立（上游约束） |
| P4-1 | 完成 | `scripts/fetch-node-sidecar.mjs`：按 engines 锁定 v24.22.3，下载 + SHA256 校验 + 解出 `apps/desktop/binaries/dsh-node-x86_64-pc-windows-msvc.exe`（`--dry-run`/`--force`/缓存）；产物不入库 |
| P4-2 | 完成（Windows unpacked） | `stage-runtime.mjs` + `packages/runtime` 产出 `apps/desktop/runtime`（745.5 MB）；`electron-builder --dir` 生成 `win-unpacked`（1102.2 MB，app.asar 0.03 MB）；**打包后的 `dsh-person.exe` 实测**：从 `resources/runtime` 解析 node/dsh；全新 `DSH_HOME` 下模板初始化（首次约 30–39s）→ bundles 直接复制 → Host 就绪 → 主窗口加载 loopback Web UI；整树 taskkill 后无残留 Host。裁剪未使用依赖待做 |
| P4-3 | 构建完成，安装未实测 | 图标已生成（`apps/desktop/build`）；`electron-builder.yml` 配好 NSIS；`--dir` 与 NSIS 安装包均构建成功（`dist-electron-nsis/dsh-person Setup 0.1.0.exe` 303.9 MB，未签名；本机默认输出目录被系统锁占用，用临时同内容配置改输出目录）；**未执行安装与安装后启动实测** |
| P4-4 | 发布路径实测通过（非严格断网） | 打包产物 + 全新 `DSH_HOME` 实测成功；发布路径不调用 pnpm/网络；严格断网条件与安装版未实测 |
| P4-5 | 完成（本机未签名构建） | 实测：NSIS 安装包 303.9 MB、win-unpacked 1102.2 MB、app.asar 0.03 MB、staging runtime 745.5 MB、dsh deploy 树约 656 MB、Electron 45 exe 约 238 MB、Node zip 36.0 MB、node.exe 89.6 MB；安装后磁盘占用未量测 |
| P5-1 | 完成 | `docs/upstream-compat.md`：基线、契约事实、升级检查清单、变更记录模板 |
| P5-2 | 完成 | `scripts/contract.mjs` + `scripts/contract-ui.mjs` + 根 `test:contract`；实跑 9 PASS / 0 FAIL / 0 SKIP（真实 `DSH_HOME`，含右栏流式对话）；无凭据时 `CONTRACT_SKIP_CHAT=1` 显式 SKIP |
| P5-3 | 部分完成（本地） | `.github/workflows/upgrade.yml`（每周 + 手动触发；失败阻断 PR）；`scripts/upgrade.mjs` 本地查询/`--apply` 在隔离副本验证；真实 GitHub 触发与 PR 创建未执行（无凭据） |
| P5-4 | 完成（本地演练） | `node scripts/contract.mjs --drill`：patch 目标失效、启动参数文法破坏均被契约测试非零退出阻断；记录见 `docs/upstream-compat.md` §5/§6 |

## 0. 总览与依赖

```
P0 可行性探针（闸门 G0）
 ├─▶ P1 最小可运行壳（闸门 G1）
 │     └─▶ P2 workspace 与自有包（闸门 G2）
 │            └─▶ P3 三栏工作台（闸门 G3）
 ├─▶ P4 打包与体积（依赖 P1 完成，可与 P2/P3 并行）
 └─▶ P5 同步流水线（依赖 P1 的 smoke 脚本，可与 P2/P3/P4 并行）
```

规则：

- 每个任务完成后必须满足 `AGENTS.md` §8：受影响包构建通过；涉及启动/依赖/bundle 时 `pnpm run smoke:host` 通过；与 `docs/technical-solution.md` 不一致时先改文档再改代码；新假设写入 §13。
- 阶段 0 的所有探针结论必须回写 `docs/technical-solution.md`（§13 表格改为「已确认」，并修正对应决策），再进入实现。

---

## 阶段 0：可行性探针（最高风险，先做）

| ID | 任务 | 产出/记录位置 | 依赖 | 验收标准 |
| --- | --- | --- | --- | --- |
| P0-1 | 环境基线确认：准备 Node `^24.22.3 \|\| >=26.13.1` 与 `pnpm@11.28.5`，在临时目录安装 `@deepseek-ai/dsh@0.4.0-rc.1`，验证 `dsh --version` 可执行 | 记录到 `docs/technical-solution.md` §13 备注 | — | `pnpm exec dsh --version` 输出 `0.4.0-rc.1`；记录实际 Node/pnpm 版本 |
| P0-2 | profile 初始化与 bundle 安装参数探针：查 `dsh --help`、`dsh profile --help`、`dsh plugin --help` 与 `@deepseek-ai/dsh/profile-boot` 导出，确认「以官方 `web` 模板初始化 `workbench`」「把自有 bundle 加入 profile」的确切 CLI 参数与文件写法 | 记录确切命令与 profile 目录结构（`$DSH_HOME/profiles/workbench`） | P0-1 | 能在临时 `DSH_HOME` 下手工建出 `workbench` profile，并写出可复用的命令序列 |
| P0-3 | 启动与就绪信号实测：用 P0-2 的 profile 在 Windows 上执行 `dsh --profile workbench --no-open --host 127.0.0.1 --port 0`，确认 stdout 存在 `dsh web: http://127.0.0.1:<port>/?token=...`、`--port 0` 生效、不自动开浏览器、URL 返回 HTTP 200、token→Cookie→WS 流程可用 | 记录输出样例（token 打码）与验证结果 | P0-2 | 三条待验证假设（`dsh web: <url>` 稳定信号、`--port 0` Windows 可用、profile 可初始化并装 bundle）在 §13 给出结论 |
| P0-4 | 右栏路径判定：查 `packages/client/ui-conversation`、`ui-chat`、`ui-session` 的导出面与 `ui-sidebar-right` 的 provider 扩展点，判定 §7.3 走路径 A（复用上游对话组件）还是路径 B（`@Remote({mode:'stream'})` 自建面板） | 结论写入 `docs/technical-solution.md` §7.3 与 §13 | P0-1 | 给出 A/B 明确结论及依据（导出的组件名/签名或缺失原因） |
| P0-5 | `dsh.client` 插件与 slot 探针：对照 `packages/client/ui-sidebar/package.json` 确认 `dsh.client.inject` 字段清单、`./client` 导出形态、左/中/右三个 slot 名与可用的 `ctx.remote.<namespace>` 具体函数名 | 记录 inject 清单、slot 名、Remote 函数清单 | P0-1 | 形成供 P2-3/P3 直接照抄的清单，无「待查」项 |

**闸门 G0**：§13 六条假设全部有结论；P0-4 结论确定阶段 3 右栏实现路径；不满足则停下与用户对齐，不进入阶段 1。

---

## 阶段 1：最小可运行壳

| ID | 任务 | 产出文件 | 依赖 | 验收标准 |
| --- | --- | --- | --- | --- |
| P1-1 | 建立 pnpm workspace 根：`package.json`（private、`packageManager: pnpm@11.28.5`、`engines.node`、根依赖 `@deepseek-ai/dsh` 写精确版本 `0.4.0-rc.1`）、`pnpm-workspace.yaml`（`apps/*`、`packages/*`） | `package.json`、`pnpm-workspace.yaml` | G0 | `pnpm install` 成功；`@deepseek-ai/dsh` 版本无 `^`/`~` |
| P1-2 | Tauri 2 应用脚手架与单实例锁：`Cargo.toml`、`tauri.conf.json`（splash 窗口定义、不配置远程域 IPC）、`build.rs`、`main.rs`，接入 single-instance 插件（二实例聚焦已有窗口后退出） | `apps/desktop/package.json`、`apps/desktop/src-tauri/{Cargo.toml,build.rs,tauri.conf.json,src/main.rs}` | P1-1 | `pnpm --filter @dsh-person/desktop tauri dev` 能打开 splash 窗口；重复启动只有一个实例 |
| P1-3 | 内置 splash 页面与最小 capability：静态页展示启动状态/错误；`capabilities/splash.json` 只对内置 splash 页面授予 `host_start`/`host_stop`，主窗口无任何权限；错误区展示最后 50 行 Host 日志（不含 token） | `apps/desktop/splash/index.html`、`apps/desktop/src-tauri/capabilities/splash.json` | P1-2 | capability 文件中无远程域授权；splash 可 invoke 两个 command |
| P1-4 | Host 子进程管理 `host.rs`：spawn 命令固定为 `dsh --profile workbench --no-open --host 127.0.0.1 --port 0`；环境变量白名单；逐行读 stdout，仅以 `dsh web: ` 判定就绪并解析 URL；60s 超时、子进程早退均返回带日志的错误 | `apps/desktop/src-tauri/src/host.rs` | P1-3、P0-3 | 单测覆盖：就绪行解析、超时、早退、非法行忽略；日志中不出现 token |
| P1-5 | 主窗口跳转：就绪后创建加载 `<url>` 的主窗口并关闭 splash；主窗口加载 loopback，不挂任何 capability | `src/main.rs`、`src/host.rs` | P1-4 | 手动启动后主窗口显示 dsh Web UI；WebView 内 WS（`/api/remote.mux`）与 Cookie 正常（若失败回写 §13 并提出方案） |
| P1-6 | 退出清理：窗口关闭/应用退出先 kill Host；Windows 使用 Job Object 兜底防孤儿 Node 进程；异常退出后重启不残留 | `src/host.rs`、`src/main.rs` | P1-5 | 关闭应用后任务管理器中无该 Host Node 进程（含强杀 Rust 进程场景） |
| P1-7 | 启动冒烟脚本：`scripts/smoke-host.ps1` 与 `scripts/smoke-host.sh`（起 Host→抓 `dsh web:` URL→探测 HTTP 200→退出码），根 `package.json` 增加 `smoke:host`；顺带补 `workbench-ui`/`workbench-bundle`/`desktop` 的过滤构建脚本位 | `scripts/smoke-host.{ps1,sh}`、`package.json` | P1-1、P0-2 | `pnpm run smoke:host` 成功退出，日志不打印 token |

**闸门 G1**：`smoke:host` 通过；`tauri dev` 能自动起 Host 并加载 Web UI；退出后无残留 Node 进程。

---

## 阶段 2：workspace 与自有包

| ID | 任务 | 产出文件 | 依赖 | 验收标准 |
| --- | --- | --- | --- | --- |
| P2-1 | `workbench-bundle` 骨架：`package.json`（`dsh.bundle.patch` 指向 `cordis.patch.yml`）、最小 `cordis.patch.yml`（仅保留合法空 patch/自有行，目标 `id` 必须在上游存在）、TS 构建脚本 | `packages/workbench-bundle/{package.json,cordis.patch.yml,tsconfig.json}` | G0、P1-1 | `pnpm --filter @dsh-person/workbench-bundle build` 通过；dsh 能加载该 bundle 不报错 |
| P2-2 | profile 引导 `profile.rs`：检测 `$DSH_HOME/profiles/workbench`，缺失时按 P0-2 结论初始化（`web` 模板为底）并安装 `workbench-bundle`；失败（网络/权限/引擎不匹配）在 splash 给出明确错误与修复命令，不静默降级 | `apps/desktop/src-tauri/src/profile.rs` | P1-4、P0-2 | 全新 `DSH_HOME` 下删 profile 后启动可自动重建；失败分支在 splash 可见 |
| P2-3 | `workbench-ui` 客户端插件骨架：`package.json`（按 P0-5 的 `dsh.client.inject` 清单 + `platform: "web"` + `./client` 导出）、构建脚本、`src/client.tsx` 向三个 slot 注册占位内容 | `packages/workbench-ui/{package.json,src/client.tsx,tsconfig.json}` | P0-5、P1-1 | `pnpm --filter @dsh-person/workbench-ui build` 通过；inject 列表覆盖所有使用的包 |
| P2-4 | 插件加载与 slot 实测：把 `workbench-ui` 加入 profile，验证 `/plugins/<id>/client.js` 被服务、左/中/右占位内容真实渲染 | 记录写入 §13 与 `docs/upstream-compat.md` | P2-1、P2-2、P2-3 | 刷新 Web UI 后三处占位可见；`dsh.client` 注入能拿到中区/右栏 slot 假设确认 |
| P2-5 | 启动链回归：确认带 `workbench-bundle` + `workbench-ui` 的 profile 下 `pnpm run smoke:host` 仍通过 | `docs/upstream-compat.md` 初始记录 | P2-4 | `smoke:host` 通过 |

**闸门 G2**：两个自有包构建通过；profile 引导自动化可用；三栏 slot 占位渲染成功。

---

## 阶段 3：三栏工作台

| ID | 任务 | 产出文件 | 依赖 | 验收标准 |
| --- | --- | --- | --- | --- |
| P3-1 | 左栏功能导航：通过 `ui-sidebar` provider/条目注入工作台模块（待办、笔记、定时任务等，列表配置化）；保留上游会话/工作区入口；不新建宽度/折叠存储键 | `packages/workbench-ui/src/` 左栏模块 | G2 | 左栏显示工作台条目 + 原生入口；宽度/抽屉行为与 `ui-layout` 默认一致 |
| P3-2 | 中栏工作台内容：主区 slot 注册工作台面板，随左栏选中项切换；数据全部走 P0-5 确认的 `ctx.remote.<namespace>` 具体函数；选中原生会话时回落上游会话页 | `packages/workbench-ui/src/` 中栏模块 | P3-1 | 左栏切换 → 中栏切换；原生会话页不受影响；无 JS Proxy 猜服务名 |
| P3-3 | 右栏 AI 对话：按 G0 结论实现路径 A（复用上游对话组件注册到 `ui-sidebar-right` provider）或路径 B（`@Remote({mode:'stream'})` 自建面板：发消息、流式回复、工具调用状态）；宽度行为沿用 `ui-layout` | `packages/workbench-ui/src/` 右栏模块 | P3-1、P0-4 | 右栏能发一条消息并收到流式回复；不新增布局存储键 |
| P3-4 | 主题与国际化：主题用 `ui-theme`、文案用 `locale`；检查依赖均已在 `dsh.client.inject` 声明 | `packages/workbench-ui/src/` | P3-1 | 切换主题/语言时三栏文案与样式跟随；无自建主题系统 |

**闸门 G3**：三条验收路径（左选中→中切换、右栏流式对话、原生会话仍可用）全部通过；`smoke:host` 通过。

---

## 阶段 4：打包与体积（依赖 G1，可与阶段 2/3 并行）

| ID | 任务 | 产出文件 | 依赖 | 验收标准 |
| --- | --- | --- | --- | --- |
| P4-1 | Node sidecar 准备脚本：`scripts/fetch-node-sidecar.{ps1,sh}` 按 `engines.node` 下载官方构建并校验（哈希），输出到 `apps/desktop/src-tauri/binaries/`（已 gitignore）；根脚本 `sidecar:node` | `scripts/fetch-node-sidecar.{ps1,sh}` | P1-1 | 脚本可在干净机器复现下载并校验通过；产物不入库 |
| P4-2 | 打包集成 sidecar：`tauri.conf.json` 增加 `externalBin: dsh-node`；生产模式 spawn 使用 sidecar 路径，开发模式允许系统 Node；保留「系统 Node 优先」可选开关默认关闭 | `tauri.conf.json`、`src/host.rs` | P4-1 | `tauri build` 产物内含 Node 二进制；发布版在无系统 Node 机器上可启动 |
| P4-3 | 安装器配置：NSIS/MSI 打包配置，WebView2 引导安装（`downloadBootstrapper`/`embedBootstrapper` 按体积取舍），图标/标识符定稿 | `tauri.conf.json`、`icons/` | P4-2 | 安装包可安装并首次启动成功；Windows 10 缺 WebView2 时有引导 |
| P4-4 | 离线首启验收：在断网环境安装后首次启动，自动完成 profile 引导并打开窗口，不发起运行时下载 | 验收记录 | P4-2、P2-2 | 断网首启成功；符合「不依赖首启联网」硬约束 |
| P4-5 | 体积量测与如实记录：实测安装包与安装后磁盘占用，按组成部分写入 `docs/technical-solution.md` §8 替换估算值（不虚构数字）；可选与 Electron 桌面端对比 | `docs/technical-solution.md` §8 | P4-3 | §8 中估算全部替换为实测数据 |

**闸门 G4**：安装包在无系统 Node 的 Windows 机器上可安装、离线首启、正常退出无残留进程；体积数据已回写文档。

---

## 阶段 5：上游同步流水线（依赖 P1-7，可与阶段 2/3/4 并行）

| ID | 任务 | 产出文件 | 依赖 | 验收标准 |
| --- | --- | --- | --- | --- |
| P5-1 | 建立 `docs/upstream-compat.md`：记录上游基线 `0.4.0-rc.1`、升级检查项（CLI 参数、profile 初始化、`dsh.client` 字段、patch 目标 `id`、Remote 导出） | `docs/upstream-compat.md` | — | 文件建立并包含基线记录 |
| P5-2 | 契约测试脚本（`scripts/` + 根 script `test:contract`），覆盖 §9.4：`dsh --version`/`profile-boot` 导出；`smoke:host` 就绪行与 HTTP 200；web-app 参数文法；`cordis.patch.yml` 目标 `id` 在上游存在（缺失即失败）；`dsh.client.inject` 可解析且 `/plugins/<id>/client.js` 可构建/服务；Remote 类型重建通过；三栏渲染冒烟（含右栏发消息流式返回） | `scripts/contract.*`、`package.json` | P1-7、P2-1、P2-3 | `test:contract` 全绿；任一检查点失败时脚本非零退出 |
| P5-3 | 升级 CI：定时任务（每周）查询 npm 最新 `@deepseek-ai/dsh` 与 pin 比较；有新版自动开 PR（改精确版本 → 安装 → 跑 `test:contract` → 生成上游变化摘要），人审后合入 | `.github/workflows/upgrade.yml` | P5-2 | 工作流可手动触发一次并产出 PR；契约失败阻断合入 |
| P5-4 | 破坏性变更演练：模拟一次上游破坏性变更（改写 patch 目标 `id` 或启动参数），确认契约测试正确阻断，并记录适配流程 | 演练记录写入 `docs/upstream-compat.md` | P5-3 | 模拟破坏被阻断；流程演练记录完整 |

**闸门 G5**：工程验收（§11）满足：契约测试全绿 + 升级 PR 演练成功（含模拟破坏被阻断）。

---

## 待验证假设 → 任务映射（§13）

| 假设 | 负责任务 |
| --- | --- |
| `dsh web: <url>` 是稳定的就绪信号 | P0-3 |
| `--port 0` 在 Windows 上可用 | P0-3 |
| profile `workbench` 可用官方模板初始化并安装自有 bundle | P0-2、P2-2 |
| `ui-conversation` 组件可独立挂载到右栏 | P0-4（决定 P3-3 走 A/B） |
| `dsh.client` 插件注入能拿到中区/右栏 slot | P0-5、P2-4 |
| WebView 直接加载 `http://127.0.0.1:<port>/?token=...` 能建立 WS 与 Cookie | P1-5 |

## 风险闸门与停止条件

- G0 任一探针失败：停止进入阶段 1，先与用户对齐替代方案（如换右栏路径、调整启动形态），不私自 fork 上游。
- 契约测试失败且只能靠改上游解决：按 `AGENTS.md` §6 停止实现并告知用户。
- 任何任务引入新的「待验证假设」：先写 `docs/technical-solution.md` §13 再继续。
