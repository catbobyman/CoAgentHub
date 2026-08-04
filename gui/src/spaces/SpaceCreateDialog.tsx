/**
 * 新建协作空间弹窗（28 号票三档 3B；shell/Dialog 原语承载）。
 *
 * ## 只有两个字段，这是内核定的
 *
 * `createSpaceSchema` 收 `title` / `actor?` / `members?` / `idempotencyKey?`，
 * **没有 kind / status / origin**（schemas.ts:626-640 明写理由）：人显式建的空间
 * 恒为会话空间，状态只能经 /freeze、/unfreeze 迁移。所以屏上给"类型"或"初始状态"
 * 的选择器都是在虚构一个内核不认的参数——strictObject 下多传一个键就是 400。
 *
 * ## 候选池与 broken 团队
 *
 * 候选照 MemberAdmin.tsx 的做法两批一起拉（`/api/agents` + `/api/teams`），
 * **broken 团队不得省略**（16-api-surface.md §6 硬约束 6）：读坏的团队资产必须
 * 能被看见，否则"我的团队怎么不在候选里"就成了一个无从查起的问题。
 *
 * ## 不做乐观更新
 *
 * 提交走既有的 runSpaceWrite 通道；成功后直接 onSelect 进新空间，清单页由
 * `space.*` 事件驱动重拉。失败原样展示内核错误体，表单内容保留。
 */
import { useEffect, useState } from 'react';
import type { ApiErrorShape } from '../api/contract.js';
import { toErrorShape } from '../api/client.js';
import { errorText } from '../api/error-text.js';
import { useT, formatNumber } from '../i18n/index.js';
import { ErrorShapeBox } from '../create/bits.js';
import { Dialog } from '../shell/Dialog.js';
import { ToneBadge } from './bits.js';
import { runSpaceWrite } from './space-write.js';
import {
  SPACE_TITLE_MAX,
  createSpaceRequest,
  memberCandidates,
  memberKey,
  spaceMemberTypeMessageKey,
  spaceTitleValid,
  type MemberCandidate,
  type SpaceCreatedResponse,
  type SpaceMemberRef,
} from './spaces-logic.js';
import type { SpaceCreateDialogProps } from './types.js';
import styles from './spaces.module.css';

/** `/api/agents` 的最小投影（同 MemberAdmin 的候选池）。 */
interface AgentListResponse {
  agents: { id: string; name: string }[];
}

/** `/api/teams`：broken 与 teams 同级返回，**两个都要用**。 */
interface TeamListResponse {
  teams: { name: string }[];
  broken: { name: string; code: string; message: string }[];
}

interface CandidatePool {
  candidates: MemberCandidate[];
  broken: TeamListResponse['broken'];
}

