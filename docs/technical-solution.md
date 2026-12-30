# 个人工作台（dsh × Tauri）技术方案

- 状态：阶段 0 可行性探针完成，闸门 G0 通过（结论见 §13）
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
- 启动 token 只出现在 splash 跳转的 URL 与 shim 日志中；进程退出即失效。
- Tauri 侧**不配置**任何远程 IPC 授权（不开启远程域 capability），主窗口加载 loopback 后不具备调用 Tauri 命令的能力。
- sidecar 的环境变量做白名单化，避免把桌面进程的敏感变量泄给 Host 子进程。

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

### 7.2 中栏：工作台内容

- 在主内容 slot 注册自有面板；面板内容随左栏选中项切换。
- 面板通过 Typert Remote 取数据（`ctx.remote.<namespace>`），不直接解析 Host 内部数据结构。
- 与 dsh 原生会话页并存：左栏选中「工作台」时显示工作台面板，选中原生会话时显示原生会话。

### 7.3 右栏：AI 对话窗口

**G0 结论（P0-4）：走路径 A（复用上游对话视图），不启用路径 B。**

依据与落地范式（供 P3-3 照抄）：

- `packages/client/ui-conversation` **不导出**可独立挂载的 Chat 组件（原假设「可独立挂载」表述不成立）；它经 `conversation.content` Component Factory 渲染，工厂支持 `variant: 'embedded'`。
- 注册入口：`ui-sidebar-right` 的 `sidebarRightTabs.register(...)` + `sidebar.right.pane.tab`（keyed，session scope，两段式）；`RightbarRoot` 已自带 `<SessionProvider session={view.reference}>`，tab body 自动获得 session 标准 props（已知限制：无 session 时无 surface）。
- 渲染：`renderFactorySlot('conversation.content', { variant: 'embedded', ... }, { slots: { views: FixedChatConversationView } })`（`FixedChatConversationView` 内部 `renderSlot('conversation.session', { view: 'chat' })`），即上游 `ui-subagent` 已使用的组合写法；若渲染位置拿不到所需 session，用 `ui-slots` 的 `SessionProvider session={reference}` 显式包一层。

回退路径 B（仅当阶段 2/3 实测该工厂无法在右栏渲染时启用）：以 `@Remote({ mode: 'stream' })` 流式 API 自建轻量对话面板，消费同一会话服务；发送消息、接收流式回复、展示工具调用状态。

右栏宽度与行为沿用 `ui-layout`（首次打开 45% viewport，上限 70%，中区需保留 400px 时先压缩右栏到 300px 再关闭）。不新增布局存储键。

### 7.4 主题与国际化

- 主题用 `ui-theme`，文案用 `locale`，不自建主题系统。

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

## 8. 体积预算与优化

组成部分（安装后磁盘 / 安装包压缩后为估算，实装后以 `scripts` 实测记录）：

| 组成 | 说明 | 压缩后量级（估算） |
| --- | --- | --- |
| Tauri 运行时 + 应用 Rust 代码 | 不携带浏览器内核 | 3–8 MB |
| WebView2 | Windows 11 系统自带；Windows 10 可能需要引导安装 | 0 / 外部 |
| Node sidecar | 官方 Node 24/26 构建 | ~35–45 MB |
| `@deepseek-ai/dsh` 依赖树 | 含 sqlite、web 构建产物、pnpm 工具链相关 | ~60–120 MB（需实测） |
| 自有 bundle + UI | 很小 | < 2 MB |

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
   - Remote 契约：升级后按上游要求重新生成 remote 类型（上游改 Remote 需重新构建库），构建通过。
   - 三栏渲染冒烟：左/中/右三区都渲染成功，右栏对话能发一条消息并收到流式返回（可用 mock provider）。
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

- 安装后首次启动能自动完成 profile 引导并打开窗口，无控制台操作。
- 左栏点选中项 → 中栏切换对应工作台面板；右栏对话可发消息并流式返回。
- 退出应用后无残留 Node 进程。
- 断网时仍能启动（不依赖首启下载）。

工程验收：

- `scripts/smoke-host` 在 CI 上通过。
- 契约测试清单（§9.4）全部通过。
- 上游版本升级 PR 流程演练一次成功（含一次模拟破坏性变更，能正确阻断）。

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

## 13. 待验证假设（阶段 0 / G0 结论）

探针环境（P0-1）：Node `v24.22.3`、`pnpm@11.28.5`、`@deepseek-ai/dsh@0.4.0-rc.1`（`pnpm exec dsh --version` → `0.4.0-rc.1`）。探针在仓库 `.cache/probe` 临时目录完成（不入库）。

| 假设 | 结论 | 依据 | 遗留 |
| --- | --- | --- | --- |
| `dsh web: <url>` 是稳定的就绪信号 | 已确认（P0-3） | Windows 实测 stdout 输出 `dsh web: http://127.0.0.1:<port>/?token=<REDACTED>`（约 5.1s 就绪）；`dsh-web-app` README「Readiness」：URL 行与浏览器打开只在 Loader 树稳定且 required-startup 审计通过后发布 | — |
| `--port 0` 在 Windows 上可用 | 已确认（P0-3） | 两次实测由 OS 分配 6034、6064，URL 行与该端口一致；`--no-open` 不自动开浏览器 | — |
| profile `workbench` 可用官方模板初始化并安装自有 bundle | 已确认（P0-2） | `dsh --profile workbench --from-default-profile web --help` 建出 profile（bundles = base + web-app）；`dsh plugin --profile workbench add <包路径>` 写入 `dependencies` 并追加 `dsh.profile.bundles`；命令序列见 §5.1 | 应用侧自动化归 P2-2 |
| `ui-conversation` 组件可独立挂载到右栏 | 原表述不成立，但**路径 A 成立**（P0-4） | `ui-conversation` 无独立组件导出，仅经 `conversation.content` 工厂（`variant: 'embedded'`）渲染；`ui-subagent` 已用 `FixedChatConversationView` + `sidebarRightTabs.register` + `sidebar.right.pane.tab` 组合；`RightbarRoot` 自带 `SessionProvider`；范式见 §7.3 | — |
| `dsh.client` 插件注入能拿到中区/右栏 slot | 声明、slot 名、Remote 清单已确认（P0-5）；构建后渲染实测留在阶段 2 | `DshClientManifest` 字段语义、`./client` 导出、slot 名与 `ctx.remote.<namespace>` 清单见 §7.5 | P2-3/P2-4 实测渲染 |
| WebView 直接加载 `http://127.0.0.1:<port>/?token=...` 能建立 WS 与 Cookie | HTTP→Cookie→WS 链路已用 Node 探针确认（P0-3）；真实 WebView 留阶段 1 | token URL 首请求 303 并设 Cookie（HttpOnly/SameSite/Path）→ `./` 返回 200 `text/html`；带 Cookie 连 `/api/remote.mux` 得 101 | P1-5 实测 |
