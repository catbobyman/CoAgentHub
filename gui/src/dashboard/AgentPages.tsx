/**
 * Agent 资源页（17 号票）：资源库 Agents 清单（详情页入口）+ 普通资源详情页。
 *
 * 数据面：
 * - 清单：GET /api/agents（{agents, count}；四态 active/sleeping/disabled/error）
 * - 详情：GET /api/agents/:ref（{...AgentRecord, pid}；:ref 认 id 或名称）
 * - 事件：GET /api/agents/:ref/logs（事件按 agentId 投影）
 *
 * 详情页实时：先解析出规范 agentId（:ref 可能是名称，WS filter 只认 id），
 * 再挂 dashboard:agent:<id> 订阅（filter {agentId}，since:null 只要新事件），
 * agent.* 事件到达即重拉详情与日志。lastError 如实展示，不吞。
 *
 * 写入面（28 号票二档）：
 * - 详情页动作条：休眠/唤醒/停用/启用。亮灭判据一份在 agent-actions.ts 的
 *   agentActionMatrix（照 supervisor.ts 的拒绝规则）；**不做乐观更新**——提交后
 *   等 agent.lifecycle.* 事件驱动 detailVersion 重拉，成功只给 accepted 提示，
 *   失败用 toErrorShape 原样展示错误体；busy 期间禁并发点击。
 * - 资源库清单页「新建 Agent」：shell/Dialog 弹窗，payload 构造在
 *   buildAgentPayload（strictObject，多一键就 400）；成功关弹窗清表单进详情页，
 *   失败错误体原样展示、表单保留。
 */
import { useState } from 'react';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { SelectedObject } from '../shell/routing.js';
import { toErrorShape } from '../api/client.js';
import type { ApiErrorShape } from '../api/contract.js';
import { useT, formatDateTime, formatNumber } from '../i18n/index.js';
import { Dialog } from '../shell/Dialog.js';
import { ErrorShapeBox } from '../create/bits.js';
import {
  AGENT_ACTIONS,
  AGENT_NAME_MAX,
  AGENT_CWD_MAX,
  AGENT_ROLES,
  DEFAULT_AGENT_ROLE,
  DEFAULT_AGENT_VENDOR,
  DISABLE_REASON_MAX,
  VENDOR_IDS,
  agentActionMatrix,
  agentActionMessageKey,
  agentActionRequest,
  agentNameValid,
  buildAgentPayload,
  type AgentAction,
  type AgentRole,
  type VendorId,
} from './agent-actions.js';
import {
  agentOpenInput,
  agentStateMessageKey,
  agentStateTone,
  asAgentState,
  eventCount,
  isAgentsRefreshEvent,
  sortAgentsForWork,
} from './dashboard-logic.js';
import { useApiGet, useLiveEvents } from './hooks.js';
import { EventRows, SectionStatus, ToneBadge } from './bits.js';
import type { DashboardMountProps } from './types.js';
import styles from './dashboard.module.css';

interface AgentListItem {
  id: string;
  name: string;
  role: string;
  vendor: string;
  state: string;
  teamId: string | null;
  projectId: string | null;
  lastError: string | null;
}

interface AgentDetailResponse extends AgentListItem {
  cwd: string;
  model: string | null;
  sessionId: string | null;
  resumeAttempts: number;
  lastActiveAt: string;
  createdAt: string;
  pid: number | null;
}

/** 状态徽章：四态经 logic 层唯一映射；认不出原样直显，不猜标签。 */
function AgentStateBadge(props: { state: string }) {
  const t = useT();
  const state = asAgentState(props.state);
  return (
    <ToneBadge
      tone={state !== null ? agentStateTone(state) : 'neutral'}
      label={state !== null ? t(agentStateMessageKey(state)) : props.state}
    />
  );
}

