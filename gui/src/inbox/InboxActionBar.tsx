/**
 * 区三：动作条（18 号票）。
 *
 * 语义照搬 room/cards.tsx 的 DecisionActions（两步确认、reject 必填 reason、
 * 不做乐观更新——条目状态等 WS 的 notification.item.resolved 驱动列表重拉）；
 * approve/reject 的**请求映射只有一份**：直接 import room-logic 的
 * inboxDecisionRequest 消费，本文件不写第二份端点映射。dismiss 是 room 面上
 * 不存在的第三原语（观察者提醒专属），映射在 inbox-logic.inboxDismissRequest。
 *
 * 双投影分流（16-api-surface.md §1.5）：响应 kind='approval' 是逐操作审批——
 * stale=true 必须如实告诉用户"Agent 那一步不会继续"；否则是任务验收推状态机。
 * force 是人类越权门，只在首次 approve 失败后才在 UI 上出现（review 形态）。
 */
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useT } from '../i18n/index.js';
import type { ApiClient } from '../api/contract.js';
import { errorText } from '../api/error-text.js';
import { inboxDecisionRequest } from '../room/room-logic.js';
import {
  TASK_BLOCKED_TYPE,
  actionSpecOf,
  inboxDismissRequest,
  type ActionIntent,
  type InboxItem,
} from './inbox-logic.js';
import styles from './inbox.module.css';

/** 键盘快捷键（A/R/D）从列表区转发过来的动作指令；seq 单调递增以触发 effect。 */
export interface ActionCommand {
  seq: number;
  action: ActionIntent;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function InboxActionBar(props: {
  item: InboxItem;
  resolved: boolean;
  api: ApiClient;
  command: ActionCommand | null;
  /** 表单收起 / 动作完成后把焦点还给列表，键盘批处理不断流 */
  onFocusList: () => void;
}) {
  const t = useT();
  const { item, api } = props;
  const spec = actionSpecOf(item);

  const [open, setOpen] = useState<ActionIntent | null>(null);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [dismissNote, setDismissNote] = useState('');
  const [force, setForce] = useState(false);
  const [forceAvailable, setForceAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [stale, setStale] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);

  // 键盘指令：可用才开表单（第一步）；已处理/已提交的条目忽略。
  // 挂载时记下当时的 seq——本组件按条目 key 重挂，历史指令不得在新条目上重放。
  const commandSeq = props.command?.seq ?? 0;
  const mountedSeqRef = useRef(commandSeq);
  useEffect(() => {
    const command = props.command;
    if (command === null || command.seq === mountedSeqRef.current) return;
    mountedSeqRef.current = command.seq;
    if (props.resolved || done !== null || busy) return;
    if (command.action === 'approve' && spec.canApprove) setOpen('approve');
    else if (command.action === 'reject' && spec.canReject) setOpen('reject');
    else if (command.action === 'dismiss' && spec.canDismiss) setOpen('dismiss');
    // 指令身份由 seq 完整刻画；其余读取值不构成重开表单的理由
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commandSeq]);

  // 表单展开即聚焦输入框（键盘触发时手不离键盘直接打备注/理由）
  useEffect(() => {
    if (open !== null) inputRef.current?.focus();
  }, [open]);

  if (props.resolved) {
    return (
      <div className={styles.actionRow}>
        <span className={`${styles.badge} ${styles.badgeOk}`}>{t('inbox.list.resolvedTag')}</span>
        <span className={styles.actionHint}>{t('inbox.action.resolvedNote')}</span>
      </div>
    );
  }

  if (done !== null) {
    return (
      <div>
        {stale ? (
          <span className={`${styles.badge} ${styles.badgeWarn}`}>{t('inbox.action.staleTag')}</span>
        ) : null}
        {/* 不做乐观更新：只回显响应文本，条目状态等 WS 的 item.resolved 刷新 */}
        <p className={styles.noticeLine}>{done}</p>
      </div>
    );
  }

  const approveLabel = spec.flavor === 'review' ? t('inbox.action.approveReview') : t('inbox.action.approve');
  const rejectLabel = spec.flavor === 'review' ? t('inbox.action.rejectReview') : t('inbox.action.reject');
  const notePlaceholder =
    spec.flavor === 'review' ? t('inbox.action.reviewNotePlaceholder') : t('inbox.action.approveNotePlaceholder');
  const reasonPlaceholder =
    spec.flavor === 'review' ? t('inbox.action.reasonPlaceholder') : t('inbox.action.rejectReasonPlaceholder');

  function closeForm() {
    setOpen(null);
    setError(null);
    props.onFocusList();
  }

  function onFormKeyDown(event: ReactKeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeForm();
    }
  }

