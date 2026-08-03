/**
 * C 形态：Inbox 分屏（18 号票，SPEC §4、§12.2）——事件列表 + 详情 + 动作条，
 * 逐条批处理。
 *
 * 本文件是主脑放的**挂载契约**：MainView 只 import 这里的导出，props 形状
 * 由主脑钉死。18 号票实现 agent 拥有 gui/src/inbox/ 整个目录，可以把实现
 * 拆成任意子文件，但对外导出必须保持本文件的组件名与 props 不变；
 * 改契约先报主脑（同 api/contract.ts 的规矩）。
 *
 * 当前是编译存根，复用 shell 的占位文案键；实现落地时替换。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import { useT } from '../i18n/index.js';
import type { SelectedObject } from '../shell/routing.js';
import styles from '../shell/shell.module.css';

export interface InboxMountProps {
  api: ApiClient;
  hub: TimelineHub;
  /** 详情区「跳到对象」一类导航用（点任务/会话锚点进 A 时间流）。 */
  onSelect: (selected: SelectedObject) => void;
}

/** Inbox 选中 → C 分屏。 */
export function InboxView(_props: InboxMountProps) {
  const t = useT();
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{t('shell.tree.inbox')}</h2>
      <p className={styles.placeholderBody}>{t('shell.main.inboxPlaceholder')}</p>
    </div>
  );
}
