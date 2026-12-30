/** Inline glyphs for workbench navigation rows and the chat header action. */
import type { ReactNode } from 'react'

interface SidebarIconProps {
  readonly size: number
  readonly active?: boolean
}

function glyph(active: boolean): { strokeWidth: number } {
  return { strokeWidth: active ? 2 : 1.7 }
}

/** To-do list glyph for the left navigation row (consumes the sidebar icon owner props). */
export function TodoIcon({ size, active = false }: SidebarIconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...glyph(active)}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
      <path d="M7.5 9.3l1.6 1.6 2.8-2.8" />
      <path d="M7.5 15h5" />
      <path d="M14.8 14.5l1.5 1.5 2.5-2.8" />
    </svg>
  )
}

/** Notes glyph for the left navigation row. */
export function NotesIcon({ size, active = false }: SidebarIconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...glyph(active)}>
      <path d="M6 3.5h8.6L19 7.9V20.5H6z" />
      <path d="M14.3 3.5v4.6H19" />
      <path d="M9 12h6.4M9 15.5h6.4M9 8.6h3" />
    </svg>
  )
}

/** Schedule glyph for the left navigation row. */
export function ScheduleIcon({ size, active = false }: SidebarIconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...glyph(active)}>
      <circle cx="12" cy="12.4" r="8.2" />
      <path d="M12 7.8v4.9l3.1 2" />
    </svg>
  )
}

/** Speech-bubble glyph for the chat action placed in the Conversation header. */
export function ChatIcon({ size = 16 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.5 5.5h15v10.2h-7.8l-4.2 3.1v-3.1h-3z" />
      <path d="M8.5 9.5h7M8.5 12.5h4.5" />
    </svg>
  )
}
