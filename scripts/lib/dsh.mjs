// 共享的 dsh CLI / profile 定位与引导逻辑（供 smoke / contract 脚本使用）。
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'

export const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const PROFILE_NAME = 'workbench'
export const BUNDLE_PACKAGE = '@dsh-person/workbench-bundle'

/** 把日志里的 launch token 打码，避免任何入口泄露。 */
export function redact(text) {
  return String(text)
    .replace(/([?&]token=)[^&\s"'`]+/gi, '$1<REDACTED>')
    .replace(/(token["'\s:=]+)[A-Za-z0-9._~%-]{8,}/gi, '$1<REDACTED>')
}

/** 定位 dsh CLI 的 Node 入口；应用内固定以同一 bin.js 作为 `dsh` 启动。 */
export function resolveDsh() {
  const node = process.env.DSH_PERSON_NODE || process.execPath
  const require = createRequire(path.join(workspaceRoot, 'package.json'))
  const manifestPath = require.resolve('@deepseek-ai/dsh/package.json')
  const packageDir = path.dirname(manifestPath)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bin = path.join(packageDir, manifest.bin?.dsh ?? 'lib/bin.js')
  if (!existsSync(bin)) throw new Error(`找不到 dsh CLI 入口：${bin}`)
  return { node, bin, version: manifest.version }
}

/** 与上游一致：非空 DSH_HOME 优先，否则 ~/.dsh。 */
export function resolveDshHome(env = process.env) {
  const explicit = env.DSH_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit.trim())
  return path.join(os.homedir(), '.dsh')
}

export function profileDirOf(dshHome, name = PROFILE_NAME) {
  return path.join(dshHome, 'profiles', name)
}

function readJson(filePath) {
  try { return JSON.parse(readFileSync(filePath, 'utf8')) } catch { return undefined }
}

function run(command, args, env, timeout = 300000) {
  const result = spawnSync(command, args, {
    cwd: workspaceRoot,
    env,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    shell: process.platform === 'win32' && (command === 'pnpm' || /\.(cmd|bat)$/i.test(command)),
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`命令失败（${result.status}）：${path.basename(command)} ${args.map(a => redact(a)).join(' ')}\n${redact(result.stdout ?? '')}\n${redact(result.stderr ?? '')}`)
  }
  return result
}

function profileHasBundle(profileDir) {
  const pkg = readJson(path.join(profileDir, 'package.json'))
  return Array.isArray(pkg?.dsh?.profile?.bundles) && pkg.dsh.profile.bundles.includes(BUNDLE_PACKAGE)
}

/** 构建自有包（存在则构建）。 */
export function buildPackages(dshHome) {
  for (const dir of ['workbench-ui', 'workbench-bundle']) {
    const packageDir = path.join(workspaceRoot, 'packages', dir)
    const buildScript = path.join(packageDir, 'scripts', 'build.mjs')
    if (!existsSync(buildScript)) continue
    const result = spawnSync(process.execPath, [buildScript], {
      cwd: packageDir,
      env: { ...process.env, DSH_HOME: dshHome },
      encoding: 'utf8',
      timeout: 180000,
      windowsHide: true,
    })
    if (result.error) throw result.error
    if (result.status !== 0) {
      throw new Error(`构建 ${dir} 失败（${result.status}）\n${redact(result.stdout ?? '')}\n${redact(result.stderr ?? '')}`)
    }
  }
}

/**
 * 确保 workbench profile 存在并装入自有 bundle。
 * @param {{dsh: ReturnType<typeof resolveDsh>, dshHome: string, runBuild?: boolean, name?: string}} options
 */
export function ensureProfile({ dsh, dshHome, runBuild = false, name = PROFILE_NAME }) {
  const profileDir = profileDirOf(dshHome, name)
  const manifest = path.join(profileDir, 'package.json')
  const env = { ...process.env, DSH_HOME: dshHome }
  let initialized = false
  if (!existsSync(manifest)) {
    // P0-2 实测：该命令新建 profile 后打印 help 退出（不会绑定端口）。
    run(dsh.node, [dsh.bin, '--profile', name, '--from-default-profile', 'web', '--help'], env, 180000)
    if (!existsSync(manifest)) throw new Error(`profile 初始化失败：${manifest} 未生成`)
    initialized = true
  }
  if (runBuild) buildPackages(dshHome)
  const bundlePath = path.join(workspaceRoot, 'packages', 'workbench-bundle')
  let installedBundle = false
  if (existsSync(path.join(bundlePath, 'package.json'))) {
    if (!profileHasBundle(profileDir)) {
      run(dsh.node, [dsh.bin, 'plugin', '--profile', name, 'add', bundlePath], env, 600000)
    }
    if (!profileHasBundle(profileDir)) throw new Error(`bundle 安装失败：${BUNDLE_PACKAGE} 未出现在 ${manifest} 的 dsh.profile.bundles`)
    installedBundle = true
  }
  return { profileDir, initialized, installedBundle, bundlePath }
}
