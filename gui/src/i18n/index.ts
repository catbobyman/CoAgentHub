/**
 * 极简类型化 i18n（刻意不引 i18next / react-intl，见 guide-26-16.md §多语言规则 2）。
 *
 * - 键类型由 zh-CN.ts 派生：t('不存在的键') 编译期报错；
 * - 插值只认 {name} 占位符；缺参时原样保留占位符（可见即可诊断，不静默吞）；
 * - 日期/数字格式化一律走 Intl API，不手拼；
 * - v1 只有 zh-CN，<html lang="zh-CN"> 静态写在 index.html；将来加语言 =
 *   加目录文件 + 在 CATALOGS 登记 + 提供切换（届时 <html lang> 跟随切换）。
 */
import { zhCN } from './zh-CN';

export type MessageKey = keyof typeof zhCN;
export type MessageParams = Record<string, string | number>;

const CATALOGS = { 'zh-CN': zhCN } as const;
export type Locale = keyof typeof CATALOGS;

const currentLocale: Locale = 'zh-CN';

/** 取文案。带参数的文案用 {name} 占位符，禁止调用侧字符串拼接。 */
export function t(key: MessageKey, params?: MessageParams): string {
  const template: string = CATALOGS[currentLocale][key];
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = params[name];
    return value === undefined ? whole : String(value);
  });
}

/**
 * React 组件用的 hook 形态。当前实现无状态，直接返回 t；
 * 保留 hook 边界是为了将来语言切换成为响应式状态时，组件调用侧零改动。
 */
export function useT(): typeof t {
  return t;
}

/** 日期时间格式化（按当前 locale）。 */
export function formatDateTime(value: Date | number): string {
  return new Intl.DateTimeFormat(currentLocale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(value);
}

/** 仅时间（时间流卡片时间戳一类场景）。 */
export function formatTime(value: Date | number): string {
  return new Intl.DateTimeFormat(currentLocale, { timeStyle: 'medium' }).format(value);
}

/** 数字格式化（千分位等按 locale 规则）。 */
export function formatNumber(value: number): string {
  return new Intl.NumberFormat(currentLocale).format(value);
}
