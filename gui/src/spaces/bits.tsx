/**
 * 协作空间面的展示件：语义徽章 / 加载·错误·空态三连 / 筛选条 / 截断提示。
 *
 * 只画不算——判定全在 spaces-logic.ts（node:test 直测）。这里刻意不 import
 * dashboard/bits.tsx：那几个组件绑的是 dashboard.module.css 的类名，跨面复用
 * 会把两个面的样式所有权绞在一起；而这里没有任何**规则**被复制（tone 语义来自
 * store/task-status.ts，判定来自 spaces-logic.ts），复制的只是十来行 JSX。
 */
import type { ReactNode } from 'react';
import { useT, type MessageKey } from '../i18n/index.js';
import type { TaskStatusTone } from '../store/task-status.js';
import styles from './spaces.module.css';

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
 * （dashboard/bits.tsx 的 SectionStatus 同款语义）。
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

/**
 * 「你看到的不是全部」提示。刻意用 warn 底色而不是脚注灰：
 * 17 号票在这上面栽过——把窗口内条数当总数、静默截断。
 */
export function TruncationNotice(props: { children: ReactNode }) {
  return <p className={styles.truncated}>{props.children}</p>;
}

/** 单选筛选条：`null` 档表示"全部"。 */
export function FilterChips<T extends string>(props: {
  label: string;
  options: readonly T[];
  optionLabel: (option: T) => string;
  value: T | null;
  onChange: (value: T | null) => void;
}) {
  const t = useT();
  return (
    <>
      <span className={styles.filterLabel}>{props.label}</span>
      <button
        type="button"
        className={
          props.value === null ? `${styles.filterChip} ${styles.filterChipActive}` : styles.filterChip
        }
        aria-pressed={props.value === null}
        onClick={() => props.onChange(null)}
      >
        {t('spaces.filter.all')}
      </button>
      {props.options.map((option) => (
        <button
          key={option}
          type="button"
          className={
            props.value === option
              ? `${styles.filterChip} ${styles.filterChipActive}`
              : styles.filterChip
          }
          aria-pressed={props.value === option}
          onClick={() => props.onChange(option)}
        >
          {props.optionLabel(option)}
        </button>
      ))}
    </>
  );
}
