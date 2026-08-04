/**
 * 团队资源详情页（28 号票三档 3B）。
 *
 * 数据面：`GET /api/teams/:name` → 单个 teamView（**带** identityPrompt 全文；
 * 列表投影不带）。团队没有 id——目录名就是标识。
 *
 * 页面上有什么、为什么：
 * - **目录与资产文件路径摆在最上面**：内核显式拒绝 PATCH/PUT（team-routes.ts:302-311），
 *   标题/厂商/模型/身份提示词只能改文件。页面如实指路，不造第二个权威；
 * - **编制区**承载团队管理三件事（加成员 / 移出 / 实例化），每个成员位逐行摊开，
 *   实例可点进 Agent 详情；
 * - **管辖仓库只读**（本波裁决）：`exists` 如实标注，改管辖去编辑 repos.yaml；
 * - **`unmatchedInstances` 必须露出来**（16-api-surface.md §6 硬约束第 6 条）：
 *   挂着本团队却对不上任何成员位的 Agent，藏起来的症状是"团队里三个 Agent 在烧
 *   额度，页面只看到两个"。
 *
 * 实时：`teams:detail:<团队名>` 按 `team_id` 订阅，事件只当刷新铃（编制事件 +
 * Agent 生命周期，判据在 team-actions.teamDetailRefreshVersion），不做乐观更新。
 */
import { useMemo, useState } from 'react';
import { useT, formatNumber } from '../i18n/index.js';
import { useApiGet, useLiveEvents } from '../dashboard/hooks.js';
import { SectionStatus, ToneBadge } from './bits.js';
import {
  InstanceCountLabel,
  InstantiateDialog,
  InstantiateDoneLine,
  MemberAddDialog,
  MemberRemoveButton,
} from './TeamAdmin.js';
import {
  memberRoleMessageKey,
  teamDetailOpenInput,
  teamDetailPath,
  teamDetailRefreshVersion,
  type TeamAgentView,
  type TeamMemberView,
  type TeamView,
} from './team-actions.js';
import type { TeamDetailProps } from './index.js';
import styles from './teams.module.css';

/** 实例小片：可点进 Agent 详情。名称与状态都是内核给的数据，原样展示。 */
function InstanceChip(props: { agent: TeamAgentView; onOpen: () => void }) {
  return (
    <button type="button" className={styles.inlineButton} onClick={props.onOpen}>
      {props.agent.name} {props.agent.state}
    </button>
  );
}

/** 编制里的一行：名字 + 角色 + 厂商 + 模型 + 提示词字数 + 实例 + 两个写动作。 */
function MemberRow(props: {
  api: TeamDetailProps['api'];
  teamName: string;
  member: TeamMemberView;
  memberCount: number;
  onSelect: TeamDetailProps['onSelect'];
  onInstantiate: (memberName: string) => void;
}) {
  const t = useT();
  const { member } = props;
  const roleKey = memberRoleMessageKey(member.role);

  return (
    <div className={styles.row}>
      {/* 成员位名、厂商 id、模型都是人写/产品名词，原样展示 */}
      <span className={styles.rowMain}>{member.name}</span>
      <ToneBadge
        tone={member.role === 'leader' ? 'accent' : 'neutral'}
        label={roleKey === null ? member.role : t(roleKey)}
      />
      <span className={styles.rowMeta}>{member.vendor}</span>
      {member.model !== null ? (
        <span className={styles.rowMeta}>{t('teams.members.modelLabel', { model: member.model })}</span>
      ) : null}
      <span className={styles.rowMeta}>
        {t('teams.members.promptChars', { count: formatNumber(member.promptChars) })}
      </span>

      <span className={styles.rowActions}>
        <button
          type="button"
          className={styles.button}
          onClick={() => props.onInstantiate(member.name)}
        >
          {t('teams.instantiate.button')}
        </button>
        <MemberRemoveButton
          api={props.api}
          teamName={props.teamName}
          memberName={member.name}
          memberCount={props.memberCount}
        />
      </span>

      <span className={styles.rowInstances}>
        <InstanceCountLabel count={member.instances.length} />
        {member.instances.map((agent) => (
          <InstanceChip
            key={agent.id}
            agent={agent}
            onOpen={() => props.onSelect({ kind: 'agent', id: agent.id })}
          />
        ))}
      </span>
    </div>
  );
}

