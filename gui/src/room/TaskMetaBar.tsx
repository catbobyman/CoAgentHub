/**
 * TaskMetaBar：任务房间时间流上方的常驻元信息条（2026-08-01 裁决：任务控制
 * 顶部固定——检查器可被隐藏，介入原语是安全入口，不得依赖可隐藏面板）。
 *
 * - 按钮启用矩阵只用 store/task-controls 的 taskControlButtons（唯一真相是
 *   内核状态机），禁用 tooltip 用 taskControlLabel + 当前状态说明为什么禁；
 * - REST 动作后**不做乐观更新**：等 WS 的 task.status.changed 到达后重新 GET
 *   详情（statusVersion prop 由房间根据事件流递增）；
 * - submitted / completed 态在条下方给 result.md 摘要的只读预览（P1 归 16；
 *   纯文本 <pre>，markdown 富渲染刻意不引库，留后续票）。
 */
import { useEffect, useState } from 'react';
import { useT } from '../i18n/index.js';
import type { ApiClient } from '../api/contract.js';
import { apiErrorShape, errorText } from '../api/error-text.js';
import { Dialog } from '../shell/Dialog.js';
import {
  taskControlButtons,
  taskControlLabel,
  type TaskControlButton,
  type TaskControlMatrix,
} from '../store/task-controls.js';
import {
  asTaskStatus,
  taskStatusMessageKey,
  taskStatusTone,
  type TaskStatusTone,
} from '../store/task-status.js';
import { metaBarRequest } from './room-logic.js';
import styles from './room.module.css';

interface TaskDetail {
  id: string;
  title: string;
  status: string;
  assigneeAgentId: string | null;
  teamId: string | null;
  projectId: string | null;
  spec: string | null;
  result: { status: string; summary: string } | null;
}

interface AgentListItem {
  id: string;
  name: string;
  state: string;
}

/** 语义色调 → 本组件 css module 的徽章类（tone 语义在 store/task-status，绑定在视图层）。 */
const TONE_BADGE_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.badgeAccent ?? '',
  warn: styles.badgeWarn ?? '',
  ok: styles.badgeOk ?? '',
  danger: styles.badgeDanger ?? '',
};

/** 全按钮禁用的矩阵：详情未加载/状态认不出时的兜底（宁可禁用，不许误亮）。 */
const ALL_DISABLED: TaskControlMatrix = {
  assign: false,
  pause: false,
  resume: false,
  retry: false,
  reassign: false,
  cancel: false,
};

// assign 走 shell/Dialog 原语（28 号票裁决 5：新对话框用主脑的原语）；
// 存量三个（reassign/cancel/emergency）保持行内实现，明确不迁移。
type DialogKind = 'assign' | 'reassign' | 'cancel' | 'emergency' | null;

