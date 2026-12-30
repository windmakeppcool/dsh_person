/** Browser-local workbench data. Nothing here touches the Host or guesses a Remote service. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/** One to-do item. */
export interface TodoItem {
  readonly id: string
  readonly text: string
  readonly done: boolean
}

/** Persisted to-do list state. */
export interface TodoState {
  readonly items: readonly TodoItem[]
}

/** Persisted notes state. */
export interface NotesState {
  readonly text: string
}

/** Snapshot store persisted to localStorage under one key. */
export interface LocalStore<T> extends HostObservable<T> {
  /**
   * Replace the snapshot and persist it.
   * @param next - next complete state.
   */
  set(next: T): void
}

const TODO_STORAGE_KEY = 'dsh.workbench.todos.v1'
const NOTES_STORAGE_KEY = 'dsh.workbench.notes.v1'

function readJson(key: string): unknown {
  try {
    if (typeof localStorage === 'undefined') return undefined
    const raw = localStorage.getItem(key)
    return raw === null ? undefined : JSON.parse(raw) as unknown
  } catch (_storageUnavailable) {
    return undefined
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(key, JSON.stringify(value))
  } catch (_storageUnavailable) {
    // A full or blocked localStorage keeps the in-memory snapshot usable.
  }
}

function createLocalStore<T>(key: string, initial: T, normalize: (stored: unknown) => T): LocalStore<T> {
  let value = normalize(readJson(key))
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next) => {
      value = next
      writeJson(key, next)
      for (const listener of [...listeners]) {
        try { listener() } catch (error) { console.error('workbench-ui: local store listener failed', error) }
      }
    },
  }
}

function normalizeTodos(stored: unknown): TodoState {
  const items = typeof stored === 'object' && stored !== null && Array.isArray((stored as { items?: unknown }).items)
    ? (stored as { items: unknown[] }).items
    : []
  const parsed: TodoItem[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const candidate = item as { id?: unknown; text?: unknown; done?: unknown }
    if (typeof candidate.id !== 'string' || typeof candidate.text !== 'string') continue
    parsed.push({ id: candidate.id, text: candidate.text, done: candidate.done === true })
  }
  return { items: parsed }
}

function normalizeNotes(stored: unknown): NotesState {
  const text = typeof stored === 'object' && stored !== null && typeof (stored as { text?: unknown }).text === 'string'
    ? (stored as { text: string }).text
    : ''
  return { text }
}

/** A fresh identifier for a to-do item. */
export function newId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch (_noRandomUUID) {
    // Fall through to the time-based id.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** To-do snapshot store. */
export const todoStore: LocalStore<TodoState> = createLocalStore<TodoState>(TODO_STORAGE_KEY, { items: [] }, normalizeTodos)

/** Notes snapshot store. */
export const notesStore: LocalStore<NotesState> = createLocalStore<NotesState>(NOTES_STORAGE_KEY, { text: '' }, normalizeNotes)

/** Mutations of the persisted to-do list. */
export const todoActions = {
  add(text: string): void {
    const trimmed = text.trim()
    if (trimmed === '') return
    const current = todoStore.getSnapshot()
    todoStore.set({ items: [...current.items, { id: newId(), text: trimmed, done: false }] })
  },
  toggle(id: string): void {
    const current = todoStore.getSnapshot()
    todoStore.set({ items: current.items.map(item => item.id === id ? { ...item, done: !item.done } : item) })
  },
  remove(id: string): void {
    const current = todoStore.getSnapshot()
    todoStore.set({ items: current.items.filter(item => item.id !== id) })
  },
}

/** Mutations of the persisted notes document. */
export const notesActions = {
  setText(text: string): void {
    notesStore.set({ text })
  },
}
