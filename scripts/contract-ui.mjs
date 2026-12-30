// scripts/contract-ui.mjs — 三栏渲染 + 右栏流式对话的浏览器端契约冒烟。
//
// 由 scripts/contract.mjs 在 Host 就绪后以子进程方式调用：`node scripts/contract-ui.mjs`。
//
// 环境变量（接口）：
//   CONTRACT_URL              必填。Host 就绪 URL（含 token，只放 env，本脚本绝不打印）。
//   CONTRACT_SKIP_CHAT=1      跳过真实模型对话（打印 SKIP 行）。
//   CONTRACT_USER_DATA_DIR    可选。浏览器用户数据目录；默认 <repo>/.cache/contract-browser。
//   CONTRACT_BROWSER          可选。浏览器可执行文件路径；默认自动找系统 Edge / Chrome。
//   CONTRACT_CHAT_TIMEOUT_MS  可选。等待真实回复完成的超时，默认 120000。
//   CONTRACT_UI_TIMEOUT_MS    可选。整体看门狗超时，默认 240000（早于父进程 300s 的 spawn 超时给出 FAIL）。
//
// 运行环境约束：浏览器与 Node 的临时目录只能写工作区内，所以 TEMP/TMP/TMPDIR 固定指向
// <repo>/.cache/contract-tmp，userDataDir 默认也在 <repo>/.cache 下；可以用环境变量覆盖前者。
//
// 输出：[contract-ui] PASS|FAIL|SKIP <id>: <detail>，任何 FAIL 退出非零（1=检查失败，2=看门狗超时）。
// 不打印 launch token；失败时把截图/诊断写到 <repo>/.cache/contract-ui-fail-*。

import { chromium } from 'playwright-core'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { redact, workspaceRoot } from './lib/dsh.mjs'

const root = workspaceRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cacheDir = path.join(root, '.cache')

const TODO_LABELS = ['待办', 'To-dos']
const NOTES_LABELS = ['笔记', 'Notes']
const SCHEDULE_LABELS = ['定时任务', 'Schedules']
const UPSTREAM_LABELS = ['插件', 'Plugins', '自动化任务', 'Automation tasks', 'プラグイン', '自動化タスク']
const NEW_SESSION_NAMES = ['新建会话', 'New session', 'New Session']
const DIALOG_CONTINUE = /^(继续|Continue)$/
const DIALOG_CLOSE = ['Close', '关闭', '閉じる', 'Cerrar', 'Fermer', 'Schließen', 'Закрыть', 'Fechar']
const CHAT_PROMPT = '请只回复两个字：收到'
const STREAMING_RE = /深度求索中|Deep diving|正在分析请求/
const STREAMING_DONE_RE = /已完成|Completed|完了|Completado|Terminé/
const STREAMING_FAIL_RE = /处理失败|Failed/
const REPLY_TEXT = '收到'

const results = { pass: 0, fail: 0, skip: 0 }

