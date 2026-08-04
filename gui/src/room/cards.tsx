/**
 * 时间线卡片：票面六类事件（派单/计划/工具调用/审批/提交/验收）嵌同一时间线，
 * 三形态家族（监督 / worktree / 介入）+ 审批四档 + 消息卡有专属形态，
 * 其余按域 generic 兜底。分类只消费 classifyEvent / cardVariant，不另立规则。
 *
 * 内核产生的中文 payload 文本（title/detail/note/reason…）一律按原样展示。
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useT, formatTime } from '../i18n/index.js';
import type { MessageKey } from '../i18n/index.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import { agentIdOfActor, isHumanActor } from '../../../src/kernel/events/types.js';
import type { SelectedObject } from '../shell/routing.js';
import {
  TASK_TRIGGERS,
  transitionLabel,
  type TaskTrigger,
} from '../../../src/kernel/tasks/state-machine.js';
import { classifyEvent } from '../store/event-shapes.js';
import type {
  ApprovalShape,
  InterventionShape,
  SupervisionShape,
  WorktreeShape,
} from '../store/event-shapes.js';
import type { ApiClient } from '../api/contract.js';
import { errorText } from '../api/error-text.js';
import {
  TOOL_PREVIEW_LIMIT,
  cardVariant,
  channelModeOf,
  inboxDecisionRequest,
  isItemResolved,
  materializedTaskIdOf,
  reassignOutcome,
  taskAnchorOf,
  toolGroupSummary,
  truncateText,
  type ChannelMode,
  type ToolCallRow,
} from './room-logic.js';
import styles from './room.module.css';

type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' | 'human';

const TONE_CLASS: Record<Tone, string> = {
  neutral: '',
  ok: styles.toneOk ?? '',
  warn: styles.toneWarn ?? '',
  danger: styles.toneDanger ?? '',
  accent: styles.toneAccent ?? '',
  human: styles.toneHuman ?? '',
};

const BADGE_CLASS: Record<Tone, string> = {
  neutral: styles.badge ?? '',
  ok: `${styles.badge} ${styles.badgeOk}`,
  warn: `${styles.badge} ${styles.badgeWarn}`,
  danger: `${styles.badge} ${styles.badgeDanger}`,
  accent: `${styles.badge} ${styles.badgeAccent}`,
  human: styles.badge ?? '',
};

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// ---------------------------------------------------------------------------
// 家族 → 文案键 / 色调 映射（键写错编译期就炸）
// ---------------------------------------------------------------------------

const SUPERVISION_TITLE: Record<SupervisionShape['variant'], MessageKey> = {
  monitor_nudged: 'room.supervision.monitor_nudged',
  process_exited: 'room.supervision.process_exited',
  process_resumed: 'room.supervision.process_resumed',
  process_failed: 'room.supervision.process_failed',
  task_blocked: 'room.supervision.task_blocked',
  agent_failed: 'room.supervision.agent_failed',
  reconciled: 'room.supervision.reconciled',
};

const SUPERVISION_TONE: Record<SupervisionShape['variant'], Tone> = {
  monitor_nudged: 'warn',
  process_exited: 'warn',
  process_resumed: 'accent',
  process_failed: 'danger',
  task_blocked: 'danger',
  agent_failed: 'danger',
  reconciled: 'neutral',
};

const WORKTREE_TITLE: Record<WorktreeShape['variant'], MessageKey> = {
  created: 'room.worktree.created',
  removed: 'room.worktree.removed',
  kept: 'room.worktree.kept',
  kept_downgraded: 'room.worktree.kept_downgraded',
  downgraded: 'room.worktree.downgraded',
  cleanup_failed: 'room.worktree.cleanup_failed',
  handoff_unhealthy: 'room.worktree.handoff_unhealthy',
};

const WORKTREE_TONE: Record<WorktreeShape['variant'], Tone> = {
  created: 'accent',
  removed: 'neutral',
  kept: 'neutral',
  kept_downgraded: 'warn',
  downgraded: 'warn',
  cleanup_failed: 'danger',
  handoff_unhealthy: 'warn',
};

const INTERVENTION_TITLE: Record<InterventionShape['variant'], MessageKey> = {
  human_message: 'room.intervention.human_message',
  human_interrupt: 'room.intervention.human_interrupt',
  message_undelivered: 'room.intervention.message_undelivered',
  turn_interrupted: 'room.intervention.turn_interrupted',
  paused: 'room.intervention.paused',
  status_changed: 'room.intervention.status_changed',
  reassigned: 'room.intervention.reassigned',
  reassign_completed: 'room.intervention.reassign_completed',
  reassign_rolled_back: 'room.intervention.reassign_rolled_back',
  cancelled: 'room.intervention.cancelled',
  emergency_stop: 'room.intervention.emergency_stop',
};

const INTERVENTION_TONE: Record<InterventionShape['variant'], Tone> = {
  human_message: 'human',
  human_interrupt: 'human',
  message_undelivered: 'danger',
  turn_interrupted: 'warn',
  paused: 'warn',
  status_changed: 'accent',
  reassigned: 'accent',
  reassign_completed: 'neutral',
  reassign_rolled_back: 'warn',
  cancelled: 'neutral',
  emergency_stop: 'danger',
};

/** 审批四档：文案与色调两两可辨；只有 approved 是放行。 */
const APPROVAL_TITLE: Record<ApprovalShape['outcome'], MessageKey> = {
  approved: 'room.approval.approved',
  rejected: 'room.approval.rejected',
  timeout: 'room.approval.timeout',
  kernel_shutdown: 'room.approval.kernel_shutdown',
};

