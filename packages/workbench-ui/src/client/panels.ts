/** Configurable left-navigation entries and their main-panel identities. */
import type { ReactNode } from 'react'
import type { WorkbenchKey } from './locales'
import { NotesIcon, ScheduleIcon, TodoIcon } from './icons'

/** Keyed main-panel id for the to-do panel. */
export const TODO_PANEL_ID = 'workbench.todo'
/** Keyed main-panel id for the notes panel. */
export const NOTES_PANEL_ID = 'workbench.notes'
/** Keyed main-panel id for the schedule panel. */
export const SCHEDULE_PANEL_ID = 'workbench.schedule'

/** One workbench module listed in the left navigation and hosted by the main column. */
export interface WorkbenchPanelEntry {
  /** Sidebar `sidebar.panellist` id and matching `main` keyed-slot key. */
  readonly id: string
  /** Ascending order among the sidebar's global panel rows. */
  readonly order: number
  /** Copy key resolved through the workbench locale namespace. */
  readonly labelKey: WorkbenchKey
  /** Glyph component rendered with `{ size, active }` by the sidebar. */
  readonly Icon: (props: { readonly size: number; readonly active: boolean }) => ReactNode
}

/**
 * Workbench navigation, configured as data. Orders are negative so the workbench
 * modules lead the left panel list ahead of the upstream panels (Plugins 0, Schedules 10).
 */
export const WORKBENCH_PANELS: readonly WorkbenchPanelEntry[] = [
  { id: TODO_PANEL_ID, order: -30, labelKey: 'panel.todo', Icon: TodoIcon },
  { id: NOTES_PANEL_ID, order: -20, labelKey: 'panel.notes', Icon: NotesIcon },
  { id: SCHEDULE_PANEL_ID, order: -10, labelKey: 'panel.schedule', Icon: ScheduleIcon },
]
