# 个人工作台（dsh × Tauri）技术方案

- 状态：阶段 0–3 已实现并实测（G0/G1/G2/G3 通过）；阶段 4 仅 P4-1 完成、打包/离线首启/体积待做；阶段 5 的契约测试、升级 CI 工作流与本地破坏演练已完成（真实 GitHub 触发/PR 未执行）；未完成项与限制见 §13 与各节「实现现状」
- 上游基线：`deepseek-ai/deepseek-harness` `0.4.0-rc.1`（MIT，API 预稳定，允许破坏性变更）
- 上游运行要求：Node `^24.22.3 || >=26.13.1`，包管理 `pnpm@11.28.5`

## 1. 需求与硬约束

需求：

1. 后端复用 DeepSeek Harness（dsh），不从零实现 Agent 后端（Agent 循环、模型适配、工具注册、会话持久化均由 dsh 提供）。
2. 桌面壳采用 Tauri 2，目的一是减小体积，二是得到一个可安装的本地应用。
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
| C6 | Tauri 默认 IPC 只对随应用打包的资源开放；给远程来源开 IPC 风险高（远程页面可调 Tauri 命令） | Tauri 2 capabilities 文档 |
| C7 | 官方 Electron 桌面端的实现是「Electron 壳 + 完整 dsh Web 应用」，其 Node Host 以共享 profile runner 子进程方式启动 | `apps/desktop/README.md` |

## 2. 方案总览

形态：**Tauri 壳 + Node sidecar 运行 dsh Host + 复用 dsh Web UI + 自有 client 插件实现三栏工作台**。

```
┌──────────────────────────── Tauri 应用进程 (Rust) ────────────────────────────┐
│ 窗口 A（内置 splash，tauri://localhost；Windows 上为 http://tauri.localhost）   │
│   └─ invoke host_start / host_stop（唯一对外暴露的 command，capability 白名单） │
│ 进程管理：spawn → 解析 stdout "dsh web: <url>" → 就绪 → 退出时 kill             │
└───────────────┬───────────────────────────────────────────────────────────────┘
                │ 子进程（sidecar）
                ▼
┌────────────── dsh Host（Node，profile = workbench）──────────────────────────┐
│ dsh --profile workbench --no-open --host 127.0.0.1 --port 0                   │
│  ├─ webserver + token 鉴权（一次性 launch token → 签名 Cookie）               │
│  ├─ Typert API Gateway（/api、/api/remote.mux WS）                            │
│  ├─ base + web-app bundle 行（agent、工具、会话、sqlite 等）                   │
│  └─ 自有 bundle：workbench-bundle（host 侧 patch / 服务）                      │
└───────────────┬───────────────────────────────────────────────────────────────┘
                │ 同源 HTTP + WebSocket（http://127.0.0.1:<port>）
                ▼
┌──────────── 窗口 B（WebView2 / WebKitGTK，加载 http://127.0.0.1:<port>/?token=…）┐
│ dsh Web UI（React 插件体系）                                                    │
│  ├─ ui-layout  AppFrame：左栏 / 中区 / 右栏                                     │
│  ├─ 自有 client 插件 workbench-ui：左功能导航、中工作台面板、右 AI 对话面板       │
│  └─ 上游 ui-chat / ui-conversation / ui-session 等                               │
└──────────────────────────────────────────────────────────────────────────────────┘
```

核心思路：**Tauri 只做「进程管理 + 窗口 + 启动顺序」，不承载业务逻辑；所有 UI 与业务全部由 dsh 自己通过 loopback 提供**。这样：

- 天然满足 C1（走 profile 启动）、C3（定制在自有 bundle / client 插件里）。
- 天然绕开 C5：WebView 直接以 `http://127.0.0.1:<port>` 为源访问，Host 是 loopback，Origin 同源，Cookie 与 WS 全部按上游设计工作，不需要任何代理或自建认证。
- 天然满足 C6：加载远程 loopback 页面的窗口不授予任何 Tauri 权限，页面根本无法调 Rust；只有内置 splash 页面有少量 command 权限。
- 体积：省掉 Electron 自带的 Chromium 与官方桌面端附带的 Python 运行时，只多一个 Node 运行时。

## 3. 关键决策

