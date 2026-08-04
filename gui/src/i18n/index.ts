/**
 * 极简类型化 i18n（刻意不引 i18next / react-intl，见 guide-26-16.md §多语言规则 2）。
 *
 * - 键类型由 zh-CN.ts 派生：t('不存在的键') 编译期报错；
 * - 插值只认 {name} 占位符；缺参时原样保留占位符（可见即可诊断，不静默吞）；
 * - 日期/数字格式化一律走 Intl API，不手拼；
 * - v1 只有 zh-CN，<html lang="zh-CN"> 静态写在 index.html；将来加语言 =
 *   加目录文件 + 在 CATALOGS 登记 + 提供切换（届时 <html lang> 跟随切换）。
 */
// 显式 .js 扩展名：本文件同时活在两张 tsconfig 图里——gui 的 bundler 解析不挑，
// 根 tsconfig 的 NodeNext（经 store→i18n 的 import 链被 test/ 拉进检查图）必须要
import { zhCN } from './zh-CN.js';
import { zhShell } from './zh-CN-shell.js';
import { zhRoom } from './zh-CN-room.js';
import { zhInspector } from './zh-CN-inspector.js';
import { zhDashboard } from './zh-CN-dashboard.js';
import { zhInbox } from './zh-CN-inbox.js';
import { zhSpaces } from './zh-CN-spaces.js';
import { zhCreate } from './zh-CN-create.js';
import { zhDiff } from './zh-CN-diff.js';
import { zhTeams } from './zh-CN-teams.js';
import { zhSearch } from './zh-CN-search.js';

// 目录分片（base / shell / room / inspector / dashboard / inbox / spaces）只为
// 并行开发的文件所有权，键空间是一个整体。键重名会在这里被静默后者覆盖——所以
// 各片各带前缀（shell. / room. / inspector. / dashboard. / inbox. / spaces.），
// gui-conventions 若将来要执法前缀，落点也在这几个文件。
const zhAll = {
  ...zhCN,
  ...zhShell,
  ...zhRoom,
  ...zhInspector,
  ...zhDashboard,
  ...zhInbox,
  ...zhSpaces,
  ...zhCreate,
  ...zhDiff,
  ...zhTeams,
  ...zhSearch,
} as const;

export type MessageKey = keyof typeof zhAll;
export type MessageParams = Record<string, string | number>;

const CATALOGS = { 'zh-CN': zhAll } as const;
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
