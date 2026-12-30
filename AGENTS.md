# AGENTS.md

本仓库是「个人工作台」桌面应用：**Electron 壳 + Node 运行的 dsh（DeepSeek Harness）Host + dsh Web UI 三栏工作台**。
> 2026-12-30 架构变更：桌面壳由 Tauri 2（Rust）改回 **Electron**（用户决策，方便开发）。原 Tauri 实现已移除；dsh Host、profile 引导、三栏 UI 插件、冒烟/契约测试、Node sidecar 与升级流水线保留。历史决策见 `docs/technical-solution.md` §0 与 §13。
读本文档的模型/Agent 在改代码前必须先读完本文件与 `docs/technical-solution.md`。

## 1. 一句话架构

```
Electron main（Node 主进程）
  ├─ 单实例锁（requestSingleInstanceLock，第二实例聚焦已有窗口）
  ├─ 检查/初始化 $DSH_HOME/profiles/workbench（官方 web 模板 + workbench-bundle）
  ├─ spawn: node <dsh bin.js> --profile workbench --no-open --host 127.0.0.1 --port 0
  │     （开发期系统 node；发布期 resources/runtime/node/node[.exe]，等价于 dsh CLI）
  ├─ 逐行读 stdout/stderr，仅以 "dsh web: " 行判定就绪并解析 URL（60s 超时/早退报错）
  ├─ 创建主窗口加载 http://127.0.0.1:<port>/?token=...；关闭加载页
  └─ 窗口关闭/应用退出 → taskkill /T /F（Windows）或 kill 进程组 → 退出
        │
        ▼
  dsh Host（Node，profile = workbench）
        │ 同源 HTTP + WebSocket（/api/remote.mux）
        ▼
  主窗口（Chromium/Electron renderer）加载 dsh Web UI（React 插件体系）
     ├─ ui-layout AppFrame：左栏 / 中区 / 右栏
     ├─ 自有 client 插件 workbench-ui：左功能导航、中工作台面板、右 AI 对话面板
     └─ 上游 ui-chat / ui-conversation / ui-session 等
```

- Electron main 只负责：单实例、启动/停止 Host 子进程、解析就绪输出、加载页与主窗口、退出清理。
- 业务、Agent、会话、工具全部在 dsh Host；UI 全部由 dsh Web UI + 我们的 client 插件提供。
- 上游 `@deepseek-ai/dsh` 是 npm 依赖，**不是**本仓库源码。

## 2. 硬约束（违反即方案错误）

1. **不能改上游源码**：`node_modules`、上游 patch 文件、vendored 源码一律不改。上游升级靠改版本号 + 改我们的包。
2. **只能走 profile 启动**：任何启动 dsh 的代码都必须是 `dsh --profile workbench ...` 之类的命名 profile 启动。禁止自建 Cordis 启动树、禁止进程内 `import` 插件直接挂载、禁止 vendored CLI。通过 `node <@deepseek-ai/dsh/lib/bin.js>` 调用官方 CLI 入口是允许的等价形式。
3. **不能占用 `desktop` profile 名**（上游保留给 Electron 桌面端）。本项目 profile 名固定为 `workbench`。
4. **Host 只监听 `127.0.0.1`**，端口用 `--port 0` 由 OS 分配；不传 `--public-url`、不传 `--trusted-host`；永远带 `--no-open`。
5. **主窗口不获得任何桌面能力**：主窗口加载 loopback 页面，不挂 preload、`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`；只有内置加载页（`src/loading`）可经 preload 暴露的 `host:start` / `host:stop` 与主进程通信；主窗口禁止导航离开 loopback origin、禁止新开窗口（外部链接交给系统浏览器）。
6. **不依赖首启联网**：发布版自带 Node 运行时（`apps/desktop/runtime/node`）与 dsh 依赖树/自有 bundle（`runtime/dsh`、`runtime/bundles`）；发布态 profile 引导直接复制 resources 中的 bundle，不调用 pnpm/网络。系统 Node 仅用于开发期。
7. **patch 语义**：`cordis.patch.yml` 的 patch 会替换目标行的整个 `config`，必须写全该行配置键；只 patch 自有行，不覆盖上游默认配置。
8. **三栏全部经 `ui-layout` 既有 slot 实现**，不自建布局系统、不自建主题、不自建宽度存储键。
9. **客户端只能通过具体 Remote 函数访问 Host**（`ctx.remote.<namespace>`），不得用 JS Proxy 猜服务名，不得依赖未被 `dsh.client.inject` 声明的包。
10. **不自创 dsh API**：不确定的 CLI 参数、导出名、slot 名、Remote 名，先去上游源码/README 里查，查不到就记录为待验证，不要编造。