| 编号 | 决策点 | 结论 | 放弃的备选与原因 |
| --- | --- | --- | --- |
| D1 | 桌面壳 | Tauri 2（Rust + 系统 WebView） | Electron：体积大，与「减小体积」冲突；Tauri 已覆盖进程管理与窗口需求 |
| D2 | 前端形态 | 复用 dsh 自带 Web UI，通过自有 client 插件改造成三栏工作台 | 独立前端消费 Typert Remote：需要自行重建会话、流式、文件预览、终端、布局等全部能力，同步成本高，且 `api-remotes` 能力集在构建期固定，跨版本容易断 |
| D3 | Host 启动方式 | Rust 侧把 `dsh` 作为 sidecar 子进程启动：`dsh --profile workbench --no-open --host 127.0.0.1 --port 0` | 自建 Cordis 启动树 / 进程内挂载：违反 C1；`desktop` profile：违反 C2 |
| D4 | Node 运行时 | 发布版随包携带 Node sidecar（匹配 `engines.node` 的官方构建）；开发期允许系统 Node，但引擎不匹配时直接报错 | 仅依赖系统 Node：命中率低（C4）；首启联网下载：离线不可用、企业网络易失败。可把「系统 Node 优先」作为可选开关，默认关闭 |
| D5 | WebView 加载方式 | 内置 splash → Rust 启动 Host → 解析就绪输出 → 用 `dsh web: <url>` 打开主窗口 | 用 `tauri://localhost` 反代 dsh：跨源触发 C5 的 trust fence 与 SameSite Cookie 问题；仿 Desktop 私有 credential：需要额外 host 包与 Cookie 注入，首版收益低 |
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
│  └─ desktop/                     # Tauri 2 应用
│     ├─ src-tauri/
│     │  ├─ Cargo.toml
│     │  ├─ tauri.conf.json        # externalBin: dsh-node；窗口定义；无 remote IPC
│     │  ├─ capabilities/
│     │  │  └─ splash.json         # 仅对内置 splash 页面授予 host_start/host_stop
│     │  ├─ binaries/              # 打包时放入 Node sidecar（构建脚本准备，不入库）
│     │  └─ src/
│     │     ├─ main.rs
│     │     ├─ host.rs             # 子进程生命周期、stdout 就绪解析、退出清理
│     │     └─ profile.rs          # 首次引导：初始化 profile、安装 bundle
│     └─ splash/                   # 内置 splash 页面（静态 HTML/JS）
├─ packages/
│  ├─ workbench-bundle/            # dsh bundle：dsh.bundle.patch 指向 cordis.patch.yml
│  │  ├─ package.json
│  │  ├─ cordis.patch.yml
│  │  └─ src/                      # host 侧插件（如需）
│  └─ workbench-ui/                # dsh client 插件（package.json 含 dsh.client）
│     ├─ package.json
│     └─ src/client.tsx            # 三栏工作台 UI
└─ scripts/
   ├─ fetch-node-sidecar.{ps1,sh}  # 按引擎要求下载并校验 Node 二进制
   └─ smoke-host.{ps1,sh}          # 启动冒烟：起 profile、抓 URL、探测 HTTP 200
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
2. 引导失败（网络、权限、引擎不匹配）时在 splash 上给出明确错误与修复命令，不静默降级。

> 注意：`dsh profile` 子命令不存在（实测报 `profile "profile" does not exist`）；帮助应查 `dsh --help`（launcher）、`dsh plugin --help`（插件管理，透传 pnpm 参数）、`dsh --profile <name> --help`（app 参数）。以上命令为 P0-2 实测序列，阶段 1 由 `scripts/smoke-host` 固化；不得凭猜测写进代码。

**实现现状（P2-2，阶段 1/2 已落地）**：

