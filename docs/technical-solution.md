# 个人工作台（dsh × Electron）技术方案

- 状态：阶段 0–3 已实现并实测；**2026-12-30 用户决策将桌面壳由 Tauri 2 改回 Electron（见 §0）**，Electron 开发态与发布运行时 staging 已实测；阶段 4 的 electron-builder 安装包与体积实测、阶段 5 的真实 GitHub 触发待完成；未完成项与限制见 §13 与各节「实现现状」
- 上游基线：`deepseek-ai/deepseek-harness` `0.4.0-rc.1`（MIT，API 预稳定，允许破坏性变更）
- 上游运行要求：Node `^24.22.3 || >=26.13.1`，包管理 `pnpm@11.28.5`

## 0. 架构变更记录（2026-12-30：Tauri → Electron）

用户明确要求「前端界面由 Tauri 切回 Electron，方便开发」，因此本方案自本日起以 **Electron 桌面壳** 为准；此前阶段 1–3 用 Tauri 2.13.1 完成的壳代码已移除，相关实现细节作为历史记录保留在 §13 / `docs/upstream-compat.md`，不再作为约束。

保留不变的决策与约束：

- 业务全部在 dsh Host（Node，`--profile workbench --no-open --host 127.0.0.1 --port 0`）；壳只做单实例、启动/停止 Host、解析就绪行、加载页/主窗口、退出清理。
- Host 只监听 `127.0.0.1`；不传 `--public-url`/`--trusted-host`；不改上游源码；不占用 `desktop` profile。
- 主窗口不获得任何桌面能力（无 preload、`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`，禁止离源导航）；只有内置加载页（`apps/desktop/src/loading/`）通过 preload 暴露 `host:start`/`host:stop`。
- 三栏 UI 全部经自有 client 插件注册到上游既有 slot；不新增布局存储键/主题系统。
- 发布版自带 Node 运行时与 dsh 依赖树（`apps/desktop/runtime/`，由 `scripts/stage-runtime.mjs` 生成）；开发期用系统 Node。注意 Electron 45.0.0 内置 Node 为 24.22.0，低于上游 `engines.node` 下界 24.22.3，**不能**用 `ELECTRON_RUN_AS_NODE` 直接充当 dsh 运行时。
- 上游同步、契约测试、升级 CI、上游兼容记录机制不变。

实现落点（Electron）：

| 层 | 文件 | 说明 |
| --- | --- | --- |
| Electron main | `apps/desktop/src/main.mjs` | 单实例锁、加载页/主窗口、IPC 白名单（`host:start`/`host:stop`）、退出清理、日志 |
| Host 管理 | `apps/desktop/src/dsh-host.mjs` | 运行时解析（开发/发布）、profile 引导、Host 子进程、就绪解析、token 打码 |
| preload | `apps/desktop/src/preload.cjs` | 仅加载页：`contextBridge` 暴露 `window.workbenchDesktop.start()/stop()` |
| 加载页 | `apps/desktop/src/loading/index.html` | 内置静态页，展示启动状态/错误（最后 50 行打码日志）/重试 |
| 打包 | `apps/desktop/electron-builder.yml`、`apps/desktop/build/` | `extraResources: runtime`（node+dsh+bundles）；NSIS 配置；图标 |
| 运行时 staging | `scripts/stage-runtime.mjs`、`packages/runtime/` | `pnpm deploy --prod --legacy --config.node-linker=hoisted` 产出 dsh 依赖树；复制 `runtime/node/node.exe` 与 `runtime/bundles/{workbench-bundle,workbench-ui}` |

> 旧 Tauri 约束（Tauri capability、Job Object、WebView2 数据目录、`DSH_PERSON_WEBVIEW_DIR` 等）已随 Tauri 代码移除，不再适用。Electron 下强制结束 main 进程可能遗留 Host 子进程（详见 §5.2 限制），正常关闭/退出会终止 Host 进程树。

## 1. 需求与硬约束

需求：

1. 后端复用 DeepSeek Harness（dsh），不从零实现 Agent 后端（Agent 循环、模型适配、工具注册、会话持久化均由 dsh 提供）。
2. 桌面壳采用 **Electron**（2026-12-30 由 Tauri 2 改回，方便开发），并得到一个可安装的本地应用；体积目标仍记录但不以牺牲开发效率为代价。
3. 三栏布局：左 = 功能导航，中 = 工作台内容，右 = AI 对话窗口。
4. 能定期从官方 GitHub 同步 dsh 并适配。

由上游调研得到、方案必须遵守的硬约束：

| 编号 | 约束 | 依据 |
| --- | --- | --- |
| C1 | 应用只能通过命名 profile 启动（`dsh <name>` / `dsh --profile <name>`） | `apps/cli/README.md`；`verify-application-entrypoints` 会拒绝 vendored CLI、仅构建/测试入口、进程内直接挂载插件等做法 |
| C2 | `desktop` 这个 profile 名与多个 CLI 行为保留给官方 Electron 桌面端，不能占用 | `apps/cli/README.md` |
| C3 | 上游 API 预稳定，定制必须留在自有 profile / bundle / plugin / patch 层，不改上游源码 | 上游版本说明与 bundle 机制 |
| C4 | dsh 需要 Node 24/26 新版本，用户系统预装率低 | `apps/cli/package.json` 的 `engines.node` |
| C5 | Web 端存在浏览器 trust fence 与 Cookie 鉴权：`Host` 必须是 loopback / bind IP / `trustedHosts`，带 `Origin` 时须同源；Token URL→Cookie 绑定 authority | `packages/client/connection/README.md`、`packages/host/authentication-token/README.md` |
| C6 | 桌面壳 IPC 只应对可信页面开放；给远程来源开放 Node/桌面 API 风险高（远程页面可调桌面命令）。Electron 下通过主窗口无 preload + `nodeIntegration:false` + `contextIsolation:true` + `sandbox:true` 隔离 | Electron 安全建议；C6 在 Electron 方案中的对应约束 |
| C7 | 官方 Electron 桌面端的实现是「Electron 壳 + 完整 dsh Web 应用」，其 Node Host 以共享 profile runner 子进程方式启动 | `apps/desktop/README.md` |

## 2. 方案总览

形态：**Electron 壳 + Node 运行时（sidecar）运行 dsh Host + 复用 dsh Web UI + 自有 client 插件实现三栏工作台**。

```
┌──────────────────────── Electron 应用（main 主进程，Node）───────────────────────┐
│ 窗口 A：内置加载页 loading/index.html（file://，仅此页有 preload）              │
│   └─ window.workbenchDesktop.start()/stop() → ipcMain host:start / host:stop    │
│ 进程管理：单实例锁 → ensureProfile → spawn → 解析 stdout "dsh web: <url>" →     │
│           就绪 → 打开主窗口 → 关闭加载页；退出/窗口关闭时终止 Host 进程树       │
└───────────────┬───────────────────────────────────────────────────────────────┘
                │ 子进程（Node：开发期系统 node；发布期 runtime/node/node.exe）
                ▼
┌────────────── dsh Host（Node，profile = workbench）──────────────────────────┐
│ node <dsh bin.js> --profile workbench --no-open --host 127.0.0.1 --port 0     │
│  ├─ webserver + token 鉴权（一次性 launch token → 签名 Cookie）               │
│  ├─ Typert API Gateway（/api、/api/remote.mux WS）                            │
│  ├─ base + web-app bundle 行（agent、工具、会话、sqlite 等）                   │
│  └─ 自有 bundle：workbench-bundle（host 侧 patch / 服务）                      │
└───────────────┬───────────────────────────────────────────────────────────────┘
                │ 同源 HTTP + WebSocket（http://127.0.0.1:<port>）
                ▼
┌──────────── 窗口 B（Electron renderer，加载 http://127.0.0.1:<port>/?token=…）──┐
│ dsh Web UI（React 插件体系）                                                    │
│  ├─ ui-layout  AppFrame：左栏 / 中区 / 右栏                                     │
│  ├─ 自有 client 插件 workbench-ui：左功能导航、中工作台面板、右 AI 对话面板       │
│  └─ 上游 ui-chat / ui-conversation / ui-session 等                               │
└──────────────────────────────────────────────────────────────────────────────────┘
```