## 3. 目录职责

| 路径 | 职责 | 允许改动 |
| --- | --- | --- |
| `apps/desktop/src/` | Electron main（`main.mjs`）、Host 管理（`dsh-host.mjs`）、加载页 preload（`preload.cjs`）、内置加载页（`loading/index.html`） | 是 |
| `apps/desktop/binaries/`、`apps/desktop/runtime/` | Node sidecar 与 staging 运行时（构建产物，不入库） | 构建生成，不提交 |
| `apps/desktop/electron-builder.yml`、`build/` | Electron 打包配置与图标 | 是 |
| `packages/workbench-bundle/` | dsh bundle：`cordis.patch.yml` + host 侧插件 | 是 |
| `packages/workbench-ui/` | dsh client 插件：左导航、中面板、右对话 | 是 |
| `packages/runtime/` | 发布用 dsh 运行时打包锚点（`pnpm deploy --prod` 的 filter 目标） | 是 |
| `scripts/` | sidecar 下载、runtime staging、启动冒烟、契约测试、升级检查 | 是 |
| `docs/technical-solution.md` | 技术方案（架构决策的事实来源） | 是（改决策必须同步改） |
| `docs/upstream-compat.md` | 上游升级适配记录 | 是 |
| 上游 `@deepseek-ai/*` 包 | 只读 | **否** |

## 4. 常用命令（以 `package.json` 实际脚本为准）

```bash
# 安装依赖
pnpm install

# 构建自有包（client 插件与 host 插件）
pnpm run build:packages

# 仅用 CLI 起 Host 调试（dsh 来自仓库依赖，未全局安装时用 pnpm exec）
pnpm exec dsh --profile workbench --no-open --host 127.0.0.1 --port 0

# 启动冒烟：起 Host、抓取 "dsh web: <url>"、认证后探测 HTTP 200、退出（token 打码）
pnpm run smoke:host

# Electron 开发（先构建自有包；首次会初始化 workbench profile）
pnpm --filter @dsh-person/desktop dev

# 准备 Node sidecar（按 engines.node 下载并校验，输出 apps/desktop/binaries/）
pnpm run sidecar:node

# staging 发布运行时（node + dsh deploy + 自有 bundles，输出 apps/desktop/runtime）
pnpm run stage:runtime

# Electron 打包（unpacked 目录 / 安装包）
pnpm --filter @dsh-person/desktop pack:dir
pnpm --filter @dsh-person/desktop build

# 契约测试（含三栏 UI 与右栏流式；无模型凭据时设 CONTRACT_SKIP_CHAT=1）
pnpm run test:contract

# 上游升级检查（--apply 才改文件）
pnpm run upgrade:check
```

说明：在受限宿主环境（例如由其他桌面应用的受限子进程启动）无法写用户目录时，可用环境变量 `DSH_PERSON_USER_DATA`、`DSH_PERSON_LOG`、`DSH_PERSON_RUNTIME_DIR`、`DSH_HOME` 把数据/日志/运行时指到可写目录；正常用户不需要设置。

## 5. 改代码时的检查清单

改 Electron 壳：

