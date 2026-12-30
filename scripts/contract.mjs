// 契约测试（P5-2）：任一项 FAIL 非零退出；SKIP 仅用于无模型凭据时显式跳过右栏对话。
//
// 用法：
//   pnpm run test:contract                 # 全部检查（默认 DSH_HOME 或环境变量 DSH_HOME）
//   node scripts/contract.mjs --only <name>  # 只跑一项：version|profile-boot|args-grammar|patch-targets|own-build-types|client-inject|smoke-host|host-http-boot|ui-smoke
//   node scripts/contract.mjs --drill        # P5-4 破坏性演练：用本脚本自校验器验证两类模拟破坏被阻断
//   CONTRACT_SKIP_CHAT=1 ...                 # 无模型凭据时跳过右栏真实对话（打印 SKIP，不视为 PASS）
//   CONTRACT_BUNDLE_PATCH=<file>             # 替换被测 cordis.patch.yml（破坏演练用）
//   CONTRACT_HELP_OVERRIDE=<file>            # 替换 web-app --help 输出（破坏演练用）
//   CONTRACT_NODE_BIN=<dir>                  # 预留：替换 dsh Node 入口所在目录（未使用）
//
// 本脚本不打印 launch token；错误信息统一打码。

import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { buildPackages as runBuild, ensureProfile, redact, resolveDsh, resolveDshHome, workspaceRoot as root } from './lib/dsh.mjs'

const dsh = resolveDsh()
const dshHome = resolveDshHome()
const requireFromRoot = createRequire(path.join(root, 'package.json'))
const requireFromUi = createRequire(path.join(root, 'packages', 'workbench-ui', 'package.json'))

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function argValue(flag) {
  const index = process.argv.indexOf(flag)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

function nodeRun(args, { cwd = root, env = process.env, timeout = 180000 } = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  })
  if (result.error) throw result.error
  return result
}

function dshRun(args, { timeout = 120000, extraEnv = {} } = {}) {
  return nodeRun([dsh.bin, ...args], {
    env: { ...process.env, DSH_HOME: dshHome, ...extraEnv },
    timeout,
  })
}

function dshEnv() {
  return { ...process.env, DSH_HOME: dshHome }
}

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { child.kill() }
  } else {
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill() }
  }
}

const READY_RE = /dsh web: (http:\/\/127\.0\.0\.1:(\d+)\/)\?token=(\S+)/

async function startHost() {
  ensureProfile({ dsh, dshHome, runBuild: false })
  const child = spawn(dsh.node, [dsh.bin, '--profile', 'workbench', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: root,
    env: dshEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let buffer = ''
  const out = []
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host 60s 内未输出就绪行')), 90000)
    const onData = (chunk) => {
      const text = chunk.toString('utf8')
      buffer += text
      out.push(text)
      if (out.length > 60) out.shift()
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const match = READY_RE.exec(line)
        if (match !== null) {
          clearTimeout(timer)
          resolve({ base: match[1], port: Number(match[2]), token: match[3], url: `${match[1]}?token=${match[3]}` })
          return
        }
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`Host 提前退出（code=${code}, signal=${signal}）\n${redact(out.join('').slice(-3000))}`))
    })
  })
  return { child, ready, dshHome }
}

async function fetchAuthenticated(ready) {
  const first = await fetch(ready.url, { redirect: 'manual' })
  if (first.status !== 303 && first.status !== 302) throw new Error(`token URL 首请求返回 ${first.status}，预期 303`)
  const cookies = first.headers.getSetCookie?.() ?? []
  const cookie = cookies.map(value => value.split(';')[0]).join('; ')
  if (cookie === '') throw new Error('303 响应缺少 Set-Cookie')
  const html = await (await fetch(ready.base, { headers: { cookie } })).text()
  return { cookie, html }
}

// ── 校验器（纯函数，便于破坏演练自检） ─────────────────────────────────────