export function SpaceCreateDialog(props: SpaceCreateDialogProps) {
  const t = useT();
  const { api, open, onClose, onSelect } = props;

  const [title, setTitle] = useState('');
  const [picked, setPicked] = useState<SpaceMemberRef[]>([]);
  const [pool, setPool] = useState<CandidatePool | null>(null);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<ApiErrorShape | null>(null);

  const submittable = spaceTitleValid(title);
  const pickedKeys = new Set(picked.map(memberKey));

  // 候选按需拉（弹窗打开才问），Agent 与团队两批一起
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void Promise.all([
      api.get<AgentListResponse>('/api/agents'),
      api.get<TeamListResponse>('/api/teams'),
    ]).then(
      ([agentList, teamList]) => {
        if (cancelled) return;
        setPool({
          // 新空间还没有成员，去重基准为空；创建者由内核恒加入（service.ts:1617）
          candidates: memberCandidates({
            agents: agentList.agents,
            teams: teamList.teams,
            knownMembers: [],
          }),
          broken: teamList.broken,
        });
        setPoolError(null);
      },
      (error: unknown) => {
        if (!cancelled) setPoolError(errorText(error));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, open]);

  function toggle(member: SpaceMemberRef): void {
    const key = memberKey(member);
    setPicked((previous) =>
      previous.some((item) => memberKey(item) === key)
        ? previous.filter((item) => memberKey(item) !== key)
        : [...previous, member],
    );
  }

  async function submit(): Promise<void> {
    if (busy || !submittable) return;
    setBusy(true);
    setWriteError(null);
    try {
      const created = await runSpaceWrite<SpaceCreatedResponse>(
        api,
        createSpaceRequest({ title, members: picked }),
      );
      // 成功即清空表单再收弹窗——下次打开是一张白纸；失败分支不清，内容保留
      setTitle('');
      setPicked([]);
      onSelect({ kind: 'space', id: created.space.id });
      onClose();
    } catch (error: unknown) {
      // 错误体原样还原而不是只留一行 message：建空间的 400 把「哪个 memberRef
      // 解析不出来」放在 details 里，丢掉它人就只知道"失败了"却不知道是哪一个
      setWriteError(toErrorShape(error));
    } finally {
      setBusy(false);
    }
  }

  const agentCandidates = pool?.candidates.filter((item) => item.member.type === 'agent') ?? [];
  const teamCandidates = pool?.candidates.filter((item) => item.member.type === 'team') ?? [];

  function candidateButton(candidate: MemberCandidate) {
    const key = memberKey(candidate.member);
    const selected = pickedKeys.has(key);
    return (
      <button
        key={key}
        type="button"
        className={selected ? `${styles.candidate} ${styles.candidateSelected}` : styles.candidate}
        aria-pressed={selected}
        disabled={busy}
        onClick={() => toggle(candidate.member)}
      >
        {/* 名称是人/内核写的文本，原样展示 */}
        <span className={styles.rowMain}>{candidate.label}</span>
        <ToneBadge tone="neutral" label={t(spaceMemberTypeMessageKey(candidate.member.type))} />
        <span className={styles.mono}>{key}</span>
      </button>
    );
  }

  return (
    <Dialog open={open} title={t('spaces.create.title')} onClose={onClose}>
      <form
        className={styles.dialogForm}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.dialogField}>
          <label className={styles.filterLabel} htmlFor="space-create-title">
            {t('spaces.create.titleLabel')}
          </label>
          <input
            id="space-create-title"
            className={styles.textInput}
            value={title}
            maxLength={SPACE_TITLE_MAX}
            disabled={busy}
            required
            onChange={(event) => setTitle(event.target.value)}
          />
          <p className={styles.note}>{t('spaces.create.titleHint')}</p>
        </div>

        <div className={styles.dialogField}>
          <span className={styles.filterLabel}>{t('spaces.create.membersLabel')}</span>
          <p className={styles.note}>{t('spaces.create.membersHint')}</p>

          {poolError !== null ? (
            <p className={styles.error}>{t('spaces.create.candidatesError', { message: poolError })}</p>
          ) : null}
          {pool === null && poolError === null ? (
            <p className={styles.loading}>{t('spaces.create.candidatesLoading')}</p>
          ) : null}

          {pool !== null && pool.candidates.length === 0 ? (
            <p className={styles.empty}>{t('spaces.create.noCandidates')}</p>
          ) : null}

          {agentCandidates.length > 0 ? (
            <>
              <span className={styles.filterLabel}>{t('spaces.create.agentsGroup')}</span>
              <div className={styles.candidateGrid}>{agentCandidates.map(candidateButton)}</div>
            </>
          ) : null}

          {teamCandidates.length > 0 ? (
            <>
              <span className={styles.filterLabel}>{t('spaces.create.teamsGroup')}</span>
              <div className={styles.candidateGrid}>{teamCandidates.map(candidateButton)}</div>
            </>
          ) : null}

          {/* broken 团队不能省略：读坏的团队资产必须能被看见 */}
          {pool !== null && pool.broken.length > 0 ? (
            <div>
              <p className={styles.note}>
                {t('spaces.candidates.brokenTeams', { count: formatNumber(pool.broken.length) })}
              </p>
              {pool.broken.map((item) => (
                <p key={item.name} className={styles.error}>
                  {t('spaces.candidates.brokenItem', {
                    name: item.name,
                    code: item.code,
                    message: item.message,
                  })}
                </p>
              ))}
            </div>
          ) : null}
        </div>

        {/* 内核只有 freeze 没有删除——建之前说清楚 */}
        <p className={styles.truncated}>{t('spaces.create.irreversibleNote')}</p>

        {writeError !== null ? (
          <ErrorShapeBox titleKey="spaces.create.errorTitle" shape={writeError} />
        ) : null}

        <div className={styles.actionRow}>
          <button
            type="submit"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={busy || !submittable}
          >
            {busy ? t('spaces.create.pending') : t('spaces.create.submit')}
          </button>
          <button type="button" className={styles.button} disabled={busy} onClick={onClose}>
            {t('spaces.create.cancel')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
