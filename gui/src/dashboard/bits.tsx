/**
 * 驾驶舱系共用的小型展示组件：语义徽章 / 收件箱条目行 / 厂商池行 / 事件行。
 * 只画不算：全部判定逻辑在 dashboard-logic.ts（node:test 直测）。
 */
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, formatDateTime, formatNumber, type MessageKey } from '../i18n/index.js';
import type { TaskStatusTone } from '../store/task-status.js';
import {
  eventSummaryText,
  severityMessageKey,
  severityTone,
  type InboxItemLite,
} from './dashboard-logic.js';
import styles from './dashboard.module.css';

/** 语义色调 → 本目录 css module 的徽章类（tone 语义在 logic 层，绑定在视图层）。 */
const TONE_BADGE_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.badgeAccent ?? '',
  warn: styles.badgeWarn ?? '',
  ok: styles.badgeOk ?? '',
  danger: styles.badgeDanger ?? '',
};

export function toneBadgeClass(tone: TaskStatusTone): string {
  const extra = TONE_BADGE_CLASS[tone];
  return extra === '' ? (styles.badge ?? '') : `${styles.badge} ${extra}`;
}

/** 语义徽章：label 已由调用方经 t() 或原样文本备好。 */
export function ToneBadge(props: { tone: TaskStatusTone; label: string }) {
  return <span className={toneBadgeClass(props.tone)}>{props.label}</span>;
}

/** 加载/错误/空态三连（快照有旧值时错误并排展示，由调用方决定）。 */
export function SectionStatus(props: {
  loading: boolean;
  errorMessage: string | null;
  empty: boolean;
  emptyKey: MessageKey;
}) {
  const t = useT();
  return (
    <>
      {props.errorMessage !== null ? (
        <p className={styles.error}>{t('dashboard.loadError', { message: props.errorMessage })}</p>
      ) : null}
      {props.loading && props.errorMessage === null ? (
        <p className={styles.loading}>{t('dashboard.loading')}</p>
      ) : null}
      {!props.loading && props.errorMessage === null && props.empty ? (
        <p className={styles.empty}>{t(props.emptyKey)}</p>
      ) : null}
    </>
  );
}

/** severity → 展示文本：认得出走文案键，认不出原样直显线上值。 */
function severityLabel(translate: (key: MessageKey) => string, severity: string): string {
  const key = severityMessageKey(severity);
  return key !== null ? translate(key) : severity;
}

/**
 * 收件箱条目行：severity 徽章 + 标题 + 详情 + hint（内核文本按原样展示）。
 * 点击：有 taskId 进任务房间，否则进收件箱（C 分屏，18 号票）。
 */
export function InboxItemRows(props: {
  items: readonly InboxItemLite[];
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  return (
    <div className={styles.list}>
      {props.items.map((item) => (
        <button
          key={item.id}
          type="button"
          className={styles.rowButton}
          onClick={() =>
            props.onSelect(item.taskId !== null ? { kind: 'task', id: item.taskId } : { kind: 'inbox' })
          }
        >
          {/* severity 认不出就原样直显（不猜成「提示」）——同 asTaskStatus 一族的纪律 */}
          <ToneBadge tone={severityTone(item.severity)} label={severityLabel(t, item.severity)} />
          <span className={styles.rowMain}>{item.title}</span>
          <span className={styles.rowTime}>{formatDateTime(new Date(item.ts))}</span>
          {item.detail !== '' ? <span className={styles.rowDetail}>{item.detail}</span> : null}
          {item.hint !== null ? <span className={styles.rowHint}>{item.hint}</span> : null}
        </button>
      ))}
    </div>
  );
}

export interface QuotaPool {
  vendor: string;
  maxConcurrent: number;
  inFlight: number;
  pending: number;
  frozen: boolean;
  resetAtEpochSec: number | null;
}

/** 厂商池清单（预算显示；frozen 醒目）。 */
export function QuotaPoolRows(props: { pools: readonly QuotaPool[] }) {
  const t = useT();
  return (
    <div className={styles.list}>
      {props.pools.map((pool) => (
        <div key={pool.vendor} className={styles.row}>
          <span className={styles.rowMain}>{pool.vendor}</span>
          <ToneBadge
            tone={pool.frozen ? 'danger' : 'ok'}
            label={pool.frozen ? t('dashboard.quota.frozen') : t('dashboard.quota.normal')}
          />
          <span className={styles.rowMeta}>
            {t('dashboard.quota.inFlight', {
              inFlight: formatNumber(pool.inFlight),
              max: formatNumber(pool.maxConcurrent),
            })}
          </span>
          <span className={styles.rowMeta}>
            {t('dashboard.quota.pending', { pending: formatNumber(pool.pending) })}
          </span>
          {pool.frozen ? (
            <span className={styles.rowDanger}>
              {pool.resetAtEpochSec !== null
                ? t('dashboard.quota.resetAt', { time: formatDateTime(pool.resetAtEpochSec * 1000) })
                : t('dashboard.quota.resetUnknown')}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** 事件行清单：时间 + 类型 + payload 摘要（内核文本原样直显，认不出只显 type）。 */
export function EventRows(props: { events: readonly KernelEvent[] }) {
  return (
    <div className={styles.list}>
      {props.events.map((event) => {
        const summary = eventSummaryText(event);
        return (
          <div key={event.seq} className={styles.row}>
            <span className={styles.mono}>{event.type}</span>
            <span className={styles.rowMeta}>{event.actor}</span>
            <span className={styles.rowTime}>{formatDateTime(new Date(event.ts))}</span>
            {summary !== null ? <span className={styles.rowDetail}>{summary}</span> : null}
          </div>
        );
      })}
    </div>
  );
}