核心思路：**Electron main 只做「进程管理 + 窗口 + 启动顺序」，不承载业务逻辑；所有 UI 与业务全部由 dsh 自己通过 loopback 提供**。这样：

- 天然满足 C1（走 profile 启动）、C3（定制在自有 bundle / client 插件里）。
- 天然绕开 C5：renderer 直接以 `http://127.0.0.1:<port>` 为源访问，Host 是 loopback，Origin 同源，Cookie 与 WS 全部按上游设计工作，不需要任何代理或自建认证。
- 天然满足 C6：主窗口不挂 preload、`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`，页面无法调用任何 Electron/Node API；只有内置加载页通过 preload 暴露 `host:start`/`host:stop`。主窗口 `setWindowOpenHandler` 拒绝新窗口（外部链接交给系统浏览器），`will-navigate` 阻止离开 loopback origin 的导航。
- 代价：Electron 自带 Chromium 使安装包/安装体积显著大于 Tauri 方案（体积数字见 §8），这是为开发便利接受的权衡。

## 3. 关键决策

| 编号 | 决策点 | 结论 | 放弃的备选与原因 |
| --- | --- | --- | --- |
| D1 | 桌面壳 | **Electron 45（2026-12-30 用户决策改回，方便开发）** | Tauri 2（Rust + 系统 WebView）：开发/Rust 工具链成本高，已实现后按用户要求移除 |
| D2 | 前端形态 | 复用 dsh 自带 Web UI，通过自有 client 插件改造成三栏工作台 | 独立前端消费 Typert Remote：需要自行重建会话、流式、文件预览、终端、布局等全部能力，同步成本高，且 `api-remotes` 能力集在构建期固定，跨版本容易断 |
| D3 | Host 启动方式 | Electron main 以 Node 子进程启动 dsh CLI：`node <dsh bin.js> --profile workbench --no-open --host 127.0.0.1 --port 0`（等价 `dsh ...`） | 自建 Cordis 启动树 / 进程内挂载：违反 C1；`desktop` profile：违反 C2 |
| D4 | Node 运行时 | 发布版随包携带 Node 24.22.3（`runtime/node/node[.exe]`，来自 `scripts/fetch-node-sidecar.mjs`，SHA256 校验）；开发期用系统 Node。Electron 45 内置 Node 为 24.22.0，低于 engines 下界，不能充当 dsh 运行时 | 仅依赖系统 Node：命中率低（C4）；首启联网下载：离线不可用；用 Electron 内置 Node：版本不满足 engines |
| D5 | 加载方式 | 内置加载页（Electron `BrowserWindow` + preload）→ main 启动 Host → 解析就绪输出 → 主 `BrowserWindow` 加载 `dsh web: <url>` | 反代 dsh 到 file:///自定义协议：跨源触发 C5 的 trust fence 与 SameSite Cookie 问题；仿 Desktop 私有 credential：需要额外 host 包与 Cookie 注入，首版收益低 |
| D6 | 鉴权 | 沿用上游 token URL → Cookie 流程（同浏览器） | 首版不引入私有认证 provider；演进项见 §6.3 |
| D7 | 三栏实现 | 全部通过自有 client 插件注册到 `ui-layout` 的三个 slot；右栏对话首选复用上游会话组件，不可导出时回退自建面板（§7.3） | 直接改上游 UI 源码：违反 C3 |
| D8 | 上游同步 | `@deepseek-ai/dsh` 以 npm 精确版本依赖，不 vendor、不 fork；自有代码全部是独立包；CI 自动升级 + 契约测试 | git submodule 携带上游源码：容易被诱惑改上游，diff 噪音大 |
| D9 | profile 命名 | `workbench` | `desktop` 被保留（C2） |
| D10 | 数据目录 | 使用默认 `$DSH_HOME`，与 CLI 共享数据 | 自定义数据目录：会与 `dsh` CLI 割裂，且不必要 |

## 4. 目录结构

```
dsh_person/
├─ AGENTS.md                       # 模型/Agent 开发约定
├─ docs/
│  ├─ technical-solution.md        # 本文档
│  └─ upstream-compat.md           # 上游升级适配记录（执行时建立）
├─ package.json                    # pnpm workspace 根
├─ pnpm-workspace.yaml
├─ apps/
│  └─ desktop/                     # Electron 应用
│     ├─ package.json              # main: src/main.mjs；electron / electron-builder
│     ├─ electron-builder.yml      # NSIS + extraResources: runtime
│     ├─ build/icon.ico            # 应用图标
│     ├─ binaries/                 # Node sidecar（sidecar:node 生成，不入库）
│     ├─ runtime/                  # stage:runtime 产物（node/dsh/bundles，不入库）
│     └─ src/
│        ├─ main.mjs               # Electron main：单实例、窗口、IPC 白名单、退出清理
│        ├─ dsh-host.mjs           # 运行时解析、profile 引导、Host 子进程/就绪/清理
│        ├─ preload.cjs            # 仅加载页：暴露 window.workbenchDesktop.start()/stop()
│        └─ loading/index.html     # 内置加载页（状态/错误/重试）
├─ packages/
│  ├─ workbench-bundle/            # dsh bundle：dsh.bundle.patch 指向 cordis.patch.yml
│  │  ├─ package.json
│  │  ├─ cordis.patch.yml
│  │  └─ src/                      # host 侧插件（如需）
│  ├─ workbench-ui/                # dsh client 插件（package.json 含 dsh.client）
│     ├─ package.json
│     └─ src/client/index.tsx      # 三栏工作台 UI
│  └─ runtime/                     # 发布用 dsh 运行时打包锚点（pnpm deploy filter 目标）
└─ scripts/
   ├─ fetch-node-sidecar.mjs       # 按 engines.node 下载并校验 Node 二进制（P4-1）
   ├─ stage-runtime.mjs            # pnpm deploy + node + bundles → apps/desktop/runtime
   ├─ build-packages.mjs           # 构建 workbench-ui / workbench-bundle
   ├─ smoke-host.mjs               # 启动冒烟：起 profile、抓 URL、认证后探测 HTTP 200
   ├─ contract.mjs                 # 契约测试入口（P5-2）
   ├─ contract-ui.mjs              # Playwright + 系统 Edge/Chrome 的 UI 冒烟
   ├─ upgrade.mjs                  # npm 新版检查 / --apply 改写版本与 PR 正文
   └─ lib/dsh.mjs                  # 脚本共享的 dsh CLI/profile 定位与引导
```

说明：

- 上游代码**不进仓库**：`@deepseek-ai/dsh` 作为 npm 依赖安装（in-box bundle 由运行中的 dsh 安装解析），自有包装进 profile 的 `node_modules`。
- `packages/workbench-bundle` 是 dsh bundle 包形态：`dsh.bundle.patch` 指向 `cordis.patch.yml`，可提供 patch 行与 host 侧服务。
- `packages/workbench-ui` 是 browser 插件包形态：`package.json` 的 `dsh.client` 声明 `inject` 与 `platform: "web"`，导出 `./client`。

## 5. 启动与生命周期

### 5.1 首次启动（引导）

1. 检查 `$DSH_HOME/profiles/workbench` 是否存在，不存在则初始化：
   - 以官方模板 `web` 为底（base + web-app），生成 profile 目录。
   - 初始化：`dsh --profile workbench --from-default-profile web --help`（命中 `--from-default-profile` 时按模板新建 profile，随后打印 help 退出；profile 目录出现在 `$DSH_HOME/profiles/workbench`，`dsh.profile.bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]`）。
   - 安装自有 bundle：`dsh plugin --profile workbench add <工作区内的 bundle 包目录>`（内部调用 pnpm，自动把 `link:` 依赖写入 profile `package.json` 的 `dependencies`，并把包名追加进 `dsh.profile.bundles`）。
   - profile 目录实测文件：`package.json`（`dsh.profile.bundles` + `dependencies`）、`cordis.yml`（空根配置，恒被重写）、`cordis.patch.yml`（用户层，默认 `[]`）、`node_modules`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`.plugin-manager`。
   - 编程等价物（仅备查，应用内仍走 CLI 序列、不自建启动树）：`@deepseek-ai/dsh/profile-boot` 导出 `initializeProfileFromDefault`、`prepareProfile`、`runProfile`、`homePatchPath`、`userAgentProfile`、`INSTALL_ANCHOR`、`PROFILE_ROOT_FILENAME`。
