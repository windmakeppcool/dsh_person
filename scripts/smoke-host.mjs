// Host 启动冒烟：确保 workbench profile -> 启动 dsh CLi -> 抓取就绪行 -> 认证后探测 HTTP 200 -> 退出清理。
// 不打印 launch token；日志中的 URL 一律打码。
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { ensureProfile, resolveDsh, resolveDshHome, redact } from './lib/dsh.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const READY_RE = /dsh web: (http:\/\/127\.0\.0\.1:(\d+)\/)\?token=(\S+)/
const READY_TIMEOUT_MS = Number(process.env.DSH_SMOKE_TIMEOUT_MS || 90000)

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch { child.kill() }
  } else {
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill() }
  }
}

async function waitReady(child) {
  return await new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error(`等待就绪行超时（${READY_TIMEOUT_MS}ms）`)), READY_TIMEOUT_MS)
    const onData = (chunk) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const match = READY_RE.exec(line)
        if (match !== null) {
          clearTimeout(timer)
          resolve({ line: redact(line), port: Number(match[2]), url: `${match[1]}?token=${match[3]}` })
          return
        }
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`Host 提前退出（code=${code}, signal=${signal}）\n${redact(buffer)}`))
    })
  })
}

async function probeHttp(readyUrl, port) {
  const first = await fetch(readyUrl, { redirect: 'manual' })
  if (first.status === 200) return { status: 200, via: 'direct' }
  if (first.status !== 303 && first.status !== 302) {
    throw new Error(`就绪 URL 首请求返回 ${first.status}，预期 303 或 200`)
  }
  const setCookie = first.headers.getSetCookie?.() ?? []
  const cookie = setCookie.map(value => value.split(';')[0]).join('; ')
  if (cookie === '') throw new Error('重定向响应中没有 Set-Cookie')
  const location = first.headers.get('location') ?? './'
  const target = new URL(location, `http://127.0.0.1:${port}/`).toString()
  const second = await fetch(target, { headers: { cookie } })
  const contentType = second.headers.get('content-type') ?? ''
  if (second.status !== 200 || !contentType.includes('text/html')) {
    throw new Error(`带 Cookie 请求返回 ${second.status}（${contentType}），预期 200 text/html`)
  }
  return { status: 200, via: 'cookie-redirect' }
}

async function main() {
  const dshHome = resolveDshHome()
  const dsh = resolveDsh()
  const { profileDir, initialized, installedBundle, bundlePath } = ensureProfile({ dsh, dshHome, runBuild: true })
  console.log(`[smoke] DSH_HOME=${dshHome}`)
  console.log(`[smoke] profile=${profileDir} initialized=${initialized} bundle=${installedBundle ? bundlePath : '(none)'}`)

  const child = spawn(dsh.node, [dsh.bin, '--profile', 'workbench', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: root,
    env: { ...process.env, DSH_HOME: dshHome },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  const stderr = []
  child.stderr.on('data', chunk => {
    stderr.push(chunk.toString('utf8'))
    if (stderr.length > 50) stderr.shift()
  })
  try {
    const ready = await waitReady(child)
    console.log(`[smoke] READY port=${ready.port} :: ${ready.line}`)
    const result = await probeHttp(ready.url, ready.port)
    console.log(`[smoke] HTTP ${result.status} via ${result.via}`)
    console.log('[smoke] PASS')
  } catch (error) {
    console.error(`[smoke] FAIL: ${redact(String(error?.message ?? error))}`)
    if (stderr.length > 0) console.error(`[smoke] stderr tail:\n${redact(stderr.join(''))}`)
    process.exitCode = 1
  } finally {
    killTree(child)
    await new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      const timer = setTimeout(resolve, 5000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
}

main().catch(error => {
  console.error(`[smoke] FAIL: ${redact(String(error?.message ?? error))}`)
  process.exitCode = 1
})