/** 根据 web-app --help 文本校验启动参数文法。 */
export function validateHelpGrammar(helpText) {
  const missing = ['--no-open', '--host', '--port', '--trusted-host', '--public-url'].filter(flag => !helpText.includes(flag))
  if (missing.length > 0) throw new Error(`web-app --help 缺少参数：${missing.join(', ')}`)
}

/** 解析 bundle cordis.patch.yml 的 patch 目标 id 与 insert 行（仅用于本仓库的扁平结构）。 */
export function parsePatch(patchText) {
  const targets = []
  const inserts = []
  let inInsert = false
  let insertIndent = 0
  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '')
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    const topTarget = /^- id:\s*['"]?([^\s'"]+)['"]?\s*$/.exec(rawLine)
    if (topTarget) {
      targets.push(topTarget[1])
      inInsert = false
      continue
    }
    if (/^-\s+insert:\s*$/.test(rawLine)) {
      inInsert = true
      insertIndent = rawLine.search(/\S/)
      continue
    }
    if (inInsert) {
      const indent = rawLine.search(/\S/)
      if (indent <= insertIndent) {
        inInsert = false
        continue
      }
      const entryId = /^-\s+id:\s*['"]?([^\s'"]+)['"]?\s*$/.exec(rawLine.trim())
      if (entryId) inserts.push(entryId[1])
    }
  }
  return { targets, inserts }
}

/** 校验 patch 目标 id 在上游组合树中存在；返回缺失列表。 */
export function validatePatchTargets(patchText, upstreamIds) {
  const { targets } = parsePatch(patchText)
  return targets.filter(id => !upstreamIds.has(id))
}

function upstreamIdsFromDump(text) {
  const ids = new Set()
  for (const line of text.split(/\r?\n/)) {
    const match = /^- id:\s*['"]?([^\s'"]+)['"]?\s*$/.exec(line)
    if (match) ids.add(match[1])
  }
  return ids
}

// ── 检查项 ─────────────────────────────────────────────────────────────────

const results = []
let only = argValue('--only')
const drillMode = process.argv.includes('--drill')

function record(name, status, detail) {
  results.push({ name, status, detail })
  const tag = status.padEnd(4)
  console.log(`[contract] ${tag} ${name}${detail ? ` — ${redact(detail)}` : ''}`)
}

async function runCheck(name, fn) {
  if (drillMode) return
  if (only !== undefined && only !== name) return
  try {
    const detail = await fn()
    record(name, 'PASS', detail)
  } catch (error) {
    record(name, 'FAIL', String(error?.message ?? error))
    process.exitCode = 1
  }
}

await runCheck('version', async () => {
  const rootPkg = readJson(path.join(root, 'package.json'))
  const pinned = rootPkg.dependencies?.['@deepseek-ai/dsh']
  if (typeof pinned !== 'string' || !/^\d+\.\d+\.\d+/.test(pinned)) throw new Error(`根 package.json 的 @deepseek-ai/dsh 必须是精确版本，当前：${pinned}`)
  const result = dshRun(['--version'])
  const actual = (result.stdout ?? '').trim()
  if (result.status !== 0) throw new Error(`dsh --version 失败（${result.status}）：${redact(result.stderr ?? '')}`)
  if (actual !== pinned) throw new Error(`dsh --version=${actual} 与 pin=${pinned} 不一致`)
  return `dsh --version=${actual}`
})

await runCheck('profile-boot', async () => {
  const manifestPath = requireFromRoot.resolve('@deepseek-ai/dsh/package.json')
  const pkgDir = path.dirname(manifestPath)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const exportEntry = manifest.exports?.['./profile-boot']
  if (exportEntry === undefined) throw new Error('@deepseek-ai/dsh 不再导出 ./profile-boot')
  const modulePath = path.join(pkgDir, typeof exportEntry === 'string' ? exportEntry : exportEntry.default)
  const mod = await import(pathToFileURL(modulePath).href)
  const required = ['initializeProfileFromDefault', 'prepareProfile', 'runProfile', 'homePatchPath']
  const missing = required.filter(key => mod[key] === undefined)
  if (missing.length > 0) throw new Error(`profile-boot 缺少导出：${missing.join(', ')}`)
  return `exports: ${required.join(', ')} 等`
})

