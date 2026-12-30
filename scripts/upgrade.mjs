// P5-3 上游升级检查：查询 npm 最新 @deepseek-ai/dsh 与 pin 比较；--apply 时改写版本号、docs 变更记录与 PR 正文。
// 不访问私有凭据；只读公共 npm registry。
// 用法：
//   node scripts/upgrade.mjs [--apply] [--registry https://registry.npmjs.org]
// 输出（以及写入 $GITHUB_OUTPUT 若存在）：current=<pin>、latest=<latest>、upgrade=true|false

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const apply = args.includes('--apply')
const registryIndex = args.indexOf('--registry')
const registry = (registryIndex !== -1 ? args[registryIndex + 1] : process.env.DSH_UPGRADE_REGISTRY || 'https://registry.npmjs.org').replace(/\/+$/, '')

function readJson(filePath) { return JSON.parse(readFileSync(filePath, 'utf8')) }
function writeJson(filePath, value) { writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`) }

function parseSemver(value) {
  const clean = String(value).trim().replace(/^v/, '')
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+?))?(?:\+.*)?$/.exec(clean)
  if (match === null) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] === undefined ? [] : match[4].split('.') }
}

function compareSemver(a, b) {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === null || right === null) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  const length = Math.max(left.pre.length, right.pre.length)
  for (let index = 0; index < length; index += 1) {
    const x = left.pre[index]
    const y = right.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) > Number(y) ? 1 : -1
    if (xn) return -1
    if (yn) return 1
    return x > y ? 1 : -1
  }
  return 0
}

function writeOutputs(values) {
  for (const [key, value] of Object.entries(values)) console.log(`${key}=${value}`)
  const outputFile = process.env.GITHUB_OUTPUT
  if (outputFile !== undefined && outputFile !== '') {
    const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n')
    writeFileSync(outputFile, `${lines}\n`, { flag: 'a' })
  }
}

async function main() {
  const rootPkgPath = path.join(root, 'package.json')
  const rootPkg = readJson(rootPkgPath)
  const current = rootPkg.dependencies?.['@deepseek-ai/dsh']
  if (typeof current !== 'string' || !/^\d+\.\d+\.\d+/.test(current)) {
    throw new Error(`根 package.json 的 @deepseek-ai/dsh 必须是精确版本，当前：${current}`)
  }
  const response = await fetch(`${registry}/@deepseek-ai/dsh/latest`, { headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(`查询 npm registry 失败：HTTP ${response.status}`)
  const latestPkg = await response.json()
  const latest = String(latestPkg.version ?? '')
  if (parseSemver(latest) === null) throw new Error(`npm 返回了无法解析的版本：${latest}`)
  const upgrade = compareSemver(latest, current) > 0
  writeOutputs({ current, latest, upgrade: String(upgrade) })
  if (!upgrade) {
    console.log(`[upgrade] 已是最新：pin=${current}，registry latest=${latest}（无需升级）`)
    return
  }
  if (!apply) {
    console.log(`[upgrade] 发现新版 ${latest}（当前 ${current}）；未加 --apply，仅报告，不修改文件`)
    return
  }
  console.log(`[upgrade] 升级 @deepseek-ai/dsh：${current} -> ${latest}`)
  rootPkg.dependencies['@deepseek-ai/dsh'] = latest
  writeJson(rootPkgPath, rootPkg)

  const uiPkgPath = path.join(root, 'packages', 'workbench-ui', 'package.json')
  const uiPkg = readJson(uiPkgPath)
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const entries = uiPkg[section]
    if (entries === undefined) continue
    for (const name of Object.keys(entries)) {
      if (name.startsWith('@deepseek-ai/dsh-') && entries[name] === current) entries[name] = latest
    }
  }
  writeJson(uiPkgPath, uiPkg)

  const bundlePkgPath = path.join(root, 'packages', 'workbench-bundle', 'package.json')
  const bundlePkg = readJson(bundlePkgPath)
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const entries = bundlePkg[section]
    if (entries === undefined) continue
    for (const name of Object.keys(entries)) {
      if (name.startsWith('@deepseek-ai/') && entries[name] === current) entries[name] = latest
    }
  }
  writeJson(bundlePkgPath, bundlePkg)

  // 在 docs/upstream-compat.md 变更记录追加一行（同版本不重复追加）。
  const compatPath = path.join(root, 'docs', 'upstream-compat.md')
  const compat = readFileSync(compatPath, 'utf8')
  if (!compat.includes(`| ${latest} |`)) {
    const today = new Date().toISOString().slice(0, 10)
    const row = `| ${today} | ${latest} | CI 自动升级候选（${current} -> ${latest}）；破坏性变更待人工复核 | 版本号同步到根与自有包；契约/冒烟结果见升级 PR |\n`
    const marker = '\n## 4. '
    const index = compat.indexOf(marker)
    const updated = index === -1 ? `${compat}${row}` : `${compat.slice(0, index)}\n${row}${compat.slice(index)}`
    writeFileSync(compatPath, updated)
  }

  const body = [
    `## 上游升级：\`@deepseek-ai/dsh\` ${current} -> ${latest}`,
    '',
    '本 PR 由 `.github/workflows/upgrade.yml` 自动生成，**需人工审查后合入**。',
    '',
    '### 已执行',
    '- 根 `package.json`、`packages/workbench-ui/package.json`、`packages/workbench-bundle/package.json` 的 `@deepseek-ai/dsh*` 精确版本同步。',
    '- `pnpm install`（由工作流执行并提交 lockfile 变化）。',
    '- `pnpm run build:packages`、`pnpm run test:contract`（无凭据环境设置 `CONTRACT_SKIP_CHAT=1`，输出中对话项为 SKIP）、`pnpm run smoke:host`。',
    '',
    '### 请人工确认',
    '- 阅读上游发布说明/变更日志，核对 §2 升级检查清单，回填 `docs/upstream-compat.md` 的破坏性变更与适配说明。',
    '- 确认契约测试与冒烟证据（CI 日志）；若需改上游才能通过，按 `AGENTS.md` §6 停止并反馈。',
    '',
    `registry: ${registry}`,
    '',
  ].join('\n')
  const cacheDir = path.join(root, '.cache')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(path.join(cacheDir, 'upgrade-pr-body.md'), body)
  console.log(`[upgrade] 已改写版本与文档；PR 正文写入 .cache/upgrade-pr-body.md`)
}

main().catch(error => {
  console.error(`[upgrade] FAIL：${error?.message ?? error}`)
  process.exit(1)
})