/** 详情主体：团队已解析出来，订阅与写动作挂在这一层。 */
function TeamBody(props: TeamDetailProps & { team: TeamView; loading: boolean; error: string | null }) {
  const t = useT();
  const { team } = props;

  const [addOpen, setAddOpen] = useState(false);
  const [instantiating, setInstantiating] = useState<string | null>(null);
  const [created, setCreated] = useState<TeamAgentView | null>(null);

  const roster = team.members.map((member) => ({ name: member.name, role: member.role }));

  return (
    <>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{team.name}</h2>
        {team.title !== null && team.title !== team.name ? (
          <span className={styles.rowMeta}>{team.title}</span>
        ) : null}
        <span className={styles.headerActions}>
          <button
            type="button"
            className={styles.button}
            onClick={() => props.onSelect({ kind: 'team', name: team.name })}
          >
            {t('teams.detail.openChannel')}
          </button>
          <button
            type="button"
            className={styles.button}
            onClick={() => props.onSelect({ kind: 'library', section: 'teams' })}
          >
            {t('teams.detail.back')}
          </button>
        </span>
      </header>

      <section className={styles.section} aria-label={team.name}>
        <SectionStatus
          loading={props.loading}
          errorMessage={props.error}
          loadingKey="teams.detail.loading"
          errorKey="teams.detail.loadError"
          empty={false}
          emptyKey="teams.list.empty"
        />
        {team.description !== null ? <p className={styles.pageSubtitle}>{team.description}</p> : null}
        <dl className={styles.detailList}>
          <div className={styles.detailRow}>
            <dt>{t('teams.detail.dirLabel')}</dt>
            <dd className={styles.mono}>{team.dir}</dd>
          </div>
          <div className={styles.detailRow}>
            <dt>{t('teams.detail.filesLabel')}</dt>
            {/* 三条路径原样摆出来：改属性的唯一入口就是它们 */}
            <dd className={styles.mono}>
              {team.files.teamYaml}
              <br />
              {team.files.reposYaml}
              <br />
              {team.files.promptsDir}
            </dd>
          </div>
        </dl>
        <p className={styles.note}>{t('teams.detail.readonlyNote')}</p>
      </section>

      <section className={styles.section} aria-label={t('teams.members.title')}>
        <h3 className={styles.sectionTitle}>
          {t('teams.members.title')}
          <span className={styles.sectionCount}>
            {t('teams.members.count', { count: formatNumber(team.memberCount) })}
          </span>
        </h3>

        {team.members.length === 0 ? (
          <p className={styles.empty}>{t('teams.members.empty')}</p>
        ) : (
          <div className={styles.list}>
            {team.members.map((member) => (
              <MemberRow
                key={member.name}
                api={props.api}
                teamName={team.name}
                member={member}
                memberCount={team.memberCount}
                onSelect={props.onSelect}
                onInstantiate={(memberName) => {
                  setCreated(null);
                  setInstantiating(memberName);
                }}
              />
            ))}
          </div>
        )}

        {created !== null ? (
          <InstantiateDoneLine
            agentName={created.name}
            onOpen={() => props.onSelect({ kind: 'agent', id: created.id })}
          />
        ) : null}

        <div className={styles.actionRow}>
          <button
            type="button"
            className={`${styles.button} ${styles.buttonPrimary}`}
            onClick={() => setAddOpen(true)}
          >
            {t('teams.members.add')}
          </button>
        </div>
        {/* 「内核已收下」是写动作的回执，只在各写动作面内部成功后出现——
            常驻在这里就成了误导：没做任何事也告诉人"已收下"（实机抓的） */}
      </section>

      <MemberAddDialog
        api={props.api}
        teamName={team.name}
        existing={roster}
        open={addOpen}
        onClose={() => setAddOpen(false)}
      />
      {instantiating !== null ? (
        <InstantiateDialog
          // key 带成员位名：换一行实例化时表单重挂成白纸，不把上一位的 cwd 带过来
          key={`instantiate:${instantiating}`}
          api={props.api}
          teamName={team.name}
          memberName={instantiating}
          open
          onClose={() => setInstantiating(null)}
          onDone={setCreated}
        />
      ) : null}

      {/* 管辖仓库：本波只读。exists 如实标注——路径不在了要看得出来 */}
      <section className={styles.section} aria-label={t('teams.repos.title')}>
        <h3 className={styles.sectionTitle}>
          {t('teams.repos.title')}
          <span className={styles.sectionCount}>{formatNumber(team.repos.length)}</span>
        </h3>
        {team.repos.length === 0 ? (
          <p className={styles.empty}>{t('teams.repos.empty')}</p>
        ) : (
          <div className={styles.list}>
            {team.repos.map((repo) => (
              <div className={styles.row} key={repo.name}>
                <span className={styles.rowMain}>{repo.name}</span>
                <ToneBadge
                  tone={repo.exists ? 'ok' : 'warn'}
                  label={repo.exists ? t('teams.repos.exists') : t('teams.repos.missing')}
                />
                {repo.description !== null ? (
                  <span className={styles.rowMeta}>{repo.description}</span>
                ) : null}
                <span className={`${styles.mono} ${styles.rowInstances}`}>{repo.path}</span>
              </div>
            ))}
          </div>
        )}
        <p className={styles.note}>{t('teams.repos.readonlyNote')}</p>
      </section>

      {/* 对不上编制的实例：不能省略，也不能合并进编制区 */}
      {team.unmatchedInstances.length > 0 ? (
        <section className={styles.section} aria-label={t('teams.unmatched.title')}>
          <h3 className={styles.sectionTitle}>
            {t('teams.unmatched.title')}
            <span className={styles.sectionCount}>
              {formatNumber(team.unmatchedInstances.length)}
            </span>
          </h3>
          <div className={styles.list}>
            {team.unmatchedInstances.map((agent) => (
              <button
                key={agent.id}
                type="button"
                className={styles.rowButton}
                onClick={() => props.onSelect({ kind: 'agent', id: agent.id })}
              >
                <span className={styles.rowMain}>{agent.name}</span>
                <span className={styles.rowMeta}>{agent.role}</span>
                <span className={styles.rowMeta}>{agent.vendor}</span>
                <span className={styles.rowMeta}>{agent.state}</span>
                <span className={`${styles.mono} ${styles.rowInstances}`}>{agent.cwd}</span>
              </button>
            ))}
          </div>
          <p className={styles.warnNote}>{t('teams.unmatched.note')}</p>
        </section>
      ) : null}
    </>
  );
}

export function TeamDetail(props: TeamDetailProps) {
  const events = useLiveEvents(props.hub, teamDetailOpenInput(props.teamName));
  const version = useMemo(() => teamDetailRefreshVersion(events), [events]);
  const detail = useApiGet<TeamView>(props.api, teamDetailPath(props.teamName), version);

  return (
    <div className={styles.page}>
      {detail.data === null ? (
        <>
          <header className={styles.pageHeader}>
            <h2 className={styles.pageTitle}>{props.teamName}</h2>
          </header>
          <section className={styles.section} aria-label={props.teamName}>
            <SectionStatus
              loading={detail.loading}
              errorMessage={detail.error?.message ?? null}
              loadingKey="teams.detail.loading"
              errorKey="teams.detail.loadError"
              empty={false}
              emptyKey="teams.list.empty"
            />
          </section>
        </>
      ) : (
        <TeamBody
          team={detail.data}
          // 重拉失败不抹掉快照：错误与内容并排展示
          loading={detail.loading}
          error={detail.error?.message ?? null}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
          teamName={props.teamName}
        />
      )}
    </div>
  );
}
