#!/usr/bin/env node
// Node sidecar 准备脚本（P4-1）。
// 按根 package.json 的 engines.node 选取确切 Node 版本，从 https://nodejs.org/dist/ 下载当前平台的
// 官方构建到 .cache/node-sidecar/，用官方 SHASUMS256.txt 校验 SHA256，只解出 node 可执行文件并
// 原子替换到 apps/desktop/src-tauri/binaries/dsh-node-<rust-host-triple>[.exe]（目录已 gitignore）。
// 只用 Node 内置模块 + 系统 tar / PowerShell；不修改任何配置，不输出敏感信息。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST_BASE = 'https://nodejs.org/dist'
// 默认固定为 engines 下界，且与 docs/technical-solution.md §13 探针环境一致，保证产物可复现。
const PINNED_NODE_VERSION = 'v24.22.3'
const USER_AGENT = 'dsh-person-node-sidecar/1.0'
const META_TIMEOUT_MS = 60_000
const ARCHIVE_TIMEOUT_MS = 15 * 60_000
const EXTRACT_TIMEOUT_MS = 5 * 60_000

// process.platform-process.arch -> 官方构建命名（node-v<version>-<dist>.<ext>）与索引里的 files 标记。
// index.json 的 files 对 macOS 用 osx-*-tar 命名，而下载文件名是 darwin-*；两者分开映射。
const ARTIFACTS = {
  'win32-x64': { dist: 'win-x64', ext: 'zip', indexFile: 'win-x64-zip', binDir: '', binary: 'node.exe' },
  'win32-arm64': { dist: 'win-arm64', ext: 'zip', indexFile: 'win-arm64-zip', binDir: '', binary: 'node.exe' },
  'linux-x64': { dist: 'linux-x64', ext: 'tar.gz', indexFile: 'linux-x64', binDir: 'bin/', binary: 'node' },
  'linux-arm64': { dist: 'linux-arm64', ext: 'tar.gz', indexFile: 'linux-arm64', binDir: 'bin/', binary: 'node' },
  'darwin-x64': { dist: 'darwin-x64', ext: 'tar.gz', indexFile: 'osx-x64-tar', binDir: 'bin/', binary: 'node' },
  'darwin-arm64': { dist: 'darwin-arm64', ext: 'tar.gz', indexFile: 'osx-arm64-tar', binDir: 'bin/', binary: 'node' },
}

// rustc 不可用（或 host 与当前运行平台不一致）时的常见 target triple 映射。
const FALLBACK_TRIPLES = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
}

const log = message => console.log(`[sidecar] ${message}`)
const warn = message => console.warn(`[sidecar] WARN: ${message}`)

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function describeError(error) {
  const cause = error?.cause
  if (cause) return `${error.message}（${cause.code ?? cause.message ?? String(cause)}）`
  return String(error?.message ?? error)
}

// ---------------------------------------------------------------------------
// 极简 semver：解析版本、解析范围（||、^、~、比较符、精确/部分版本、连字符区间）并判断满足。
// 仅服务于 engines.node 与 --node-version 校验，不引入 npm semver 依赖。
// ---------------------------------------------------------------------------

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const PARTIAL_RE = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

function parseVersion(input) {
  const match = VERSION_RE.exec(String(input).trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

function compareVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  const ap = a.prerelease
  const bp = b.prerelease
  if (ap.length === 0 && bp.length === 0) return 0
  if (ap.length === 0) return 1
  if (bp.length === 0) return -1
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    if (ap[i] === undefined) return -1
    if (bp[i] === undefined) return 1
    const aNumeric = /^\d+$/.test(ap[i])
    const bNumeric = /^\d+$/.test(bp[i])
    if (aNumeric && bNumeric) {
      const x = Number(ap[i])
      const y = Number(bp[i])
      if (x !== y) return x < y ? -1 : 1
    } else if (aNumeric) {
      return -1
    } else if (bNumeric) {
      return 1
    } else if (ap[i] !== bp[i]) {
      return ap[i] < bp[i] ? -1 : 1
    }
  }
  return 0
}

function parsePartial(text) {
  const match = PARTIAL_RE.exec(text)
  if (match === null) throw new Error(`无法解析版本约束片段: ${text}`)
  const num = value => (value === undefined || /^[xX*]$/.test(value) ? null : Number(value))
  const major = num(match[1])
  const minor = num(match[2])
  const patch = num(match[3])
  if (major === null) return { wildcard: true }
  if (minor === null && patch !== null) throw new Error(`无法解析版本约束片段: ${text}`)
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

function v(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease }
}