2. 引导失败（网络、权限、引擎不匹配）时在加载页上给出明确错误与修复命令，不静默降级。

> 注意：`dsh profile` 子命令不存在（实测报 `profile "profile" does not exist`）；帮助应查 `dsh --help`（launcher）、`dsh plugin --help`（插件管理，透传 pnpm 参数）、`dsh --profile <name> --help`（app 参数）。以上命令为 P0-2 实测序列，阶段 1 由 `scripts/smoke-host` 固化；不得凭猜测写进代码。

**实现现状（Electron，已实测）**：

- `apps/desktop/src/dsh-host.mjs`：`resolveRuntime()` 定位运行时——开发期用系统 `node`（或 `DSH_PERSON_NODE`）与仓库 `node_modules/@deepseek-ai/dsh/lib/bin.js`；发布期用 `process.resourcesPath/runtime` 下的 `node/node[.exe]` 与 `dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`（可用 `DSH_PERSON_RUNTIME_DIR` 强制指定，用于开发态验证发布行为）。`ensureProfile()` 先检查 `$DSH_HOME/profiles/workbench/package.json`，缺失时执行模板初始化命令。
- bundle 安装：**开发期**执行 `dsh plugin --profile workbench add <workspace>/packages/workbench-bundle`（pnpm link，便于改 UI 后刷新即生效）；**发布期**（`packaged=true`，资源目录）把 `runtime/bundles/workbench-bundle` 与 `runtime/bundles/workbench-ui` 的真实文件复制到 profile 的 `node_modules/@dsh-person/`，并更新 profile `package.json` 的 `dependencies`（`link:`）与 `dsh.profile.bundles`——不调用 pnpm、不访问网络，支持离线首启。已用 `DSH_PERSON_RUNTIME_DIR=apps/desktop/runtime` + 全新 `DSH_HOME` 实测：模板初始化 + 直接复制安装 + Host 就绪 + 主窗口加载全部成功。
- 子命令以 `runtime.node <dsh bin.js> ...` 调用（等价于 `dsh` CLI 的 bin 入口）；`pnpm run smoke:host` 用 `scripts/lib/dsh.mjs` 的同一序列做开发侧冒烟；没有自建 Cordis 启动树。
- 发布运行时来自 `scripts/stage-runtime.mjs`：`pnpm deploy --prod --legacy --config.node-linker=hoisted` 产出 dsh 依赖树（本机实测 ~656 MB），加上 Node sidecar 与自有 bundles，`apps/desktop/runtime` 本机实测 745.5 MB（未压缩）。Electron 45.0.0 内置 Node 为 24.22.0，低于上游 engines 下界，故仍需独立 Node 24.22.3 运行时。

> 尚未验证：electron-builder 安装包构建与安装后首启（见 §13）；`pnpm deploy` 产物中对未使用上游 bundle 的裁剪；跨平台（仅 Windows 实测）。

### 5.2 启动时序

```
Electron main（Node）
  ├─ 单实例锁（requestSingleInstanceLock；第二实例触发 second-instance 聚焦已有窗口后退出）
  ├─ 创建加载页 BrowserWindow（file://loading/index.html，仅此页挂 preload）
  ├─ 加载页调用 window.workbenchDesktop.start() → ipcMain.handle('host:start')
  ├─ resolveRuntime → ensureProfile → spawn(node, [dsh bin.js, ...HOST_ARGS])
  │     env: 白名单 + DSH_HOME；PATH 前置 runtime node 目录；不继承 ELECTRON_RUN_AS_NODE/DSH_* 等
  ├─ 逐行读 stdout/stderr
  │     ├─ 匹配 "dsh web: <url>" → 解析出 http://127.0.0.1:<port>/?token=...
  │     ├─ 60s 未就绪 → kill 子进程树，拒绝 host:start（错误附最后 50 行打码日志）
  │     └─ 子进程提前退出 → 同上
  ├─ 创建主 BrowserWindow 加载就绪 URL（无 preload / nodeIntegration:false / contextIsolation / sandbox）；关闭加载页
  └─ 主窗口关闭 / window-all-closed / before-quit → 终止 Host 进程树 → 退出 Electron
```

要点：

- `--port 0` 由 OS 分配空闲端口，避免与 3080 或用户自己的 `dsh web` 冲突。
- `--host 127.0.0.1` 只监听回环；不传 `--public-url`、不传 `--trusted-host`。
- `--no-open` 阻止 dsh 自己打开系统浏览器。
- 就绪判定**只依赖** `dsh web: <url>` 这一上游稳定输出（实测格式 `dsh web: http://127.0.0.1:<port>/?token=<token>`），不靠轮询端口猜。
- 子进程就绪后崩溃：当前仅记录日志并清空句柄，主窗口保持显示（未实现「Host 已退出」遮罩/重启按钮；需关闭应用重开）。自动化检测为后续项。
- 强杀兜底：Electron 无 Rust Job Object 等价物；正常关闭/退出时会 `taskkill /pid <host> /T /F`（Windows）或 kill 进程组（POSIX）终止 Host 进程树。**已知限制**：若 Electron main 被外部强杀（如 `taskkill /PID <main> /F` 不带 `/T`），Host 子进程可能遗留，需手动清理；后续可加 watchdog/Job Object 辅助模块或启动时清理自家孤儿进程。

**实现现状（Electron，已实测）**：

- 启动参数：`node <dsh bin.js> --profile workbench --no-open --host 127.0.0.1 --port 0`（`dsh-host.mjs::startHost` 固定 argv；无 `--public-url`/`--trusted-host`）。就绪行正则只接受 `http://127.0.0.1:<port>/?token=<token>`；60s 超时与子进程提前退出都 reject 并附最后 50 行打码日志。
- 环境变量白名单（`dsh-host.mjs::buildEnv`）：与之前 Rust 实现一致（Windows 仅 SYSTEMROOT/WINDIR/PATH/PATHEXT/COMSPEC/TEMP/TMP/USERPROFILE/APPDATA/LOCALAPPDATA/HOMEDRIVE/HOMEPATH/SYSTEMDRIVE/PROGRAMDATA/PROGRAMFILES*/NUMBER_OF_PROCESSORS/PROCESSOR_ARCHITECTURE/OS + DSH_HOME；POSIX PATH/HOME/USER/LOGNAME/LANG/LC_ALL/TMPDIR/SHELL + DSH_HOME），不继承 `ELECTRON_RUN_AS_NODE` 等桌面变量。
- 加载页（`apps/desktop/src/loading/index.html`）通过 `window.workbenchDesktop.start()/stop()`（preload `contextBridge`）调用 `ipcMain.handle('host:start'/'host:stop')`；失败展示错误与打码日志并可重试。设置加载页 CSP meta（`default-src 'none'; style-src/script-src 'unsafe-inline'`）。
- 主窗口：`BrowserWindow` 无 preload、`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`、`webSecurity:true`；`setWindowOpenHandler` 拒绝新窗口（http/https 用系统浏览器打开）；`will-navigate` 阻止离开就绪 URL origin。主窗口标题随 dsh 页面变化。
- 单实例：`app.requestSingleInstanceLock()`；第二实例退出并触发 `second-instance` 聚焦已有主窗口/加载页（本机 Electron 实测窗口与 Host 均唯一——已用 dev 模式启动验证；第二实例退出由 `requestSingleInstanceLock` 语义保证）。
- 清理：主窗口 `closed` → `stopHost()` + `app.quit()`；`before-quit` 再次 `stopHost()`；`window-all-closed` → `app.quit()`；`stopHost()` 在 Windows 用 `taskkill /pid <pid> /T /F` 终止 Host 进程树。实测（Electron 45.0.0 dev 模式）：正常启动→加载页→Host 就绪（约 5–8s）→主窗口加载 loopback URL；`taskkill /PID <electron main> /T /F` 后无残留 Host；`--no-sandbox` 仅在受限宿主环境测试时需要（主进程默认保持 sandbox）。
- 日志：`apps/desktop/src/main.mjs::appLog` 追加到 Electron `userData/desktop.log`（可用 `DSH_PERSON_LOG` 覆盖），所有行经 `redact()`；实测日志无 token。`DSH_PERSON_USER_DATA` 可覆盖 userData（测试/受限环境）。
- 开发态启动：`pnpm --filter @dsh-person/desktop dev`（`electron .`）；Windows 下需系统 Node 满足 `engines.node`（本机 Node v26.15.1）。发布态由 `electron-builder.yml` 的 `extraResources: runtime` 提供 Node 24.22.3 与 dsh 依赖树；staging 产物本机实测能独立启动（见 §5.1）。
- **尚未完成/未验证**：electron-builder 的 `--dir`/NSIS 安装包实际构建结果与安装后首启（见 §13）；跨平台未测；就绪后 Host 崩溃提示/重启；强杀 main 时 Host 孤儿兜底。