const APPROVAL_TONE: Record<ApprovalShape['outcome'], Tone> = {
  approved: 'ok',
  rejected: 'danger',
  timeout: 'warn',
  kernel_shutdown: 'neutral',
};

const AGENT_KIND_BADGE: Record<'inform' | 'request' | 'escalate', MessageKey> = {
  inform: 'room.message.kind.inform',
  request: 'room.message.kind.request',
  escalate: 'room.message.kind.escalate',
};

const CHANNEL_MODE_BADGE: Record<ChannelMode, MessageKey> = {
  publish: 'room.channel.mode.publish',
  mention: 'room.channel.mode.mention',
  coordinator: 'room.channel.mode.coordinator',
};

/** generic 兜底里几个票面类别的色调提示（派单 / 提交 / 验收链）。 */
const GENERIC_TONE: Record<string, Tone> = {
  'task.lifecycle.created': 'accent',
  'task.lifecycle.delegated': 'accent',
  'task.result.submitted': 'ok',
  'task.review.requested': 'accent',
  'task.review.accepted': 'ok',
  'agent.error': 'danger',
};

// ---------------------------------------------------------------------------
// 卡片骨架
// ---------------------------------------------------------------------------

function CardFrame(props: {
  event: KernelEvent;
  tone: Tone;
  title: ReactNode;
  /** 时间流导航（28 号票裁决 6）：物化卡按钮 / 任务锚点 chip，EventCard 统一计算 */
  nav?: ReactNode;
  children?: ReactNode;
}) {
  const t = useT();
  const { event, tone } = props;
  const agent = agentIdOfActor(event.actor);
  const actorLabel =
    agent !== null ? agent : isHumanActor(event.actor) ? t('room.actor.human') : t('room.actor.kernel');
  return (
    <article className={styles.event}>
      <span className={`${styles.eventDot} ${TONE_CLASS[tone]}`} aria-hidden="true" />
      <div className={styles.eventBody}>
        <div className={styles.eventTitle}>{props.title}</div>
        <div className={styles.eventMeta}>
          {formatTime(new Date(event.ts))} · {actorLabel} · {event.type}
        </div>
        {props.children}
        {props.nav}
      </div>
    </article>
  );
}

function PayloadPre({ payload }: { payload: Record<string, unknown> }) {
  const t = useT();
  if (Object.keys(payload).length === 0) return null;
  return (
    <pre className={styles.pre} aria-label={t('room.timeline.payloadLabel')}>
      {JSON.stringify(payload, null, 2)}
    </pre>
  );
}

// ---------------------------------------------------------------------------
// 工具调用聚合卡（28 号票三档 3C）
//
// 连续的 agent.tool.* 折成一张卡（room-logic.groupTimelineItems 断组，
// toolGroupSummary 配对）。折叠是默认态：一个真回合几十次调用，全铺开会把
// 派单/提交/验收这些业务事件挤出屏幕。
//
// 展开态是 **per-card** 的：原型用了单一全局 toolOpen，同页多张卡会一起开合——
// 那是原型的缺陷，这里每张卡各自持有自己的 open。
// ---------------------------------------------------------------------------

