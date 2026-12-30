// Electron 主进程使用的 dsh Host 管理：运行时定位、profile 引导、子进程启动/就绪/清理。
// 与 scripts/lib/dsh.mjs 保持同一套 dsh CLI 语义（命名 profile、loopback、--port 0、--no-open）。
// 不依赖任何桌面 UI；业务全部由 dsh Host 提供。

import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const moduleDir = path.dirname(fileURLToPath(import.meta.url))
export const PROFILE_NAME = 'workbench'
export const BUNDLE_PACKAGE = '@dsh-person/workbench-bundle'
export const READY_TIMEOUT_MS = 60000

/** 把日志/错误中的 launch token 打码。 */
export function redact(text) {
  return String(text)
    .replace(/([?&]token=)[^&\s"'`]+/gi, '$1<REDACTED>')
    .replace(/(token["'\s:=]+)[A-Za-z0-9._~%-]{8,}/gi, '$1<REDACTED>')
}

export function resolveDshHome(env = process.env) {
  const explicit = env.DSH_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit.trim())
  return path.join(os.homedir(), '.dsh')
}

/** 运行时根目录含 node/、dsh/、bundles/；发布态由 stage-runtime 产出并经 extraResources 复制到 resources/runtime。 */
function runtimeFromRoot(root) {
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'
  const node = path.join(root, 'node', nodeName)
  const dshBin = path.join(root, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const bundlesDir = path.join(root, 'bundles')
  if (!existsSync(node)) throw new Error(`打包运行时缺少 Node：${node}\n请运行 pnpm run stage:runtime 重新生成 runtime。`)
  if (!existsSync(dshBin)) throw new Error(`打包运行时缺少 dsh CLI：${dshBin}\n请运行 pnpm run stage:runtime 重新生成 runtime。`)
  return { node, dshBin, bundlesDir, cwd: os.homedir(), home: resolveDshHome(), packaged: true }
}

/**
 * 解析 dsh Node 运行时：
 * - `DSH_PERSON_RUNTIME_DIR` 强制使用某个打包 runtime（开发态验证发布行为也用它）；
 * - 否则开发态用仓库 node_modules + 系统 node（或 DSH_PERSON_NODE）；
 * - 否则发布态用 process.resourcesPath/runtime。
 */
export function resolveRuntime({ isPackaged = false, resourcesPath } = {}) {
  const forced = process.env.DSH_PERSON_RUNTIME_DIR?.trim()
  if (forced) return runtimeFromRoot(path.resolve(forced))
  if (isPackaged) {
    const base = resourcesPath || process.resourcesPath
    return runtimeFromRoot(path.join(base, 'runtime'))
  }
  const root = path.resolve(moduleDir, '..', '..', '..')
  const dshBin = path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (!existsSync(dshBin)) throw new Error(`找不到 dsh CLI：${dshBin}\n请先在仓库根执行 pnpm install。`)
  return {
    node: process.env.DSH_PERSON_NODE?.trim() || 'node',
    dshBin,
    bundlesDir: path.join(root, 'packages'),
    cwd: root,
    home: resolveDshHome(),
    packaged: false,
  }
}

/** 子进程环境变量白名单：不把 Electron/桌面进程的敏感变量传给 dsh Host。 */
export function buildEnv(runtime) {
  const allowed = process.platform === 'win32'
    ? ['SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'SYSTEMDRIVE', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS']
    : ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL']
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (allowed.includes(key.toUpperCase())) env[key] = value
  }
  if (path.isAbsolute(runtime.node)) {
    const dir = path.dirname(runtime.node)
    const current = env.PATH ?? env.Path ?? ''
    const pathValue = current === '' ? dir : `${dir}${path.delimiter}${current}`
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
    env.PATH = pathValue
  }
  env.DSH_HOME = runtime.home
  return env
}

function profileBundles(profileDir) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    return Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  } catch {
    return []
  }
}

function runCli(runtime, args, timeoutMs) {
  const result = spawnSync(runtime.node, [runtime.dshBin, ...args], {
    cwd: runtime.cwd,
    env: buildEnv(runtime),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const output = redact(`${result.stdout ?? ''}\n${result.stderr ?? ''}`).trim().split('\n').slice(-50).join('\n')
    throw new Error(`dsh CLI 执行失败（${result.status}）：${redact(args.join(' '))}\n${output}`)
  }
  return result
}

function installBundleDirect(runtime, profileDir) {
  const scope = path.join(profileDir, 'node_modules', '@dsh-person')
  mkdirSync(scope, { recursive: true })
  for (const name of ['workbench-bundle', 'workbench-ui']) {
    const source = path.join(runtime.bundlesDir, name)
    if (!existsSync(path.join(source, 'package.json'))) {
      throw new Error(`发布资源缺少自有包 ${name}：${source}\n请重新执行 pnpm run stage:runtime 后打包。`)
    }
    const target = path.join(scope, name)
    try {
      const info = lstatSync(target)
      if (info.isSymbolicLink()) unlinkSync(target)
      else rmSync(target, { recursive: true, force: true })
    } catch { /* 不存在 */ }
    cpSync(source, target, { recursive: true })
  }
  const manifestPath = path.join(profileDir, 'package.json')
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
  pkg.dependencies = pkg.dependencies ?? {}
  pkg.dependencies[BUNDLE_PACKAGE] = `link:${path.join(scope, 'workbench-bundle').replace(/\\/g, '/')}`
  pkg.dsh = pkg.dsh ?? {}
  pkg.dsh.profile = pkg.dsh.profile ?? {}
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  if (!pkg.dsh.profile.bundles.includes(BUNDLE_PACKAGE)) pkg.dsh.profile.bundles.push(BUNDLE_PACKAGE)
  writeFileSync(manifestPath, `${JSON.stringify(pkg, null, 2)}\n`)
  if (!profileBundles(profileDir).includes(BUNDLE_PACKAGE)) {
    throw new Error(`安装后 ${BUNDLE_PACKAGE} 仍未出现在 ${manifestPath} 的 dsh.profile.bundles 中`)
  }
}

/** 确保 $DSH_HOME/profiles/workbench 存在并装入自有 bundle；失败抛出带修复提示与打码日志的错误。 */
export function ensureProfile(runtime) {
  const profileDir = path.join(runtime.home, 'profiles', PROFILE_NAME)
  const manifest = path.join(profileDir, 'package.json')
  if (!existsSync(manifest)) {
    const fix = 'dsh --profile workbench --from-default-profile web --help'
    try {
      runCli(runtime, ['--profile', PROFILE_NAME, '--from-default-profile', 'web', '--help'], 180000)
    } catch (error) {
      throw new Error(`初始化 workbench profile 失败（网络/权限/引擎不匹配？）\n${error.message}\n可手动运行：${fix}`)
    }
    if (!existsSync(manifest)) throw new Error(`初始化 workbench profile 后仍未生成 ${manifest}。\n可手动运行：${fix}`)
  }
  const bundleSource = path.join(runtime.bundlesDir, 'workbench-bundle')
  if (!existsSync(path.join(bundleSource, 'package.json'))) return
  if (runtime.packaged) {
    installBundleDirect(runtime, profileDir)
    return
  }
  if (!profileBundles(profileDir).includes(BUNDLE_PACKAGE)) {
    const fix = `dsh plugin --profile workbench add "${bundleSource}"`
    try {
      runCli(runtime, ['plugin', '--profile', PROFILE_NAME, 'add', bundleSource], 600000)
    } catch (error) {
      throw new Error(`安装自有 bundle（${BUNDLE_PACKAGE}）失败（网络/权限/引擎不匹配？）\n${error.message}\n可手动运行：${fix}`)
    }
    if (!profileBundles(profileDir).includes(BUNDLE_PACKAGE)) {
      throw new Error(`安装后 ${BUNDLE_PACKAGE} 仍不在 ${manifest} 的 dsh.profile.bundles 中。\n可手动运行：${fix}`)
    }
  }
}

/**
 * 启动 Host 并等待就绪行。
 * @returns {Promise<{child: import('node:child_process').ChildProcess, url: string, logs: string[], stop: () => void}>}
 */
export function startHost(runtime, { timeoutMs = READY_TIMEOUT_MS, onLog = () => {} } = {}) {
  ensureProfile(runtime)
  const env = buildEnv(runtime)
  const child = spawn(runtime.node, [runtime.dshBin, '--profile', PROFILE_NAME, '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: runtime.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
  const logs = []
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    if (child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === 'win32') {
      try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch { /* ignore */ }
    } else {
      try { process.kill(-child.pid, 'SIGTERM') } catch { /* ignore */ }
    }
    try { child.kill() } catch { /* ignore */ }
  }
  const push = (line) => {
    const cleaned = redact(line)
    logs.push(cleaned)
    if (logs.length > 200) logs.shift()
    onLog(cleaned)
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let buffer = ''
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const tail = logs.slice(-50).join('\n')
      stop()
      reject(new Error(`Host 在 ${Math.round(timeoutMs / 1000)} 秒内未输出就绪行（dsh web: ...）。\n\nHost 日志（最后 50 行，token 已打码）：\n${tail}`))
    }, timeoutMs)
    const onData = (chunk) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        push(line)
        const match = /dsh web: (http:\/\/127\.0\.0\.1:(\d+)\/)\?token=(\S+)/.exec(line)
        if (match !== null && !settled) {
          settled = true
          clearTimeout(timer)
          resolve({ child, url: `${match[1]}?token=${match[3]}`, logs, stop })
          return
        }
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`无法启动 Host（${runtime.node}）：${error.message}`))
    })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const tail = logs.slice(-50).join('\n')
      reject(new Error(`Host 提前退出（code=${code}, signal=${signal}）。\n\nHost 日志（最后 50 行，token 已打码）：\n${tail}`))
    })
  })
}
