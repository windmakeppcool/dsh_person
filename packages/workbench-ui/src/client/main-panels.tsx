/** Main-column workbench panels. All data stays browser-local; no Host Remote is called yet. */
import { useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NotesState, TodoState } from './local-data'

/** Business face injected into the to-do panel. */
export interface TodoInjected {
  readonly hooks: { readonly todos: HostObservable<TodoState> }
  readonly addTodo: (text: string) => void
  readonly toggleTodo: (id: string) => void
  readonly removeTodo: (id: string) => void
}

/** Full props of the to-do main panel. */
export type TodoPanelProps = PropsRuntime<'main'> & InjectFace<TodoInjected> & PropsLocale<'workbench'>

/**
 * To-do panel: add, tick off, and delete items persisted in this browser.
 * @param props - framework main-slot props plus the injected local store.
 * @returns the to-do panel.
 */
export function TodoPanel({ useTodos, addTodo, toggleTodo, removeTodo, t }: TodoPanelProps) {
  const [draft, setDraft] = useState('')
  const items = useTodos(state => state.items)
  const remaining = items.filter(item => !item.done).length
  const submit = (): void => {
    const text = draft.trim()
    if (text === '') return
    addTodo(text)
    setDraft('')
  }
  return (
    <section className="dsh-wb-panel" data-workbench-panel="todo" aria-label={t('panel.todo')}>
      <div className="dsh-wb-panel__scroll">
        <div className="dsh-wb-panel__inner">
          <h1 className="dsh-wb-title">{t('todo.title')}</h1>
          <p className="dsh-wb-subtitle">{t('todo.subtitle')}</p>
          <div className="dsh-wb-card">
            <form
              className="dsh-wb-todo-form"
              onSubmit={(event) => { event.preventDefault(); submit() }}
            >
              <input
                className="dsh-wb-input"
                value={draft}
                onChange={event => setDraft(event.target.value)}
                placeholder={t('todo.placeholder')}
                aria-label={t('todo.placeholder')}
                autoComplete="off"
              />
              <button type="submit" className="dsh-wb-button" disabled={draft.trim() === ''}>{t('todo.add')}</button>
            </form>
            {items.length === 0
              ? <p className="dsh-wb-empty">{t('todo.empty')}</p>
              : (
                <ul className="dsh-wb-todo-list">
                  {items.map(item => (
                    <li key={item.id} className="dsh-wb-todo-row">
                      <input
                        type="checkbox"
                        className="dsh-wb-todo-check"
                        checked={item.done}
                        onChange={() => { toggleTodo(item.id) }}
                        aria-label={item.text}
                      />
                      <span className={item.done ? 'dsh-wb-todo-text dsh-wb-todo-text--done' : 'dsh-wb-todo-text'}>{item.text}</span>
                      <button
                        type="button"
                        className="dsh-wb-icon-button"
                        onClick={() => { removeTodo(item.id) }}
                        aria-label={`${t('todo.remove')}：${item.text}`}
                      >
                        {t('todo.remove')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
          </div>
          <p className="dsh-wb-meta dsh-wb-footnote">{t('todo.remaining', { count: remaining })}</p>
        </div>
      </div>
    </section>
  )
}

/** Business face injected into the notes panel. */
export interface NotesInjected {
  readonly hooks: { readonly notes: HostObservable<NotesState> }
  readonly setNotesText: (text: string) => void
}

/** Full props of the notes main panel. */
export type NotesPanelProps = PropsRuntime<'main'> & InjectFace<NotesInjected> & PropsLocale<'workbench'>

/**
 * Notes panel: one plain-text document persisted in this browser.
 * @param props - framework main-slot props plus the injected local store.
 * @returns the notes panel.
 */
export function NotesPanel({ useNotes, setNotesText, t }: NotesPanelProps) {
  const text = useNotes(state => state.text)
  return (
    <section className="dsh-wb-panel" data-workbench-panel="notes" aria-label={t('panel.notes')}>
      <div className="dsh-wb-panel__scroll">
        <div className="dsh-wb-panel__inner">
          <h1 className="dsh-wb-title">{t('notes.title')}</h1>
          <p className="dsh-wb-subtitle">{t('notes.subtitle')}</p>
          <div className="dsh-wb-card">
            <div className="dsh-wb-notes-body">
              <textarea
                className="dsh-wb-textarea"
                value={text}
                onChange={event => setNotesText(event.target.value)}
                placeholder={t('notes.placeholder')}
                aria-label={t('notes.placeholder')}
                spellCheck={false}
              />
            </div>
            <div className="dsh-wb-notes-foot">
              <span className="dsh-wb-meta">{t('notes.chars', { count: text.length })}</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

/** Full props of the schedule main panel (placeholder only, no host data yet). */
export type SchedulePanelProps = PropsRuntime<'main'> & PropsLocale<'workbench'>

/**
 * Schedule panel placeholder. It reads and writes no Host data until a concrete
 * schedule Remote function is selected and guarded by remote access.
 * @param props - framework main-slot props and the locale seat.
 * @returns the placeholder panel.
 */
export function SchedulePanel({ t }: SchedulePanelProps) {
  return (
    <section className="dsh-wb-panel" data-workbench-panel="schedule" aria-label={t('panel.schedule')}>
      <div className="dsh-wb-panel__scroll">
        <div className="dsh-wb-panel__inner">
          <h1 className="dsh-wb-title">{t('schedule.title')}</h1>
          <p className="dsh-wb-subtitle">{t('schedule.subtitle')}</p>
          <div className="dsh-wb-card">
            <div className="dsh-wb-placeholder">
              <span className="dsh-wb-badge">{t('panel.schedule')}</span>
              <h2 className="dsh-wb-placeholder__title">{t('schedule.placeholder.title')}</h2>
              <p className="dsh-wb-placeholder__body">{t('schedule.placeholder.body')}</p>
              <p className="dsh-wb-placeholder__note">{t('schedule.placeholder.note')}</p>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
