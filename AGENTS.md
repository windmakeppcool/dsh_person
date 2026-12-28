# AGENTS.md

本仓库是「个人工作台」桌面应用：**Tauri 2 壳 + Node 运行的 dsh（DeepSeek Harness）Host + dsh Web UI 三栏工作台**。
读本文档的模型/Agent 在改代码前必须先读完本文件与 `docs/technical-solution.md`。

## 1. 一句话架构

```
Tauri(Rust) ──spawn──▶ dsh --profile workbench --no-open --host 127.0.0.1 --port 0
    │                        │ 输出 "dsh web: http://127.0.0.1:<port>/?token=..."
    └─ 打开窗口加载该 URL ──▶ dsh Web UI（左导航 / 中工作台 / 右 AI 对话）
```

- Rust 只负责：单实例锁、启动/停止 Host 子进程、解析就绪输出、开窗口、退出清理。
- 业务、Agent、会话、工具全部在 dsh Host；UI 全部由 dsh Web UI + 我们的 client 插件提供。
- 上游 `@deepseek-ai/dsh` 是 npm 依赖，**不是**本仓库源码。

## 2. 硬约束（违反即方案错误）

1. **不能改上游源码**：`node_modules`、上游 patch 文件、vendored 源码一律不改。上游升级靠改版本号 + 改我们的包。
2. **只能走 profile 启动**：任何启动 dsh 的代码都必须是 `dsh --profile workbench ...` 之类的命名 profile 启动。禁止自建 Cordis 启动树、禁止进程内 `import` 插件直接挂载、禁止 vendored CLI。
3. **不能占用 `desktop` profile 名**（上游保留给 Electron 桌面端）。本项目 profile 名固定为 `workbench`。
4. **Host 只监听 `127.0.0.1`**，端口用 `--port 0` 由 OS 分配；不传 `--public-url`、不传 `--trusted-host`；永远带 `--no-open`。
5. **不向加载 loopback 的窗口授予任何 Tauri 权限**：不配远程域 IPC，capability 只授予内置 splash 页面。
6. **不依赖首启联网**：发布版自带 Node sidecar，不下载运行时。系统 Node 至多是可选开关。
7. **patch 语义**：`cordis.patch.yml` 的 patch 会替换目标行的整个 `config`，必须写全该行配置键；只 patch 自有行，不覆盖上游默认配置。
8. **三栏全部经 `ui-layout` 既有 slot 实现**，不自建布局系统、不自建主题、不自建宽度存储键。
9. **客户端只能通过具体 Remote 函数访问 Host**（`ctx.remote.<namespace>`），不得用 JS Proxy 猜服务名，不得依赖未被 `dsh.client.inject` 声明的包。
10. **不自创 dsh API**：不确定的 CLI 参数、导出名、slot 名、Remote 名，先去上游源码/README 里查，查不到就记录为待验证，不要编造。

## 3. 目录职责

| 路径 | 职责 | 允许改动 |
| --- | --- | --- |
| `apps/desktop/src-tauri/` | Rust：进程管理、窗口、splash、profile 引导 | 是 |
| `apps/desktop/splash/` | 内置启动页（静态资源，唯一有 Tauri command 权限的页面） | 是 |
| `packages/workbench-bundle/` | dsh bundle：`cordis.patch.yml` + host 侧插件 | 是 |
| `packages/workbench-ui/` | dsh client 插件：左导航、中面板、右对话 | 是 |
| `scripts/` | sidecar 准备、启动冒烟 | 是 |
| `docs/technical-solution.md` | 技术方案（架构决策的事实来源） | 是（改决策必须同步改） |
| `docs/upstream-compat.md` | 上游升级适配记录 | 是 |
| 上游 `@deepseek-ai/*` 包 | 只读 | **否** |

## 4. 常用命令（计划中的工作区布局；若 package.json 尚未建立对应脚本，先补脚本再执行）

```bash
# 安装依赖
pnpm install

# 构建自有包（client 插件与 host 插件）
pnpm --filter @dsh-person/workbench-ui build
pnpm --filter @dsh-person/workbench-bundle build

# 仅用 CLI 起 Host 调试（不经过 Tauri；dsh 来自仓库依赖，未全局安装时用 pnpm exec）
pnpm exec dsh --profile workbench --no-open --host 127.0.0.1 --port 0

# 启动冒烟：起 Host、抓取 "dsh web: <url>"、探测 HTTP 200、退出
pnpm run smoke:host

# 桌面端开发（需要先构建自有包）
pnpm --filter @dsh-person/desktop tauri dev

# 桌面端打包
pnpm --filter @dsh-person/desktop tauri build

# 准备 Node sidecar（按 engines.node 下载并校验）
pnpm run sidecar:node
```

命令以仓库内 `package.json` 实际脚本为准；修改脚本名要同步更新本节。

## 5. 改代码时的检查清单

改 Rust / Tauri：

- [ ] 子进程命令是 `dsh --profile workbench --no-open --host 127.0.0.1 --port 0`，没有多余的网络参数
- [ ] 就绪只认 `dsh web: ` 输出行，不靠轮询端口猜
- [ ] 就绪超时（60s）与子进程早退都有明确错误提示
- [ ] 窗口关闭 / 应用退出会 kill Host，Windows 有强杀兜底
- [ ] 新增 Tauri command 只加在 splash 的 capability 里，主窗口不授予权限

改 `workbench-bundle`：

- [ ] 改动以 `cordis.patch.yml` 的 `id` 目标为准，目标 `id` 在上游确实存在
- [ ] patch 的 `config` 写全整行配置键，不依赖被替换前的旧值

改 `workbench-ui`：

- [ ] `dsh.client.inject` 声明了所有用到的客户端包
- [ ] 左/中/右分别注册到 `ui-sidebar`、主区 slot、`ui-sidebar-right`，不自造布局
- [ ] 数据访问走 `ctx.remote.<namespace>` 的具体函数
- [ ] 新增依赖包版本与上游 `@deepseek-ai/dsh` 的版本对齐

## 6. 上游同步

- `@deepseek-ai/dsh` 必须写精确版本（无 `^`/`~`）。
- 升级时：改版本 → 装依赖 → 跑 `pnpm run smoke:host` 与契约测试 → 在 `docs/upstream-compat.md` 记录破坏性变更与适配。
- 契约测试失败时**只改自有包**；如果确实需要上游改动，停止实现并告知用户，不私自 fork。
- 升级后必须重新检查：web-app CLI 参数、profile 初始化流程、`dsh.client` 清单字段、`cordis.patch.yml` 目标 id、Remote 导出（上游要求重新构建生成物时要按上游命令重建）。

## 7. 禁止事项

- 不提交 Node 二进制、`node_modules`、`target/`、构建产物。
- 不在日志/错误信息里输出 launch token。
- 不使用 `--public-url`、`--trusted-host`、`--host 0.0.0.0`。
- 不新增与任务无关的抽象、配置项、兼容层。
- 不删除或改写既有注释（除非该行逻辑本身被本次任务改动）。

## 8. 完成标准

一次改动视为完成，需同时满足：

1. 受影响包的构建通过。
2. `pnpm run smoke:host` 通过（涉及启动/依赖/bundle 时必跑）。
3. 技术方案中的相关决策与实现一致；不一致时先更新 `docs/technical-solution.md` 再改代码。
4. 若引入新的「待验证假设」，写入 `docs/technical-solution.md` §13。