- Rust 侧 `apps/desktop/src-tauri/src/profile.rs`：`resolve_runtime()` 定位 `node`（默认系统 `node.exe`，可用 `DSH_PERSON_NODE` 指向 sidecar）与 `<工作区>/node_modules/@deepseek-ai/dsh/lib/bin.js`；`ensure_profile()` 先检查 `$DSH_HOME/profiles/workbench/package.json`，缺失时执行上面的模板初始化命令，再检查 `dsh.profile.bundles` 是否含 `@dsh-person/workbench-bundle`，缺失时执行 `plugin --profile workbench add <bundle 目录>`；任一步失败都把打码后的 CLI 输出尾部与修复命令返回 splash。
- 构建产物判定：`packages/workbench-bundle/package.json` 存在才安装 bundle；`pnpm run smoke:host` 用 `scripts/lib/dsh.mjs` 的同一序列（同样检查 `dsh.profile.bundles`）。
- 子命令以 `node <bin.js> ...` 调用（等价于 `dsh` CLI 的 bin 入口；Windows 上避免 `.cmd` 壳进程的进程树/强杀问题），固定参数见 §5.2；没有自建 Cordis 启动树。

> 尚未实现：发布形态下 bundle 与 `dsh` 依赖树来自 Tauri 资源目录（当前用工作区路径）；离线首启的 profile 预烘焙/不联网安装 bundle 尚未验证（见 §13「遗留假设」）。

### 5.2 启动时序

```
Rust main
  ├─ 单实例锁（已有实例则聚焦已有窗口并退出）
  ├─ spawn: dsh --profile workbench --no-open --host 127.0.0.1 --port 0
  │     env: 继承 $DSH_HOME；PATH 前置 sidecar node；不继承无关敏感环境变量
  ├─ 逐行读 stdout/stderr
  │     ├─ 匹配 "dsh web: <url>" → 解析出 http://127.0.0.1:<port>/?token=...
  │     ├─ 60s 未就绪 → kill 子进程，splash 报错（附最后 50 行日志）
  │     └─ 子进程提前退出 → 同上
  ├─ 创建主窗口，url = 就绪 URL；关闭 splash
  └─ 主窗口/应用退出 → 先 kill 子进程，再退出 Rust 进程
```

要点：

- `--port 0` 由 OS 分配空闲端口，避免与 3080 或用户自己的 `dsh web` 冲突。
- `--host 127.0.0.1` 只监听回环；不传 `--public-url`、不传 `--trusted-host`。
- `--no-open` 阻止 dsh 自己打开系统浏览器。
- 就绪判定**只依赖** `dsh web: <url>` 这一上游稳定输出（实测格式 `dsh web: http://127.0.0.1:<port>/?token=<token>`），不靠轮询端口猜。
- 子进程被杀/崩溃：主窗口显示「Host 已退出」并提供重启按钮，不自动无限重启（避免刷屏）。
- Windows 下把子进程放入 Job Object（或等价的强杀兜底），防止 Rust 进程异常退出后遗留 Node 进程。

**实现现状（P1-3/4/5/6，已实测）**：

