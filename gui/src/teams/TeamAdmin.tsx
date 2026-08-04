/**
 * 团队管理的三个写动作面（28 号票三档 3B）：加成员 / 移出编制 / 按模板实例化。
 * 形态照 spaces/MemberAdmin.tsx——本文件**不判**"能不能做"，只按 team-actions.ts
 * 的判定结果决定画不画、灰不灰。
 *
 * ## 不做乐观更新
 *
 * 提交成功只显示"内核收下了"，编制清单等 `team.*` 事件到达后重拉。被拒绝时
 * **原样展示内核错误体**——内核的中文错误里已经写清了正确入口（比如"最后一个成员
 * 移不掉，要弃用整个团队请直接删目录"、"一个团队只能有一个活着的 Leader"）。
 *
 * ## 移出成员之后有两件事不会发生
 *
 * 提示词文件保留、已起的实例继续活着（team-routes.ts:265-269）。内核把
 * `promptFileKept` 与 `liveInstances` 一起返回就是要调用方说出来——不说的话人会
 * 以为移出成员顺带把 Agent 也收了，然后带着这个误解去看额度账单。
 */
import { useState } from 'react';
import type { ApiClient } from '../api/contract.js';
import { errorText } from '../api/error-text.js';
import { useT, formatNumber } from '../i18n/index.js';
import { Dialog } from '../shell/Dialog.js';
import {
  CWD_MAX,
  INSTANCE_NAME_MAX,
  MEMBER_NAME_MAX,
  TEAM_MEMBER_ROLES,
  VENDOR_IDS,
  addMemberRequest,
  canRemoveMember,
  emptyMemberDraft,
  instantiateProblem,
  instantiateRequest,
  memberAddProblem,
  memberRoleMessageKey,
  removeMemberRequest,
  type InstantiateDraft,
  type InstantiateResponse,
  type MemberDraft,
  type RemoveMemberResponse,
  type TeamAgentView,
  type TeamMemberRole,
  type VendorId,
} from './team-actions.js';
import { runTeamWrite } from './team-write.js';
import styles from './teams.module.css';

// ---------------------------------------------------------------------------
// 逐行的「移出编制」（两步确认）
// ---------------------------------------------------------------------------

/**
 * 移出一名成员位。
 *
 * `memberCount === 1` 时**不给按钮**（内核会拒，service.ts:716-724），而不是给了
 * 再让用户撞一次——后者是把内核的规则复制到用户的试错里。理由用
 * `teams.members.lastOneNote` 说出来，不留白。
 */