function emit(status, id, detail) {
  results[status.toLowerCase()] += 1
  console.log(`[contract-ui] ${status} ${id}: ${redact(detail)}`)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

function resolveBrowser() {
  const override = process.env.CONTRACT_BROWSER?.trim()
  if (override) {
    if (!existsSync(override)) throw new Error(`CONTRACT_BROWSER does not exist: ${override}`)
    return override
  }
  const candidates = process.platform === 'win32'
    ? [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
    ]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
  const found = candidates.find(candidate => candidate !== '' && existsSync(candidate))
  if (found === undefined) throw new Error('未找到系统 Edge / Chrome；可用 CONTRACT_BROWSER 指定可执行文件路径')
  return found
}

/** 可见按钮的可访问名（aria-label 优先，其次 textContent）。 */
async function visibleButtonLabels(page) {
  return await page.evaluate(() => {
    const visible = (element) => {
      if (!(element instanceof HTMLElement)) return false
      const style = getComputedStyle(element)
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false
      return element.getClientRects().length > 0 && element.getBoundingClientRect().width > 0
    }
    return [...document.querySelectorAll('button')]
      .filter(visible)
      .map(button => (button.getAttribute('aria-label') ?? button.textContent ?? '').trim())
      .filter(label => label !== '')
  })
}

function pickLabel(labels, candidates) {
  return candidates.find(candidate => labels.includes(candidate)) ?? null
}

/** 关闭首启的预览说明 / “Get started”登录提示等阻塞对话框（不触碰设置面板：本脚本不会打开它）。 */
async function dismissBlockingDialogs(page) {
  for (let i = 0; i < 8; i++) {
    const dialog = page.locator('[role="dialog"]:visible').first()
    if (await dialog.count() === 0) return
    const cont = dialog.getByRole('button', { name: DIALOG_CONTINUE })
    if (await cont.count() > 0) {
      await cont.first().click({ force: true }).catch(() => {})
      await sleep(350)
      continue
    }
    let closed = false
    for (const name of DIALOG_CLOSE) {
      const close = dialog.locator(`button[aria-label="${name}"]`).first()
      if (await close.count() > 0) {
        await close.click({ force: true }).catch(() => {})
        closed = true
        break
      }
    }
    if (closed) { await sleep(350); continue }
    await page.keyboard.press('Escape').catch(() => {})
    await sleep(350)
  }
}

async function waitForNav(page) {
  const deadline = Date.now() + 40000
  let lastLabels = []
  while (Date.now() < deadline) {
    await dismissBlockingDialogs(page)
    const labels = await visibleButtonLabels(page)
    lastLabels = labels
    const todo = pickLabel(labels, TODO_LABELS)
    const notes = pickLabel(labels, NOTES_LABELS)
    const schedule = pickLabel(labels, SCHEDULE_LABELS)
    const upstream = labels.filter(label => UPSTREAM_LABELS.includes(label))
    if (todo !== null && notes !== null && schedule !== null && upstream.length > 0) {
      return { todo, notes, schedule, upstream }
    }
    await sleep(250)
  }
  throw new Error(`左栏工作台条目/上游入口未在 40s 内同时出现；当前可见按钮：${lastLabels.slice(0, 24).join(' | ')}`)
}

async function clickSidebarEntry(page, label) {
  const sidebar = page.locator('[data-slot="sidebar"]').first()
  const scope = (await sidebar.count()) > 0 ? sidebar : page
  const button = scope.getByRole('button', { name: label, exact: true }).first()
  await button.waitFor({ state: 'visible', timeout: 10000 })
  await button.click({ timeout: 10000 })
  await sleep(300)
}

async function visibleSnapshot(page) {
  return await page.evaluate(() => {
    const visible = (element) => {
      if (!(element instanceof HTMLElement)) return false
      const style = getComputedStyle(element)
      if (style.visibility === 'hidden' || style.display === 'none') return false
      return element.getClientRects().length > 0 && element.getBoundingClientRect().width > 0
    }
    return {
      panels: [...document.querySelectorAll('[data-workbench-panel]')].filter(visible).map(element => element.getAttribute('data-workbench-panel')),
      mainConversation: [...document.querySelectorAll('[data-slot="main"] [data-conversation-content]')].filter(visible).length,
      allConversation: [...document.querySelectorAll('[data-conversation-content]')].filter(visible).length,
      chats: [...document.querySelectorAll('.dsh-wb-chat')].filter(visible).length,
      rightPanels: [...document.querySelectorAll('[data-sidebar-right-panel]')].filter(visible).map(element => element.getAttribute('data-sidebar-right-open')),
      headerButtons: [...document.querySelectorAll('button.dsh-wb-header-button')].filter(visible).length,
    }
  })
}

async function waitForConversationAndChat(page, timeout) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    await dismissBlockingDialogs(page)
    last = await visibleSnapshot(page)
    if (last.chats >= 1 && last.panels.length === 0 && last.mainConversation >= 1) return last
    await sleep(250)
  }
  throw new Error(`未在 ${timeout}ms 内回到原生 Conversation 并看到右栏 .dsh-wb-chat；快照：${JSON.stringify(last)}`)
}