- 命令：`node <workspace>/node_modules/@deepseek-ai/dsh/lib/bin.js --profile workbench --no-open --host 127.0.0.1 --port 0`（`host::HOST_ARGS` 常量固定这 7 个参数；无 `--public-url`/`--trusted-host`）。`host.rs::parse_ready_line()` 只接受 `http://127.0.0.1:<port>/?token=<token>` 形式的就绪行，单元测试覆盖带前缀日志、非法行忽略、就绪等待、超时、提前退出、token 打码与日志上限。
- 环境变量白名单（`profile::whitelisted_env`）：Windows 仅传 `SYSTEMROOT/WINDIR/PATH/PATHEXT/COMSPEC/TEMP/TMP/USERPROFILE/APPDATA/LOCALAPPDATA/HOMEDRIVE/HOMEPATH/SYSTEMDRIVE/PROGRAMDATA/PROGRAMFILES*/NUMBER_OF_PROCESSORS/PROCESSOR_ARCHITECTURE/OS` 及显式设置的 `DSH_HOME`；不继承 `ELECTRON_RUN_AS_NODE`、`DSH_*` 等桌面环境变量。POSIX 传 `PATH/HOME/USER/LOGNAME/LANG/LC_ALL/TMPDIR/SHELL` 与 `DSH_HOME`。
- splash 为构建内静态页（`apps/desktop/splash/index.html`），仅 `capabilities/splash.json` 授予 `allow-host-start`/`allow-host-stop`（`build.rs` 的 `AppManifest` 只暴露这两个命令）；主窗口 `label=main` 加载 loopback URL，不匹配任何 capability。失败时 splash 展示错误与最后 50 行已打码 Host 日志，并可点「重试」再次调用 `host_start`。
- 清理：`on_window_event(CloseRequested)` 对 `main` 先 `HostState::stop()`；`RunEvent::ExitRequested/Exit` 再次停止；`RunningHost::Drop` 兜底 kill。Windows 下子进程加入带 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Job Object。已实测：关闭主窗口、强杀 Rust 进程（`Stop-Process -Force`）后都无残留 Host Node 进程；第二实例由 `tauri-plugin-single-instance` 聚焦已有窗口并以退出码 0 退出，Host 仍只有一个。
- 诊断日志：`app_log()` 追加到 `%LOCALAPPDATA%\com.dsh-person.workbench\desktop.log`（失败回退 `%TEMP%\com.dsh-person.workbench\desktop.log`，可用 `DSH_PERSON_LOG` 覆盖）；日志行同样打码。
- WebView2 数据目录：默认 `app_local_data_dir()/EBWebView`，可用 `DSH_PERSON_WEBVIEW_DIR` 覆盖（仅用于宿主环境限制写用户目录时验证；正常用户无需设置）。
- **尚未实现**：就绪后 Host 崩溃的运行时检测与主窗口内「Host 已退出/重启」界面（当前仅在 splash 启动阶段报错与重试；就绪后主窗口崩溃需关闭应用重开）。发布形态的资源路径解析待阶段 4。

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
- 启动 token 只在 Rust 内存（等待就绪）与主窗口加载的 URL 中出现；不写入诊断日志、错误提示或应用输出（`redact_token` 负责打码，单测覆盖）；进程退出即失效。
- Tauri 侧**不配置**任何远程 IPC 授权（不开启远程域 capability），主窗口加载 loopback 后不具备调用 Tauri 命令的能力。
- sidecar 的环境变量做白名单化，避免把桌面进程的敏感变量泄给 Host 子进程。
- splash 的 capability 只匹配 `windows: ["splash"]`，权限只含 `allow-host-start`/`allow-host-stop`；`withGlobalTauri` 仅为 splash 的静态页提供 `window.__TAURI__`。主窗口无 capability，因此页面不能调用任何 Tauri 命令。
- WebView2 的数据目录独立于其他应用（默认在应用本地数据目录下），不与其他 WebView2 应用共享。

### 6.2 已验证的边界

- 同一 hostname 下 Cookie 可以跨端口发送，所以以后有多个本地 Host 时要注意 authority 数量上限（上游实现有 16/17 个上限）。
- 上游 `/api/remote.mux` 每个 API Peer 只允许一个 WebSocket，重复 attach 返回 409；主窗口刷新要按上游的重连退避处理。

### 6.3 演进项（不阻塞首版）

若需要「WebView 中完全不出现 token」：可仿官方 Electron 桌面端，在自有 bundle 中挂载一个私有 credential provider（参考 `apps/desktop` 与 `apps/desktop-host` 的 Host 侧实现），由 Rust 生成随机 credential 并通过私有通道注入，Host 直接创建 owner Peer。代价是额外维护 host 包与 WebView Cookie 注入逻辑，收益是隐藏 token。等上游该路径稳定后再评估。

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
| Tauri 运行时 + 应用 Rust 代码 | 不携带浏览器内核 | 3–8 MB |
| WebView2 | Windows 11 系统自带；Windows 10 可能需要引导安装 | 0 / 外部 |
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
| Tauri debug 可执行文件 `dsh-person-desktop.exe` | 12.5 MB | 未 strip；release 体积待阶段 4 实测 |
| 安装包（NSIS） | 未构建 | P4-2..P4-5 待完成，不虚构数字 |

> 结论：诚实数据表明开发态 / 未裁剪依赖树远大于原估算；安装包体积需在 stage 4 用 `pnpm deploy`/裁剪后实测并回填，不以估算替代。

优化手段：

1. 不携带 Electron/Chromium、不携带 Python（官方桌面端两者都带）。
2. profile 只装必需插件，不用的 bundle 行用 patch `disabled` 关掉。
3. 依赖树裁剪：只保留生产依赖，去 sourcemap、类型、测试夹具。
4. 压缩：NSIS/MSI 压缩；Node 二进制不重编（重编既伤兼容也省不了多少）。
5. 可选瘦身模式：默认仍是自带 Node（离线可用）；提供「检测系统 Node（满足 `engines.node`）则复用」的开关，用来进一步减小安装包。