P0-3 实测样例（Windows，token 已打码）：

```
[stdout] +5105ms dsh web: http://127.0.0.1:6034/?token=<REDACTED>
READY port=6034 ms=5106
# 首次请求就绪 URL：303 → 设 Cookie（Max-Age/Path/Expires/HttpOnly/SameSite）→ location=./ 
# 带 Cookie 请求 ./：200，content-type: text/html; charset=utf-8，响应体 ~52 KB（<!doctype html>）
# 另一轮复测：port=6064，/api/remote.mux WebSocket upgrade → 101
```

官方依据（`@deepseek-ai/dsh-web-app/README.md`「Readiness」）：URL 行与浏览器打开只在 Loader 树稳定且 required-startup 审计通过后发布；可选插件失败不抑制就绪；就绪时组合 JS 与 sourcemap 尚未物化（首屏请求时再生成，就绪超时预算需留余量）。

### 5.3 profile 与 patch 的归属

| 层 | 内容 | 归属 |
| --- | --- | --- |
| 官方模板 `web` | base + web-app 的全部默认行 | 上游 |
| `workbench-bundle` | 我们的 patch（改端口策略、注入工作台相关配置、插入自有 host 服务） | 本仓库 |
| profile `cordis.patch.yml` | 用户级覆盖（默认 `[]`，留给高级用户） | 用户/本仓库模板 |
| `--patch` overlay | 开发调试用，不进入发布 | 开发期 |

规则：**patch 会替换目标行的整个 `config`**，需要重述完整配置键；因此我们的 patch 要尽量小、只针对自有行，避免与上游默认值纠缠。

## 6. 安全与鉴权

### 6.1 首版

- Host 仅监听 `127.0.0.1`，端口随机。
- 启动 token 只在 Electron main 内存（等待就绪）、加载页与主窗口加载的 URL 中出现；不写入诊断日志、错误提示或应用输出（`redact()` 打码，日志与 `contract-ui.mjs` 均有校验）；Host 进程退出即失效。
- 主窗口**不挂 preload**，`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`、`webSecurity:true`，加载 loopback 后页面无法调用任何 Electron/Node API；只有内置加载页（`file://`）通过 preload 暴露 `host:start`/`host:stop` 两个 IPC。`will-navigate` 阻止离源导航，`setWindowOpenHandler` 拒绝新窗口。
- 环境变量白名单化，避免把 Electron/桌面进程的敏感变量（如 `ELECTRON_RUN_AS_NODE`）泄给 Host 子进程；主进程日志对 token 打码。
- 加载页设置 CSP meta（无远程资源，仅内联脚本/样式）；用户数据目录默认 Electron `userData`，不与其他 Electron 应用共享；测试可用 `DSH_PERSON_USER_DATA` 覆盖。

### 6.2 已验证的边界

- 同一 hostname 下 Cookie 可以跨端口发送，所以以后有多个本地 Host 时要注意 authority 数量上限（上游实现有 16/17 个上限）。
- 上游 `/api/remote.mux` 每个 API Peer 只允许一个 WebSocket，重复 attach 返回 409；主窗口刷新要按上游的重连退避处理。

### 6.3 演进项（不阻塞首版）

若需要「窗口中完全不出现 token」：可仿官方 Electron 桌面端，在自有 bundle 中挂载一个私有 credential provider（参考上游 `apps/desktop` 与 `apps/desktop-host` 的 Host 侧实现），由 Electron main 生成随机 credential 并通过私有通道注入，Host 直接创建 owner Peer。代价是额外维护 host 包与 Cookie 注入逻辑，收益是隐藏 token。等上游该路径稳定后再评估。

## 7. 三栏工作台 UI

### 7.1 左栏：功能导航

- 通过自有 client 插件向 `ui-sidebar` 注入 provider / 条目（工作台模块：待办、笔记、定时任务等，列表配置化）。
- 左侧宽度、折叠 rail、响应式抽屉沿用 `ui-layout` 默认行为，不另起一套。
- 保留 dsh 自带的会话/工作区入口，避免丢失原生能力。

**实现现状（P3-1，已完成）**：`packages/workbench-ui/src/client/index.tsx` 用 `ctx.slots.inject('sidebar.panellist', ...)` 注册 `workbench.todo`（order -30）、`workbench.notes`（-20）、`workbench.schedule`（-10），条目来自 `panels.ts` 的 `WORKBENCH_PANELS` 配置数组；图标为内联 SVG（`{size, active}`）。实测与上游「插件 / 自动化任务 / 更多」以及会话/工作区入口并存；未新增宽度、折叠或布局存储键。

### 7.2 中栏：工作台内容

- 在主内容 slot 注册自有面板；面板内容随左栏选中项切换。
- 面板通过 Typert Remote 取数据（`ctx.remote.<namespace>`），不直接解析 Host 内部数据结构。
- 与 dsh 原生会话页并存：左栏选中「工作台」时显示工作台面板，选中原生会话时显示原生会话。

**实现现状（P3-2，部分完成）**：`ui-layout` 的 `main` keyed slot 注册了 `workbench.todo` / `workbench.notes` / `workbench.schedule` 三个面板（key 与左栏条目 id 相同），左栏点选 → 中栏切换、点选原生会话/新会话 → 回落上游 Conversation，均已浏览器实测并保留 `conversation` 保留键不动。数据当前是**浏览器端本地存储/占位**：待办（增删改、勾选、未完成计数）与笔记（纯文本）写入 `localStorage` 的 `dsh.workbench.todos.v1` / `dsh.workbench.notes.v1`；定时任务面板为占位并明确标注尚未接入 Host。未调用任何 Remote、未用 JS Proxy、未猜服务名。**偏差**：P3-2 原验收要求“数据全部走 `ctx.remote.<namespace>` 具体函数”，目前 G0 确认的 Remote 清单中没有 todo/notes 专用命名空间，因此该项未满足，需后续在自有 bundle 增加 Host 侧 Remote（或接入上游 `schedule` 等已存在命名空间）后回填；本版不虚构 API。

**上游约束（关键）**：`ui-sidebar-right` 只在 `ctx.layout.panelInfo.activePanelId === null`（即中栏为 `conversation`）且有当前 Session 时绑定右栏 surface；中栏切到任何全局工作台面板时右栏列收起。因此当前版本下「中栏工作台面板 + 右栏 AI 对话」不能同时显示；选中原生会话时右栏 AI 对话恢复。已实测并记录在 `docs/upstream-compat.md`。不改上游、不自建布局系统的前提下，这是上游既定行为；若产品要求始终三栏并存，需要与用户重新对齐设计（可选方向：把待办/笔记做成右栏 tab、或调整中栏以 Conversation 为宿主、或在上游提供官方扩展点后再实现），本仓库不通过修改上游或私有布局存储键绕过。

