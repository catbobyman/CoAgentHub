/**
 * 新建工作整页（28 号票一档；路由伪对象 {kind:'new-work'}，裁决 1）。
 *
 * - 双模式：Manager 规划 / 直接指定 Agent。Manager 可用性以 /api/status 的
 *   `manager.present === true` 为唯一判据（裁决 2）：不在位时按钮禁用 + 理由文案
 *   （写明 `coagent manager init`），默认模式落到直接模式；在位时默认 Manager 模式。
 * - 直接模式参数按裁决 3 裁剪：agent（必选）+ 验收二选一（默认 human）+
 *   标题（自动取需求首行、可手改）。project/team/node 一档不做——CLI 已覆盖。
 * - 提交 POST /api/work：payload 构造与可提交性判定全在 create-logic.ts（纯函数，
 *   node:test 直测）；这里只画。失败用 toErrorShape 原样展示错误体，不做乐观更新；
 *   直接模式响应 task 为 null 按错误处理，不硬跳。
 */
import { useState } from 'react';
import { toErrorShape } from '../api/client.js';
import type { ApiErrorShape } from '../api/contract.js';
import { useT } from '../i18n/index.js';
import { useApiGet } from '../dashboard/hooks.js';
import {
  agentStateMessageKey,
  agentStateTone,
  asAgentState,
  sortAgentsForWork,
} from '../dashboard/dashboard-logic.js';
import { ToneBadge } from '../dashboard/bits.js';
import {
  TITLE_MAX,
  buildWorkPayload,
  defaultMode,
  deriveTitle,
  newWorkValidation,
  workSelection,
  type AcceptanceMode,
  type NewWorkBlocker,
  type NewWorkMode,
  type StartWorkResponse,
} from './create-logic.js';
import { ErrorShapeBox } from './bits.js';
import { ManagerInitDialog } from './ManagerInitDialog.js';
import type { NewWorkPageProps } from './types.js';
import styles from './create.module.css';

/** /api/status 的最小投影：本页只关心 Manager 在不在位（daemon.ts 的 statusProviders.manager）。 */
interface StatusProjection {
  manager?: { present?: boolean };
}

/** /api/agents 的清单条目投影（形状照 dashboard/AgentPages.tsx 的 AgentListItem）。 */
interface AgentListItem {
  id: string;
  name: string;
  role: string;
  vendor: string;
  state: string;
}

const BLOCKER_KEY: Record<NewWorkBlocker, 'create.blocker.emptyRequest' | 'create.blocker.noAgent' | 'create.blocker.managerUnavailable'> = {
  empty_request: 'create.blocker.emptyRequest',
  no_agent: 'create.blocker.noAgent',
  manager_unavailable: 'create.blocker.managerUnavailable',
};

