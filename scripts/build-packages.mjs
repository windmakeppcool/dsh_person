// 构建自有包（workbench-ui / workbench-bundle）；任一步失败即非零退出。
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let built = 0
for (const [dir, name] of [['workbench-ui', '@dsh-person/workbench-ui'], ['workbench-bundle', '@dsh-person/workbench-bundle']]) {
  const packageDir = path.join(root, 'packages', dir)
  const buildScript = path.join(packageDir, 'scripts', 'build.mjs')
  if (!existsSync(path.join(packageDir, 'package.json'))) continue
  if (!existsSync(buildScript)) {
    console.error(`[build:packages] ${name} 缺少构建脚本 ${buildScript}`)
    process.exit(1)
  }
  console.log(`[build:packages] ${name}`)
  const result = spawnSync(process.execPath, [buildScript], { cwd: packageDir, stdio: 'inherit' })
  if (result.status !== 0) {
    console.error(`[build:packages] ${name} 构建失败（${result.status ?? result.error?.message ?? 'unknown'}）`)
    process.exit(result.status ?? 1)
  }
  built += 1
}
if (built === 0) console.log('[build:packages] 没有可构建的包，跳过')
