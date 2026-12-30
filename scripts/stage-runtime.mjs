// Electron 发布用运行时 staging：产出 apps/desktop/runtime（electron-builder extraResources 复制到 resources/runtime）：
//   runtime/node/node[.exe]                       来自 P4-1 的 Node sidecar
//   runtime/dsh/node_modules/...                  pnpm deploy --prod（hoisted，自包含 dsh CLI 与依赖）
//   runtime/bundles/workbench-bundle|workbench-ui 自有包产物（真实文件，供 profile 直接安装/离线首启）
//   runtime/manifest.json                         版本清单（dsh / node）
// 产物目录在 .gitignore 中；本脚本可重复执行（每次重建 runtime）。
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { chmodSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runtimeDir = path.join(root, 'apps', 'desktop', 'runtime')
const binariesDir = path.join(root, 'apps', 'desktop', 'binaries')
const dshVersion = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies['@deepseek-ai/dsh']

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32' && (command === 'pnpm' || /\.(cmd|bat)$/i.test(command)),
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} 失败（${result.status}）`)
}

function copyPackage(sourceDir, targetDir, include) {
  if (!existsSync(sourceDir)) throw new Error(`缺少源包：${sourceDir}`)
  mkdirSync(targetDir, { recursive: true })
  for (const entry of include) {
    const from = path.join(sourceDir, entry)
    if (!existsSync(from)) continue
    cpSync(from, path.join(targetDir, entry), { recursive: true })
  }
}

console.log(`[stage-runtime] dsh=${dshVersion}，产物目录 ${runtimeDir}`)
// 1. 先构建自有包（workbench-ui / workbench-bundle）
run(process.execPath, [path.join(root, 'scripts', 'build-packages.mjs')])

// 2. 重建 runtime
rmSync(runtimeDir, { recursive: true, force: true })
mkdirSync(runtimeDir, { recursive: true })

// 3. pnpm deploy 自包含 dsh（hoisted，避免 .pnpm 之外的符号链接；删除部署带入的 workspace 链接）
run('pnpm', [
  '--filter', '@dsh-person/runtime', 'deploy', '--prod', '--legacy',
  '--config.node-linker=hoisted',
  path.join(runtimeDir, 'dsh'),
])
const deployedNodeModules = path.join(runtimeDir, 'dsh', 'node_modules')
const dshBin = path.join(deployedNodeModules, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
if (!existsSync(dshBin)) throw new Error(`deploy 产物缺少 dsh CLI：${dshBin}`)
const linkedWorkspace = path.join(deployedNodeModules, '@dsh-person')
if (existsSync(linkedWorkspace)) rmSync(linkedWorkspace, { recursive: true, force: true })

// 4. Node sidecar：从 binaries 取对应平台文件，命名为 runtime/node/node[.exe]
const nodeTargetName = process.platform === 'win32' ? 'node.exe' : 'node'
const sidecarCandidates = existsSync(binariesDir)
  ? readdirSync(binariesDir).filter(name => name.startsWith('dsh-node-') && (process.platform !== 'win32' || name.endsWith('.exe')))
  : []
if (sidecarCandidates.length === 0) {
  throw new Error(`找不到 Node sidecar（${binariesDir}/dsh-node-<triple>${process.platform === 'win32' ? '.exe' : ''}）；请先运行 pnpm run sidecar:node`)
}
const sidecar = path.join(binariesDir, sidecarCandidates[0])
const nodeDir = path.join(runtimeDir, 'node')
mkdirSync(nodeDir, { recursive: true })
const nodeDest = path.join(nodeDir, nodeTargetName)
cpSync(sidecar, nodeDest)
if (process.platform !== 'win32') chmodSync(nodeDest, 0o755)

// 5. 自有包（真实文件副本）：profile 直接安装不再依赖 pnpm/网络（离线首启）
copyPackage(path.join(root, 'packages', 'workbench-bundle'), path.join(runtimeDir, 'bundles', 'workbench-bundle'), ['package.json', 'cordis.patch.yml', 'lib', 'src'])
copyPackage(path.join(root, 'packages', 'workbench-ui'), path.join(runtimeDir, 'bundles', 'workbench-ui'), ['package.json', 'lib', 'src'])
for (const required of ['bundles/workbench-bundle/package.json', 'bundles/workbench-bundle/cordis.patch.yml', 'bundles/workbench-bundle/lib/index.js', 'bundles/workbench-ui/package.json', 'bundles/workbench-ui/lib/index.js', 'bundles/workbench-ui/lib/client.js']) {
  if (!existsSync(path.join(runtimeDir, required))) throw new Error(`staging 缺少 ${required}`)
}
const nodeVersion = spawnSync(nodeDest, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? 'unknown'
writeFileSync(path.join(runtimeDir, 'manifest.json'), `${JSON.stringify({
  dshVersion,
  nodeVersion,
  nodeBinary: `node/${nodeTargetName}`,
  bundles: ['workbench-bundle', 'workbench-ui'],
  builtAt: new Date().toISOString(),
}, null, 2)}\n`)

function dirSize(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += dirSize(full)
    else if (entry.isFile()) total += statSync(full).size
  }
  return total
}
const sizeMb = Math.round((dirSize(runtimeDir) / (1024 * 1024)) * 10) / 10
console.log(`[stage-runtime] 完成：${runtimeDir}（${sizeMb} MB；node ${nodeVersion}；dsh ${dshVersion}）`)