function comparatorsForToken(token) {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token)
  if (match === null) throw new Error(`无法解析版本约束片段: ${token}`)
  const op = match[1] ?? ''
  const raw = match[2].trim()
  if (/^[xX*]$/.test(raw)) {
    return [{ op: op === '>' || op === '<' ? 'none' : 'any' }]
  }
  const p = parsePartial(raw)
  const floor = v(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease)
  switch (op) {
    case '^': {
      let upper
      if (p.major > 0 || p.minor === null) upper = v(p.major + 1, 0, 0)
      else if (p.minor > 0 || p.patch === null) upper = v(p.major, p.minor + 1, 0)
      else upper = v(p.major, p.minor, p.patch + 1)
      return [{ op: '>=', version: floor }, { op: '<', version: upper }]
    }
    case '~': {
      const upper = p.minor === null ? v(p.major + 1, 0, 0) : v(p.major, p.minor + 1, 0)
      return [{ op: '>=', version: floor }, { op: '<', version: upper }]
    }
    case '':
    case '=': {
      if (p.minor === null) return [{ op: '>=', version: floor }, { op: '<', version: v(p.major + 1, 0, 0) }]
      if (p.patch === null) return [{ op: '>=', version: floor }, { op: '<', version: v(p.major, p.minor + 1, 0) }]
      return [{ op: '=', version: floor }]
    }
    case '>=':
      return [{ op: '>=', version: floor }]
    case '<':
      return [{ op: '<', version: floor }]
    case '>': {
      if (p.minor === null) return [{ op: '>=', version: v(p.major + 1, 0, 0) }]
      if (p.patch === null) return [{ op: '>=', version: v(p.major, p.minor + 1, 0) }]
      return [{ op: '>', version: floor }]
    }
    case '<=': {
      if (p.minor === null) return [{ op: '<', version: v(p.major + 1, 0, 0) }]
      if (p.patch === null) return [{ op: '<', version: v(p.major, p.minor + 1, 0) }]
      return [{ op: '<=', version: floor }]
    }
    default:
      throw new Error(`不支持的版本约束运算符: ${op}`)
  }
}

function hyphenComparators(lowText, highText) {
  const low = parsePartial(lowText)
  const high = parsePartial(highText)
  const result = []
  if (low.wildcard) result.push({ op: 'any' })
  else result.push({ op: '>=', version: v(low.major, low.minor ?? 0, low.patch ?? 0, low.prerelease) })
  if (high.wildcard) result.push({ op: 'any' })
  else if (high.minor === null) result.push({ op: '<', version: v(high.major + 1, 0, 0) })
  else if (high.patch === null) result.push({ op: '<', version: v(high.major, high.minor + 1, 0) })
  else result.push({ op: '<=', version: v(high.major, high.minor, high.patch, high.prerelease) })
  return result
}

function parseComparatorSet(text) {
  let source = text.trim()
  if (source === '') return [{ op: 'any' }]
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(source)
  if (hyphen !== null) return hyphenComparators(hyphen[1], hyphen[2])
  source = source.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
  return source.split(/\s+/).filter(Boolean).flatMap(comparatorsForToken)
}

function parseRange(range) {
  const text = String(range).trim()
  if (text === '') throw new Error('版本范围为空')
  const alternatives = text.split('||').map(part => part.trim())
  if (alternatives.some(part => part === '')) throw new Error('版本范围格式错误（存在空的 || 分支）')
  return alternatives.map(parseComparatorSet)
}

function testComparator(version, comparator) {
  if (comparator.op === 'any') return true
  if (comparator.op === 'none') return false
  const cmp = compareVersions(version, comparator.version)
  switch (comparator.op) {
    case '=': return cmp === 0
    case '>': return cmp > 0
    case '>=': return cmp >= 0
    case '<': return cmp < 0
    case '<=': return cmp <= 0
    default: return false
  }
}