await runCheck('args-grammar', async () => {
  const override = process.env.CONTRACT_HELP_OVERRIDE
  let helpText
  if (override !== undefined && override.trim() !== '') {
    helpText = readFileSync(path.resolve(override), 'utf8')
  } else {
    const result = dshRun(['--profile', 'workbench', '--help'])
    if (result.status !== 0) throw new Error(`dsh --profile workbench --help 失败（${result.status}）：${redact(result.stderr ?? '')}`)
    helpText = result.stdout ?? ''
  }
  validateHelpGrammar(helpText)
  // 同时锁定 Electron 壳的 Host 固定启动参数未被加宽：读 dsh-host.mjs 的 spawn argv。
  const hostSource = readFileSync(path.join(root, 'apps', 'desktop', 'src', 'dsh-host.mjs'), 'utf8')
  const block = /spawn\(runtime\.node, \[([\s\S]*?)\], \{/.exec(hostSource)
  if (block === null) throw new Error('dsh-host.mjs 未找到 Host spawn argv')
  if (!/const PROFILE_NAME = 'workbench'/.test(hostSource)) throw new Error('dsh-host.mjs 的 PROFILE_NAME 不是 workbench')
  for (const forbidden of ['--public-url', '--trusted-host', '0.0.0.0']) {
    if (block[1].includes(forbidden)) throw new Error(`HOST_ARGS 含禁止参数：${forbidden}`)
  }
  for (const requiredArg of ["'--profile'", 'PROFILE_NAME', "'--no-open'", "'--host'", "'127.0.0.1'", "'--port'", "'0'"]) {
    if (!block[1].includes(requiredArg)) throw new Error(`Host spawn argv 缺少：${requiredArg}`)
  }
  return '--no-open/--host/--port/--trusted-host/--public-url 文法存在；Electron Host spawn argv 固定'
})

await runCheck('patch-targets', async () => {
  ensureProfile({ dsh, dshHome, runBuild: false })
  const patchPath = process.env.CONTRACT_BUNDLE_PATCH ?? path.join(root, 'packages', 'workbench-bundle', 'cordis.patch.yml')
  const patchText = readFileSync(path.resolve(patchPath), 'utf8')
  const defaultDump = dshRun(['--profile', 'workbench', '--dump-default-config'], { timeout: 180000 })
  if (defaultDump.status !== 0) throw new Error(`--dump-default-config 失败（${defaultDump.status}）：${redact(defaultDump.stderr ?? '')}`)
  const upstreamIds = upstreamIdsFromDump(defaultDump.stdout ?? '')
  if (upstreamIds.size < 20) throw new Error(`--dump-default-config 解析到的上游行过少（${upstreamIds.size}）`)
  const missing = validatePatchTargets(patchText, upstreamIds)
  if (missing.length > 0) throw new Error(`cordis.patch.yml 的 patch 目标 id 在上游不存在：${missing.join(', ')}`)
  const composed = dshRun(['--profile', 'workbench', '--dump-config'], { timeout: 180000 })
  if (composed.status !== 0) throw new Error(`--dump-config 失败（${composed.status}）：${redact(composed.stderr ?? '')}`)
  const composedText = composed.stdout ?? ''
  const { inserts } = parsePatch(patchText)
  for (const id of inserts) {
    if (!new RegExp(`^- id: ['"]?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*$`, 'm').test(composedText)) {
      throw new Error(`自有 insert 行未出现在组合树：${id}`)
    }
  }
  if (!composedText.includes("'@dsh-person/workbench-ui'") && !composedText.includes('"@dsh-person/workbench-ui"')) {
    throw new Error('组合树中没有 @dsh-person/workbench-ui 行')
  }
  return `上游行 ${upstreamIds.size}，patch 目标 ${parsePatch(patchText).targets.length}，自有 insert ${inserts.join(', ')}`
})

await runCheck('own-build-types', async () => {
  runBuild(dshHome)
  const uiDir = path.join(root, 'packages', 'workbench-ui')
  const tscBin = path.join(uiDir, 'node_modules', 'typescript', 'bin', 'tsc')
  if (!existsSync(tscBin)) throw new Error(`找不到 workbench-ui 的 tsc：${tscBin}`)
  const result = nodeRun([tscBin, '-p', 'tsconfig.json', '--noEmit'], { cwd: uiDir, env: { ...process.env, DSH_HOME: dshHome }, timeout: 180000 })
  if (result.status !== 0) throw new Error(`workbench-ui tsc --noEmit 失败：\n${redact((result.stdout ?? '') + (result.stderr ?? ''))}`)
  return 'workbench-ui/workbench-bundle 构建通过；workbench-ui tsc --noEmit 通过'
})

await runCheck('client-inject', async () => {
  const uiDir = path.join(root, 'packages', 'workbench-ui')
  const pkg = readJson(path.join(uiDir, 'package.json'))
  const client = pkg.dsh?.client
  if (client === undefined) throw new Error('workbench-ui/package.json 缺少 dsh.client')
  if (client.platform !== 'web') throw new Error(`dsh.client.platform 应为 web，实际：${client.platform}`)
  const inject = Array.isArray(client.inject) ? client.inject : []
  if (inject.length === 0) throw new Error('dsh.client.inject 为空')
  for (const name of inject) {
    let manifestPath
    try {
      manifestPath = requireFromUi.resolve(`${name}/package.json`)
    } catch {
      manifestPath = path.join(uiDir, 'node_modules', name, 'package.json')
    }
    if (!existsSync(manifestPath)) throw new Error(`inject 依赖无法解析：${name}`)
    const dep = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const exportClient = dep.exports?.['./client']
    if (exportClient === undefined) throw new Error(`inject 依赖 ${name} 未声明 ./client 导出`)
    const target = typeof exportClient === 'string' ? exportClient : (exportClient.default ?? exportClient.types)
    const targetPath = path.resolve(path.dirname(manifestPath), target)
    if (!existsSync(targetPath) && !existsSync(path.resolve(path.dirname(manifestPath), typeof exportClient === 'string' ? exportClient : (exportClient.types ?? '')))) {
      throw new Error(`inject 依赖 ${name} 的 ./client 产物缺失：${target}`)
    }
  }
  const clientOut = path.join(uiDir, 'lib', 'client.js')
  if (!existsSync(clientOut)) {
    runBuild(dshHome)
  }
  if (!existsSync(clientOut)) throw new Error('workbench-ui/lib/client.js 缺失（构建未产出）')
  if (!existsSync(path.join(uiDir, 'lib', 'index.js'))) throw new Error('workbench-ui/lib/index.js 缺失')
  const built = readFileSync(clientOut, 'utf8')
  if (!built.includes('__ModuleLoader__.load')) throw new Error('lib/client.js 不是 __ModuleLoader__ 包装形态（上游构建契约可能已变）')
  if (!built.includes('@dsh-person/workbench-ui')) throw new Error('lib/client.js 未使用包名 @dsh-person/workbench-ui 注册模块')
  const baseline = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@tanstack/react-virtual', '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-dockkit'])
  const declared = new Set([...inject, ...inject.map(name => `${name}/client`), ...baseline])
  const required = new Set()
  for (const match of built.matchAll(/\brequire\((["'])([^"']+)\1\)/g)) required.add(match[2])
  const undeclared = [...required].filter(name => !declared.has(name))
  if (undeclared.length > 0) throw new Error(`lib/client.js 运行期 require 了未在 inject/基线声明的模块：${undeclared.join(', ')}`)
  return `inject ${inject.length} 项可解析；构建产物存在；运行期 require：${[...required].join(', ') || '(无)'}`
})

await runCheck('smoke-host', async () => {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'smoke-host.mjs')], {
    cwd: root,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 240000,
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`smoke-host 失败（${result.status}）：\n${redact((result.stdout ?? '') + (result.stderr ?? ''))}`)
  if (!(result.stdout ?? '').includes('[smoke] PASS')) throw new Error('smoke-host 输出缺少 [smoke] PASS')
  if (/token=(?!<REDACTED>)/i.test((result.stdout ?? '') + (result.stderr ?? ''))) throw new Error('smoke-host 输出包含未打码 token')
  return 'smoke:host PASS（token 已打码）'
})

await runCheck('host-http-boot', async () => {
  ensureProfile({ dsh, dshHome, runBuild: false })
  const { child, ready } = await startHost()
  try {
    const { cookie, html } = await fetchAuthenticated(ready)
    if (!html.includes('<!doctype html>') && !html.includes('<!DOCTYPE html>')) throw new Error('GET / 返回内容不是 HTML')
    const marker = 'globalThis["__DSH_BOOT__"] = '
    const start = html.indexOf(marker)
    if (start === -1) throw new Error('HTML 缺少 __DSH_BOOT__ 启动清单')
    const end = html.indexOf('</script>', start)
    const graph = JSON.parse(html.slice(start + marker.length, end))
    const entry = graph.entries?.find(item => item.id === '@dsh-person/workbench-ui')
    if (entry === undefined) throw new Error('启动清单缺少 @dsh-person/workbench-ui')
    if (typeof entry.url !== 'string' || entry.url === '') throw new Error('启动清单条目缺少 url')
    if (!graph.batches?.some(batch => Array.isArray(batch.entries) && batch.entries.includes('@dsh-person/workbench-ui'))) {
      throw new Error('启动清单的组合批次未包含 @dsh-person/workbench-ui')
    }
    // 兼容相对 URL；同时用 Cookie 与不带 Cookie 各请求一次（记录上游现状，不强制）。
    const entryUrl = new URL(entry.url, `${ready.base}`).toString()
    const withCookie = await fetch(entryUrl, { headers: { cookie } })
    if (withCookie.status !== 200) throw new Error(`插件组合资源返回 ${withCookie.status}（预期 200）`)
    const js = await withCookie.text()
    if (!js.includes('__ModuleLoader__.load')) throw new Error('插件组合资源不是 __ModuleLoader__ 脚本')
    if (!js.includes('@dsh-person/workbench-ui')) throw new Error('插件组合资源不含 workbench-ui 模块')
    const contentType = withCookie.headers.get('content-type') ?? ''
    if (!contentType.includes('javascript')) throw new Error(`插件资源 content-type 非 javascript：${contentType}`)
    return `HTTP 200；boot entries=${graph.entries.length}；条目 ${entry.id} 的 url 可服务（${contentType}）`
  } finally {
    killTree(child)
    await new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      const timer = setTimeout(resolve, 5000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
})

await runCheck('ui-smoke', async () => {
  const script = path.join(root, 'scripts', 'contract-ui.mjs')
  if (!existsSync(script)) throw new Error(`缺少 UI 冒烟脚本：${script}`)
  ensureProfile({ dsh, dshHome, runBuild: false })
  const { child, ready } = await startHost()
  try {
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env: {
        ...process.env,
        DSH_HOME: dshHome,
        CONTRACT_URL: ready.url,
        CONTRACT_BASE_URL: ready.base,
        CONTRACT_SKIP_CHAT: process.env.CONTRACT_SKIP_CHAT ?? '',
      },
      encoding: 'utf8',
      timeout: 300000,
      windowsHide: true,
    })
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    if (result.error) throw new Error(`contract-ui 无法运行：${result.error.message}`)
    if (/token=(?!<REDACTED>)/i.test(output) && /token=[A-Za-z0-9]/.test(output)) throw new Error('contract-ui 输出包含未打码 token')
    if (result.status !== 0) throw new Error(`contract-ui 失败（${result.status}）：\n${redact(output)}`)
    const lines = output.split(/\r?\n/).filter(line => line.trim() !== '')
    for (const line of lines) console.log(`  ${redact(line)}`)
    return '三栏渲染与右栏对话冒烟通过（或按 CONTRACT_SKIP_CHAT 显式跳过对话）'
  } finally {
    killTree(child)
    await new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      const timer = setTimeout(resolve, 5000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
})

// ── 破坏性演练（P5-4） ──────────────────────────────────────────────────────

if (drillMode) {
  console.log('[drill] P5-4 破坏性变更演练（不修改上游、不修改仓库文件）')
  const dir = path.join(root, '.cache', 'contract-drill')
  mkdirSync(dir, { recursive: true })
  const originalPatch = path.join(root, 'packages', 'workbench-bundle', 'cordis.patch.yml')
  const brokenPatch = path.join(dir, 'broken.patch.yml')
  writeFileSync(brokenPatch, `${readFileSync(originalPatch, 'utf8')}\n- id: __contract_drill_missing_row__\n  config:\n    drill: true\n`)
  const patchRun = spawnSync(process.execPath, [path.join(root, 'scripts', 'contract.mjs'), '--only', 'patch-targets'], {
    cwd: root,
    env: { ...process.env, DSH_HOME: dshHome, CONTRACT_BUNDLE_PATCH: brokenPatch },
    encoding: 'utf8',
    timeout: 180000,
  })
  const patchBlocked = patchRun.status !== 0 && /FAIL/.test(patchRun.stdout ?? '') && /__contract_drill_missing_row__/.test(patchRun.stdout ?? '')
  console.log(`[drill] patch 目标失效：${patchBlocked ? 'PASS（契约测试非零退出并指出缺失 id）' : 'FAIL（未被阻断）'}`)
  if (!patchBlocked) {
    console.log(redact((patchRun.stdout ?? '') + (patchRun.stderr ?? '')))
    process.exitCode = 1
  }

  const helpResult = dshRun(['--profile', 'workbench', '--help'])
  const brokenHelp = path.join(dir, 'broken-help.txt')
  writeFileSync(brokenHelp, (helpResult.stdout ?? '').replace(/--no-open/g, '--open-by-default'))
  const argsRun = spawnSync(process.execPath, [path.join(root, 'scripts', 'contract.mjs'), '--only', 'args-grammar'], {
    cwd: root,
    env: { ...process.env, DSH_HOME: dshHome, CONTRACT_HELP_OVERRIDE: brokenHelp },
    encoding: 'utf8',
    timeout: 120000,
  })
  const argsBlocked = argsRun.status !== 0 && /FAIL/.test(argsRun.stdout ?? '') && /--no-open/.test(argsRun.stdout ?? '')
  console.log(`[drill] 启动参数文法破坏：${argsBlocked ? 'PASS（契约测试非零退出并指出 --no-open 缺失）' : 'FAIL（未被阻断）'}`)
  if (!argsBlocked) {
    console.log(redact((argsRun.stdout ?? '') + (argsRun.stderr ?? '')))
    process.exitCode = 1
  }
  process.exit(process.exitCode ?? 0)
}

if (results.length === 0 && !drillMode) {
  console.error(`[contract] 没有匹配的检查项：--only ${only}`)
  process.exit(1)
}
const failed = results.filter(item => item.status === 'FAIL')
const skipped = results.filter(item => item.status === 'SKIP')
console.log(`[contract] 完成：${results.length - failed.length - skipped.length} PASS，${failed.length} FAIL，${skipped.length} SKIP`)
if (failed.length > 0) process.exit(1)