/**
 * 新建 Agent 弹窗（28 号票二档规格 B；shell/Dialog 原语承载）。
 *
 * 字段对齐 createAgentSchema：名称（必填 ≤100）+ 厂商 + 角色（默认 worker）+
 * 工作目录（可选，留空推荐）+ 创建后立即拉起（默认勾选）。model/systemPrompt/
 * teamId/projectId 不暴露——CLI 已覆盖，票面裁剪精神一致。
 * 内核 POST 处理器把 AgentRecord 摊平在顶层返回（agent-routes.ts:74-81），只取 id。
 */
function AgentCreateDialog(props: {
  api: DashboardMountProps['api'];
  open: boolean;
  onClose: () => void;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const [name, setName] = useState('');
  const [vendor, setVendor] = useState<VendorId>(DEFAULT_AGENT_VENDOR);
  const [role, setRole] = useState<AgentRole>(DEFAULT_AGENT_ROLE);
  const [cwd, setCwd] = useState('');
  const [autoStart, setAutoStart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [kernelError, setKernelError] = useState<ApiErrorShape | null>(null);

  const submittable = agentNameValid(name);

  async function submit(): Promise<void> {
    if (busy || !submittable) return;
    setBusy(true);
    setKernelError(null);
    try {
      const agent = await props.api.post<{ id: string }>(
        '/api/agents',
        buildAgentPayload({ name, vendor, role, cwd, autoStart }),
      );
      // 成功即清空表单再收弹窗——下次打开是一张白纸；失败分支不清，内容保留
      setName('');
      setVendor(DEFAULT_AGENT_VENDOR);
      setRole(DEFAULT_AGENT_ROLE);
      setCwd('');
      setAutoStart(true);
      props.onSelect({ kind: 'agent', id: agent.id });
      props.onClose();
    } catch (error: unknown) {
      setKernelError(toErrorShape(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={props.open} title={t('dashboard.agent.create.title')} onClose={props.onClose}>
      <form
        className={styles.formGrid}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="agent-create-name">
            {t('dashboard.agent.create.nameLabel')}
          </label>
          <input
            id="agent-create-name"
            className={styles.formInput}
            value={name}
            maxLength={AGENT_NAME_MAX}
            disabled={busy}
            required
            onChange={(event) => setName(event.target.value)}
          />
          <p className={styles.formHint}>{t('dashboard.agent.create.nameHint')}</p>
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="agent-create-vendor">
            {t('dashboard.agent.create.vendorLabel')}
          </label>
          <select
            id="agent-create-vendor"
            className={styles.formInput}
            value={vendor}
            disabled={busy}
            onChange={(event) => setVendor(event.target.value as VendorId)}
          >
            {VENDOR_IDS.map((id) => (
              // 厂商 id 是产品名词，原样展示（与清单页 role/vendor 同一条纪律）
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="agent-create-role">
            {t('dashboard.agent.create.roleLabel')}
          </label>
          <select
            id="agent-create-role"
            className={styles.formInput}
            value={role}
            disabled={busy}
            onChange={(event) => setRole(event.target.value as AgentRole)}
          >
            {AGENT_ROLES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="agent-create-cwd">
            {t('dashboard.agent.create.cwdLabel')}
          </label>
          <input
            id="agent-create-cwd"
            className={`${styles.formInput} ${styles.mono}`}
            value={cwd}
            maxLength={AGENT_CWD_MAX}
            disabled={busy}
            onChange={(event) => setCwd(event.target.value)}
          />
          <p className={styles.formHint}>{t('dashboard.agent.create.cwdHint')}</p>
        </div>

        <label className={styles.formCheckboxRow}>
          <input
            type="checkbox"
            checked={autoStart}
            disabled={busy}
            onChange={(event) => setAutoStart(event.target.checked)}
          />
          {t('dashboard.agent.create.autoStartLabel')}
        </label>

        {kernelError !== null ? (
          <ErrorShapeBox titleKey="dashboard.agent.create.errorTitle" shape={kernelError} />
        ) : null}

        <div className={styles.formActions}>
          <button
            type="submit"
            className={`${styles.formButton} ${styles.formButtonPrimary}`}
            disabled={busy || !submittable}
          >
            {busy ? t('dashboard.agent.create.submitting') : t('dashboard.agent.create.submit')}
          </button>
          <button type="button" className={styles.formButton} disabled={busy} onClick={props.onClose}>
            {t('dashboard.agent.action.cancel')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** 资源库 Agents 清单（Agent 详情页的入口）。 */
export function AgentsLibrary(props: DashboardMountProps) {
  const t = useT();
  const [createOpen, setCreateOpen] = useState(false);
  const list = useApiGet<{ agents: AgentListItem[]; count: number }>(props.api, '/api/agents');
  const agents = list.data !== null ? sortAgentsForWork(list.data.agents) : null;
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{t('shell.library.agents')}</h2>
        {list.data !== null ? (
          <span className={styles.count}>{formatNumber(list.data.count)}</span>
        ) : null}
        <button
          type="button"
          className={styles.headerAction}
          onClick={() => setCreateOpen(true)}
        >
          {t('dashboard.agent.create.button')}
        </button>
      </header>
      <AgentCreateDialog
        api={props.api}
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onSelect={props.onSelect}
      />
      <p className={styles.pageSubtitle}>{t('dashboard.agents.hint')}</p>
      <section className={styles.section} aria-label={t('shell.library.agents')}>
        <SectionStatus
          loading={list.loading}
          errorMessage={list.error?.message ?? null}
          empty={agents !== null && agents.length === 0}
          emptyKey="dashboard.agents.empty"
        />
        {agents !== null && agents.length > 0 ? (
          <div className={styles.list}>
            {agents.map((agent) => (
              <button
                key={agent.id}
                type="button"
                className={styles.rowButton}
                onClick={() => props.onSelect({ kind: 'agent', id: agent.id })}
              >
                <span className={styles.rowMain}>{agent.name}</span>
                <AgentStateBadge state={agent.state} />
                {/* role/vendor 是产品名词，原样展示 */}
                <span className={styles.rowMeta}>{agent.role}</span>
                <span className={styles.rowMeta}>{agent.vendor}</span>
                {agent.teamId !== null ? <span className={styles.rowMeta}>{agent.teamId}</span> : null}
                {agent.lastError !== null ? (
                  <span className={styles.rowDanger}>
                    {t('dashboard.agent.lastError', { message: agent.lastError })}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
      </section>
    </div>
  );
}

/**
 * 生命周期动作条（28 号票二档规格 A）。
 *
 * 亮灭判据一份：agentActionMatrix（照 supervisor.ts 的拒绝规则，见 agent-actions.ts）；
 * 认不出的状态四个按钮全禁（tooltip 直显原始状态串，不猜）。停用走 Dialog 收可选
 * 理由；错误体在 Dialog 内也渲染一份（遮罩会挡住条下的公共错误块，一档留痕先例）。
 * 提交后不做乐观更新：agent.lifecycle.* 事件驱动 detailVersion 重拉，这里只报 accepted。
 */
function AgentActionsBar(props: { api: DashboardMountProps['api']; agentId: string; state: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [kernelError, setKernelError] = useState<ApiErrorShape | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);
  const [reason, setReason] = useState('');

  const state = asAgentState(props.state);
  const matrix = state !== null ? agentActionMatrix(state) : null;
  const stateLabel = state !== null ? t(agentStateMessageKey(state)) : props.state;

  function allowed(action: AgentAction): boolean {
    return matrix !== null && matrix[action];
  }

  function tooltip(action: AgentAction): string | undefined {
    if (allowed(action)) return undefined;
    return t('dashboard.agent.action.disabledTooltip', {
      label: t(agentActionMessageKey(action)),
      state: stateLabel,
    });
  }

  async function run(action: AgentAction, reasonText = ''): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setAccepted(false);
    setKernelError(null);
    try {
      const request = agentActionRequest(props.agentId, action, reasonText);
      await props.api.post(request.path, request.body);
      setAccepted(true);
      return true;
    } catch (error: unknown) {
      setKernelError(toErrorShape(error));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function confirmDisable(): Promise<void> {
    const ok = await run('disable', reason);
    if (ok) {
      setDisableOpen(false);
      setReason('');
    }
  }

  return (
    <>
      <div className={styles.agentActionBar} role="group" aria-label={t('dashboard.agent.actions.label')}>
        {AGENT_ACTIONS.map((action) => (
          <button
            key={action}
            type="button"
            className={styles.agentActionButton}
            disabled={busy || !allowed(action)}
            title={tooltip(action)}
            onClick={() => {
              if (action === 'disable') {
                setKernelError(null);
                setDisableOpen(true);
              } else {
                void run(action);
              }
            }}
          >
            {t(agentActionMessageKey(action))}
          </button>
        ))}
      </div>
      {/* 启用可用（= 已停用）时把"启用≠立刻烧额度"的语义写在按钮旁，不藏进 hover */}
      {state === 'disabled' ? (
        <p className={styles.note}>{t('dashboard.agent.action.enableHint')}</p>
      ) : null}
      {accepted ? (
        <p className={styles.acceptedNote} role="status">
          {t('dashboard.agent.action.accepted')}
        </p>
      ) : null}
      {kernelError !== null && !disableOpen ? (
        <ErrorShapeBox titleKey="dashboard.agent.action.errorTitle" shape={kernelError} />
      ) : null}
      <Dialog
        open={disableOpen}
        title={t('dashboard.agent.action.disableDialogTitle')}
        onClose={() => setDisableOpen(false)}
      >
        <form
          className={styles.formGrid}
          onSubmit={(event) => {
            event.preventDefault();
            void confirmDisable();
          }}
        >
          <div className={styles.formField}>
            <label className={styles.formLabel} htmlFor="agent-disable-reason">
              {t('dashboard.agent.action.disableReasonLabel')}
            </label>
            <textarea
              id="agent-disable-reason"
              className={styles.formInput}
              value={reason}
              maxLength={DISABLE_REASON_MAX}
              disabled={busy}
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
          {kernelError !== null ? (
            <ErrorShapeBox titleKey="dashboard.agent.action.errorTitle" shape={kernelError} />
          ) : null}
          <div className={styles.formActions}>
            <button
              type="submit"
              className={`${styles.formButton} ${styles.formButtonPrimary}`}
              disabled={busy}
            >
              {t('dashboard.agent.action.confirm')}
            </button>
            <button
              type="button"
              className={styles.formButton}
              disabled={busy}
              onClick={() => setDisableOpen(false)}
            >
              {t('dashboard.agent.action.cancel')}
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}

/** 详情主体：规范 agentId 已解析，订阅与事件驱动刷新在这一层。 */
function AgentBody(props: {
  agentId: string;
  api: DashboardMountProps['api'];
  hub: DashboardMountProps['hub'];
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const events = useLiveEvents(props.hub, agentOpenInput(props.agentId));
  const detailVersion = eventCount(events, isAgentsRefreshEvent);
  // 日志清单对任何 agent.* / 关联事件都刷新（清单本身就是事件投影）
  const logsVersion = events.length;

  const detail = useApiGet<AgentDetailResponse>(
    props.api,
    `/api/agents/${encodeURIComponent(props.agentId)}`,
    detailVersion,
  );
  const logs = useApiGet<{ agentId: string; events: KernelEvent[]; count: number }>(
    props.api,
    `/api/agents/${encodeURIComponent(props.agentId)}/logs?order=desc&limit=100`,
    logsVersion,
  );

  const agent = detail.data;
  return (
    <>
      <section className={styles.section} aria-label={agent?.name ?? props.agentId}>
        <SectionStatus
          loading={detail.loading}
          errorMessage={detail.error?.message ?? null}
          empty={false}
          emptyKey="dashboard.empty"
        />
        {agent !== null ? (
          <>
            <AgentActionsBar api={props.api} agentId={agent.id} state={agent.state} />
            <dl className={styles.detailList}>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.state')}</dt>
                <dd>
                  <AgentStateBadge state={agent.state} />
                </dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.role')}</dt>
                <dd>{agent.role}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.vendor')}</dt>
                <dd>{agent.vendor}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.model')}</dt>
                <dd>{agent.model ?? t('dashboard.none')}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.cwd')}</dt>
                <dd className={styles.mono}>{agent.cwd}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.team')}</dt>
                <dd>
                  {agent.teamId !== null ? (
                    <button
                      type="button"
                      className={styles.inlineButton}
                      onClick={() => props.onSelect({ kind: 'team', name: agent.teamId! })}
                    >
                      {agent.teamId}
                    </button>
                  ) : (
                    t('dashboard.none')
                  )}
                </dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.project')}</dt>
                <dd>
                  {agent.projectId !== null ? (
                    <button
                      type="button"
                      className={styles.inlineButton}
                      onClick={() => props.onSelect({ kind: 'project', id: agent.projectId! })}
                    >
                      {agent.projectId}
                    </button>
                  ) : (
                    t('dashboard.none')
                  )}
                </dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.pid')}</dt>
                <dd>{agent.pid !== null ? formatNumber(agent.pid) : t('dashboard.agent.noProcess')}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.session')}</dt>
                <dd className={styles.mono}>{agent.sessionId ?? t('dashboard.none')}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.resumeAttempts')}</dt>
                <dd>{formatNumber(agent.resumeAttempts)}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.lastActiveAt')}</dt>
                <dd>{formatDateTime(new Date(agent.lastActiveAt))}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.agent.field.createdAt')}</dt>
                <dd>{formatDateTime(new Date(agent.createdAt))}</dd>
              </div>
            </dl>
            {agent.lastError !== null ? (
              // 最近错误如实展示（内核文本原样直显）
              <p className={styles.error}>
                {t('dashboard.agent.lastError', { message: agent.lastError })}
              </p>
            ) : null}
          </>
        ) : null}
      </section>
      <section className={styles.section} aria-label={t('dashboard.agent.logs.title')}>
        <h3 className={styles.sectionTitle}>
          {t('dashboard.agent.logs.title')}
          {logs.data !== null ? (
            <span className={styles.count}>{formatNumber(logs.data.count)}</span>
          ) : null}
        </h3>
        <SectionStatus
          loading={logs.loading}
          errorMessage={logs.error?.message ?? null}
          empty={logs.data !== null && logs.data.events.length === 0}
          emptyKey="dashboard.agent.logs.empty"
        />
        {logs.data !== null && logs.data.events.length > 0 ? (
          <EventRows events={logs.data.events} />
        ) : null}
      </section>
    </>
  );
}

/** Agent 资源详情页。agentRef 是 agent id 或名称（REST :ref 两者都认）。 */
export function AgentDetail(props: DashboardMountProps & { agentRef: string }) {
  // 先解析规范 id（:ref 可能是名称，WS filter 只认 agentId），解析成功后交给 AgentBody
  const resolve = useApiGet<AgentDetailResponse>(
    props.api,
    `/api/agents/${encodeURIComponent(props.agentRef)}`,
  );
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{resolve.data?.name ?? props.agentRef}</h2>
        {resolve.data !== null ? <span className={styles.mono}>{resolve.data.id}</span> : null}
      </header>
      {resolve.data === null ? (
        <section className={styles.section} aria-label={props.agentRef}>
          <SectionStatus
            loading={resolve.loading}
            errorMessage={resolve.error?.message ?? null}
            empty={false}
            emptyKey="dashboard.empty"
          />
        </section>
      ) : (
        <AgentBody
          agentId={resolve.data.id}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      )}
    </div>
  );
}