function satisfies(versionInput, rangeInput) {
  const version = typeof versionInput === 'string' ? parseVersion(versionInput) : versionInput
  if (version === null) return false
  const sets = typeof rangeInput === 'string' ? parseRange(rangeInput) : rangeInput
  for (const set of sets) {
    if (!set.every(comparator => testComparator(version, comparator))) continue
    if (version.prerelease.length > 0) {
      // 预发布版本仅当同一 major.minor.patch 的 comparator 显式带预发布标记时才算满足。
      const allowed = set.some(comparator => comparator.op !== 'any' && comparator.op !== 'none' &&
        comparator.version.prerelease.length > 0 &&
        comparator.version.major === version.major &&
        comparator.version.minor === version.minor &&
        comparator.version.patch === version.patch)
      if (!allowed) continue
    }
    return true
  }
  return false
}

function normalizeRequestedVersion(input) {
  const version = parseVersion(String(input).trim())
  if (version === null) throw new Error(`--node-version 不是合法的 Node 版本号: ${input}`)
  const prerelease = version.prerelease.length > 0 ? `-${version.prerelease.join('.')}` : ''
  return `v${version.major}.${version.minor}.${version.patch}${prerelease}`
}

function selectDefaultVersionFromIndex(index, range, spec) {
  const candidates = []
  for (const entry of index) {
    const version = parseVersion(entry?.version)
    if (version === null || version.prerelease.length > 0) continue
    if (!satisfies(version, range)) continue
    if (!Array.isArray(entry.files) || !entry.files.includes(spec.indexFile)) continue
    candidates.push(version)
  }
  candidates.sort(compareVersions)
  if (candidates.length === 0) return null
  const lowest = candidates[0]
  return `v${lowest.major}.${lowest.minor}.${lowest.patch}`
}

// ---------------------------------------------------------------------------
// 平台、target triple、命令行参数
// ---------------------------------------------------------------------------

function resolveArtifact(platform, arch) {
  const key = `${platform}-${arch}`
  const artifact = ARTIFACTS[key]
  if (artifact === undefined) {
    throw new Error(`不支持的平台 ${key}；支持 ${Object.keys(ARTIFACTS).join('、')}`)
  }
  return { ...artifact, key, platform, arch }
}

function tripleMatchesPlatform(triple, platform, arch) {
  const [cpu] = triple.split('-')
  const cpuAliases = { x64: ['x86_64', 'amd64'], arm64: ['aarch64', 'arm64'] }
  if (!(cpuAliases[arch] ?? [arch]).includes(cpu)) return false
  if (platform === 'win32') return triple.includes('windows')
  if (platform === 'linux') return triple.includes('linux')
  if (platform === 'darwin') return triple.includes('darwin')
  return false
}

function resolveTargetTriple(platform, arch) {
  const fallback = FALLBACK_TRIPLES[`${platform}-${arch}`]
  if (fallback === undefined) throw new Error(`无法为 ${platform}-${arch} 映射 target triple`)
  const result = spawnSync('rustc', ['-vV'], { encoding: 'utf8', timeout: 15_000, windowsHide: true })
  if (result.status === 0 && typeof result.stdout === 'string') {
    const match = /^host:\s*(\S+)\s*$/m.exec(result.stdout)
    if (match !== null) {
      const host = match[1]
      if (tripleMatchesPlatform(host, platform, arch)) return { triple: host, source: 'rustc -vV host' }
      warn(`rustc host "${host}" 与当前平台 ${platform}-${arch} 不一致，改用平台映射的 triple`)
    }
  }
  return { triple: fallback, source: '平台映射' }
}

const HELP_TEXT = `用法: node scripts/fetch-node-sidecar.mjs [选项]

按根 package.json 的 engines.node 准备 Tauri Node sidecar（P4-1）:
  1. 确定确切版本（默认钉定 ${PINNED_NODE_VERSION}，可用 --node-version 覆盖并校验 engines.node）
  2. 从 ${DIST_BASE}/ 下载当前平台的官方构建与 SHASUMS256.txt
  3. 压缩包缓存到 .cache/node-sidecar/，并按官方 SHA256 校验
  4. 只解出 node 可执行文件，原子替换到
     apps/desktop/src-tauri/binaries/dsh-node-<rust-host-triple>[.exe]

选项:
  --node-version <ver>  指定确切 Node 版本（如 v24.22.3 或 24.22.3），必须满足 engines.node 且存在于官方 dist
  --dry-run             只打印版本、URL、缓存与目标路径；不下载、不写文件
  --force               忽略「已是最新」快路径，重新解压/覆盖（校验与自检照常执行）
  -h, --help            显示本帮助

退出码: 0 成功（含产物已是最新而跳过）；非 0 失败。SHA256 校验失败时不会生成 sidecar 产物。`