export function NewWorkPage(props: NewWorkPageProps) {
  const t = useT();
  const { api, onSelect } = props;

  /** Manager 建完后 +1 → useApiGet 重拉 /api/status（不做乐观更新，3B） */
  const [statusVersion, setStatusVersion] = useState(0);
  const status = useApiGet<StatusProjection>(api, '/api/status', statusVersion);
  const agentList = useApiGet<{ agents: AgentListItem[]; count: number }>(api, '/api/agents');

  const [request, setRequest] = useState('');
  /** 用户显式点过的模式；没点过就跟着 Manager 可用性走默认 */
  const [modeChoice, setModeChoice] = useState<NewWorkMode | null>(null);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [acceptance, setAcceptance] = useState<AcceptanceMode>('human');
  const [titleValue, setTitleValue] = useState('');
  const [titleTouched, setTitleTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [kernelError, setKernelError] = useState<ApiErrorShape | null>(null);
  const [noTask, setNoTask] = useState(false);
  const [managerDialogOpen, setManagerDialogOpen] = useState(false);
  /** 初始化的结果提示：true = 新建成功，false = 幂等命中（本来就在位） */
  const [managerCreated, setManagerCreated] = useState<boolean | null>(null);

  const managerAvailable = status.data?.manager?.present === true;
  const mode: NewWorkMode = modeChoice ?? defaultMode(managerAvailable);
  /** 未手改前标题实时跟随需求首行；手改一次后即脱钩 */
  const effectiveTitle = titleTouched ? titleValue : deriveTitle(request);

  const agents = agentList.data !== null ? sortAgentsForWork(agentList.data.agents) : null;

  const blocker = newWorkValidation({ mode, request, agentId, managerAvailable });

  async function submit(): Promise<void> {
    if (busy || blocker !== null) return;
    setBusy(true);
    setKernelError(null);
    setNoTask(false);
    try {
      const payload = buildWorkPayload(
        mode === 'manager'
          ? { mode: 'manager', request }
          : {
              mode: 'direct',
              request,
              // blocker 判定已保证 agentId 非空；这里的兜底只为类型收窄
              agentId: agentId ?? '',
              acceptance,
              title: effectiveTitle,
            },
      );
      const response = await api.post<StartWorkResponse>('/api/work', payload);
      const selection = workSelection(mode, response);
      if (selection !== null) {
        onSelect(selection);
      } else {
        // 直接模式却没物化任务：按错误处理，不硬跳（票面第 5 条）
        setNoTask(true);
      }
    } catch (error: unknown) {
      setKernelError(toErrorShape(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.page}>
      <div className={styles.pageInner}>
        <p className={styles.eyebrow}>{t('create.eyebrow')}</p>
        <h1 className={styles.heading}>{t('create.heading')}</h1>
        <p className={styles.subheading}>{t('create.subheading')}</p>

        <div className={styles.modeSwitch} role="group" aria-label={t('create.mode.groupLabel')}>
          <button
            type="button"
            className={styles.modeButton}
            aria-pressed={mode === 'manager'}
            disabled={!managerAvailable}
            onClick={() => setModeChoice('manager')}
          >
            {t('create.mode.manager')}
          </button>
          <button
            type="button"
            className={styles.modeButton}
            aria-pressed={mode === 'direct'}
            onClick={() => setModeChoice('direct')}
          >
            {t('create.mode.direct')}
          </button>
        </div>

        {/* Manager 可用性三态：在查 / 查失败 / 查到了不在位。不藏不装（裁决 2） */}
        {status.loading && status.error === null ? (
          <p className={styles.loading}>{t('create.mode.statusLoading')}</p>
        ) : null}
        {status.error !== null ? (
          <p className={styles.managerMissing}>
            {t('create.mode.statusError', { message: status.error.message })}
          </p>
        ) : null}
        {!status.loading && status.error === null && !managerAvailable ? (
          <div className={styles.actionRow}>
            <p className={styles.managerMissing}>{t('create.mode.managerMissing')}</p>
            {/* 一键盲建刻意不做：vendor/cwd 定了改不了，弹窗里让人确认一眼 */}
            <button
              type="button"
              className={styles.button}
              onClick={() => {
                setManagerCreated(null);
                setManagerDialogOpen(true);
              }}
            >
              {t('create.manager.initButton')}
            </button>
          </div>
        ) : null}
        {managerCreated !== null ? (
          <p className={styles.modeNote}>
            {managerCreated ? t('create.manager.done') : t('create.manager.existed')}
          </p>
        ) : null}
        <ManagerInitDialog
          api={api}
          open={managerDialogOpen}
          onClose={() => setManagerDialogOpen(false)}
          onDone={(created) => {
            setManagerCreated(created);
            // 重拉 /api/status：Manager 模式按钮的解禁由内核的答案决定
            setStatusVersion((previous) => previous + 1);
          }}
        />

        <p className={styles.modeNote}>
          {mode === 'manager' ? t('create.mode.managerNote') : t('create.mode.directNote')}
        </p>

        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="create-request">
              {t('create.request.label')}
            </label>
            <textarea
              id="create-request"
              className={styles.requestInput}
              value={request}
              onChange={(event) => setRequest(event.target.value)}
              placeholder={t('create.request.placeholder')}
              disabled={busy}
              required
            />
          </div>

          {mode === 'direct' ? (
            <>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>{t('create.agents.label')}</span>
                {agentList.error !== null ? (
                  <p className={styles.managerMissing}>
                    {t('create.agents.loadError', { message: agentList.error.message })}
                  </p>
                ) : null}
                {agentList.loading && agentList.error === null ? (
                  <p className={styles.loading}>{t('create.agents.loading')}</p>
                ) : null}
                {agents !== null && agents.length === 0 ? (
                  <p className={styles.empty}>{t('create.agents.empty')}</p>
                ) : null}
                {agents !== null && agents.length > 0 ? (
                  <div className={styles.candidateGrid} role="listbox" aria-label={t('create.agents.label')}>
                    {agents.map((agent) => {
                      const selected = agentId === agent.id;
                      const state = asAgentState(agent.state);
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className={
                            selected ? `${styles.candidate} ${styles.candidateSelected}` : styles.candidate
                          }
                          disabled={busy}
                          onClick={() => setAgentId(agent.id)}
                        >
                          <span className={styles.candidateName}>{agent.name}</span>
                          {/* 状态认不出原样直显（同 dashboard 的纪律），不猜标签 */}
                          <ToneBadge
                            tone={state !== null ? agentStateTone(state) : 'neutral'}
                            label={state !== null ? t(agentStateMessageKey(state)) : agent.state}
                          />
                          <span className={styles.candidateMeta}>{agent.role}</span>
                          <span className={styles.candidateMeta}>{agent.vendor}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              <fieldset className={`${styles.field} ${styles.fieldset}`}>
                <legend className={styles.fieldLabel}>{t('create.acceptance.label')}</legend>
                <label className={styles.radioRow}>
                  <input
                    type="radio"
                    name="create-acceptance"
                    checked={acceptance === 'human'}
                    disabled={busy}
                    onChange={() => setAcceptance('human')}
                  />
                  <span>{t('create.acceptance.human')}</span>
                  <span className={styles.radioHint}>{t('create.acceptance.humanHint')}</span>
                </label>
                <label className={styles.radioRow}>
                  <input
                    type="radio"
                    name="create-acceptance"
                    checked={acceptance === 'auto'}
                    disabled={busy}
                    onChange={() => setAcceptance('auto')}
                  />
                  <span>{t('create.acceptance.auto')}</span>
                  <span className={styles.radioHint}>{t('create.acceptance.autoHint')}</span>
                </label>
              </fieldset>

              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="create-title">
                  {t('create.titleField.label')}
                </label>
                <input
                  id="create-title"
                  className={styles.textInput}
                  value={effectiveTitle}
                  maxLength={TITLE_MAX}
                  disabled={busy}
                  onChange={(event) => {
                    setTitleTouched(true);
                    setTitleValue(event.target.value);
                  }}
                />
                <p className={styles.fieldHint}>{t('create.titleField.hint')}</p>
              </div>
            </>
          ) : null}

          <div className={styles.actionRow}>
            <button
              type="submit"
              className={`${styles.button} ${styles.buttonPrimary}`}
              disabled={busy || blocker !== null}
            >
              {busy ? t('create.submitting') : t('create.submit')}
            </button>
            {!busy && blocker !== null ? (
              <span className={styles.blockerNote}>{t(BLOCKER_KEY[blocker])}</span>
            ) : null}
          </div>
        </form>

        {kernelError !== null ? <ErrorShapeBox titleKey="create.error.title" shape={kernelError} /> : null}
        {noTask ? (
          <div className={styles.errorBox} role="alert">
            <span>{t('create.error.noTask')}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