function ToolCallLine({ row }: { row: ToolCallRow }) {
  const t = useT();
  return (
    <li className={styles.toolRow}>
      <span className={styles.toolRowHead}>
        {/* 工具名原样直显：三家厂商语义不同（真工具名 / 条目类型 / function 名），翻译即伪造 */}
        <span className={row.name === null ? styles.toolNameUnknown : styles.toolName}>
          {row.name ?? t('room.tools.unknownName')}
        </span>
        {row.state === 'error' ? (
          <span className={BADGE_CLASS.danger}>{t('room.tools.failedTag')}</span>
        ) : null}
      </span>
      {row.inputSummary !== null ? (
        <span className={styles.toolInput}>{row.inputSummary}</span>
      ) : null}
      {row.preview !== null ? (
        <span className={styles.toolPreview}>{truncateText(row.preview, TOOL_PREVIEW_LIMIT)}</span>
      ) : null}
    </li>
  );
}

export function ToolGroupCard({
  events,
  nameIndex,
}: {
  events: readonly KernelEvent[];
  /** 全流工具名索引：跨组的 result 靠它认回自己的工具名（见 room-logic.toolNameIndex） */
  nameIndex?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const summary = toolGroupSummary(events, nameIndex);
  const first = events[0];
  if (first === undefined) return null;

  const range = t('room.tools.range', {
    from: formatTime(new Date(summary.fromTs)),
    to: formatTime(new Date(summary.toTs)),
  });

  return (
    <CardFrame
      event={first}
      tone="neutral"
      title={
        <>
          {t('room.tools.title', { count: summary.count })}
          <span className={BADGE_CLASS.neutral}>{range}</span>
          {/* 失败数为 0 时整条不渲染：kimi 的 stdout 上没有成败位（isError 恒 false），
              codex 只认 status/exit_code——「0 次失败」在那些厂商上是无信息的噪声 */}
          {summary.failedCount > 0 ? (
            <span className={BADGE_CLASS.danger}>
              {t('room.tools.failed', { count: summary.failedCount })}
            </span>
          ) : null}
        </>
      }
    >
      {summary.orphanCount > 0 ? (
        <p className={styles.detailLine}>
          {t('room.tools.orphanNote', { count: summary.orphanCount })}
        </p>
      ) : null}
      <div className={styles.cardActions}>
        <button type="button" className={styles.button} aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('room.tools.collapse') : t('room.tools.expand')}
        </button>
      </div>
      {open ? (
        <ul className={styles.toolList} aria-label={t('room.tools.listLabel')}>
          {summary.rows.map((row) => (
            <ToolCallLine key={row.seq} row={row} />
          ))}
        </ul>
      ) : null}
    </CardFrame>
  );
}

// ---------------------------------------------------------------------------
// 验收 / 审批的就地动作（双投影：都打 /api/inbox/:id/approve|reject）
// ---------------------------------------------------------------------------