export function TaskMetaBar(props: { taskId: string; api: ApiClient; statusVersion: number }) {
  const t = useT();
  const { taskId, api, statusVersion } = props;
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [agents, setAgents] = useState<AgentListItem[] | null>(null);
  const [assignee, setAssignee] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionErrorDetails, setActionErrorDetails] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}`)
      .then((loaded) => {
        if (cancelled) return;
        setDetail(loaded);
        setLoadError(null);
        // 事件驱动的刷新到了，说明上一个动作已被内核收口，提示可以撤下
        setNotice(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, statusVersion]);

  // 改派 / 派单对话框打开时才拉执行者列表（同一份清单，两个对话框共用）
  useEffect(() => {
    if ((dialog !== 'reassign' && dialog !== 'assign') || agents !== null) return;
    let cancelled = false;
    void api
      .get<{ agents: AgentListItem[] }>('/api/agents')
      .then((response) => {
        if (!cancelled) setAgents(response.agents);
      })
      .catch((error: unknown) => {
        if (!cancelled) setActionError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [dialog, agents, api]);

  const status = detail !== null ? asTaskStatus(detail.status) : null;
  const matrix = status !== null ? taskControlButtons(status) : ALL_DISABLED;
  const statusText =
    status !== null
      ? t(taskStatusMessageKey(status))
      : (detail?.status ?? t('room.metabar.loading'));

  function disabledTitle(button: TaskControlButton): string | undefined {
    if (matrix[button]) return undefined;
    return t('room.metabar.disabledTooltip', {
      label: taskControlLabel(button),
      status: detail?.status ?? '',
    });
  }

  /**
   * 派单提交（28 号票一档）：`POST /api/tasks/:id/assign`，body 字段名对齐
   * 内核 assignTaskSchema（strictObject，assignee 必填）。metaBarRequest 属
   * room-logic 的既有动作面，本票不动它，请求在这里就地构造。
   * 成功后关对话框、不做乐观更新——等 task.status.changed 带动 statusVersion 重取。
   */
  async function runAssign() {
    setActionError(null);
    setActionErrorDetails(null);
    if (assignee.trim() === '') {
      setActionError(t('room.metabar.assignRequired'));
      return;
    }
    setBusy(true);
    try {
      await api.post<Record<string, unknown>>(
        `/api/tasks/${encodeURIComponent(taskId)}/assign`,
        { assignee },
      );
      setDialog(null);
      setNotice(t('room.metabar.actionAccepted'));
    } catch (requestError) {
      // 失败原样展示内核错误体（现有 actionError 机制）
      setActionError(errorText(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function run(action: 'pause' | 'resume' | 'retry' | 'reassign' | 'cancel' | 'emergency_stop') {
    setActionError(null);
    setActionErrorDetails(null);
    let plan;
    try {
      plan =
        action === 'reassign'
          ? metaBarRequest({ action, taskId, assignee })
          : action === 'cancel'
            ? metaBarRequest({ action, taskId, reason: cancelReason })
            : metaBarRequest({ action, taskId });
    } catch (validationError) {
      setActionError(errorText(validationError));
      return;
    }
    setBusy(true);
    try {
      const response = await api.post<Record<string, unknown>>(plan.path, plan.body);
      setDialog(null);
      setMenuOpen(false);
      if (action === 'emergency_stop') {
        const paused = Array.isArray(response['pausedTaskIds']) ? response['pausedTaskIds'].length : 0;
        const stopped = Array.isArray(response['stoppedAgentIds']) ? response['stoppedAgentIds'].length : 0;
        setNotice(t('room.metabar.emergencyDone', { paused, stopped }));
      } else {
        // 不做乐观更新：等 task.status.changed 事件带动 statusVersion 重取详情
        setNotice(t('room.metabar.actionAccepted'));
      }
    } catch (requestError) {
      setActionError(errorText(requestError));
      // emergency-stop 部分成功时摘要埋在 details.summary——吞掉它会把部分成功
      // 显示成完全失败（契约明令必须挖出来展示）
      const shaped = apiErrorShape(requestError);
      const summary = shaped?.details?.['summary'];
      if (action === 'emergency_stop' && summary !== undefined) {
        setActionErrorDetails(JSON.stringify(summary, null, 2));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <section className={styles.metaBar} aria-label={t('room.metabar.label')}>
        <span className={`${styles.badge} ${TONE_BADGE_CLASS[taskStatusTone(status ?? 'unassigned')]}`}>
          {statusText}
        </span>
        <span className={styles.metaBarAssignee}>
          {t('room.metabar.assigneeLabel')}
          <strong>{detail?.assigneeAgentId ?? t('room.metabar.unassigned')}</strong>
        </span>
        {detail !== null && detail.projectId !== null ? (
          <span className={styles.badge}>
            {t('room.metabar.projectLabel')} {detail.projectId}
          </span>
        ) : null}
        {detail !== null && detail.teamId !== null ? (
          <span className={styles.badge}>
            {t('room.metabar.teamLabel')} {detail.teamId}
          </span>
        ) : null}
        <span className={styles.metaBarId}>task:{taskId}</span>
        <div className={styles.metaBarActions}>
          {status === 'unassigned' ? (
            <button
              type="button"
              className={`${styles.button} ${styles.buttonPrimary}`}
              disabled={busy || !matrix.assign}
              title={disabledTitle('assign')}
              onClick={() => {
                setDialog(dialog === 'assign' ? null : 'assign');
                setMenuOpen(false);
              }}
            >
              {t('room.metabar.assign')}
            </button>
          ) : null}
          {status === 'paused' ? (
            <button
              type="button"
              className={styles.button}
              disabled={busy || !matrix.resume}
              title={disabledTitle('resume')}
              onClick={() => void run('resume')}
            >
              {t('room.metabar.resume')}
            </button>
          ) : (
            <button
              type="button"
              className={styles.button}
              disabled={busy || !matrix.pause}
              title={disabledTitle('pause')}
              onClick={() => void run('pause')}
            >
              {t('room.metabar.pause')}
            </button>
          )}
          {status === 'blocked' ? (
            <button
              type="button"
              className={styles.button}
              disabled={busy || !matrix.retry}
              title={disabledTitle('retry')}
              onClick={() => void run('retry')}
            >
              {t('room.metabar.retry')}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.button}
            disabled={busy || !matrix.reassign}
            title={disabledTitle('reassign')}
            onClick={() => {
              setDialog(dialog === 'reassign' ? null : 'reassign');
              setMenuOpen(false);
            }}
          >
            {t('room.metabar.reassign')}
          </button>
          <div className={styles.menuWrap}>
            <button
              type="button"
              className={styles.button}
              aria-label={t('room.metabar.more')}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(!menuOpen)}
            >
              …
            </button>
            {menuOpen ? (
              <div className={styles.menu} role="menu">
                <button
                  type="button"
                  className={styles.menuItem}
                  role="menuitem"
                  disabled={!matrix.cancel}
                  title={disabledTitle('cancel')}
                  onClick={() => {
                    setDialog('cancel');
                    setMenuOpen(false);
                  }}
                >
                  {t('room.metabar.cancelTask')}
                </button>
                <button
                  type="button"
                  className={styles.menuItem}
                  role="menuitem"
                  onClick={() => {
                    setDialog('emergency');
                    setMenuOpen(false);
                  }}
                >
                  {t('room.metabar.emergencyStop')}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </section>

      <Dialog
        open={dialog === 'assign'}
        title={t('room.metabar.assignDialogTitle')}
        onClose={() => setDialog(null)}
      >
        <div className={styles.dialogRow}>
          <label>
            {t('room.metabar.assignPick')}{' '}
            {agents === null ? (
              <span>{t('room.metabar.agentsLoading')}</span>
            ) : (
              <select
                className={styles.select}
                value={assignee}
                onChange={(input) => setAssignee(input.target.value)}
              >
                <option value="" />
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name} ({agent.state})
                  </option>
                ))}
              </select>
            )}
          </label>
          <button
            type="button"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={busy}
            onClick={() => void runAssign()}
          >
            {t('room.metabar.confirm')}
          </button>
          <button type="button" className={styles.button} onClick={() => setDialog(null)}>
            {t('room.metabar.cancel')}
          </button>
        </div>
        {/* Dialog 是遮罩浮层，条下方的公共错误行会被压在遮罩后；失败不关框，错误在框内如实展示 */}
        {dialog === 'assign' && actionError !== null ? (
          <p className={styles.metaBarError}>{actionError}</p>
        ) : null}
      </Dialog>

      {dialog === 'reassign' ? (
        <div className={styles.dialog}>
          <span className={styles.dialogTitle}>{t('room.metabar.reassignDialogTitle')}</span>
          {status === 'paused' ? <span className={styles.dialogHint}>{t('room.metabar.pausedReassignHint')}</span> : null}
          <div className={styles.dialogRow}>
            <label>
              {t('room.metabar.reassignPick')}{' '}
              {agents === null ? (
                <span>{t('room.metabar.agentsLoading')}</span>
              ) : (
                <select
                  className={styles.select}
                  value={assignee}
                  onChange={(input) => setAssignee(input.target.value)}
                >
                  <option value="" />
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name} ({agent.state})
                    </option>
                  ))}
                </select>
              )}
            </label>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonPrimary}`}
              disabled={busy}
              onClick={() => void run('reassign')}
            >
              {t('room.metabar.confirm')}
            </button>
            <button type="button" className={styles.button} onClick={() => setDialog(null)}>
              {t('room.metabar.cancel')}
            </button>
          </div>
        </div>
      ) : null}

      {dialog === 'cancel' ? (
        <div className={styles.dialog}>
          <span className={styles.dialogTitle}>{t('room.metabar.cancelDialogTitle')}</span>
          <div className={styles.dialogRow}>
            <input
              className={styles.textInput}
              value={cancelReason}
              onChange={(input) => setCancelReason(input.target.value)}
              placeholder={t('room.metabar.cancelReasonLabel')}
              aria-label={t('room.metabar.cancelReasonLabel')}
            />
            <button
              type="button"
              className={`${styles.button} ${styles.buttonDanger}`}
              disabled={busy}
              onClick={() => void run('cancel')}
            >
              {t('room.metabar.confirm')}
            </button>
            <button type="button" className={styles.button} onClick={() => setDialog(null)}>
              {t('room.metabar.cancel')}
            </button>
          </div>
        </div>
      ) : null}

      {dialog === 'emergency' ? (
        <div className={styles.dialog}>
          <span className={styles.dialogTitle}>{t('room.metabar.emergencyStop')}</span>
          <span className={styles.dialogHint}>{t('room.metabar.emergencyConfirm')}</span>
          <div className={styles.dialogRow}>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonDanger}`}
              disabled={busy}
              onClick={() => void run('emergency_stop')}
            >
              {t('room.metabar.confirm')}
            </button>
            <button type="button" className={styles.button} onClick={() => setDialog(null)}>
              {t('room.metabar.cancel')}
            </button>
          </div>
        </div>
      ) : null}

      {notice !== null ? <p className={styles.metaBarNotice}>{notice}</p> : null}
      {actionError !== null ? (
        <p className={styles.metaBarError}>
          {actionError}
          {actionErrorDetails !== null ? (
            <>
              {'\n'}
              {t('room.metabar.emergencyPartial')}
              {'\n'}
              {actionErrorDetails}
            </>
          ) : null}
        </p>
      ) : null}
      {loadError !== null ? <p className={styles.metaBarError}>{loadError}</p> : null}

      {detail !== null &&
      detail.result !== null &&
      (detail.status === 'submitted' || detail.status === 'completed') ? (
        <section className={styles.resultBox}>
          <div className={styles.resultTitle}>
            {t('room.result.title')}
            <span className={styles.badge}>{t('room.result.status', { status: detail.result.status })}</span>
          </div>
          {/* markdown 富渲染刻意不引库（纯文本 pre），登记：富渲染留后续票 */}
          <pre className={styles.pre}>{detail.result.summary}</pre>
        </section>
      ) : null}
    </div>
  );
}
