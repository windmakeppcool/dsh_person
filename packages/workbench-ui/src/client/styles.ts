/** One plugin-owned stylesheet; colors come only from ui-theme CSS variables so light/dark follow the active theme. */

const STYLES = `
.dsh-wb-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-size: 14px;
  line-height: 1.6;
}
.dsh-wb-panel__scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: clamp(24px, 4vw, 48px) clamp(20px, 4vw, 48px) 48px;
}
.dsh-wb-panel__inner {
  width: 100%;
  max-width: 880px;
  margin: 0 auto;
}
.dsh-wb-title {
  margin: 0;
  font-size: 26px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: -0.01em;
}
.dsh-wb-subtitle {
  margin: 8px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}
.dsh-wb-card {
  margin-top: 24px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 14px;
  background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-base));
  overflow: hidden;
}
.dsh-wb-input,
.dsh-wb-textarea {
  box-sizing: border-box;
  width: 100%;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  outline: none;
}
.dsh-wb-input { padding: 9px 12px; }
.dsh-wb-textarea {
  display: block;
  min-height: 340px;
  padding: 14px 16px;
  line-height: 1.7;
  resize: vertical;
}
.dsh-wb-input::placeholder,
.dsh-wb-textarea::placeholder { color: var(--dsw-alias-label-tertiary); }
.dsh-wb-input:focus,
.dsh-wb-textarea:focus {
  border-color: var(--dsw-alias-brand-primary-new-colorprimary-new-color, var(--dsw-alias-border-selected));
}
.dsh-wb-button {
  flex: none;
  padding: 8px 16px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: opacity 0.15s ease;
}
.dsh-wb-button:hover:not(:disabled) { opacity: 0.86; }
.dsh-wb-button:disabled { opacity: 0.45; cursor: default; }
.dsh-wb-todo-form {
  display: flex;
  gap: 8px;
  padding: 16px;
}
.dsh-wb-todo-list {
  margin: 0;
  padding: 0 8px 8px;
  list-style: none;
}
.dsh-wb-todo-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 8px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dsh-wb-todo-check {
  flex: none;
  width: 16px;
  height: 16px;
  margin: 0;
  accent-color: var(--dsw-alias-brand-primary-new-colorprimary-new-color, var(--dsw-alias-button-info-fill));
  cursor: pointer;
}
.dsh-wb-todo-text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-wb-todo-text--done {
  color: var(--dsw-alias-label-tertiary);
  text-decoration: line-through;
}
.dsh-wb-icon-button {
  flex: none;
  padding: 4px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsh-wb-icon-button:hover {
  background: var(--dsw-alias-button-ghost-active-fill, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
}
.dsh-wb-empty {
  margin: 0;
  padding: 22px 16px 26px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  text-align: center;
}
.dsh-wb-meta {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}
.dsh-wb-footnote {
  margin: 12px 2px 0;
}
.dsh-wb-notes-body { padding: 16px; }
.dsh-wb-notes-foot {
  display: flex;
  justify-content: flex-end;
  padding: 0 16px 12px;
}
.dsh-wb-placeholder {
  padding: 28px 24px 30px;
}
.dsh-wb-badge {
  display: inline-flex;
  align-items: center;
  margin-bottom: 14px;
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--dsw-alias-button-ghost-active-fill, var(--dsw-alias-bg-base));
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 1.7;
}
.dsh-wb-placeholder__title {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  line-height: 1.4;
}
.dsh-wb-placeholder__body {
  margin: 8px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}
.dsh-wb-placeholder__note {
  margin: 14px 0 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}
.dsh-wb-chat {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.dsh-wb-header-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-wb-header-button:hover {
  background: var(--dsw-alias-button-ghost-active-fill, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
}
.dsh-wb-header-button svg { flex: none; }
@media (max-width: 520px) {
  .dsh-wb-header-button span { display: none; }
}
`

/**
 * Append this plugin's stylesheet to the document and return its disposer.
 * @param doc - document owning the style element.
 * @returns disposer removing the element from the document.
 */
export function installStyles(doc: Document): () => void {
  const element = doc.createElement('style')
  element.setAttribute('data-dsh-workbench-styles', '')
  element.textContent = STYLES
  doc.head.append(element)
  return () => { element.remove() }
}