### 7.3 右栏：AI 对话窗口

**G0 结论（P0-4）：走路径 A（复用上游对话视图），不启用路径 B。**

依据与落地范式（供 P3-3 照抄）：

- `packages/client/ui-conversation` **不导出**可独立挂载的 Chat 组件（原假设「可独立挂载」表述不成立）；它经 `conversation.content` Component Factory 渲染，工厂支持 `variant: 'embedded'`。
- 注册入口：`ui-sidebar-right` 的 `sidebarRightTabs.register(...)` + `sidebar.right.pane.tab`（keyed，session scope，两段式）；`RightbarRoot` 已自带 `<SessionProvider session={view.reference}>`，tab body 自动获得 session 标准 props（已知限制：无 session 时无 surface）。
- 渲染：`renderFactorySlot('conversation.content', { variant: 'embedded', ... }, { slots: { views: FixedChatConversationView } })`（`FixedChatConversationView` 内部 `renderSlot('conversation.session', { view: 'chat' })`），即上游 `ui-subagent` 已使用的组合写法；若渲染位置拿不到所需 session，用 `ui-slots` 的 `SessionProvider session={reference}` 显式包一层。

回退路径 B（仅当阶段 2/3 实测该工厂无法在右栏渲染时启用）：以 `@Remote({ mode: 'stream' })` 流式 API 自建轻量对话面板，消费同一会话服务；发送消息、接收流式回复、展示工具调用状态。

右栏宽度与行为沿用 `ui-layout`（首次打开 45% viewport，上限 70%，中区需保留 400px 时先压缩右栏到 300px 再关闭）。不新增布局存储键。

**实现现状（P3-3，路径 A 已完成并实测）**：`packages/workbench-ui/src/client/chat.tsx` 注册自有 `workbenchchat` 资源协议（地址 `dsh-resource://workbenchchat/session/<sessionId>`）、`sidebarRightTabs` 类型（`kind: 'workbenchchat'`，priority `extension`）与 `sidebar.right.pane.tab` body；body 直接使用右栏已绑定的 session 标准 props，计算 `phase/hero` 后 `renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero, onWorkspaceSelected }, { slots: { views: FixedChatConversationView } })`，复用上游对话（含输入框、流式渲染、工具状态、用量）。另注册 `sidebar.right.pane.tab.title` 以实时跟随语言，以及 `conversation.session.header.utilities` 的「AI 对话」按钮用于关闭后重开；自动打开按 `ctx.sidebarRight.mounted` + `openTabs` + 重试实现（见 `docs/upstream-compat.md` §1 与 `ui-report.md` §5.4）。实测（真实 `DSH_HOME` 的 workbench profile，模型 DeepSeek-V4.1-Flash）：右栏输入消息后流式返回成功（1s「深度求索中」→ 3s 完成并显示回复与用量），关闭→按钮重开、刷新恢复、切换会话跟随均通过；未新增布局存储键。

**限制**：① 中栏为工作台面板时右栏不显示（上游 `ui-sidebar-right` 约束，见 §7.2）；② 右栏需要当前 Session（空白会话由自动打开兜底，无 Session 时无 surface）；③ 会话头部重开按钮在 blank hero 阶段不渲染（上游不提供 header utilities），active 后出现。

### 7.4 主题与国际化

- 主题用 `ui-theme`，文案用 `locale`，不自建主题系统。

**实现现状（P3-4，已实测）**：`styles.ts` 的颜色全部取 `--dsw-alias-*` 变量（浅/深色下待办面板、输入框、标题计算样式跟随；在隔离 home 下验证，未改用户主题设置）；`ctx.locale.register('workbench', { zh, en })` 并在所有自有 slot 注册传 `locale: NS`，左栏、三面板、头部按钮与右栏标签在中↔英切换后即时跟随（右栏标签通过 `sidebar.right.pane.tab.title` 实现实时切换）。`dsh.client.inject` 已覆盖实际使用的 11 个上游客户端包。

### 7.5 插件包形态（G0/P0-5 已确认，无待查项）

- `dsh.client` 字段（权威定义：`@deepseek-ai/dsh-package-manifest` 的 `DshClientManifest`，由 `parseDshClient` 校验；字段存在但格式错会抛错）：

