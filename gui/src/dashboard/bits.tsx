/**
 * 驾驶舱系共用的小型展示组件：语义徽章 / 收件箱条目行 / 厂商池行 / 事件行。
 * 只画不算：全部判定逻辑在 dashboard-logic.ts（node:test 直测）。
 */
import { useState } from 'react';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { ApiClient } from '../api/contract.js';
import { errorText } from '../api/error-text.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, formatDateTime, formatNumber, type MessageKey } from '../i18n/index.js';
import {
  asTaskStatus,
  taskStatusMessageKey,
  taskStatusTone,
  type TaskStatusTone,
} from '../store/task-status.js';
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

/** 任务状态徽章：认得出走文案键，认不出原样直显线上值（映射唯一真相在 store/task-status）。 */
export function TaskStatusBadge(props: { status: string }) {
  const t = useT();
  const status = asTaskStatus(props.status);
  return (
    <ToneBadge
      tone={status !== null ? taskStatusTone(status) : 'neutral'}
      label={status !== null ? t(taskStatusMessageKey(status)) : props.status}
    />
  );
}

/** 语义色调 → 状态点的类（拓扑节点用；tone 语义仍在 logic 层）。 */
const TONE_DOT_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.toneDotAccent ?? '',
  warn: styles.toneDotWarn ?? '',
  ok: styles.toneDotOk ?? '',
  danger: styles.toneDotDanger ?? '',
};

/**
 * 状态点：拓扑节点上不摆整枚徽章（节点要小），但状态不能只靠颜色说话——
 * 颜色之外还有 aria-label / title 承载同一句话（色觉障碍与鼠标悬停各一条路）。
 */
export function ToneDot(props: { tone: TaskStatusTone; label: string }) {
  const extra = TONE_DOT_CLASS[props.tone];
  return (
    <span
      className={extra === '' ? (styles.toneDot ?? '') : `${styles.toneDot} ${extra}`}
      role="img"
      aria-label={props.label}
      title={props.label}
    />
  );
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

/**
 * 厂商池清单（预算显示；frozen 醒目）。
 *
 * frozen 池带「解冻」出口（28 号票二档：显示了冻结却没有出口是自相矛盾）——
 * 这是本文件里唯一会发写请求的组件，api 由两个驾驶舱调用点递入。
 */
export function QuotaPoolRows(props: { pools: readonly QuotaPool[]; api: ApiClient }) {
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
          {pool.frozen ? <PoolUnfreezeButton vendor={pool.vendor} api={props.api} /> : null}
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

/**
 * frozen 池的解冻按钮：`POST /api/quota/pools/:vendor/unfreeze`（无 body）。
 *
 * 成功不做本地预写——quota 事件刷新版本机制（两个驾驶舱都已接 isQuotaRefreshEvent）
 * 会自动重拉快照，frozen 变假后本按钮随行消失；失败原样展示内核错误体就地渲染。
 * 内核侧解冻会顺带 resolve 相关收件箱通知（quota/pool.ts 的 unfreeze），GUI 不管。
 */
function PoolUnfreezeButton(props: { vendor: string; api: ApiClient }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await props.api.post<Record<string, unknown>>(
        `/api/quota/pools/${encodeURIComponent(props.vendor)}/unfreeze`,
      );
    } catch (requestError: unknown) {
      setError(errorText(requestError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={styles.inlineButton}
        disabled={busy}
        onClick={() => void run()}
      >
        {busy ? t('dashboard.quota.unfreezing') : t('dashboard.quota.unfreeze')}
      </button>
      {error !== null ? (
        <span className={styles.rowDanger}>
          {t('dashboard.quota.unfreezeError', { message: error })}
        </span>
      ) : null}
    </>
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
