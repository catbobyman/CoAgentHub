/**
 * 新建团队弹窗（28 号票三档 3B；shell/Dialog 原语承载，形态照 AgentCreateDialog）。
 *
 * ## 这个表单为什么这么"啰嗦"
 *
 * 内核建团队是**建目录在前、校验在后**，而且没有删团队端点。一次会被 400 的提交
 * 仍然会在磁盘上留下目录，改完再提交撞到的是 409——用户被自己没建成的半成品锁死。
 * 所以提交按钮在草稿过不了 {@link teamCreateProblem} 之前一律是灰的，理由就写在
 * 按钮上方；`teams.create.irreversibleNote` 也不是客套话，它说的是"建了收不回"。
 *
 * 成员编制是动态行（至少一行）：空 `members` 会被服务层静默回落成 `worker1`，
 * 那是用户没建过的成员。model / 身份提示词 / 管辖仓库都不在这里——它们的唯一权威
 * 是团队目录里的文件，详情页会把路径摆出来指路。
 */
import { useState } from 'react';
import { errorText } from '../api/error-text.js';
import { useT } from '../i18n/index.js';
import { Dialog } from '../shell/Dialog.js';
import type { ApiClient } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import {
  MEMBER_NAME_MAX,
  TEAM_DESCRIPTION_MAX,
  TEAM_MEMBERS_MAX,
  TEAM_NAME_MAX,
  TEAM_MEMBER_ROLES,
  TEAM_TITLE_MAX,
  VENDOR_IDS,
  createTeamRequest,
  emptyMemberDraft,
  memberRoleMessageKey,
  teamCreateProblem,
  type MemberDraft,
  type TeamMemberRole,
  type TeamView,
  type VendorId,
} from './team-actions.js';
import { runTeamWrite } from './team-write.js';
import styles from './teams.module.css';

export function TeamCreateDialog(props: {
  api: ApiClient;
  open: boolean;
  onClose: () => void;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [members, setMembers] = useState<MemberDraft[]>([emptyMemberDraft()]);
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);

  const draft = { name, title, description, members };
  const problem = teamCreateProblem(draft);

  function patchMember(index: number, patch: Partial<MemberDraft>): void {
    setMembers((previous) =>
      previous.map((member, at) => (at === index ? { ...member, ...patch } : member)),
    );
  }

  async function submit(): Promise<void> {
    if (busy || problem !== null) return;
    setBusy(true);
    setWriteError(null);
    try {
      const team = await runTeamWrite<TeamView>(props.api, createTeamRequest(draft));
      // 成功即清空表单再收弹窗——下次打开是一张白纸；失败分支不清，内容保留
      setName('');
      setTitle('');
      setDescription('');
      setMembers([emptyMemberDraft()]);
      // 内核 201 回的是完整 teamView，取 name 直接进详情页
      props.onSelect({ kind: 'team-detail', name: team.name });
      props.onClose();
    } catch (error: unknown) {
      // 内核的中文错误体原样展示（它已经指明了正确写法）
      setWriteError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={props.open} title={t('teams.create.title')} onClose={props.onClose}>
      <form
        className={styles.formGrid}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="team-create-name">
            {t('teams.create.nameLabel')}
          </label>
          <input
            id="team-create-name"
            className={`${styles.formInput} ${styles.mono}`}
            value={name}
            maxLength={TEAM_NAME_MAX}
            disabled={busy}
            required
            onChange={(event) => setName(event.target.value)}
          />
          <p className={styles.formHint}>{t('teams.create.nameHint')}</p>
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="team-create-title">
            {t('teams.create.titleLabel')}
          </label>
          <input
            id="team-create-title"
            className={styles.formInput}
            value={title}
            maxLength={TEAM_TITLE_MAX}
            disabled={busy}
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor="team-create-desc">
            {t('teams.create.descLabel')}
          </label>
          <input
            id="team-create-desc"
            className={styles.formInput}
            value={description}
            maxLength={TEAM_DESCRIPTION_MAX}
            disabled={busy}
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>

        <div className={styles.formField}>
          <span className={styles.formLabel}>{t('teams.create.membersTitle')}</span>
          <p className={styles.formHint}>{t('teams.create.membersHint')}</p>
          <div className={styles.memberDraftList}>
            {members.map((member, index) => (
              // 行的身份就是它的位置：成员位名可以为空、可以重复到被拦下，
              // 用名字当 key 会在用户逐字输入时把整行重挂、光标丢失
              <div className={styles.memberDraftRow} key={index}>
                <input
                  className={`${styles.formInput} ${styles.mono}`}
                  value={member.name}
                  maxLength={MEMBER_NAME_MAX}
                  disabled={busy}
                  aria-label={t('teams.create.memberNameLabel')}
                  placeholder={t('teams.create.memberNameLabel')}
                  onChange={(event) => patchMember(index, { name: event.target.value })}
                />
                <select
                  className={styles.formInput}
                  value={member.role}
                  disabled={busy}
                  aria-label={t('teams.create.memberRoleLabel')}
                  onChange={(event) =>
                    patchMember(index, { role: event.target.value as TeamMemberRole })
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
                <select
                  className={styles.formInput}
                  value={member.vendor}
                  disabled={busy}
                  aria-label={t('teams.create.memberVendorLabel')}
                  onChange={(event) =>
                    patchMember(index, { vendor: event.target.value as VendorId })
                  }
                >
                  {/* 厂商 id 是产品名词，原样展示 */}
                  {VENDOR_IDS.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className={styles.button}
                  // 至少留一行：删到零会让 payload 的 members 变空数组，
                  // 而空数组会被服务层回落成一个用户没建过的 worker1
                  disabled={busy || members.length <= 1}
                  aria-label={t('teams.create.memberRemove')}
                  onClick={() => setMembers((previous) => previous.filter((_, at) => at !== index))}
                >
                  {t('teams.create.memberRemove')}
                </button>
              </div>
            ))}
          </div>
          <div className={styles.actionRow}>
            <button
              type="button"
              className={styles.button}
              disabled={busy || members.length >= TEAM_MEMBERS_MAX}
              onClick={() => setMembers((previous) => [...previous, emptyMemberDraft()])}
            >
              {t('teams.create.memberAdd')}
            </button>
          </div>
        </div>

        <p className={styles.formHint}>{t('teams.create.reposNote')}</p>
        {/* 建了收不回：这句必须在按钮上方，而且不是脚注灰 */}
        <p className={styles.warnNote}>{t('teams.create.irreversibleNote')}</p>

        {/* 提交前的拦截理由：说清楚灰按钮是为什么灰的 */}
        {problem !== null ? <p className={styles.error}>{t(problem.key, problem.params)}</p> : null}
        {writeError !== null ? <p className={styles.error}>{writeError}</p> : null}

        <div className={styles.formActions}>
          <button
            type="submit"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={busy || problem !== null}
          >
            {busy ? t('teams.write.pending') : t('teams.create.submit')}
          </button>
          <button type="button" className={styles.button} disabled={busy} onClick={props.onClose}>
            {t('teams.create.cancel')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