export function MemberRemoveButton(props: {
  api: ApiClient;
  teamName: string;
  memberName: string;
  memberCount: number;
}) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<RemoveMemberResponse | null>(null);

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const result = await runTeamWrite<RemoveMemberResponse>(
        props.api,
        removeMemberRequest(props.teamName, props.memberName),
      );
      setDone(result);
      setArmed(false);
    } catch (writeError: unknown) {
      setError(errorText(writeError));
    } finally {
      setBusy(false);
    }
  }

  // 最后一名成员**不给按钮**，理由说出来（判据 canRemoveMember，内核 service.ts:716）
  if (!canRemoveMember(props.memberCount)) {
    return <span className={styles.note}>{t('teams.members.lastOneNote')}</span>;
  }

  if (done !== null) {
    return (
      <span className={styles.rowInstances}>
        {/* 保留的提示词文件路径是内核给的相对路径，原样展示 */}
        <span className={styles.noticeLine}>
          {t('teams.members.removedNote', { name: done.removed, file: done.promptFileKept })}
        </span>
        {done.liveInstances.length > 0 ? (
          <span className={styles.warnNote}>
            {t('teams.members.removedLive', {
              names: done.liveInstances.map((agent) => agent.name).join(' '),
            })}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <>
      {armed ? (
        <>
          <button
            type="button"
            className={`${styles.button} ${styles.buttonDanger}`}
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? t('teams.write.pending') : t('teams.members.removeConfirm')}
          </button>
          <button
            type="button"
            className={styles.button}
            disabled={busy}
            onClick={() => {
              setArmed(false);
              setError(null);
            }}
          >
            {t('teams.members.removeCancel')}
          </button>
        </>
      ) : (
        <button type="button" className={styles.button} onClick={() => setArmed(true)}>
          {t('teams.members.remove')}
        </button>
      )}
      {armed ? <span className={styles.note}>{t('teams.members.removeNote')}</span> : null}
      {error !== null ? <span className={styles.error}>{error}</span> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// 加成员弹窗
// ---------------------------------------------------------------------------

/**
 * 往已有团队加一名成员位。
 *
 * 重名与双 Leader 在提交前拦：内核 `addMember` 改完 team.yaml 会重新读回校验，
 * 撞上这两条一样是 400——只是这次坏掉的是**已有团队的 team.yaml**，比新目录更疼。
 */
export function MemberAddDialog(props: {
  api: ApiClient;
  teamName: string;
  existing: readonly { name: string; role: string }[];
  open: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<MemberDraft>(emptyMemberDraft());
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);

  const problem = memberAddProblem(draft, props.existing);

  async function submit(): Promise<void> {
    if (busy || problem !== null) return;
    setBusy(true);
    setWriteError(null);
    try {
      await runTeamWrite(props.api, addMemberRequest(props.teamName, draft));
      // 不做乐观更新：编制清单等 team.member.added 事件驱动重拉
      setDraft(emptyMemberDraft());
      props.onClose();
    } catch (error: unknown) {
      setWriteError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={props.open} title={t('teams.members.addTitle')} onClose={props.onClose}>
      <form
        className={styles.formGrid}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="team-member-add-name">
            {t('teams.create.memberNameLabel')}
          </label>
          <input
            id="team-member-add-name"
            className={`${styles.formInput} ${styles.mono}`}
            value={draft.name}
            maxLength={MEMBER_NAME_MAX}
            disabled={busy}
            required
            onChange={(event) => setDraft((previous) => ({ ...previous, name: event.target.value }))}
          />
          <p className={styles.formHint}>{t('teams.create.nameHint')}</p>
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="team-member-add-role">
            {t('teams.create.memberRoleLabel')}
          </label>
          <select
            id="team-member-add-role"
            className={styles.formInput}
            value={draft.role}
            disabled={busy}
            onChange={(event) =>
              setDraft((previous) => ({ ...previous, role: event.target.value as TeamMemberRole }))
            }
          >
            {TEAM_MEMBER_ROLES.map((role) => {
              const key = memberRoleMessageKey(role);
              return (
                <option key={role} value={role}>
                  {key === null ? role : t(key)}
                </option>
              );
            })}
          </select>
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="team-member-add-vendor">
            {t('teams.create.memberVendorLabel')}
          </label>
          <select
            id="team-member-add-vendor"
            className={styles.formInput}
            value={draft.vendor}
            disabled={busy}
            onChange={(event) =>
              setDraft((previous) => ({ ...previous, vendor: event.target.value as VendorId }))
            }
          >
            {/* 厂商 id 是产品名词，原样展示 */}
            {VENDOR_IDS.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </div>

        {problem !== null ? <p className={styles.error}>{t(problem.key, problem.params)}</p> : null}
        {writeError !== null ? <p className={styles.error}>{writeError}</p> : null}

        <div className={styles.formActions}>
          <button
            type="submit"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={busy || problem !== null}
          >
            {busy ? t('teams.write.pending') : t('teams.members.addSubmit')}
          </button>
          <button type="button" className={styles.button} disabled={busy} onClick={props.onClose}>
            {t('teams.create.cancel')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 实例化弹窗
// ---------------------------------------------------------------------------

/**
 * 把一个成员位实例化成真的 Agent。
 *
 * 两条本地闸门：
 * - **cwd 必须是完整绝对路径**——`instantiateSchema.cwd`（team-routes.ts:74）漏了
 *   同类字段都有的绝对路径 refine，相对路径会按守护进程自己的 cwd 解析后永久落库；
 * - **Agent 名留空用默认 `<团队>-<成员位>`**，所以同一成员位起第二个必须自己填名字，
 *   否则撞上第一个实例的 Agent 名（409）。这句写在字段提示里。
 *
 * 还有一条**故意不在本地判**：Leader 成员位已有活着的实例时内核会拒
 * （service.ts:812 assertNoLiveLeader，真正的执法者是迁移 009 的唯一索引）。
 * 本地要判就得先问一次"有没有活着的 Leader"，那是把内核索引的语义抄到 GUI 里；
 * 内核的错误体已经把冲突的实例名列出来了，如实展示比抄一份判据可靠。
 */
export function InstantiateDialog(props: {
  api: ApiClient;
  teamName: string;
  memberName: string;
  open: boolean;
  onClose: () => void;
  onDone: (agent: TeamAgentView) => void;
}) {
  const t = useT();
  const [name, setName] = useState('');
  const [cwd, setCwd] = useState('');
  const [autoStart, setAutoStart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);

  const draft: InstantiateDraft = { member: props.memberName, name, cwd, autoStart };
  const problem = instantiateProblem(draft);

  async function submit(): Promise<void> {
    if (busy || problem !== null) return;
    setBusy(true);
    setWriteError(null);
    try {
      const result = await runTeamWrite<InstantiateResponse>(
        props.api,
        instantiateRequest(props.teamName, draft),
      );
      setName('');
      setCwd('');
      setAutoStart(true);
      props.onDone(result.agent);
      props.onClose();
    } catch (error: unknown) {
      setWriteError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={props.open}
      title={t('teams.instantiate.title', { member: props.memberName })}
      onClose={props.onClose}
    >
      <form
        className={styles.formGrid}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="team-instantiate-name">
            {t('teams.instantiate.nameLabel')}
          </label>
          <input
            id="team-instantiate-name"
            className={`${styles.formInput} ${styles.mono}`}
            value={name}
            maxLength={INSTANCE_NAME_MAX}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
          <p className={styles.formHint}>{t('teams.instantiate.nameHint')}</p>
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="team-instantiate-cwd">
            {t('teams.instantiate.cwdLabel')}
          </label>
          <input
            id="team-instantiate-cwd"
            className={`${styles.formInput} ${styles.mono}`}
            value={cwd}
            maxLength={CWD_MAX}
            disabled={busy}
            required
            onChange={(event) => setCwd(event.target.value)}
          />
          <p className={styles.formHint}>{t('teams.instantiate.cwdHint')}</p>
        </div>

        <label className={styles.formCheckboxRow}>
          <input
            type="checkbox"
            checked={autoStart}
            disabled={busy}
            onChange={(event) => setAutoStart(event.target.checked)}
          />
          {t('teams.instantiate.autoStart')}
        </label>
        <p className={styles.formHint}>{t('teams.instantiate.autoStartHint')}</p>

        {problem !== null ? <p className={styles.error}>{t(problem.key, problem.params)}</p> : null}
        {writeError !== null ? <p className={styles.error}>{writeError}</p> : null}

        <div className={styles.formActions}>
          <button
            type="submit"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={busy || problem !== null}
          >
            {busy ? t('teams.write.pending') : t('teams.instantiate.submit')}
          </button>
          <button type="button" className={styles.button} disabled={busy} onClick={props.onClose}>
            {t('teams.create.cancel')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** 实例化成功后的落地提示：给出「查看这个 Agent」的出口，不自动跳走。 */
export function InstantiateDoneLine(props: {
  agentName: string;
  onOpen: () => void;
}) {
  const t = useT();
  return (
    <p className={styles.noticeLine}>
      {t('teams.instantiate.done', { name: props.agentName })}{' '}
      <button type="button" className={styles.inlineButton} onClick={props.onOpen}>
        {t('teams.instantiate.openAgent')}
      </button>
    </p>
  );
}

/** 实例计数（编制行右侧的小注）。formatNumber 走 i18n，不手拼数字。 */
export function InstanceCountLabel(props: { count: number }) {
  const t = useT();
  return (
    <span className={styles.rowMeta}>
      {props.count === 0
        ? t('teams.members.noInstance')
        : t('teams.members.instances', { count: formatNumber(props.count) })}
    </span>
  );
}
