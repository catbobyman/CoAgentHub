/**
 * 资源库 Teams 清单页（28 号票三档 3B）。
 *
 * 数据面：`GET /api/teams` → `{teams, broken, count}`。**无分页、无过滤**——
 * query 是空 strictObject（team-routes.ts:161），多拼一个参数就是 400，所以这里
 * 既没有筛选条也没有"加载更多"：不是省了，是内核这一档就不分页。`count` 也没有
 * "本页 vs 总数"的二义（:170 就是 `views.length`）。
 *
 * **broken 必须如实展示**（16-api-surface.md §6 硬约束第 6 条）：读不进来的团队
 * 目录还在，只是 team.yaml 读不出来。藏起来的症状是"我明明建了这个团队，列表里
 * 没有"，而人不知道该去哪一行找错。3B 之前的内联实现守着这条，改造不得丢。
 *
 * WS 订阅只当刷新铃：编制类 `team.*` 事件到达即重拉（不做乐观更新）。
 */
import { useMemo, useState } from 'react';
import { useT, formatNumber } from '../i18n/index.js';
import { useApiGet, useLiveEvents } from '../dashboard/hooks.js';
import { SectionStatus } from './bits.js';
import { TeamCreateDialog } from './TeamCreateDialog.js';
import {
  teamInstanceCount,
  teamsListOpenInput,
  teamsListPath,
  teamsListRefreshVersion,
  type TeamListResponse,
} from './team-actions.js';
import type { TeamsMountProps } from './index.js';
import styles from './teams.module.css';

export function TeamsLibrary(props: TeamsMountProps) {
  const t = useT();
  const [createOpen, setCreateOpen] = useState(false);

  const events = useLiveEvents(props.hub, teamsListOpenInput());
  const version = useMemo(() => teamsListRefreshVersion(events), [events]);
  const list = useApiGet<TeamListResponse>(props.api, teamsListPath(), version);

  const teams = list.data?.teams ?? null;
  const broken = list.data?.broken ?? [];

  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{t('shell.library.teams')}</h2>
        {list.data !== null ? (
          <span className={styles.count}>
            {t('teams.list.count', { count: formatNumber(list.data.count) })}
          </span>
        ) : null}
        <span className={styles.headerActions}>
          <button
            type="button"
            className={`${styles.button} ${styles.buttonPrimary}`}
            onClick={() => setCreateOpen(true)}
          >
            {t('teams.create.button')}
          </button>
        </span>
      </header>

      {/* 弹窗挂页内：触发点在本页，不必占用 Shell 的弹窗槽位（同 AgentsLibrary） */}
      <TeamCreateDialog
        api={props.api}
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onSelect={props.onSelect}
      />

      <p className={styles.pageSubtitle}>{t('teams.list.hint')}</p>

      <section className={styles.section} aria-label={t('shell.library.teams')}>
        <SectionStatus
          loading={list.loading && list.data === null}
          errorMessage={list.error?.message ?? null}
          loadingKey="teams.list.loading"
          errorKey="teams.list.loadError"
          empty={teams !== null && teams.length === 0}
          emptyKey="teams.list.empty"
        />

        {teams !== null && teams.length > 0 ? (
          <div className={styles.list}>
            {teams.map((team) => (
              <button
                key={team.name}
                type="button"
                className={styles.rowButton}
                aria-label={t('teams.list.open', { name: team.name })}
                onClick={() => props.onSelect({ kind: 'team-detail', name: team.name })}
              >
                {/* 团队名与显示名都是人写的文本，原样展示 */}
                <span className={styles.rowMain}>{team.name}</span>
                {team.title !== null && team.title !== team.name ? (
                  <span className={styles.rowMeta}>{team.title}</span>
                ) : null}
                <span className={styles.rowMeta}>
                  {t('teams.list.memberCount', { count: formatNumber(team.memberCount) })}
                </span>
                <span className={styles.rowMeta}>
                  {t('teams.list.instanceCount', {
                    count: formatNumber(teamInstanceCount(team)),
                  })}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </section>

      {/* 读坏的团队单独一块：与 teams 并列，不合并、不省略 */}
      {broken.length > 0 ? (
        <section className={styles.section} aria-label={t('teams.broken.title', { count: broken.length })}>
          <h3 className={styles.sectionTitle}>
            {t('teams.broken.title', { count: formatNumber(broken.length) })}
          </h3>
          <div className={styles.list}>
            {broken.map((item) => (
              <p key={item.name} className={styles.error}>
                {/* name / code / message 全是内核给的数据，原样展示 */}
                {t('teams.broken.item', {
                  name: item.name,
                  code: item.code,
                  message: item.message,
                })}
                <br />
                <span className={styles.mono}>{item.dir}</span>
              </p>
            ))}
          </div>
          <p className={styles.note}>{t('teams.broken.hint')}</p>
        </section>
      ) : null}
    </div>
  );
}