async function clickNewSession(page) {
  for (const name of NEW_SESSION_NAMES) {
    const button = page.getByRole('button', { name, exact: true }).first()
    if (await button.count() > 0 && await button.isVisible().catch(() => false)) {
      await button.click({ timeout: 10000 })
      return name
    }
  }
  const byText = page.getByText(/^(新会话|New Session|New session)$/).first()
  if (await byText.count() > 0 && await byText.isVisible().catch(() => false)) {
    await byText.click({ timeout: 10000 })
    return 'text'
  }
  throw new Error('未找到“新建会话/New session”按钮')
}

async function saveFailureArtifacts(page, id) {
  try {
    if (page === undefined || page === null) return
    const slug = id.replace(/[^a-z0-9_-]+/gi, '-')
    const shot = path.join(cacheDir, `contract-ui-fail-${slug}.png`)
    await page.screenshot({ path: shot, timeout: 5000 }).catch(() => {})
    const body = await page.evaluate(() => document.body?.innerText?.slice(0, 4000) ?? '').catch(() => '')
    writeFileSync(path.join(cacheDir, `contract-ui-fail-${slug}.txt`), redact(body), 'utf8')
  } catch (_artifactError) {
    // 诊断产物写失败不影响判定。
  }
}

let context
let page

async function main() {
  const skipChat = ['1', 'true', 'yes'].includes(String(process.env.CONTRACT_SKIP_CHAT ?? '').trim().toLowerCase())
  const chatTimeout = Number(process.env.CONTRACT_CHAT_TIMEOUT_MS ?? 120000)
  const overallTimeout = Number(process.env.CONTRACT_UI_TIMEOUT_MS ?? 240000)
  const rawUrl = process.env.CONTRACT_URL?.trim() ?? ''
  if (rawUrl === '') {
    emit('FAIL', 'env', 'CONTRACT_URL 未设置（应由 scripts/contract.mjs 传入就绪 URL）')
    return 1
  }
  let pageUrl
  try {
    pageUrl = new URL(rawUrl).toString()
  } catch (_invalidUrl) {
    emit('FAIL', 'env', 'CONTRACT_URL 不是合法 URL')
    return 1
  }
  const urlOrigin = new URL(pageUrl).origin
  // 安全：只把 CONTRACT_URL 交给 page.goto，不打印；日志里出现也一律打码。

  mkdirSync(cacheDir, { recursive: true })
  const tmpDir = path.join(cacheDir, 'contract-tmp')
  mkdirSync(tmpDir, { recursive: true })
  process.env.TEMP = tmpDir
  process.env.TMP = tmpDir
  process.env.TMPDIR = tmpDir

  const userDataDirSetting = process.env.CONTRACT_USER_DATA_DIR?.trim()
  const userDataDir = path.resolve(root, userDataDirSetting || '.cache/contract-browser')
  const insideCache = userDataDir === cacheDir || userDataDir.startsWith(cacheDir + path.sep)
  if (insideCache && process.env.CONTRACT_KEEP_PROFILE !== '1') {
    rmSync(userDataDir, { recursive: true, force: true })
  }
  mkdirSync(userDataDir, { recursive: true })

  let executablePath
  try {
    executablePath = resolveBrowser()
  } catch (error) {
    emit('FAIL', 'browser', error instanceof Error ? error.message : String(error))
    return 1
  }

  const watchdog = setTimeout(() => {
    console.error(`[contract-ui] FAIL watchdog: 整体超时 ${overallTimeout}ms`)
    try { void context?.close() } catch (_error) { /* 强制退出兜底 */ }
    process.exit(2)
  }, overallTimeout)

  let exitCode = 0
  try {
    const launchOptions = {
      executablePath,
      headless: true,
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
      timeout: 60000,
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--disable-extensions',
        '--disable-component-update',
        '--disable-background-networking',
        '--disable-popup-blocking',
      ],
      env: { ...process.env, TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir },
    }
    context = await chromium.launchPersistentContext(userDataDir, launchOptions)
    page = context.pages()[0] ?? await context.newPage()
    page.setDefaultTimeout(15000)
    const pageErrors = []
    page.on('pageerror', error => { if (pageErrors.length < 5) pageErrors.push(String(error).slice(0, 300)) })

    try {
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
      const bootDeadline = Date.now() + 60000
      while (Date.now() < bootDeadline) {
        const count = await page.evaluate(() => document.querySelectorAll('button').length).catch(() => 0)
        if (count >= 3) break
        await sleep(300)
      }
      await dismissBlockingDialogs(page)
      const language = await page.evaluate(() => document.documentElement.lang || '(none)')
      emit('PASS', 'boot', `页面已加载并渲染（origin=${urlOrigin}，lang=${language}，title=${redact(await page.title())}）`)
    } catch (error) {
      emit('FAIL', 'boot', `页面加载失败：${error instanceof Error ? error.message : String(error)}`)
      await saveFailureArtifacts(page, 'boot')
      return 1
    }

    // 1) 左栏：工作台条目与上游入口并存
    let nav
    try {
      nav = await waitForNav(page)
      emit('PASS', 'left-nav', `左栏可见工作台条目 ${nav.todo} / ${nav.notes} / ${nav.schedule}，且与上游入口并存（${nav.upstream.join('、')}）`)
    } catch (error) {
      emit('FAIL', 'left-nav', error instanceof Error ? error.message : String(error))
      await saveFailureArtifacts(page, 'left-nav')
      return 1
    }

    // 2) 左→中：待办
    try {
      await dismissBlockingDialogs(page)
      await clickSidebarEntry(page, nav.todo)
      const panel = page.locator('[data-workbench-panel="todo"]:visible').first()
      await panel.waitFor({ state: 'visible', timeout: 12000 })
      const text = (await panel.innerText()).replace(/\s+/g, ' ').trim()
      assert(TODO_LABELS.some(label => text.includes(label)), `待办面板内容不含预期标题：${text.slice(0, 120)}`)
      emit('PASS', 'middle-todo', `点击「${nav.todo}」→ [data-workbench-panel="todo"] 可见（${text.slice(0, 60)}…）`)
    } catch (error) {
      emit('FAIL', 'middle-todo', error instanceof Error ? error.message : String(error))
      await saveFailureArtifacts(page, 'middle-todo')
    }

    // 3) 中栏切换：定时任务（可选附加）→ 笔记，旧面板应卸载
    try {
      await dismissBlockingDialogs(page)
      await clickSidebarEntry(page, nav.schedule)
      await page.locator('[data-workbench-panel="schedule"]:visible').first().waitFor({ state: 'visible', timeout: 12000 })
      await clickSidebarEntry(page, nav.notes)
      const notes = page.locator('[data-workbench-panel="notes"]:visible').first()
      await notes.waitFor({ state: 'visible', timeout: 12000 })
      const snap = await visibleSnapshot(page)
      assert(snap.panels.length === 1 && snap.panels[0] === 'notes', `切换后中栏面板应为 notes，实际 ${JSON.stringify(snap.panels)}`)
      assert(snap.chats === 0, `工作台面板激活时右栏 chat 不应可见（上游契约）；实际 chats=${snap.chats}`)
      emit('PASS', 'middle-switch', `点击「${nav.schedule}」→ schedule 面板；点击「${nav.notes}」→ [data-workbench-panel="notes"] 可见，todo/schedule 已卸载`)
    } catch (error) {
      emit('FAIL', 'middle-switch', error instanceof Error ? error.message : String(error))
      await saveFailureArtifacts(page, 'middle-switch')
    }

    // 4) 原生会话/新会话回落上游 Conversation + 右栏自动打开
    let backToConversation = false
    try {
      await dismissBlockingDialogs(page)
      const clicked = await clickNewSession(page)
      let snap
      try {
        snap = await waitForConversationAndChat(page, 25000)
      } catch (firstError) {
        await dismissBlockingDialogs(page)
        await sleep(500)
        await clickNewSession(page).catch(() => {})
        snap = await waitForConversationAndChat(page, 25000)
      }
      assert(snap.rightPanels.includes('true') || snap.rightPanels.length > 0, `右栏面板状态异常：${JSON.stringify(snap.rightPanels)}`)
      emit('PASS', 'native-conversation', `点击「${clicked}」→ 中栏恢复上游 Conversation（mainConversation=${snap.mainConversation}），工作台面板已卸载`)
      emit('PASS', 'right-chat-auto-open', `原生会话下右栏 .dsh-wb-chat 可见（chats=${snap.chats}，data-sidebar-right-open=${JSON.stringify(snap.rightPanels)}），无需手动打开标签`)
      backToConversation = true
    } catch (error) {
      emit('FAIL', 'native-conversation', error instanceof Error ? error.message : String(error))
      await saveFailureArtifacts(page, 'native-conversation')
    }

    if (!backToConversation) {
      emit('SKIP', 'right-chat-auto-open', '前置原生会话回落失败，无法检查右栏')
      emit('SKIP', 'right-chat-stream', '前置步骤失败')
      emit('SKIP', 'header-reopen', '前置步骤失败')
      return 1
    }

    const visibleChat = () => page.locator('.dsh-wb-chat:visible').first()

    if (skipChat) {
      emit('SKIP', 'right-chat-stream', 'CONTRACT_SKIP_CHAT=1，跳过真实模型对话')
      // 空白会话的 hero 不渲染 conversation header utilities；只有当前会话已 active（有历史）才检查头部按钮重开。
      const header = page.locator('button.dsh-wb-header-button:visible').first()
      if (await header.count() === 0) {
        emit('SKIP', 'header-reopen', '当前为空白会话（hero），上游不渲染 conversation header utilities；真实流式运行会在消息完成后检查')
      } else {
        try {
          const detail = await closeAndReopenChat(page, header)
          emit('PASS', 'header-reopen', detail)
        } catch (error) {
          emit('FAIL', 'header-reopen', error instanceof Error ? error.message : String(error))
          await saveFailureArtifacts(page, 'header-reopen')
        }
      }
    } else {
      // 5) 右栏输入一条短消息：观察到流式中间态并最终完成/收到回复
      let streamOk = false
      try {
        await dismissBlockingDialogs(page)
        const chat = visibleChat()
        await chat.waitFor({ state: 'visible', timeout: 15000 })
        const composer = chat.locator('[contenteditable="true"]').first()
        await composer.waitFor({ state: 'visible', timeout: 15000 })
        const baseline = await chat.evaluate(element => element.innerText ?? '')
        await composer.click({ force: true })
        await sleep(200)
        await page.keyboard.type(CHAT_PROMPT, { delay: 10 })
        await page.keyboard.press('Enter')
        // 等待用户消息回显（编辑框内容清空/消息出现在对话里）
        const echoDeadline = Date.now() + 15000
        while (Date.now() < echoDeadline) {
          const text = await chat.evaluate(element => element.innerText ?? '')
          if (text.includes(CHAT_PROMPT) && !baseline.includes(CHAT_PROMPT)) break
          await sleep(100)
        }
        const deadline = Date.now() + chatTimeout
        let sawStreaming = false
        let streamingSnippet = ''
        let doneSnippet = ''
        let lastText = ''
        let finalText = ''
        while (Date.now() < deadline) {
          const text = await chat.evaluate(element => element.innerText ?? '')
          lastText = text
          if (!sawStreaming && STREAMING_RE.test(text)) {
            sawStreaming = true
            streamingSnippet = (text.match(new RegExp(`(?:${STREAMING_RE.source})[^\\n]{0,40}`)) ?? [''])[0]
          }
          const done = STREAMING_DONE_RE.test(text) && !STREAMING_RE.test(text)
          if (sawStreaming && done) {
            finalText = text
            break
          }
          await sleep(100)
        }
        assert(sawStreaming, `未观察到流式中间态（${STREAMING_RE.source}）；超时前文本尾部：${redact(lastText.slice(-160).replace(/\n+/g, ' | '))}`)
        assert(finalText !== '', `观察到流式中间态但未在 ${chatTimeout}ms 内完成；文本尾部：${redact(lastText.slice(-200).replace(/\n+/g, ' | '))}`)
        assert(!STREAMING_FAIL_RE.test(finalText.slice(-400)), `回合结束状态包含失败文案：${redact(finalText.slice(-200).replace(/\n+/g, ' | '))}`)
        const replyCount = finalText.split(REPLY_TEXT).length - 1
        const baselineReplyCount = baseline.split(REPLY_TEXT).length - 1
        assert(replyCount >= baselineReplyCount + 2, `未看到用户消息 + 助手回复“${REPLY_TEXT}”（出现 ${replyCount} 次）；文本尾部：${redact(finalText.slice(-200).replace(/\n+/g, ' | '))}`)
        doneSnippet = (finalText.match(new RegExp(`(?:${STREAMING_DONE_RE.source})[^\\n|]{0,30}`)) ?? [''])[0]
        streamOk = true
        emit('PASS', 'right-chat-stream', `右栏发送短消息后观察到中间态「${redact(streamingSnippet.trim())}」，并完成收到回复「${REPLY_TEXT}」（状态「${redact(doneSnippet.trim())}」）`)
      } catch (error) {
        emit('FAIL', 'right-chat-stream', error instanceof Error ? error.message : String(error))
        await saveFailureArtifacts(page, 'right-chat-stream')
      }

      // 6) 关闭后头部 AI 对话按钮可重开（active 会话才有该按钮）
      try {
        assert(streamOk, '流式对话未成功，无法在 active 会话上检查头部按钮')
        const header = page.locator('button.dsh-wb-header-button:visible').first()
        await header.waitFor({ state: 'visible', timeout: 12000 })
        const detail = await closeAndReopenChat(page, header)
        emit('PASS', 'header-reopen', detail)
      } catch (error) {
        emit('FAIL', 'header-reopen', error instanceof Error ? error.message : String(error))
        await saveFailureArtifacts(page, 'header-reopen')
      }
    }

    if (process.env.CONTRACT_UI_DEBUG === '1' && pageErrors.length > 0) {
      console.log(`[contract-ui] DEBUG pageerrors: ${redact(pageErrors.join(' || '))}`)
    }
    return 0
  } catch (error) {
    emit('FAIL', 'run', error instanceof Error ? error.message : String(error))
    await saveFailureArtifacts(page, 'run')
    return 1
  } finally {
    clearTimeout(watchdog)
    await context?.close().catch(() => {})
  }
}

