/**
 * Right-column AI chat on the upstream path A: a workbench-owned right-Sidebar tab
 * renders the shared Conversation content factory in its embedded variant, in the
 * rightbar's existing Session scope (the Session the rightbar already binds).
 */
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import type { ConversationViewsProps, WorkspaceSelectedHandler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ChatIcon } from './icons'

/** Stable implementation identity for the workbench chat tab body and type. */
export const CHAT_TAB_ID = '@dsh-person/workbench-ui/chat'

/** Tab kind of the workbench chat resource. */
export const CHAT_KIND = 'workbenchchat'

/** Resource protocol of the workbench chat resource. */
const CHAT_PROTOCOL = 'workbenchchat'

/** Resource-address prefix for the workbench chat tab of one Session. */
const CHAT_ADDRESS_PREFIX = 'dsh-resource://workbenchchat/session/'

/** Value retained by one live workbench chat resource occurrence. */
export interface WorkbenchChatResource {
  readonly sessionId: SessionId
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface ResourceProtocolMap {
    workbenchchat: WorkbenchChatResource
  }
}

/**
 * Address the workbench chat tab of one Session.
 * @param sessionId - Session whose rightbar hosts the embedded chat.
 * @returns canonical workbench chat resource address.
 */
export function chatAddress(sessionId: SessionId): string {
  return `${CHAT_ADDRESS_PREFIX}${encodeURIComponent(sessionId)}`
}

/**
 * Parse one workbench chat resource address.
 * @param value - possible workbench chat resource address.
 * @returns the encoded Session id, or undefined for any other or malformed address.
 */
export function parseChatAddress(value: string): SessionId | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch (_invalidUrl) {
    return undefined
  }
  if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== 'workbenchchat') return undefined
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts.length !== 2 || parts[0] !== 'session') return undefined
  try {
    return decodeURIComponent(parts[1] as string) as SessionId
  } catch (_invalidEncoding) {
    return undefined
  }
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => { resolve() }, { once: true })
  })
}

/**
 * Resource provider for the workbench chat tab. The value is just the Session id;
 * the conversation itself comes from the rightbar's existing Session scope.
 * @returns the protocol provider registered through `ctx.resources.register`.
 */
export function chatResourceProvider(): ResourceProvider<typeof CHAT_PROTOCOL> {
  return {
    protocol: CHAT_PROTOCOL,
    async *open(resourceAddress, { signal }) {
      const sessionId = parseChatAddress(resourceAddress)
      if (sessionId === undefined) throw new Error(`workbench-ui: invalid chat resource address "${resourceAddress}"`)
      if (signal.aborted) return
      yield { ok: true, value: { sessionId } }
      await waitForAbort(signal)
    },
  }
}

/** Fixed Chat selection used by the embedded Conversation occurrence (same shape as ui-subagent). */
export function FixedChatConversationView(props: ConversationViewsProps) {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

/** Navigation injected into the embedded Conversation occurrence. */
export interface ChatTabInjected {
  /** Open the Workspace's blank Session as the main Session. */
  readonly openWorkspace: WorkspaceSelectedHandler
}

/** Full props of the right-Sidebar workbench chat tab body. */
export type WorkbenchChatTabProps =
  PropsRuntime<'sidebar.right.pane.tab'> & PropsRenderFactories & InjectFace<ChatTabInjected>

/**
 * Right-Sidebar chat tab body: render the shared Conversation content factory in
 * its embedded variant for the Session the rightbar already binds.
 * @param props - session-scoped rightbar tab props, factory rendering, and navigation.
 * @returns the embedded conversation.
 */
export function WorkbenchChatTab({
  useSession, useConversation, useSessions, sessionId, renderFactorySlot, openWorkspace,
}: WorkbenchChatTabProps) {
  const session = useSession(value => value)
  const conversation = useConversation(value => value)
  const active = conversation.activeTargets.size > 0
    || (!session.blank && !session.awaitingFirstTurn)
    || session.running
  const shellPhase = active ? 'active' : session.promptAttempted ? 'engaging' : 'blank'
  const summaryBlank = useSessions(state => state.byId[sessionId]?.blank)
  const settling = (shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true)
  const hero = shellPhase === 'blank' && (session.openState === 'open' || summaryBlank === true)
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  return (
    <div className="dsh-wb-chat" data-workbench-chat="">
      {renderFactorySlot('conversation.content', {
        variant: 'embedded', phase, hero, onWorkspaceSelected: openWorkspace,
      }, {
        slots: { views: FixedChatConversationView },
      })}
    </div>
  )
}

/** Full props of the right-Sidebar workbench chat tab chip. */
export type WorkbenchChatTabTitleProps = PropsRuntime<'sidebar.right.pane.tab.title'> & PropsLocale<'workbench'>

/**
 * Live tab-chip title. Without this seat the chip keeps the text the tab
 * definition captured at open time, which would not follow a language switch.
 * @param props - tab title props and the locale seat.
 * @returns the localized chat title.
 */
export function WorkbenchChatTabTitle({ t }: WorkbenchChatTabTitleProps) {
  return <>{t('chat.title')}</>
}

/** Business face injected into the Conversation-header chat action. */
export interface ChatHeaderInjected {
  readonly openChat: () => void
}

/** Full props of the Conversation-header chat action. */
export type ChatHeaderButtonProps =
  PropsRuntime<'conversation.session.header.utilities'> & InjectFace<ChatHeaderInjected> & PropsLocale<'workbench'>

/**
 * Additive action in the Conversation header that opens or reveals the right-side AI chat.
 * @param props - header utility props, the open callback, and the locale seat.
 * @returns the chat action button.
 */
export function ChatHeaderButton({ openChat, t }: ChatHeaderButtonProps) {
  return (
    <button
      type="button"
      className="dsh-wb-header-button"
      onClick={openChat}
      title={t('chat.openHint')}
      aria-label={t('chat.openHint')}
    >
      <ChatIcon size={16} />
      <span>{t('chat.open')}</span>
    </button>
  )
}
