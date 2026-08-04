/**
 * 团队面的展示件：语义徽章 / 加载·错误·空态三连。
 *
 * 只画不算——判定全在 team-actions.ts（node:test 直测）。这里刻意不 import
 * spaces/bits.tsx 或 dashboard/bits.tsx：那几个组件绑的是各自 module.css 的类名，
 * 跨面复用会把两个面的样式所有权绞在一起；而这里没有任何**规则**被复制，
 * 复制的只是十来行 JSX（与 spaces/bits.tsx 头注释同一条理由）。
 */
import { useT, type MessageKey } from '../i18n/index.js';
import type { TaskStatusTone } from '../store/task-status.js';
import styles from './teams.module.css';

const TONE_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.badgeAccent ?? '',
  warn: styles.badgeWarn ?? '',
  ok: styles.badgeOk ?? '',
  danger: styles.badgeDanger ?? '',
};

export function ToneBadge(props: { tone: TaskStatusTone; label: string }) {
  const extra = TONE_CLASS[props.tone];
  return (
    <span className={extra === '' ? styles.badge : `${styles.badge} ${extra}`}>{props.label}</span>
  );
}

/**
 * 加载 / 错误 / 空态三连。
 *
 * 错误与旧快照**并排**展示：刷新失败不该把用户正看着的内容抹成错误页
 * （dashboard/bits.tsx、spaces/bits.tsx 同款语义）。
 */
export function SectionStatus(props: {
  loading: boolean;
  errorMessage: string | null;
  loadingKey: MessageKey;
  errorKey: MessageKey;
  empty: boolean;
  emptyKey: MessageKey;
}) {
  const t = useT();
  return (
    <>
      {props.errorMessage !== null ? (
        <p className={styles.error}>{t(props.errorKey, { message: props.errorMessage })}</p>
      ) : null}
      {props.loading && props.errorMessage === null ? (
        <p className={styles.loading}>{t(props.loadingKey)}</p>
      ) : null}
      {!props.loading && props.errorMessage === null && props.empty ? (
        <p className={styles.empty}>{t(props.emptyKey)}</p>
      ) : null}
    </>
  );
}