诚实结论：体积下限由 Node 运行时 + dsh 依赖树决定，Tauri 省掉的是浏览器内核和官方桌面端的附加运行时。**是否「小」要以实测与 Electron 桌面端对比为准**，方案中不虚构具体数字。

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
| Windows 10 缺 WebView2 | 窗口空白 | 安装器引导安装 WebView2 运行时（Tauri bundler 支持） |
| 遗留 Node 子进程 | 占端口、占内存 | Job Object / 退出清理 / 启动时检测并清理自家孤儿进程 |
| 端口/Cookie 多 Host 冲突 | 登录态互相踢掉 | 单实例锁；`--port 0`；不并存多 Host |
| 体积不达预期 | 「减小体积」目标落空 | 先量测再优化（裁剪依赖、禁用无用行）；如实对比 Electron 桌面端 |
| 复用 Web UI 与「工作台」心智冲突 | 中栏不是聊天，布局与上游默认相反 | 全部经自有插件控制 slot 内容，上游模板不感知 |

## 11. 验证与验收

功能验收：

- 安装后首次启动能自动完成 profile 引导并打开窗口，无控制台操作。— **开发态已验证（splash→Host→主窗口）**；安装包未验证（P4-2..P4-4）。
- 左栏点选中项 → 中栏切换对应工作台面板；右栏对话可发消息并流式返回。— **已验证（分开验证；中栏工作台面板激活时右栏按上游行为收起，见 §7.2/§7.3）**。
- 退出应用后无残留 Node 进程。— **已验证（正常关闭与强杀 Rust 进程后均无残留）**。
- 断网时仍能启动（不依赖首启下载）。— **未验证**（依赖首启 `dsh plugin add` 的离线可行性，P4-4 待办）。

工程验收：

- `scripts/smoke-host` 在 CI 上通过。— 本地通过；CI 尚未接入。
- 契约测试清单（§9.4）全部通过。— 本地 `scripts/contract.mjs` 覆盖（见 §13 备注），GitHub Actions 未验证。
- 上游版本升级 PR 流程演练一次成功（含一次模拟破坏性变更，能正确阻断）。— P5-3/P5-4 待完成/演练记录见 `docs/upstream-compat.md`。

## 12. 实施阶段

1. **阶段 0：可行性探针**（最先做，风险最高）
   - 用系统 Node 手动跑 `dsh --profile workbench ...`，确认 `dsh web: <url>` 输出格式与 `--port 0` 行为。
   - 查清 `ui-conversation` / `ui-chat` 的导出面，确定右栏走路径 A 还是 B。
   - 查清 profile 初始化与 bundle 安装的确切 CLI 参数。
2. **阶段 1：最小可运行壳**：Tauri 窗口 + sidecar 启动 dsh + splash 跳转 + 退出清理。
3. **阶段 2：workspace 与自有包**：`workbench-bundle` patch、`workbench-ui` 客户端插件骨架。
4. **阶段 3：三栏工作台**：左导航、中内容、右对话落地。
5. **阶段 4：打包与体积**：Node sidecar、WebView2 引导、安装器、体积量测。
6. **阶段 5：同步流水线**：契约测试、升级 CI、`docs/upstream-compat.md`。

## 13. 假设结论、实现现状与遗留假设

探针环境（P0-1）：Node `v24.22.3`、`pnpm@11.28.5`、`@deepseek-ai/dsh@0.4.0-rc.1`（`pnpm exec dsh --version` → `0.4.0-rc.1`）。探针在仓库 `.cache/probe` 临时目录完成（不入库）。阶段 1–3 实现与实测环境：Windows 11、系统 Node `v26.15.1`、`pnpm@11.28.5`、Rust 1.101.0、Tauri 2.13.1（开发态）。

### 13.1 原六条假设