function parseCli(argv) {
  const options = { nodeVersion: null, dryRun: false, force: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--force') options.force = true
    else if (arg === '--node-version') {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--')) throw new Error('--node-version 需要一个版本号，例如 --node-version v24.22.3')
      options.nodeVersion = value
    } else if (arg.startsWith('--node-version=')) {
      const value = arg.slice('--node-version='.length)
      if (value === '') throw new Error('--node-version 需要一个版本号，例如 --node-version v24.22.3')
      options.nodeVersion = value
    } else {
      throw new Error(`未知参数: ${arg}（使用 --help 查看用法）`)
    }
  }
  return options
}

// ---------------------------------------------------------------------------
// 网络与校验
// ---------------------------------------------------------------------------

async function fetchText(url, timeoutMs, label) {
  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': USER_AGENT, accept: '*/*' },
    })
  } catch (error) {
    throw new Error(`无法访问 ${url}（${describeError(error)}）；请检查网络/代理后重试`)
  }
  if (!response.ok) {
    const error = new Error(`${label} 请求失败: HTTP ${response.status} ${url}`)
    error.httpStatus = response.status
    throw error
  }
  return await response.text()
}

async function fetchIndex() {
  const text = await fetchText(`${DIST_BASE}/index.json`, META_TIMEOUT_MS, '官方 dist 索引')
  let index
  try {
    index = JSON.parse(text)
  } catch {
    throw new Error(`${DIST_BASE}/index.json 返回的不是合法 JSON`)
  }
  if (!Array.isArray(index)) throw new Error(`${DIST_BASE}/index.json 格式不符合预期`)
  return index
}

function findExpectedHash(shasumsText, artifactName) {
  for (const line of String(shasumsText).split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (match !== null && match[2] === artifactName) return match[1].toLowerCase()
  }
  return null
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(filePath), hash)
  return hash.digest('hex')
}

async function downloadToFile(url, destPath, { timeoutMs, label }) {
  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': USER_AGENT, accept: '*/*' },
    })
  } catch (error) {
    throw new Error(`无法访问 ${url}（${describeError(error)}）；请检查网络/代理后重试`)
  }
  if (!response.ok || response.body === null) {
    const error = new Error(`${label} 下载失败: HTTP ${response.status} ${url}`)
    error.httpStatus = response.status
    throw error
  }
  const total = Number(response.headers.get('content-length') ?? 0)
  const partPath = `${destPath}.part`
  let received = 0
  let lastLog = Date.now()
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length
      if (Date.now() - lastLog >= 5_000) {
        lastLog = Date.now()
        const percent = total > 0 ? `，${Math.min(100, (received / total) * 100).toFixed(0)}%` : ''
        log(`  … 已下载 ${formatBytes(received)}${percent}`)
      }
      callback(null, chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(partPath))
    await rename(partPath, destPath)
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => {})
    throw new Error(`下载 ${label} 失败: ${describeError(error)}`)
  }
  return { bytes: received }
}

// ---------------------------------------------------------------------------
// 解压（只取 node 可执行文件）
// ---------------------------------------------------------------------------

