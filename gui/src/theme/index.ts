/**
 * 主题机制（guide-26-16.md §多主题规则 2）：
 * 主题 = tokens.css 里一份 [data-theme="<名>"] 令牌覆盖表；
 * 切主题 = 改根元素 data-theme + localStorage 持久化。
 *
 * v1 只带 codex 一套，但机制第一天就在。组件不感知主题名：
 * 任何组件代码 if (theme === 'x') 都是打穿地基，评审打回。
 */
export const DEFAULT_THEME = 'codex';

const STORAGE_KEY = 'coagenthub.theme';

/** 切换主题：改 <html data-theme> 并持久化。 */
export function setTheme(name: string): void {
  document.documentElement.dataset.theme = name;
  try {
    localStorage.setItem(STORAGE_KEY, name);
  } catch {
    // localStorage 不可用（隐私模式等）时主题仍即时生效，只是不跨会话——不吞成静默失败以外的行为
  }
}

/** 当前主题名（仅供设置页展示/持久化用，组件禁止据此分支）。 */
export function currentTheme(): string {
  return document.documentElement.dataset.theme ?? DEFAULT_THEME;
}

/** 启动时恢复持久化的主题；没有则落默认。 */
export function initTheme(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    stored = null;
  }
  setTheme(stored ?? DEFAULT_THEME);
}