| 假设 | 结论 | 依据 | 遗留 |
| --- | --- | --- | --- |
| `dsh web: <url>` 是稳定的就绪信号 | 已确认（P0-3、P1-4 单测） | Windows 实测 stdout 输出 `dsh web: http://127.0.0.1:<port>/?token=<REDACTED>`；`host.rs::parse_ready_line` 只接受回环 URL + 非空 token；`dsh-web-app` README「Readiness」 | — |
| `--port 0` 在 Windows 上可用 | 已确认（P0-3、P1-7 冒烟） | 多次实测由 OS 分配不同端口，URL 行与端口一致；`--no-open` 不自动开浏览器 | — |
| profile `workbench` 可用官方模板初始化并安装自有 bundle | 已确认（P0-2、P2-2、P2-4） | 模板初始化 + `dsh plugin --profile workbench add <bundle>` 在隔离与真实 `DSH_HOME` 都成功；Rust `profile.rs` 与 `scripts/lib/dsh.mjs` 自动化该序列；bundle 依赖须用 `link:../workbench-ui` | 发布形态的离线首启（P4-4）待验证 |
| `ui-conversation` 组件可独立挂载到右栏 | 原表述不成立，但**路径 A 成立**（P0-4、P3-3） | `conversation.content` 工厂 `variant: 'embedded'` + `FixedChatConversationView` + `sidebarRightTabs.register` + `sidebar.right.pane.tab`；真实模型流式回复实测成功 | 中栏为工作台面板时右栏被上游收起（13.2） |
| `dsh.client` 插件注入能拿到中区/右栏 slot | 已确认（P0-5、P2-4、P3 实测） | 启动清单含 `@dsh-person/workbench-ui`；组合资源 URL 200；左栏/中栏/右栏注册均实际渲染；`dsh.client.inject` 与 Cordis `inject` 区分见 §7.5 | 无（但真实服务 URL 不是 `/plugins/<id>/client.js`，见 13.2） |
| WebView 直接加载 `http://127.0.0.1:<port>/?token=...` 能建立 WS 与 Cookie | 已确认（P1-5，Tauri 2.13.1 实测） | Tauri 主窗口加载就绪 URL，实际显示完整 dsh Web UI 且能完成右栏会话流式回复（WebSocket）；HTTP 303→Cookie→200 链路在 smoke 与契约测试中验证 | 无 |

### 13.2 实现中发现并确认的上游契约（新增）

| 事实/约束 | 结论 | 依据/影响 |
| --- | --- | --- |
| 客户端资源路由 | **已确认**：真实路由为启动清单 `__DSH_BOOT__.entries[].url`（`plugins/??<pkg>/client.js&rev=<hash>`）；`/plugins/<id>/client.js` 在上游 0.4.0-rc.1 返回 404 | P2-4 实测；契约测试与 §9.4 已改；文档原路径为误记 |
| 右栏绑定条件 | **已确认（上游限制）**：`ui-sidebar-right` 仅在 `activePanelId === null`（Conversation 占据中栏）且有 Session 时绑定 surface | `ui-sidebar-right/src/client/index.ts` L165–186、`RightbarRoot.tsx` L44–50；实测点「待办」后右栏收起、回原生会话恢复。**产品影响**：中栏工作台面板激活时无法同时显示右栏 AI 对话；P3 验收三条路径各自通过，但「三栏始终并存」不成立，需与用户对齐设计（不改上游、不自建布局） |
| 右栏 tab 标题实时性 | 已确认：`title(address)` 打开时捕获，实时语言需 `sidebar.right.pane.tab.title` seat | 已注册并实测中↔英切换标签即时变化 |
| 会话头部 utilities 时机 | 已确认：blank hero 阶段不渲染，active 后出现 | 影响「AI 对话」重开按钮仅在会话激活后可见；空白会话由自动打开兜底 |
| bundle 依赖写法 | 已确认：`link:../workbench-ui` 在仓库 workspace 与 profile 均可用；`workspace:*` 在 profile 失败 | `workbench-bundle/package.json`、`pnpm-lock.yaml`、`ui-report.md` §5.3 |
| 组合资源鉴权 | 记录：`/plugins/??...` 无 Cookie 实测 200，`/` 无 Cookie 401 | 上游现状，未在自有包绕过；升级时复查 |
| Host 启动命令实现 | 记录：实际以 `node <dsh bin.js> --profile workbench --no-open --host 127.0.0.1 --port 0` 调用（等价 `dsh` CLI）；未自建 Cordis 树 | `host.rs::HOST_ARGS`、`profile.rs::resolve_runtime`；单测锁定参数 |
| 运行环境限制（非产品缺陷） | 记录：宿主环境若禁止写 `%LOCALAPPDATA%`，WebView2 会创建失败（0x800700AA / 0x8000FFFF）；`DSH_PERSON_WEBVIEW_DIR` 可指向可写目录；`DSH_PERSON_LOG` 可覆盖日志路径 | P1-5 排障过程；正常桌面用户无需设置 |