async function closeAndReopenChat(page, header) {
  const panel = page.locator('[data-sidebar-right-panel]:visible').first()
  const close = panel.getByRole('button', { name: /^(关闭|Close)$/ }).first()
  await close.waitFor({ state: 'visible', timeout: 8000 })
  await close.click({ force: true })
  const closedDeadline = Date.now() + 8000
  while (Date.now() < closedDeadline) {
    const snap = await visibleSnapshot(page)
    if (snap.chats === 0) break
    await sleep(150)
  }
  const afterClose = await visibleSnapshot(page)
  assert(afterClose.chats === 0, `点击右栏标签关闭后 .dsh-wb-chat 仍可见（chats=${afterClose.chats}）`)
  assert(await header.isVisible().catch(() => false), '关闭右栏后会话头部的 AI 对话按钮不可见')
  await header.click({ force: true })
  const reopenDeadline = Date.now() + 12000
  let reopened = false
  while (Date.now() < reopenDeadline) {
    const snap = await visibleSnapshot(page)
    if (snap.chats >= 1 && snap.rightPanels.includes('true')) { reopened = true; break }
    await sleep(200)
  }
  assert(reopened, '点击头部 AI 对话按钮后右栏 .dsh-wb-chat 未重新出现/展开')
  const finalSnap = await visibleSnapshot(page)
  return `关闭右栏标签后 .dsh-wb-chat 隐藏（chats=0），点击头部 AI 对话按钮后重新可见（chats=${finalSnap.chats}，data-sidebar-right-open=${JSON.stringify(finalSnap.rightPanels)}）`
}

const code = await main().catch((error) => {
  emit('FAIL', 'unexpected', error instanceof Error ? error.message : String(error))
  return 1
})
const summary = `[contract-ui] RESULT pass=${results.pass} fail=${results.fail} skip=${results.skip}`
console.log(summary)
process.exit(results.fail > 0 ? 1 : code)