function extractNodeBinary({ archivePath, tmpDir, memberPath, platform, artifactName }) {
  if (platform === 'win32') {
    // Windows 10+ 自带 bsdtar，可只解出 zip 里的 node.exe；优先使用，失败再回退 PowerShell。
    const systemRoot = process.env.SystemRoot || 'C:\\Windows'
    const systemTar = path.join(systemRoot, 'System32', 'tar.exe')
    if (existsSync(systemTar)) {
      const result = spawnSync(systemTar, ['-xf', archivePath, '-C', tmpDir, memberPath], {
        encoding: 'utf8',
        timeout: EXTRACT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      })
      if (result.status === 0 && existsSync(path.join(tmpDir, ...memberPath.split('/')))) return
      warn(`系统 tar.exe 解压失败（${result.error?.message ?? `exit ${result.status}`}），改用 PowerShell Expand-Archive`)
    }
    const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const powershellExe = existsSync(powershell) ? powershell : 'powershell.exe'
    const quote = text => `'${String(text).replace(/'/g, "''")}'`
    const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Expand-Archive -LiteralPath ${quote(archivePath)} -DestinationPath ${quote(tmpDir)} -Force`
    const result = spawnSync(powershellExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: EXTRACT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
    if (result.error || result.status !== 0) {
      const detail = String(result.stderr || result.stdout || result.error?.message || '').trim().slice(0, 800)
      throw new Error(`解压 ${artifactName} 失败（tar 与 PowerShell 均失败）${detail ? `: ${detail}` : ''}`)
    }
    return
  }
  const result = spawnSync('tar', ['-xzf', archivePath, '-C', tmpDir, memberPath], {
    encoding: 'utf8',
    timeout: EXTRACT_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || result.error?.message || '').trim().slice(0, 800)
    throw new Error(`解压 ${artifactName} 失败（tar ${result.error ? result.error.message : `exit ${result.status}`}）${detail ? `: ${detail}` : ''}`)
  }
}

// ---------------------------------------------------------------------------
// 已是最新判断
// ---------------------------------------------------------------------------

async function readUpToDateMeta({ metaPath, targetPath, version, spec, targetTriple, targetName }) {
  if (!existsSync(targetPath) || !existsSync(metaPath)) return null
  let meta
  try {
    meta = JSON.parse(await readFile(metaPath, 'utf8'))
  } catch {
    return null
  }
  if (meta?.version !== version || meta?.platform !== spec.platform || meta?.arch !== spec.arch) return null
  if (meta?.targetTriple !== targetTriple || meta?.binaryName !== targetName) return null
  if (typeof meta?.binarySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(meta.binarySha256)) return null
  const actual = await sha256File(targetPath)
  if (actual !== meta.binarySha256) {
    warn(`已有产物的 SHA256 与缓存元数据不一致，将重新准备: ${targetPath}`)
    return null
  }
  return meta
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  const options = parseCli(process.argv.slice(2))
  if (options.help) {
    console.log(HELP_TEXT)
    return
  }

  let pkg
  try {
    pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'))
  } catch (error) {
    throw new Error(`无法读取根 package.json: ${describeError(error)}`)
  }
  const rangeText = pkg?.engines?.node
  if (typeof rangeText !== 'string' || rangeText.trim() === '') {
    throw new Error('根 package.json 缺少 engines.node，无法确定 Node 版本')
  }
  let range
  try {
    range = parseRange(rangeText)
  } catch (error) {
    throw new Error(`无法解析 engines.node "${rangeText}": ${describeError(error)}`)
  }

  const spec = resolveArtifact(process.platform, process.arch)
  const tripleInfo = resolveTargetTriple(spec.platform, spec.arch)

  // 版本选择：显式指定 -> 校验 engines；否则默认钉定版本（应满足 engines），不满足时才查索引。
  let indexPromise = null
  const getIndex = () => {
    if (indexPromise === null) indexPromise = fetchIndex()
    return indexPromise
  }
  let version
  let versionNote
  if (options.nodeVersion !== null) {
    version = normalizeRequestedVersion(options.nodeVersion)
    if (!satisfies(version, range)) {
      throw new Error(`--node-version ${version} 不满足 engines.node "${rangeText}"`)
    }
    versionNote = '--node-version 指定'
  } else if (satisfies(PINNED_NODE_VERSION, range)) {
    version = PINNED_NODE_VERSION
    versionNote = '默认钉定，engines 下界，与 docs §13 探针环境一致'
  } else {
    log(`默认钉定版本 ${PINNED_NODE_VERSION} 不满足 engines.node "${rangeText}"，改从官方 dist 索引选择满足范围的最低稳定版本`)
    let index
    try {
      index = await getIndex()
    } catch (error) {
      throw new Error(`默认版本 ${PINNED_NODE_VERSION} 不满足 engines.node "${rangeText}"，且无法获取官方 dist 索引: ${describeError(error)}`)
    }
    version = selectDefaultVersionFromIndex(index, range, spec)
    if (version === null) {
      throw new Error(`官方 dist 中找不到满足 engines.node "${rangeText}" 且提供 ${spec.key} 构建的稳定版本`)
    }
    versionNote = '官方 dist 索引中满足 engines.node 的最低稳定版本'
  }

  const folder = `node-${version}-${spec.dist}`
  const artifactName = `${folder}.${spec.ext}`
  const memberPath = `${folder}/${spec.binDir}${spec.binary}`
  const cacheDir = path.join(ROOT, '.cache', 'node-sidecar', `${version}-${spec.dist}`)
  const archivePath = path.join(cacheDir, artifactName)
  const shasumsPath = path.join(cacheDir, 'SHASUMS256.txt')
  const metaPath = path.join(cacheDir, 'meta.json')
  const archiveUrl = `${DIST_BASE}/${version}/${artifactName}`
  const shasumsUrl = `${DIST_BASE}/${version}/SHASUMS256.txt`
  const targetName = `dsh-node-${tripleInfo.triple}${spec.platform === 'win32' ? '.exe' : ''}`
  const targetPath = path.join(ROOT, 'apps', 'desktop', 'src-tauri', 'binaries', targetName)

  log(`engines.node: ${rangeText}`)
  log(`目标 Node 版本: ${version}（${versionNote}）`)
  log(`平台: ${spec.key} → 官方构建 ${folder}.${spec.ext}`)
  log(`target triple: ${tripleInfo.triple}（来源: ${tripleInfo.source}）`)

  if (options.dryRun) {
    log(`产物路径: ${targetPath}（${existsSync(targetPath) ? '已存在' : '不存在'}）`)
    log(`缓存目录: ${cacheDir}`)
    log(`压缩包 URL: ${archiveUrl}`)
    log(`校验文件 URL: ${shasumsUrl}`)
    log('DRY-RUN: 未下载、未写入任何文件')
    return
  }

  // 幂等快路径：产物存在、版本/平台/triple 匹配且哈希与上次校验后记录的一致 -> 直接跳过（无需联网）。
  if (!options.force) {
    const meta = await readUpToDateMeta({ metaPath, targetPath, version, spec, targetTriple: tripleInfo.triple, targetName })
    if (meta !== null) {
      log(`产物已是最新，跳过下载: ${targetPath}`)
      log(`Node 版本: ${version}  SHA256: ${meta.binarySha256}（与缓存元数据一致）`)
      log('PASS (skipped)')
      return
    }
  }

  // 真实下载前确认版本确实存在于官方 dist，且提供当前平台构建；索引不可达时仅允许使用完整缓存继续。
  let index = null
  try {
    index = await getIndex()
  } catch (error) {
    warn(`无法获取官方 dist 索引: ${describeError(error)}`)
  }
  if (index !== null) {
    const entry = index.find(item => item?.version === version)
    if (entry === undefined) {
      throw new Error(`Node 版本 ${version} 不存在于官方 dist（${DIST_BASE}/）`)
    }
    if (!Array.isArray(entry.files) || !entry.files.includes(spec.indexFile)) {
      throw new Error(`官方 ${version} 未提供 ${spec.key} 构建（索引缺少 ${spec.indexFile}）`)
    }
  } else if (!existsSync(archivePath) || !existsSync(shasumsPath)) {
    throw new Error(`无法访问官方 dist（${DIST_BASE}/），且本地缓存不完整（${cacheDir}）；请检查网络后重试`)
  } else {
    warn('官方 dist 索引不可达，使用本地已缓存文件继续校验')
  }

  await mkdir(cacheDir, { recursive: true })

  // SHASUMS256.txt（小文件；缓存命中且包含目标条目则复用）。
  let shasumsText = null
  if (existsSync(shasumsPath)) {
    const cached = await readFile(shasumsPath, 'utf8')
    if (findExpectedHash(cached, artifactName) !== null) shasumsText = cached
  }
  if (shasumsText === null) {
    let text
    try {
      text = await fetchText(shasumsUrl, META_TIMEOUT_MS, 'SHASUMS256.txt')
    } catch (error) {
      if (error?.httpStatus === 404) {
        throw new Error(`Node 版本 ${version} 不存在于官方 dist（${shasumsUrl} 返回 404）`)
      }
      throw error
    }
    if (findExpectedHash(text, artifactName) === null) {
      throw new Error(`官方 SHASUMS256.txt 中没有 ${artifactName}`)
    }
    await writeFile(shasumsPath, text)
    shasumsText = text
  } else {
    log(`使用缓存的 SHASUMS256.txt: ${path.relative(ROOT, shasumsPath)}`)
  }
  const expectedSha = findExpectedHash(shasumsText, artifactName)
  log(`官方 SHA256: ${expectedSha}  (${artifactName})`)

  // 压缩包：缓存命中且哈希匹配则复用，否则删除并下载；下载后必须校验通过才继续。
  let archiveSha = null
  if (existsSync(archivePath)) {
    const actual = await sha256File(archivePath)
    if (actual === expectedSha) {
      archiveSha = actual
      log(`使用缓存压缩包（SHA256 校验通过）: ${path.relative(ROOT, archivePath)}`)
    } else {
      warn(`缓存压缩包 SHA256 不匹配，删除后重新下载: ${path.relative(ROOT, archivePath)}`)
      await rm(archivePath, { force: true })
    }
  }
  if (archiveSha === null) {
    log(`下载 ${archiveUrl}`)
    const started = Date.now()
    const { bytes } = await downloadToFile(archiveUrl, archivePath, { timeoutMs: ARCHIVE_TIMEOUT_MS, label: artifactName })
    const actual = await sha256File(archivePath)
    if (actual !== expectedSha) {
      await rm(archivePath, { force: true })
      throw new Error(`SHA256 校验失败: ${artifactName} 期望 ${expectedSha}，实际 ${actual}；已丢弃下载文件，未生成 sidecar 产物`)
    }
    archiveSha = actual
    log(`下载完成: ${formatBytes(bytes)}，用时 ${((Date.now() - started) / 1000).toFixed(1)}s，SHA256 校验通过`)
  }

  // 解压到缓存目录下的临时目录，只取 node 可执行文件；校验和版本自检通过后原子替换到 binaries/。
  const tmpDir = path.join(cacheDir, `extract-${process.pid}-${Date.now()}`)
  let stagedPath = null
  try {
    await mkdir(tmpDir, { recursive: true })
    extractNodeBinary({ archivePath, tmpDir, memberPath, platform: spec.platform, artifactName })
    const extractedBinary = path.join(tmpDir, ...memberPath.split('/'))
    let extractedStat
    try {
      extractedStat = await stat(extractedBinary)
    } catch {
      throw new Error(`解压后未找到 node 可执行文件: ${memberPath}`)
    }
    if (!extractedStat.isFile() || extractedStat.size === 0) {
      throw new Error(`解压出的 node 可执行文件异常: ${memberPath}`)
    }
    const binariesDir = path.dirname(targetPath)
    await mkdir(binariesDir, { recursive: true })
    stagedPath = path.join(binariesDir, `.${targetName}.tmp-${process.pid}`)
    await copyFile(extractedBinary, stagedPath)
    if (spec.platform !== 'win32') await chmod(stagedPath, 0o755)
    await rename(stagedPath, targetPath)
    stagedPath = null
  } finally {
    if (stagedPath !== null) await rm(stagedPath, { force: true }).catch(() => {})
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }

  // 版本自检：直接执行产物 `--version`，必须与请求版本一致；失败则移除产物并报错。
  const check = spawnSync(targetPath, ['--version'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
  const reported = String(check.stdout ?? '').trim()
  if (check.error || check.status !== 0 || reported !== version) {
    await rm(targetPath, { force: true }).catch(() => {})
    const detail = check.error ? `: ${check.error.message}` : check.stderr ? `: ${String(check.stderr).trim().slice(0, 400)}` : ''
    throw new Error(`产物自检失败: ${targetPath} --version 输出 "${reported}"（期望 ${version}）${detail}`)
  }

  const binarySha = await sha256File(targetPath)
  const binaryStat = await stat(targetPath)
  const meta = {
    schema: 1,
    version,
    platform: spec.platform,
    arch: spec.arch,
    targetTriple: tripleInfo.triple,
    binaryName: targetName,
    binarySha256: binarySha,
    binarySize: binaryStat.size,
    nodeBuild: artifactName,
    archiveSha256: archiveSha,
    archiveUrl,
    shasumsUrl,
    verifiedAt: new Date().toISOString(),
  }
  try {
    await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`)
  } catch (error) {
    warn(`无法写入缓存元数据 ${metaPath}: ${describeError(error)}（不影响本次产物；下次运行会重新校验并覆盖）`)
  }

  log(`产物路径: ${targetPath}`)
  log(`Node 版本: ${reported}  SHA256: ${binarySha}  大小: ${formatBytes(binaryStat.size)}`)
  log('PASS')
}

export {
  parseVersion,
  parseRange,
  satisfies,
  normalizeRequestedVersion,
  selectDefaultVersionFromIndex,
  findExpectedHash,
  ARTIFACTS,
  FALLBACK_TRIPLES,
}

function isMainModule() {
  if (process.argv[1] === undefined) return false
  const invoked = path.resolve(process.argv[1])
  const self = fileURLToPath(import.meta.url)
  return process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self
}

if (isMainModule()) {
  main().catch(error => {
    console.error(`[sidecar] FAIL: ${describeError(error)}`)
    process.exitCode = 1
  })
}