- [ ] Host 子进程固定 argv：`--profile workbench --no-open --host 127.0.0.1 --port 0`（`apps/desktop/src/dsh-host.mjs`），没有多余网络参数
- [ ] 就绪只认 `dsh web: ` 输出行，不靠轮询端口猜；60s 超时与子进程早退都有明确错误（附最后 50 行打码日志）
- [ ] 窗口关闭/应用退出会终止 Host 子进程树（Windows `taskkill /T /F`；POSIX kill 进程组）；单实例锁生效
- [ ] 主窗口不挂 preload、不开启 `nodeIntegration`，开启 `contextIsolation`/`sandbox`；只有加载页 preload 暴露 `host:start`/`host:stop`
- [ ] 环境变量白名单传给 Host，不泄露桌面/Electron 敏感变量；日志/错误不输出 launch token
- [ ] 发布态资源路径（`process.resourcesPath/runtime`）与开发态路径都能解析；`stage:runtime` 产物完整（node、dsh、bundles）

改 `workbench-bundle`：

- [ ] 改动以 `cordis.patch.yml` 的 `id` 目标为准，目标 `id` 在上游确实存在
- [ ] patch 的 `config` 写全整行配置键，不依赖被替换前的旧值
- [ ] 自有 bundle 依赖自有 UI 用 `link:../workbench-ui`（profile 场景 `workspace:*` 不可解析）

改 `workbench-ui`：

- [ ] `dsh.client.inject` 声明了所有用到的客户端包；Cordis 服务另由 `export const inject` 声明
- [ ] 左/中/右分别注册到 `ui-sidebar`、主区 slot、`ui-sidebar-right`，不自造布局
- [ ] 数据访问走 `ctx.remote.<namespace>` 的具体函数（待办/笔记当前为 localStorage，接入 Remote 时不得猜服务名）
- [ ] 新增依赖包版本与上游 `@deepseek-ai/dsh` 的版本对齐（精确版本）

改 `scripts/`：

- [ ] 不打印 launch token；错误经 `redact()`
- [ ] `pnpm run smoke:host` 与 `pnpm run test:contract` 可重复执行，互不占用固定端口

## 6. 上游同步

- `@deepseek-ai/dsh` 必须写精确版本（无 `^`/`~`）。
- 升级时：改版本 → 装依赖 → 跑 `pnpm run smoke:host` 与 `pnpm run test:contract` → 在 `docs/upstream-compat.md` 记录破坏性变更与适配。
- 契约测试失败时**只改自有包**；如果确实需要上游改动，停止实现并告知用户，不私自 fork。
- 升级后必须重新检查：web-app CLI 参数、profile 初始化流程、`dsh.client` 清单字段、`cordis.patch.yml` 目标 id、Remote 导出（上游要求重新构建生成物时要按上游命令重建）。
- `.github/workflows/upgrade.yml` 会每周检查 npm 新版并尝试开升级 PR（契约失败阻断）。

## 7. 禁止事项

- 不提交 Node/Electron 二进制、`node_modules`、`runtime/`、`binaries/`、`dist-electron/`、构建产物。
- 不在日志/错误信息里输出 launch token。
- 不使用 `--public-url`、`--trusted-host`、`--host 0.0.0.0`。
- 不新增与任务无关的抽象、配置项、兼容层。
- 不删除或改写既有注释（除非该行逻辑本身被本次任务改动）。
- 不把业务逻辑放进 Electron main；不把主窗口变成可调用桌面 API 的页面。

## 8. 完成标准

一次改动视为完成，需同时满足：

1. 受影响包的构建通过（`pnpm run build:packages`；改壳时 `pnpm --filter @dsh-person/desktop pack:dir` 或至少 `electron .` 启动验证）。
2. `pnpm run smoke:host` 通过（涉及启动/依赖/bundle 时必跑）；改壳或 UI 时 `pnpm run test:contract` 通过（无凭据可用 `CONTRACT_SKIP_CHAT=1` 并如实说明）。
3. 技术方案中的相关决策与实现一致；不一致时先更新 `docs/technical-solution.md` 再改代码。
4. 若引入新的「待验证假设」，写入 `docs/technical-solution.md` §13。