### 13.3 遗留假设/未完成（不阻塞开发态 G1–G3，阻塞发布）

| 项 | 状态 | 计划 |
| --- | --- | --- |
| P4-2 打包集成 Node sidecar 与 dsh 依赖树 | 未完成：sidecar 下载脚本已完成（`scripts/fetch-node-sidecar.mjs`，v24.22.3，SHA256 校验，产物 `binaries/dsh-node-<triple>.exe`）；`tauri.conf.json` 尚未配置 `externalBin`/`resources`，Rust 仍解析工作区路径 | 用 `pnpm deploy --prod` 产出 runtime 目录 → `externalBin` + `resources` → 生产路径解析；验证无系统 Node 可启动 |
| P4-3 安装器/WebView2 引导/图标 | 部分：图标已生成（`icons/*`）；NSIS 配置未验证 | 构建安装包并实测安装/启动 |
| P4-4 离线首启 | 未验证：首启 `dsh plugin add` 需 pnpm，是否联网未知 | 预烘焙 profile 或保证 runtime 自带 pnpm 且不访问 registry，再断网实测 |
| P4-5 体积实测 | 部分：见 §8 本机实测（Node zip 36.0 MB / node.exe 89.6 MB / 开发态 node_modules 720.2 MB / debug exe 12.5 MB）；安装包未构建 | 打包后实测安装包与安装后磁盘并替换 §8 |
| P3-2 数据走 Remote | 未满足：待办/笔记为 localStorage，定时任务占位；未发现 G0 清单内的 todo/notes Remote 命名空间 | 后续在自有 bundle 增加 Host 侧 Remote，或接入上游已有命名空间（如 `schedule`）后再改；不猜 API |
| P5-2 契约测试 | **已完成（本地全绿）**：`scripts/contract.mjs` + `scripts/contract-ui.mjs`；`pnpm run test:contract` 实跑 **9 PASS / 0 FAIL / 0 SKIP**（真实 `DSH_HOME` 下右栏真实流式对话）；`CONTRACT_SKIP_CHAT=1` 时 right-chat-stream 显式 SKIP（6 PASS/2 SKIP 于隔离空白会话的 UI 子集） | CI/无凭据环境可用 `CONTRACT_SKIP_CHAT=1` 或接入 mock provider |
| P5-3 升级 CI / P5-4 破坏演练 | **本地部分完成**：`.github/workflows/upgrade.yml` 已写（周检 + 手动触发 + 失败阻断 PR）；`node scripts/contract.mjs --drill` 两类模拟破坏均被阻断（见 `docs/upstream-compat.md` §6）；`node scripts/upgrade.mjs` 可查询 npm 新版（当前 latest=0.4.0-rc.2 > pin=0.4.0-rc.1，未自动应用）；`--apply` 仅在隔离副本验证 | **未执行**真实 GitHub Actions 触发与真实 PR 创建（本环境无推送/PR 凭据）；需有权限环境手动触发一次核对；CI 中右栏对话项因无模型凭据设置 `CONTRACT_SKIP_CHAT=1` |
| 就绪后 Host 崩溃的主窗口提示/重启 | 未实现（仅 splash 启动阶段错误 + 重试；退出清理与单实例已验证） | 可在后续监听子进程退出并让主窗口展示阻塞态/重启按钮 |
| 三栏始终并存 | 受上游 `ui-sidebar-right` 约束未实现；当前为「工作台面板=左+中」「原生会话=左+中+右（含 AI 对话 tab）」 | 需与用户对齐：接受现状，或调整设计（如工作台模块改右栏 tab / 等待上游扩展点）；不改上游 |