function DecisionActions(props: {
  itemRef: string;
  api: ApiClient;
  resolved: boolean;
  /** review = 任务验收（reject 必填 reason；approve 首次失败后出 force 越权门） */
  flavor: 'review' | 'approval';
}) {
  const t = useT();
  const [open, setOpen] = useState<'approve' | 'reject' | null>(null);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [force, setForce] = useState(false);
  const [forceAvailable, setForceAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [stale, setStale] = useState(false);

  if (props.resolved) {
    return (
      <div className={styles.cardActions}>
        <span className={BADGE_CLASS.ok}>{t('room.review.resolvedTag')}</span>
      </div>
    );
  }
  if (done !== null) {
    return (
      <div>
        {stale ? <span className={BADGE_CLASS.warn}>{t('room.approval.staleTag')}</span> : null}
        {/* 不做乐观更新：这里只回显响应文本，卡片状态等 WS 事件（item.resolved）刷新 */}
        <p className={styles.noticeLine}>{done}</p>
      </div>
    );
  }

  const approveLabel = props.flavor === 'review' ? t('room.review.approve') : t('room.approval.approve');
  const rejectLabel = props.flavor === 'review' ? t('room.review.reject') : t('room.approval.reject');

  async function submit(action: 'approve' | 'reject') {
    setError(null);
    let plan;
    try {
      plan =
        action === 'approve'
          ? inboxDecisionRequest(props.itemRef, {
              action: 'approve',
              note,
              ...(force ? { force: true } : {}),
            })
          : inboxDecisionRequest(props.itemRef, { action: 'reject', reason });
    } catch (validationError) {
      setError(errorText(validationError));
      return;
    }
    setBusy(true);
    try {
      const response = await props.api.post<Record<string, unknown>>(plan.path, plan.body);
      if (response['kind'] === 'approval') {
        // 逐操作审批：响应 message 是内核中文结论（含 stale 解释），按原样展示
        setStale(response['stale'] === true);
        setDone(str(response['message']) ?? t('room.review.accepted'));
      } else {
        // 任务验收：状态机已推进，等 task.status.changed / item.resolved 事件
        setDone(t('room.review.accepted'));
      }
    } catch (requestError) {
      setError(errorText(requestError));
      // force 是人类越权门：只在常规通过失败之后才把开关亮出来
      if (action === 'approve' && props.flavor === 'review') setForceAvailable(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      {open === null ? (
        <div className={styles.cardActions}>
          <button type="button" className={`${styles.button} ${styles.buttonPrimary}`} onClick={() => setOpen('approve')}>
            {approveLabel}
          </button>
          <button type="button" className={`${styles.button} ${styles.buttonDanger}`} onClick={() => setOpen('reject')}>
            {rejectLabel}
          </button>
        </div>
      ) : open === 'approve' ? (
        <div className={styles.inlineForm}>
          <input
            className={styles.textInput}
            value={note}
            onChange={(input) => setNote(input.target.value)}
            placeholder={t('room.review.notePlaceholder')}
            aria-label={t('room.review.notePlaceholder')}
          />
          {forceAvailable ? (
            <label className={styles.checkboxRow} title={t('room.review.forceHint')}>
              <input type="checkbox" checked={force} onChange={(input) => setForce(input.target.checked)} />
              {t('room.review.force')}
            </label>
          ) : null}
          <div className={styles.cardActions}>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonPrimary}`}
              disabled={busy}
              onClick={() => void submit('approve')}
            >
              {approveLabel}
            </button>
            <button type="button" className={styles.button} disabled={busy} onClick={() => setOpen(null)}>
              {t('room.review.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <div className={styles.inlineForm}>
          <input
            className={styles.textInput}
            value={reason}
            onChange={(input) => setReason(input.target.value)}
            placeholder={t('room.review.reasonPlaceholder')}
            aria-label={t('room.review.reasonPlaceholder')}
          />
          <div className={styles.cardActions}>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonDanger}`}
              disabled={busy}
              onClick={() => void submit('reject')}
            >
              {rejectLabel}
            </button>
            <button type="button" className={styles.button} disabled={busy} onClick={() => setOpen(null)}>
              {t('room.review.cancel')}
            </button>
          </div>
        </div>
      )}
      {error !== null ? <p className={styles.errorLine}>{error}</p> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 单条事件卡
// ---------------------------------------------------------------------------

export function EventCard(props: {
  event: KernelEvent;
  /** 同订阅的完整事件列表：改派收口 / 待办 resolved 的跨事件读法要用 */
  events: readonly KernelEvent[];
  api: ApiClient;
  /**
   * 对象导航（28 号票裁决 6）：不传即纯展示——物化卡按钮与任务锚点 chip
   * 都不渲染，卡片保持可脱离外壳单测。
   */
  onNavigate?: (selected: SelectedObject) => void;
  /** 只有团队频道房间为 true（room-logic.showsTaskAnchors）；任务房间跳自己没有意义 */
  showTaskAnchors?: boolean;
}) {
  const t = useT();
  const { event, events, api, onNavigate } = props;
  const shape = classifyEvent(event);
  const payload = event.payload;

  // ---- 时间流导航（物化卡优先于锚点 chip：同一张卡不给两个同目的入口）----
  const materializedTaskId = materializedTaskIdOf(event);
  const anchorTaskId =
    props.showTaskAnchors === true && materializedTaskId === null ? taskAnchorOf(event) : null;
  const nav =
    onNavigate === undefined ? null : materializedTaskId !== null ? (
      <div className={styles.cardActions}>
        <button
          type="button"
          className={`${styles.button} ${styles.buttonPrimary}`}
          onClick={() => onNavigate({ kind: 'task', id: materializedTaskId })}
        >
          {t('room.materialized.open')}
        </button>
      </div>
    ) : anchorTaskId !== null ? (
      <div className={styles.cardActions}>
        <button
          type="button"
          className={styles.navChip}
          onClick={() => onNavigate({ kind: 'task', id: anchorTaskId })}
        >
          {t('room.anchor.openTask', { id: anchorTaskId })}
        </button>
      </div>
    ) : null;

  // ---- 监督事件族 --------------------------------------------------------
  if (shape.kind === 'supervision') {
    const deliveredBadge =
      shape.variant === 'monitor_nudged' ? (
        <span className={shape.delivered === true ? BADGE_CLASS.ok : BADGE_CLASS.danger}>
          {shape.delivered === true
            ? t('room.supervision.nudgeDelivered')
            : t('room.supervision.nudgeUndelivered')}
        </span>
      ) : null;
    return (
      <CardFrame event={event} nav={nav} tone={SUPERVISION_TONE[shape.variant]} title={<>{t(SUPERVISION_TITLE[shape.variant])}{deliveredBadge}</>}>
        {str(payload['title']) !== undefined ? <p className={styles.detailLine}>{str(payload['title'])}</p> : null}
        {str(payload['detail']) !== undefined ? <p className={styles.detailLine}>{str(payload['detail'])}</p> : null}
        {str(payload['title']) === undefined && str(payload['detail']) === undefined ? (
          <PayloadPre payload={payload} />
        ) : null}
      </CardFrame>
    );
  }

  // ---- worktree 清理结果族（真删 / keep / 脏降级 keep / 清理失败，三义分明） --
  if (shape.kind === 'worktree') {
    return (
      <CardFrame
        event={event} nav={nav}
        tone={WORKTREE_TONE[shape.variant]}
        title={
          <>
            {t(WORKTREE_TITLE[shape.variant])}
            {shape.retryable ? <span className={BADGE_CLASS.warn}>{t('room.worktree.retryable')}</span> : null}
          </>
        }
      >
        {shape.policy !== undefined ? (
          <p className={styles.detailLine}>{t('room.worktree.policy', { policy: shape.policy })}</p>
        ) : null}
        {shape.downgradeReason !== undefined ? (
          <p className={styles.detailLine}>{t('room.worktree.reason', { reason: shape.downgradeReason })}</p>
        ) : null}
        {str(payload['error']) !== undefined ? <p className={styles.errorLine}>{str(payload['error'])}</p> : null}
        <PayloadPre payload={payload} />
      </CardFrame>
    );
  }

  // ---- 人工介入生效族 ----------------------------------------------------
  if (shape.kind === 'intervention') {
    const tone = INTERVENTION_TONE[shape.variant];

    if (shape.variant === 'human_message' || shape.variant === 'human_interrupt') {
      return (
        <CardFrame
          event={event} nav={nav}
          tone={tone}
          title={
            <>
              {t(INTERVENTION_TITLE[shape.variant])}
              {shape.variant === 'human_interrupt' ? (
                <span className={BADGE_CLASS.danger}>{t('room.intervention.interruptTag')}</span>
              ) : null}
            </>
          }
        >
          <div className={styles.bubble}>{str(payload['text']) ?? ''}</div>
        </CardFrame>
      );
    }

    if (shape.variant === 'status_changed') {
      const trigger = shape.trigger ?? '';
      const label = (TASK_TRIGGERS as readonly string[]).includes(trigger)
        ? transitionLabel(trigger as TaskTrigger)
        : trigger;
      const from = str(payload['from']);
      const to = str(payload['to']);
      return (
        <CardFrame event={event} nav={nav} tone={tone} title={t('room.intervention.status_changed', { label })}>
          {from !== undefined && to !== undefined ? (
            <p className={styles.detailLine}>{t('room.intervention.transition', { from, to })}</p>
          ) : null}
          {str(payload['note']) !== undefined ? <p className={styles.detailLine}>{str(payload['note'])}</p> : null}
        </CardFrame>
      );
    }

    if (shape.variant === 'reassigned') {
      const outcome = reassignOutcome(events, event);
      const outcomeBadge =
        outcome === 'pending' ? (
          <span className={BADGE_CLASS.warn}>{t('room.intervention.reassignPending')}</span>
        ) : outcome === 'rolled_back' ? (
          <span className={BADGE_CLASS.danger}>{t('room.intervention.reassignRolledBack')}</span>
        ) : (
          <span className={BADGE_CLASS.ok}>{t('room.intervention.reassignCompleted')}</span>
        );
      return (
        <CardFrame event={event} nav={nav} tone={tone} title={<>{t('room.intervention.reassigned')}{outcomeBadge}</>}>
          <PayloadPre payload={payload} />
        </CardFrame>
      );
    }

    if (shape.variant === 'emergency_stop') {
      const pausedCount = Array.isArray(payload['pausedTaskIds']) ? payload['pausedTaskIds'].length : 0;
      const stoppedCount = Array.isArray(payload['stoppedAgentIds']) ? payload['stoppedAgentIds'].length : 0;
      const failures = Array.isArray(payload['failures']) ? payload['failures'] : [];
      return (
        <CardFrame event={event} nav={nav} tone={tone} title={t('room.intervention.emergency_stop')}>
          <p className={styles.detailLine}>
            {t('room.intervention.emergencySummary', {
              paused: pausedCount,
              stopped: stoppedCount,
              failures: failures.length,
            })}
          </p>
          {failures.length > 0 ? <pre className={styles.pre}>{JSON.stringify(failures, null, 2)}</pre> : null}
        </CardFrame>
      );
    }

    const notified = payload['notified'];
    return (
      <CardFrame event={event} nav={nav} tone={tone} title={t(INTERVENTION_TITLE[shape.variant])}>
        {typeof notified === 'boolean' ? (
          <p className={styles.detailLine}>
            {notified ? t('room.intervention.notified') : t('room.intervention.notNotified')}
          </p>
        ) : null}
        {str(payload['detail']) !== undefined ? <p className={styles.detailLine}>{str(payload['detail'])}</p> : null}
        {str(payload['reason']) !== undefined ? (
          <p className={styles.detailLine}>{t('room.message.reason', { reason: str(payload['reason']) ?? '' })}</p>
        ) : null}
        <PayloadPre payload={payload} />
      </CardFrame>
    );
  }

  // ---- 审批四档结局（超时是自动拒绝不是放行；时长在 payload 文案里，不写死） --
  if (shape.kind === 'approval') {
    const agent = str(payload['agentName']);
    const tool = str(payload['toolName']);
    return (
      <CardFrame
        event={event} nav={nav}
        tone={APPROVAL_TONE[shape.outcome]}
        title={
          <>
            <span className={BADGE_CLASS[APPROVAL_TONE[shape.outcome]]}>{t(APPROVAL_TITLE[shape.outcome])}</span>
            {agent !== undefined && tool !== undefined
              ? t('room.approval.tool', { agent, tool })
              : null}
          </>
        }
      >
        {str(payload['note']) !== undefined ? <p className={styles.detailLine}>{str(payload['note'])}</p> : null}
      </CardFrame>
    );
  }

  // ---- generic 之上的房间层细分 ------------------------------------------
  const variant = cardVariant(event);

  if (variant === 'review_required') {
    return (
      <CardFrame event={event} nav={nav} tone="warn" title={str(payload['title']) ?? t('room.review.title')}>
        {str(payload['detail']) !== undefined ? <p className={styles.detailLine}>{str(payload['detail'])}</p> : null}
        <DecisionActions itemRef={event.id} api={api} resolved={isItemResolved(events, event.id)} flavor="review" />
      </CardFrame>
    );
  }

  if (variant === 'approval_requested') {
    return (
      <CardFrame event={event} nav={nav} tone="warn" title={str(payload['title']) ?? t('room.approval.requestTitle')}>
        {str(payload['detail']) !== undefined ? <pre className={styles.pre}>{str(payload['detail'])}</pre> : null}
        <DecisionActions itemRef={event.id} api={api} resolved={isItemResolved(events, event.id)} flavor="approval" />
      </CardFrame>
    );
  }

  if (variant.startsWith('agent_message.')) {
    const kind = variant.slice('agent_message.'.length) as 'inform' | 'request' | 'escalate';
    const to = str(payload['to']);
    const requestType = str(payload['requestType']);
    const reason = str(payload['reason']);
    return (
      <CardFrame
        event={event} nav={nav}
        tone={kind === 'escalate' ? 'danger' : 'neutral'}
        title={
          <>
            <span className={kind === 'escalate' ? BADGE_CLASS.danger : BADGE_CLASS.accent}>
              {t(AGENT_KIND_BADGE[kind])}
            </span>
            {kind === 'escalate' ? t('room.message.escalateNotice') : null}
          </>
        }
      >
        <div className={`${styles.bubble} ${kind === 'escalate' ? styles.bubbleDanger : ''}`}>
          {str(payload['text']) ?? ''}
        </div>
        {to !== undefined ? <p className={styles.detailLine}>{t('room.message.to', { name: to })}</p> : null}
        {requestType !== undefined ? (
          <p className={styles.detailLine}>{t('room.message.requestType', { type: requestType })}</p>
        ) : null}
        {reason !== undefined ? <p className={styles.detailLine}>{t('room.message.reason', { reason })}</p> : null}
      </CardFrame>
    );
  }

  if (variant.startsWith('channel.')) {
    const mode = channelModeOf(payload);
    const recipient = str(payload['recipient']);
    const resolution = str(payload['resolution']);
    const resolutionLine =
      resolution === 'team_has_no_leader_fallback_manager'
        ? t('room.channel.resolution.fallbackManager')
        : resolution === 'team_leader'
          ? t('room.channel.resolution.team_leader')
          : resolution;
    return (
      <CardFrame
        event={event} nav={nav}
        tone={isHumanActor(event.actor) ? 'human' : 'neutral'}
        title={<span className={BADGE_CLASS.accent}>{t(CHANNEL_MODE_BADGE[mode])}</span>}
      >
        <div className={styles.bubble}>{str(payload['text']) ?? ''}</div>
        {mode === 'publish' ? <p className={styles.detailLine}>{t('room.channel.publishNote')}</p> : null}
        {recipient !== undefined ? (
          <p className={styles.detailLine}>{t('room.channel.recipient', { name: recipient })}</p>
        ) : null}
        {resolutionLine !== undefined ? <p className={styles.detailLine}>{resolutionLine}</p> : null}
      </CardFrame>
    );
  }

  if (variant === 'conversation_message') {
    return (
      <CardFrame event={event} nav={nav} tone={isHumanActor(event.actor) ? 'human' : 'neutral'} title={null}>
        <div className={styles.bubble}>{str(payload['text']) ?? ''}</div>
      </CardFrame>
    );
  }

  if (variant === 'agent_text') {
    return (
      <CardFrame event={event} nav={nav} tone="neutral" title={null}>
        <div className={styles.bubble}>{str(payload['text']) ?? ''}</div>
      </CardFrame>
    );
  }

  if (variant === 'agent_thinking') {
    return (
      <CardFrame
        event={event} nav={nav}
        tone="neutral"
        title={<span className={BADGE_CLASS.neutral}>{t('room.message.thinkingTag')}</span>}
      >
        <div className={`${styles.bubble} ${styles.bubbleMuted}`}>{str(payload['text']) ?? ''}</div>
      </CardFrame>
    );
  }

  // ---- generic：按域兜底。notification 族有 title/detail 就按通知形态展示 ----
  //
  // `payload.message` 必须在兜底链里，与内核收件箱投影同款（inbox/projection.ts:66-67）：
  // 09 号票全部观察者事件（环依赖、坏依赖、越权写）的人类文案都放在 message 里，
  // 不认它的话，一条"Leader 改了 Worker 的 result.md"在时间流上只剩一行标题，
  // 到底改了什么、为什么要紧整段消失。hint 同理——它讲的是"那该怎么办"。
  const message = str(payload['message']);
  const genericTitle = str(payload['title']);
  const genericDetail = str(payload['detail']) ?? message;
  const summary = str(payload['summary']);
  const hint = str(payload['hint']);
  return (
    <CardFrame event={event} nav={nav} tone={GENERIC_TONE[event.type] ?? 'neutral'} title={genericTitle ?? event.type}>
      {genericDetail !== undefined ? <p className={styles.detailLine}>{genericDetail}</p> : null}
      {summary !== undefined ? <p className={styles.detailLine}>{summary}</p> : null}
      {hint !== undefined ? <p className={styles.detailLine}>{hint}</p> : null}
      {genericTitle === undefined &&
      genericDetail === undefined &&
      summary === undefined &&
      hint === undefined ? (
        <PayloadPre payload={payload} />
      ) : null}
    </CardFrame>
  );
}
