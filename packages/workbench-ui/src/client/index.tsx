/**
 * Web client half of the personal workbench: registers the left navigation entries,
 * the middle workbench panels, and the right-side chat tab that reuses the upstream
 * embedded Conversation factory. All three columns go through existing ui-layout slots.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { en, NS, zh } from './locales'
import { installStyles } from './styles'
import {
  NOTES_PANEL_ID, SCHEDULE_PANEL_ID, TODO_PANEL_ID, WORKBENCH_PANELS,
} from './panels'
import {
  NotesPanel, SchedulePanel, TodoPanel,
  type NotesInjected, type TodoInjected,
} from './main-panels'
import {
  notesActions, notesStore, todoActions, todoStore,
} from './local-data'
import {
  CHAT_KIND, CHAT_TAB_ID, ChatHeaderButton, WorkbenchChatTab, WorkbenchChatTabTitle,
  chatAddress, chatResourceProvider, parseChatAddress,
  type ChatHeaderInjected, type ChatTabInjected,
} from './chat'

/** Cordis services this client plugin waits for before its body runs. */
export const inject = ['slots', 'locale', 'resources', 'sidebarRightTabs', 'sidebarRight', 'uiWorkspace']

/** Maximum automatic-open retries while the rightbar's Session store is still adopting. */
const AUTO_OPEN_RETRIES = 40
/** Delay between automatic-open retries in milliseconds. */
const AUTO_OPEN_RETRY_DELAY = 50

/**
 * Client plugin body.
 * @param ctx - client root context carrying slots, locale, resources, and the right Sidebar faces.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'workbench-ui: dictionaries')
  const t = ctx.locale.bind(NS)
  if (typeof document !== 'undefined') {
    ctx.effect(() => installStyles(document), 'workbench-ui: styles')
  }

  // Left column: configurable workbench entries beside the upstream panel rows.
  ctx.slots.inject('sidebar.panellist', function* () {
    for (const panel of WORKBENCH_PANELS) {
      yield ctx.slots.register({
        name: 'sidebar.panellist',
        id: panel.id as MainPanelId,
        order: panel.order,
        locale: NS,
        label: () => t(panel.labelKey),
      }, panel.Icon)
    }
  })

  // Middle column: one main panel per workbench entry; the selection lives in ui-layout.
  ctx.slots.inject('main', function* () {
    yield ctx.slots.register({
      name: 'main',
      key: TODO_PANEL_ID,
      locale: NS,
      inject: (): TodoInjected => ({
        hooks: { todos: todoStore },
        addTodo: todoActions.add,
        toggleTodo: todoActions.toggle,
        removeTodo: todoActions.remove,
      }),
    }, TodoPanel)
    yield ctx.slots.register({
      name: 'main',
      key: NOTES_PANEL_ID,
      locale: NS,
      inject: (): NotesInjected => ({
        hooks: { notes: notesStore },
        setNotesText: notesActions.setText,
      }),
    }, NotesPanel)
    yield ctx.slots.register({
      name: 'main',
      key: SCHEDULE_PANEL_ID,
      locale: NS,
    }, SchedulePanel)
  })

  // Right column: workbench-owned tab type + resource + body using the upstream embedded Conversation.
  ctx.effect(() => ctx.resources.register(chatResourceProvider() as ResourceProvider<'workbenchchat'>),
    'workbench-ui: chat resource')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: CHAT_TAB_ID,
    kind: CHAT_KIND,
    patterns: ['dsh-resource://workbenchchat/**'],
    priority: 'extension',
    canOpen: address => parseChatAddress(address) !== undefined,
    title: () => t('chat.title'),
  } satisfies SidebarRightTabDefinition), 'workbench-ui: chat tab type')
  const chatInjected: ChatTabInjected = {
    openWorkspace: (workspaceId, adopt) => ctx.uiWorkspace.openWorkspace(workspaceId, adopt),
  }
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: CHAT_TAB_ID,
    inject: () => chatInjected,
  }, WorkbenchChatTab))
  ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: CHAT_TAB_ID,
    locale: NS,
  }, WorkbenchChatTabTitle))

  const openChat = (sessionId: SessionId): void => {
    if (ctx.sidebarRight.mounted.getSnapshot() !== sessionId) return
    try {
      ctx.sidebarRight.openResource(chatAddress(sessionId), { kind: CHAT_KIND })
    } catch (error) {
      console.warn('workbench-ui: could not open the right-side chat tab', error)
    }
  }

  // Additive header action so the right-side chat can be reopened after the user closes or collapses it.
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'workbench-chat',
    order: 5,
    locale: NS,
    inject: (sessionId: SessionId): ChatHeaderInjected => ({ openChat: () => { openChat(sessionId) } }),
  }, ChatHeaderButton))

  // Bring the right-side chat up for each on-screen Session once per page load, without
  // overriding a restored layout that already holds the tab (its collapsed state stays).
  ctx.effect(() => {
    const ensured = new Set<string>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let disposed = false
    const attempt = (tries: number): void => {
      timer = undefined
      if (disposed) return
      const sessionId = ctx.sidebarRight.mounted.getSnapshot()
      if (sessionId === undefined || ensured.has(sessionId)) return
      if (ctx.sidebarRight.openTabs.getSnapshot().some(tab => tab.sessionId === sessionId && tab.kind === CHAT_KIND)) {
        // Already recorded (for example restored from localStorage): keep the saved presentation.
        ensured.add(sessionId)
        return
      }
      try {
        ctx.sidebarRight.openResource(chatAddress(sessionId), { kind: CHAT_KIND })
        ensured.add(sessionId)
      } catch (error) {
        if (tries < AUTO_OPEN_RETRIES) {
          timer = setTimeout(() => { attempt(tries + 1) }, AUTO_OPEN_RETRY_DELAY)
        } else {
          console.warn('workbench-ui: could not auto-open the right-side chat tab', error)
        }
      }
    }
    const schedule = (): void => {
      if (disposed) return
      if (timer !== undefined) return
      timer = setTimeout(() => { attempt(0) }, 0)
    }
    const unsubscribe = ctx.sidebarRight.mounted.subscribe(schedule)
    schedule()
    return () => {
      disposed = true
      unsubscribe()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, 'workbench-ui: auto-open right chat')
}