| 字段 | 含义 | 约束 |
| --- | --- | --- |
| `platform` | 客户端平台标识 | 必填，Web 消费 `"web"` |
| `inject` | 包名依赖边（信息性：工厂到达顺序与插件组合，**不是** Cordis 服务注入） | 用到的客户端包都要列出；`ui-sidebar` 现行 7 项：`@deepseek-ai/dsh-api-workspace-controller`、`@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-ui-layout`、`@deepseek-ai/dsh-client-ui-session`、`@deepseek-ai/dsh-client-ui-workspace`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-shortcuts` |
| `immediately` | stage-one 预取标记；仅该层可 `provides` 模块 id | 普通插件省略（进入共享应用批次） |
| `external` | 基线之外精确的模块表请求（含 `<pkg>/client` 子路径、`<pkg>` 裸名） | 非基线请求必须列出；实例：`ui-commands` → `@deepseek-ai/dsh-client-commands/client`；`ui-session-status` → `@deepseek-ai/dsh-api-gateway/client` |

- `./client` 导出形态与 `ui-sidebar` 一致：

```json
"exports": {
  "./client": { "types": "./lib/types/client/index.d.ts", "default": "./lib/client.js" },
  "./assets/*": "./lib/assets/*"
}
```

（`./assets/*` 仅在需要静态资源时添加；服务路径 `/plugins/<package>/assets/<path>`，内容 revision 为 SHA-1 前 12 位。）
- **构建要求**：Host 服务的是已构建产物；启动前必须产出 `lib/client.js`（缺失会显式失败并给出构建命令与包路径清单）。
- 基线共享模块（无需 `external` 即可 `import`）：`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@tanstack/react-virtual`（由 `ui-react` 提供）及 `ui-slots`、`ui-primitives`、`ui-dockkit` 三个 `immediately: true` 行提供的模块。
- 三个 slot（G0 已确认）：
  - 左栏：`ui-sidebar` 的 `sidebar.panellist`（list，`{ id, order, label }`，挂到 `ui-layout` 的 `sidebar`）
  - 中栏：`ui-layout` 的 `main`（keyed；`conversation` 为保留 key）
  - 右栏：`ui-sidebar-right` 的 `sidebarRightTabs.register(...)` + `sidebar.right.pane.tab`（keyed，session scope，两段式）
- `ctx.remote.<namespace>` 函数清单（G0 已确认）：`session`（20 个，含 `prompt`、`create`、`follow`（stream）、`observeEvent`（stream）等）、`skills.list`、`workspace`（13 个）、`directoryPicker`（3 个）；访问前用 `ctx.remoteAccess.whenAccess(...)` 守卫，事件订阅走 `ctx.remote.$on(...)`。
- 客户端只通过具体函数访问 Remote，不使用 JS Proxy，不猜服务名；不依赖未在 `dsh.client.inject` / `dsh.client.external` 声明的包。

**实现现状（P2-1/P2-3/P2-4，已实测）**：

- `workbench-ui` 的 `dsh.client.inject` 实际为 11 项：`dsh-client-locale`、`dsh-client-resources`、`dsh-client-ui-conversation`、`dsh-client-ui-layout`、`dsh-client-ui-renderer`、`dsh-client-ui-session`、`dsh-client-ui-sidebar`、`dsh-client-ui-sidebar-right`、`dsh-client-ui-slots`、`dsh-client-ui-theme`、`dsh-client-ui-workspace`（均 `@deepseek-ai/` 前缀）。运行期 `lib/client.js` 只 `require("react")` 与 `require("react/jsx-runtime")`（宿主基线模块），其余仅为类型导入。
- 构建脚本 `packages/workbench-ui/scripts/build.mjs`：esbuild 打成 CJS，再包成 `window.__ModuleLoader__.load({ id: "@dsh-person/workbench-ui", factory: require => { var module = {exports:{}}; ... return module.exports } })`；同时用 `tsc` 产声明。`lib/client.js` 缺失时上游会显式失败。
- **服务路径勘误**：真实路由来自启动清单 `window.__DSH_BOOT__.entries[]`，形如 `plugins/??@dsh-person/workbench-ui/client.js&rev=<hash>`（200，`text/javascript`，以 `window.__ModuleLoader__.load` 开头）；`/plugins/<package>/client.js` 在本版本对自有/上游包均为 404，契约测试与文档以清单 `url` 为准。组合资源不带 Cookie 实测也返回 200，而 `/` 无 Cookie 返回 401（上游现状，已记录）。
- profile 安装：`@dsh-person/workbench-bundle` 依赖 `@dsh-person/workbench-ui` 必须用 `"link:../workbench-ui"`（`workspace:*` 在 profile 的 pnpm workspace 中解析失败，已实测）；`cordis.patch.yml` 仅 `- insert:` 自有 `workbench-ui` 行，不改上游行。
- `./assets/*` 路径（`/plugins/<package>/assets/<path>`）未使用、未验证；本插件不发布静态资源（样式由 `ctx.effect` 注入 `<style data-dsh-workbench-styles>` 并在卸载时移除）。

## 8. 体积预算与优化

阶段 4 尚未完成打包，下表区分“估算”与“本机实测”；实测值来自本机（Windows 11，Node v24.22.3 sidecar），不是安装包/生产环境数字：

| 组成 | 说明 | 压缩后量级（估算） |
| --- | --- | --- |
| Electron 运行时（Chromium + Node 主进程） | 随应用分发 | 需实测（本机 electron.exe 约 250 MB，未压缩） |
| Electron 应用自身代码/asar | `apps/desktop/src` + 图标 | 很小 |
| Node sidecar | 官方 Node 24/26 构建 | ~35–45 MB |
| `@deepseek-ai/dsh` 依赖树 | 含 sqlite、web 构建产物、pnpm 工具链相关 | ~60–120 MB（需实测） |
| 自有 bundle + UI | 很小 | < 2 MB |

本机实测（2026-12-30，开发工作区）：

| 项 | 实测值 | 说明 |
| --- | --- | --- |
| Node 官方压缩包 `node-v24.22.3-win-x64.zip` | 36.0 MB | `scripts/fetch-node-sidecar.mjs` 下载缓存；SHA256 校验通过 |
| sidecar `node.exe` | 89.6 MB（93,944,648 字节） | 仅取出的 node 可执行文件，SHA256 `86fc4785…ab4afa6` |
| 仓库 `node_modules`（开发态，含所有 workspace 工具/测试依赖） | 720.2 MB | 不能直接等同安装包体积；`pnpm deploy --prod` 后需重测 |
| `@deepseek-ai/*` 相关 `.pnpm` 目录 | 423.1 MB | 含 dsh 及全部上游包；生产裁剪后需重测 |
| 自有包构建产物 `lib/` | 42.1 KB | `workbench-ui` + `workbench-bundle`（未压缩源码映射等） |
| 发布 runtime staging（`apps/desktop/runtime`） | **745.5 MB（未压缩）** | `stage:runtime` 产出：Node 24.22.3（89.6 MB）+ dsh deploy 依赖树（约 656 MB）+ bundles；含大量未裁剪上游包 |
| Electron 45.0.0 的 `electron.exe` | 249,797,632 字节（约 238 MB） | 本机缓存的 Electron 45.0.0 发行文件；未压缩 |
| `electron-builder --dir` 解包目录 `win-unpacked` | **1102.2 MB（未压缩）** | 含 Electron 运行时 + `resources/runtime`（745.5 MB）+ `app.asar` 0.03 MB；本机实测（NSIS 压缩后另测） |
| NSIS 安装包 `dsh-person Setup 0.1.0.exe` | **303.9 MB**（未签名） | 本机用 `electron-builder` 构建成功（输出到 `dist-electron-nsis/`，因默认输出目录被系统锁定）；**未执行安装/安装后启动实测**；同目录 nsis.7z 303.4 MB |

> 结论：Electron 方案体积显著大于 Tauri 估算（这是用户为开发便利接受的权衡）；`pnpm deploy` 产物未裁剪，约 656 MB；安装包体积需在后续裁剪/压缩后实测并回填，不以估算替代。

优化手段：

1. Electron 必须携带 Chromium；不再追求“无浏览器内核”。
2. profile 只装必需插件，不用的 bundle 行用 patch `disabled` 关掉。
3. 依赖树裁剪：只保留生产依赖，去 sourcemap、类型、测试夹具。
4. 压缩：NSIS/MSI 压缩；Node 二进制不重编（重编既伤兼容也省不了多少）。
5. 可选瘦身模式：默认仍是自带 Node（离线可用）；提供「检测系统 Node（满足 `engines.node`）则复用」的开关，用来进一步减小安装包。

诚实结论：Electron 方案的体积下限由 Electron 运行时 + Node 运行时 + dsh 依赖树决定。当前 staging 实测约 745.5 MB（未压缩，另加 Electron 发行文件），后续裁剪 dsh 依赖树（未使用 bundle、sourcemap、测试夹具、非必要平台二进制）是主要优化方向。**具体安装包大小以实测为准**，方案中不虚构数字。

## 9. 上游同步机制

1. **版本 pin**：`@deepseek-ai/dsh` 在根 `package.json`（CLI 与 sidecar 依赖来源）里写精确版本，禁止 `^`/`~`/`latest`；profile 的 `package.json` 只记录 `dsh.profile.bundles` 与自有包，in-box bundle 由运行中的 dsh 安装解析。
2. **不 vendor**：上游源码不入库；所有定制是自有包。
3. **升级流程（CI 半自动）**：
   - 定时任务（如每周）查询 npm 上的最新 `@deepseek-ai/dsh`，与当前 pin 比较。
   - 有新版则开 PR：升级版本 → 安装 → 跑契约测试 → 产出「上游变化摘要」→ 人审。
4. **契约测试清单**（全部自动化，任一失败阻断合入）：
   - `dsh --version` 可执行；`profile-boot` 导出仍在。
   - `dsh --profile workbench --no-open --host 127.0.0.1 --port 0` 能在 60s 内输出 `dsh web: http://127.0.0.1:<port>/?token=...`，且该 URL 返回 200。
   - web-app 的参数文法未变（`--no-open`、`--host`、`--port`、`--trusted-host` 仍被接受）。
   - `workbench-bundle` 的 `cordis.patch.yml` 所有目标 `id` 在上游 patch 后仍然存在（缺失即报错，而不是静默失效）。
   - `workbench-ui` 的 `dsh.client.inject` 依赖名仍能解析；`./client` 能构建并被 `/plugins/<id>/client.js` 服务。
     - 勘误（P2-4 实测）：真实服务 URL 是启动清单 `__DSH_BOOT__.entries[].url` 的组合资源（`plugins/??<pkg>/client.js&rev=<hash>`）；`/plugins/<id>/client.js` 在本版本为 404。契约测试以清单 `url` 为准。
   - Remote 契约：升级后按上游要求重新生成 remote 类型（上游改 Remote 需重新构建库），构建通过。
   - 三栏渲染冒烟：左/中/右三区都渲染成功，右栏对话能发一条消息并收到流式返回（可用 mock provider）。注意右栏只在原生 Conversation 占据中栏时绑定（见 §7.2 上游约束）；中栏工作台面板显示时右栏收起，不属于渲染失败。
5. **适配原则**：升级失败时只允许改自有包；如果必须改上游，改为「向上游提 issue/PR 或换实现方式」，不在本仓库 patch 上游文件。
6. **记录**：每次升级在 `docs/upstream-compat.md` 记录版本、破坏性变更、适配改动。

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 上游 `0.x` 破坏性变更 | 启动参数/导出/补丁 id 失效 | 契约测试 + 精确版本 pin + CI 升级 PR；升级前不自动发布 |
| 右栏无法复用上游对话组件（路径 A 不成立） | 需自建对话面板 | 实现前先做导出面探针；自建面板走 `@Remote` stream，功能范围先收敛到「发消息 + 流式回复 + 工具状态」 |
| Node 版本要求过新 | 用户机器无合适 Node | 自带 sidecar 为默认；系统 Node 仅作可选开关 |
| 遗留 Node 子进程 | 占端口、占内存 | 正常关闭/退出用 `taskkill /T /F` 或 kill 进程组清理；后续可加 watchdog/启动时清理自家孤儿进程（强杀 main 时当前可能遗留，见 §5.2） |
| 端口/Cookie 多 Host 冲突 | 登录态互相踢掉 | 单实例锁；`--port 0`；不并存多 Host |
| 体积偏大（Electron + Node + dsh 树） | 安装包大、下载/安装慢 | 先量测再优化（裁剪 dsh 依赖树、禁用无用 bundle 行、NSIS 压缩）；以实测为准 |
| 复用 Web UI 与「工作台」心智冲突 | 中栏不是聊天，布局与上游默认相反 | 全部经自有插件控制 slot 内容，上游模板不感知 |

## 11. 验证与验收

功能验收：

- 安装后首次启动能自动完成 profile 引导并打开窗口，无控制台操作。— **Electron 开发态已验证（加载页→Host→主窗口）**；用 `DSH_PERSON_RUNTIME_DIR` 指向 staging runtime + 全新 `DSH_HOME` 验证了发布路径的模板初始化与 bundle 直接复制安装（不调用 pnpm）；electron-builder 安装包未验证（P4-3）。
- 左栏点选中项 → 中栏切换对应工作台面板；右栏对话可发消息并流式返回。— **已验证（分开验证；中栏工作台面板激活时右栏按上游行为收起，见 §7.2/§7.3）**。
- 退出应用后无残留 Node 进程。— **Electron 正常退出/中继清理路径已实现；测试中用 `taskkill /T /F` 杀整棵 Electron 进程树后无残留 Host**；强杀 Electron main（不带 `/T`）可能遗留 Host，见 §5.2 限制。
- 断网时仍能启动（不依赖首启下载）。— **发布路径设计为不联网**（runtime 自带 Node/dsh/bundles，profile 引导直接复制 bundle、不调用 pnpm）；全新 `DSH_HOME` 的本地 staging 实测成功；严格断网环境未实测（待 P4-4）。

工程验收：

- `scripts/smoke-host` 在 CI 上通过。— 本地通过；CI 尚未接入。
- 契约测试清单（§9.4）全部通过。— 本地 `scripts/contract.mjs` 覆盖（见 §13 备注），GitHub Actions 未验证。
- 上游版本升级 PR 流程演练一次成功（含一次模拟破坏性变更，能正确阻断）。— P5-3/P5-4 待完成/演练记录见 `docs/upstream-compat.md`。

## 12. 实施阶段

1. **阶段 0：可行性探针**（最先做，风险最高）
   - 用系统 Node 手动跑 `dsh --profile workbench ...`，确认 `dsh web: <url>` 输出格式与 `--port 0` 行为。
   - 查清 `ui-conversation` / `ui-chat` 的导出面，确定右栏走路径 A 还是 B。
   - 查清 profile 初始化与 bundle 安装的确切 CLI 参数。
2. **阶段 1：最小可运行壳**：桌面壳 + Host 启动 dsh + 加载页跳转 + 退出清理（2026-12-30 由 Tauri 改为 Electron 重新落地）。
3. **阶段 2：workspace 与自有包**：`workbench-bundle` patch、`workbench-ui` 客户端插件骨架。
4. **阶段 3：三栏工作台**：左导航、中内容、右对话落地。
5. **阶段 4：打包与体积**：Node 运行时（sidecar/runtime staging）、electron-builder 安装器、离线首启、体积量测。
6. **阶段 5：同步流水线**：契约测试、升级 CI、`docs/upstream-compat.md`。

## 13. 假设结论、实现现状与遗留假设

探针环境（P0-1）：Node `v24.22.3`、`pnpm@11.28.5`、`@deepseek-ai/dsh@0.4.0-rc.1`（`pnpm exec dsh --version` → `0.4.0-rc.1`）。探针在仓库 `.cache/probe` 临时目录完成（不入库）。阶段 1–3 实现与实测环境：Windows 11、系统 Node `v26.15.1`、`pnpm@11.28.5`；桌面壳在迁移前用 Rust 1.101.0 + Tauri 2.13.1 验证，**2026-12-30 起已改为 Electron 45.0.0**（内置 Node 24.22.0；发布运行时用独立 Node 24.22.3）。

### 13.1 原六条假设

| 假设 | 结论 | 依据 | 遗留 |
| --- | --- | --- | --- |
| `dsh web: <url>` 是稳定的就绪信号 | 已确认（P0-3、Electron 实测） | Windows 实测 stdout 输出 `dsh web: http://127.0.0.1:<port>/?token=<REDACTED>`；`dsh-host.mjs::startHost` 只接受回环 URL + 非空 token（原 Rust 单测已随 Tauri 移除，同逻辑在 Electron 日志与 smoke/contract 中验证）；`dsh-web-app` README「Readiness」 | — |
| `--port 0` 在 Windows 上可用 | 已确认（P0-3、P1-7 冒烟） | 多次实测由 OS 分配不同端口，URL 行与端口一致；`--no-open` 不自动开浏览器 | — |
| profile `workbench` 可用官方模板初始化并安装自有 bundle | 已确认（P0-2、P2-2、P2-4、Electron 实测） | 模板初始化 + `dsh plugin --profile workbench add <bundle>` 在隔离与真实 `DSH_HOME` 都成功；Electron `dsh-host.mjs` 与 `scripts/lib/dsh.mjs` 自动化该序列；发布态直接复制 bundles 到 profile（不调用 pnpm）已用 staging runtime + 全新 DSH_HOME 实测；bundle 依赖须用 `link:../workbench-ui` | 严格断网环境未实测（P4-4） |
| `ui-conversation` 组件可独立挂载到右栏 | 原表述不成立，但**路径 A 成立**（P0-4、P3-3） | `conversation.content` 工厂 `variant: 'embedded'` + `FixedChatConversationView` + `sidebarRightTabs.register` + `sidebar.right.pane.tab`；真实模型流式回复实测成功 | 中栏为工作台面板时右栏被上游收起（13.2） |
| `dsh.client` 插件注入能拿到中区/右栏 slot | 已确认（P0-5、P2-4、P3 实测） | 启动清单含 `@dsh-person/workbench-ui`；组合资源 URL 200；左栏/中栏/右栏注册均实际渲染；`dsh.client.inject` 与 Cordis `inject` 区分见 §7.5 | 无（但真实服务 URL 不是 `/plugins/<id>/client.js`，见 13.2） |
| 窗口直接加载 `http://127.0.0.1:<port>/?token=...` 能建立 WS 与 Cookie | 已确认（P1-5，Tauri 2.13.1 实测；Electron 45.0.0 已加载 Web UI） | Tauri 主窗口曾实测完整 Web UI 与右栏流式；Electron 主窗口实测加载就绪 URL（日志「主窗口已加载 loopback URL」）；HTTP 303→Cookie→200 与右栏真实流式在 smoke/contract 与 Playwright 契约测试中验证 | Electron 下真实 WebSocket 流式尚未单独重跑契约（contract 走浏览器）；建议回归一次 |

### 13.2 实现中发现并确认的上游契约（新增）

| 事实/约束 | 结论 | 依据/影响 |
| --- | --- | --- |
| 客户端资源路由 | **已确认**：真实路由为启动清单 `__DSH_BOOT__.entries[].url`（`plugins/??<pkg>/client.js&rev=<hash>`）；`/plugins/<id>/client.js` 在上游 0.4.0-rc.1 返回 404 | P2-4 实测；契约测试与 §9.4 已改；文档原路径为误记 |
| 右栏绑定条件 | **已确认（上游限制）**：`ui-sidebar-right` 仅在 `activePanelId === null`（Conversation 占据中栏）且有 Session 时绑定 surface | `ui-sidebar-right/src/client/index.ts` L165–186、`RightbarRoot.tsx` L44–50；实测点「待办」后右栏收起、回原生会话恢复。**产品影响**：中栏工作台面板激活时无法同时显示右栏 AI 对话；P3 验收三条路径各自通过，但「三栏始终并存」不成立，需与用户对齐设计（不改上游、不自建布局） |
| 右栏 tab 标题实时性 | 已确认：`title(address)` 打开时捕获，实时语言需 `sidebar.right.pane.tab.title` seat | 已注册并实测中↔英切换标签即时变化 |
| 会话头部 utilities 时机 | 已确认：blank hero 阶段不渲染，active 后出现 | 影响「AI 对话」重开按钮仅在会话激活后可见；空白会话由自动打开兜底 |
| bundle 依赖写法 | 已确认：`link:../workbench-ui` 在仓库 workspace 与 profile 均可用；`workspace:*` 在 profile 失败 | `workbench-bundle/package.json`、`pnpm-lock.yaml`、`ui-report.md` §5.3 |
| 组合资源鉴权 | 记录：`/plugins/??...` 无 Cookie 实测 200，`/` 无 Cookie 401 | 上游现状，未在自有包绕过；升级时复查 |
| Host 启动命令实现 | 记录：实际以 `node <dsh bin.js> --profile workbench --no-open --host 127.0.0.1 --port 0` 调用（等价 `dsh` CLI）；未自建 Cordis 树 | `apps/desktop/src/dsh-host.mjs::startHost`（Electron）；原 Rust `host.rs/profile.rs` 已移除 |
| 运行环境限制（非产品缺陷） | 记录：受限宿主环境（无法写用户目录/Chromium sandbox 受限）下启动 Electron 需把 `DSH_PERSON_USER_DATA`、`DSH_PERSON_LOG`、`TEMP/TMP` 指向可写目录，并可能需 `--no-sandbox`（仅测试环境；正常桌面用户无需设置） | Electron 实测排障；Tauri/WebView2 时代的 `DSH_PERSON_WEBVIEW_DIR` 等已随代码移除 |
| Electron 内置 Node 版本 | 已确认：Electron 45.0.0 内置 Node 24.22.0，低于 dsh engines 下界 24.22.3，不能作为 dsh 运行时 | `electron -e process.versions.node` 实测；发布版必须用 `runtime/node`（24.22.3） |

### 13.3 遗留假设/未完成（不阻塞开发态 G1–G3，阻塞发布）

| 项 | 状态 | 计划 |
| --- | --- | --- |
| P4-2 运行时集成（Electron） | **完成（Windows unpacked 已验证）**：`scripts/fetch-node-sidecar.mjs` 产出 Node 24.22.3；`scripts/stage-runtime.mjs` 产出 `apps/desktop/runtime`（745.5 MB）；`electron-builder.yml` `extraResources: runtime`；`electron-builder --dir` 成功生成 `win-unpacked`（1102.2 MB）；**打包后的 `dsh-person.exe` 实测**：app.isPackaged=true，从 `resources/runtime` 解析 node/dsh，全新 `DSH_HOME` 下模板初始化（首次约 30–39s）→ bundles 直接复制 → Host 就绪 → 主窗口标题 “DeepSeek Harness”（loopback URL 加载）；整树 taskkill 后无残留 Host | 可裁剪未使用依赖（dsh 树约 656 MB）；跨平台未验证 |
| P4-3 安装器/图标 | **构建完成，安装未实测**：Electron 图标已生成（`apps/desktop/build/*`）；`electron-builder.yml` 配好 NSIS（可选择安装目录、桌面快捷方式、非 perMachine）；`--dir` 与 NSIS 安装包均构建成功（本机默认 `dist-electron` 被系统锁占用，NSIS 用临时同内容配置输出到 `dist-electron-nsis`，产物 `dsh-person Setup 0.1.0.exe` 303.9 MB，未签名）；**未执行安装与安装后启动实测** | 在干净环境执行 `pnpm --filter @dsh-person/desktop build`（输出默认 `dist-electron`）并安装实测；安装版首次启动冒烟 |
| P4-4 离线首启 | **打包产物 + 全新 `DSH_HOME` 实测通过**（发布路径不调用 pnpm/网络；本机联网但路径无网络调用）；严格断网环境（禁网卡）与安装版未实测 | 断网条件下再验证一次安装版 |
| P4-5 体积实测 | **已完成（本机未签名构建）**：NSIS 安装包 303.9 MB；解包运行目录 win-unpacked 1102.2 MB；staging runtime 745.5 MB（dsh deploy 树约 656 MB + Node exe 89.6 MB + bundles）；app.asar 0.03 MB；Electron 45 exe 约 238 MB；Node 官方 zip 36.0 MB。安装后实际磁盘占用未量测（未安装） | 安装后量测磁盘占用；裁剪 dsh 依赖树与无用平台二进制以减小体积 |
| P3-2 数据走 Remote | 未满足：待办/笔记为 localStorage，定时任务占位；未发现 G0 清单内的 todo/notes Remote 命名空间 | 后续在自有 bundle 增加 Host 侧 Remote，或接入上游已有命名空间（如 `schedule`）后再改；不猜 API |
| P5-2 契约测试 | **已完成（本地全绿）**：`scripts/contract.mjs` + `scripts/contract-ui.mjs`；`pnpm run test:contract` 实跑 **9 PASS / 0 FAIL / 0 SKIP**（真实 `DSH_HOME` 下右栏真实流式对话）；`CONTRACT_SKIP_CHAT=1` 时 right-chat-stream 显式 SKIP（6 PASS/2 SKIP 于隔离空白会话的 UI 子集） | CI/无凭据环境可用 `CONTRACT_SKIP_CHAT=1` 或接入 mock provider |
| P5-3 升级 CI / P5-4 破坏演练 | **本地部分完成**：`.github/workflows/upgrade.yml` 已写（周检 + 手动触发 + 失败阻断 PR）；`node scripts/contract.mjs --drill` 两类模拟破坏均被阻断（见 `docs/upstream-compat.md` §6）；`node scripts/upgrade.mjs` 可查询 npm 新版（当前 latest=0.4.0-rc.2 > pin=0.4.0-rc.1，未自动应用）；`--apply` 仅在隔离副本验证 | **未执行**真实 GitHub Actions 触发与真实 PR 创建（本环境无推送/PR 凭据）；需有权限环境手动触发一次核对；CI 中右栏对话项因无模型凭据设置 `CONTRACT_SKIP_CHAT=1` |
| 就绪后 Host 崩溃的主窗口提示/重启 | 未实现（仅加载页启动阶段错误 + 重试；主进程仅记录 Host 退出日志；单实例与退出清理已验证） | 可在后续监听子进程退出并让主窗口展示阻塞态/重启按钮 |
| Electron 强杀 main 的 Host 孤儿 | 已知限制：`taskkill /T /F` 整棵树或正常退出可清理；只强杀 Electron main 进程不带 `/T` 时 Host 可能遗留 | 可引入 Windows Job Object 辅助模块、watchdog 或启动时清理自家孤儿进程 |
| Electron 开发态/受限宿主验证 | Electron 45.0.0 在本机用 `--no-sandbox` + workspace-writable 的 `DSH_PERSON_USER_DATA/TEMP` 启动成功（加载页→Host 就绪→主窗口加载）；未测试普通启动无 `--no-sandbox`（受限宿主限制，正常桌面环境应可） | 在普通终端用 `pnpm --filter @dsh-person/desktop dev` 验证一次 |
| 三栏始终并存 | 受上游 `ui-sidebar-right` 约束未实现；当前为「工作台面板=左+中」「原生会话=左+中+右（含 AI 对话 tab）」 | 需与用户对齐：接受现状，或调整设计（如工作台模块改右栏 tab / 等待上游扩展点）；不改上游 |