  async function submit(action: ActionIntent) {
    setError(null);
    let plan;
    try {
      // approve/reject 的判据只有 room-logic 一份；dismiss 是 inbox 专属第三原语
      plan =
        action === 'approve'
          ? inboxDecisionRequest(item.id, {
              action: 'approve',
              note,
              ...(force ? { force: true } : {}),
            })
          : action === 'reject'
            ? inboxDecisionRequest(item.id, { action: 'reject', reason })
            : inboxDismissRequest(item.id, dismissNote);
    } catch (validationError) {
      setError(errorText(validationError));
      return;
    }
    setBusy(true);
    try {
      const response = await api.post<Record<string, unknown>>(plan.path, plan.body);
      if (response['kind'] === 'approval') {
        // 逐操作审批：message 是内核中文结论（含 stale 解释），按原样展示
        setStale(response['stale'] === true);
        setDone(str(response['message']) ?? t('inbox.action.accepted'));
      } else {
        // 任务验收 / 划掉：状态已推进或标记已落，等 item.resolved 事件刷新列表
        setDone(t('inbox.action.accepted'));
      }
      props.onFocusList();
    } catch (requestError) {
      setError(errorText(requestError));
      // force 是人类越权门：只在常规验收失败之后才把开关亮出来（review 形态专属）
      if (action === 'approve' && spec.flavor === 'review') setForceAvailable(true);
    } finally {
      setBusy(false);
    }
  }

  if (spec.flavor === 'none') {
    return (
      <div className={styles.actionRow}>
        <span className={styles.actionHint}>{t('inbox.action.none')}</span>
      </div>
    );
  }

  return (
    <div onKeyDown={onFormKeyDown}>
      {open === null ? (
        <div className={styles.actionRow}>
          {spec.canApprove ? (
            <button
              type="button"
              className={`${styles.button} ${styles.buttonPrimary}`}
              onClick={() => setOpen('approve')}
            >
              {approveLabel}
            </button>
          ) : null}
          {spec.canReject ? (
            <button
              type="button"
              className={`${styles.button} ${styles.buttonDanger}`}
              onClick={() => setOpen('reject')}
            >
              {rejectLabel}
            </button>
          ) : null}
          {spec.canDismiss ? (
            <button type="button" className={styles.button} onClick={() => setOpen('dismiss')}>
              {t('inbox.action.dismiss')}
            </button>
          ) : null}
          {spec.flavor === 'observer' ? (
            <span className={styles.actionHint}>{t('inbox.action.observerHint')}</span>
          ) : null}
          {item.type === TASK_BLOCKED_TYPE ? (
            <span className={styles.actionHint}>{t('inbox.action.blockedHint')}</span>
          ) : null}
        </div>
      ) : open === 'approve' ? (
        <form
          className={styles.inlineForm}
          onSubmit={(event) => {
            event.preventDefault();
            void submit('approve');
          }}
        >
          <input
            ref={inputRef}
            className={styles.textInput}
            value={note}
            onChange={(input) => setNote(input.target.value)}
            placeholder={notePlaceholder}
            aria-label={notePlaceholder}
          />
          {forceAvailable ? (
            <label className={styles.checkboxRow} title={t('inbox.action.forceHint')}>
              <input type="checkbox" checked={force} onChange={(input) => setForce(input.target.checked)} />
              {t('inbox.action.force')}
            </label>
          ) : null}
          <div className={styles.actionRow}>
            <button type="submit" className={`${styles.button} ${styles.buttonPrimary}`} disabled={busy}>
              {approveLabel}
            </button>
            <button type="button" className={styles.button} disabled={busy} onClick={closeForm}>
              {t('inbox.action.cancel')}
            </button>
          </div>
        </form>
      ) : open === 'reject' ? (
        <form
          className={styles.inlineForm}
          onSubmit={(event) => {
            event.preventDefault();
            void submit('reject');
          }}
        >
          <input
            ref={inputRef}
            className={styles.textInput}
            value={reason}
            onChange={(input) => setReason(input.target.value)}
            placeholder={reasonPlaceholder}
            aria-label={reasonPlaceholder}
          />
          <div className={styles.actionRow}>
            <button type="submit" className={`${styles.button} ${styles.buttonDanger}`} disabled={busy}>
              {rejectLabel}
            </button>
            <button type="button" className={styles.button} disabled={busy} onClick={closeForm}>
              {t('inbox.action.cancel')}
            </button>
          </div>
        </form>
      ) : (
        <form
          className={styles.inlineForm}
          onSubmit={(event) => {
            event.preventDefault();
            void submit('dismiss');
          }}
        >
          <input
            ref={inputRef}
            className={styles.textInput}
            value={dismissNote}
            onChange={(input) => setDismissNote(input.target.value)}
            placeholder={t('inbox.action.dismissNotePlaceholder')}
            aria-label={t('inbox.action.dismissNotePlaceholder')}
          />
          <div className={styles.actionRow}>
            <button type="submit" className={styles.button} disabled={busy}>
              {t('inbox.action.dismiss')}
            </button>
            <button type="button" className={styles.button} disabled={busy} onClick={closeForm}>
              {t('inbox.action.cancel')}
            </button>
          </div>
        </form>
      )}
      {error !== null ? <p className={styles.actionError}>{error}</p> : null}
    </div>
  );
}
