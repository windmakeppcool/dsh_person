/** Workbench dictionary namespace and the zh/en copy owned by this plugin. */

/** Copy namespace owned by this plugin. */
export const NS = 'workbench'

/** Simplified Chinese copy (baseline locale). */
export const zh = {
  'panel.todo': '待办',
  'panel.notes': '笔记',
  'panel.schedule': '定时任务',
  'todo.title': '待办',
  'todo.subtitle': '记录今天要做的事，完成后勾选。数据仅保存在本机此浏览器中。',
  'todo.placeholder': '添加一条待办，回车确认',
  'todo.add': '添加',
  'todo.empty': '还没有待办。',
  'todo.remove': '删除',
  'todo.remaining': '未完成 {count} 项',
  'notes.title': '笔记',
  'notes.subtitle': '快速记录想法与草稿，内容仅保存在本机此浏览器中。',
  'notes.placeholder': '在这里写下笔记…',
  'notes.chars': '{count} 字',
  'schedule.title': '定时任务',
  'schedule.subtitle': '让 AI 按计划自动执行任务。',
  'schedule.placeholder.title': '定时任务面板尚未接入 Host',
  'schedule.placeholder.body': '当前版本先提供入口与占位。定时任务的创建、列表与执行将在接入 Host 的具体 Remote 函数后提供。',
  'schedule.placeholder.note': '本面板不读写任何 Host 数据。',
  'chat.title': 'AI 对话',
  'chat.open': 'AI 对话',
  'chat.openHint': '在右侧打开 AI 对话',
} as const

/** Key union of the workbench namespace. */
export type WorkbenchKey = keyof typeof zh

/** English copy. */
export const en: Record<WorkbenchKey, string> = {
  'panel.todo': 'To-dos',
  'panel.notes': 'Notes',
  'panel.schedule': 'Schedules',
  'todo.title': 'To-dos',
  'todo.subtitle': 'Write down what you want to get done and tick it off. Data stays in this browser on this machine.',
  'todo.placeholder': 'Add a to-do and press Enter',
  'todo.add': 'Add',
  'todo.empty': 'No to-dos yet.',
  'todo.remove': 'Delete',
  'todo.remaining': '{count} open',
  'notes.title': 'Notes',
  'notes.subtitle': 'Jot down ideas and drafts. Content stays in this browser on this machine.',
  'notes.placeholder': 'Write your notes here…',
  'notes.chars': '{count} characters',
  'schedule.title': 'Schedules',
  'schedule.subtitle': 'Let the AI run tasks on a schedule.',
  'schedule.placeholder.title': 'Schedule panel is not connected to the Host yet',
  'schedule.placeholder.body': 'This version provides the entry point and a placeholder. Creating, listing, and running schedules will arrive with concrete Host Remote functions.',
  'schedule.placeholder.note': 'This panel reads and writes no Host data.',
  'chat.title': 'AI Chat',
  'chat.open': 'AI Chat',
  'chat.openHint': 'Open the AI chat on the right',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Personal workbench navigation and panel copy. */
    workbench: WorkbenchKey
  }
}
