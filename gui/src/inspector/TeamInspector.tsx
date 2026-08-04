/**
 * TeamInspector（28 号票三档 3B）：选中对象是团队频道时的检查器右栏。
 *
 * 频道时间流回答"这个团队在说什么"，右栏回答"说话的是哪些人、他们管着哪些仓"。
 * 三个区，**全只读、零控制按钮**；顶部那个「查看团队详情」是导航（要改编制就去
 * 团队详情页，Inspector.tsx 头注释）：
 *
 * 1. 编制：GET /api/teams/:name 的 members。**成员位是槽、instances 才是活人**
 *    （room-logic.ts mentionOptionsOf 的同款判据）——每行标出实例数或"未实例化"，
 *    实例可点进它的 Agent 详情页。
 * 2. 管辖范围：repos 逐条。`exists` 是内核现算的"路径此刻在不在"，**必须展示**：
 *    路径没了却不说，等于让人对着一个空目录派单。
 * 3. 不在编制内的实例：`unmatchedInstances` 必须露出来——藏起来的症状是
 *    "团队里明明有三个 Agent 在烧额度，只看到两个"（内核作者在 team-routes.ts
 *    的同一处也写下了这句）。
 *
 * 取数：GET /api/teams/:name，**一个查询参数都不许带**（内核 query schema 是空的
 * strictObject，带任何参数直接 400）。订阅 filter {teamId: 团队名}——
 * AgentRecord.teamId 存的就是团队名，team.* 与 agent.lifecycle.* 都挂得上。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, formatNumber } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import type { TaskStatusTone } from '../store/task-status.js';
import {
  agentStateView,
  isTeamRefreshEvent,
  refreshVersion,
  teamDetailPath,
  teamRepoRows,
  teamSlotRows,
  teamSubscriptionId,
  type TeamInstanceLike,
  type TeamMemberLike,
  type TeamRepoLike,
} from './inspector-logic.js';
import styles from './inspector.module.css';

const NO_EVENTS: readonly KernelEvent[] = [];

const TONE_BADGE_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.badgeAccent ?? '',
  warn: styles.badgeWarn ?? '',
  ok: styles.badgeOk ?? '',
  danger: styles.badgeDanger ?? '',
};

// ---------------------------------------------------------------------------
// 响应形状（只声明用到的字段；teamView / memberView / agentView 的子集）
// ---------------------------------------------------------------------------

interface TeamDetailResponse {
  name: string;
  members: TeamMemberLike[];
  memberCount: number;
  repos: TeamRepoLike[];
  unmatchedInstances: TeamInstanceLike[];
}

export interface TeamInspectorProps {
  teamName: string;
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export function TeamInspector(props: TeamInspectorProps) {
  const t = useT();
  const { teamName, api, hub, onSelect } = props;
  const subscriptionId = teamSubscriptionId(teamName);

  useEffect(() => {
    hub.open({ id: subscriptionId, filter: { teamId: teamName }, since: null });
    return () => hub.close(subscriptionId);
  }, [hub, teamName, subscriptionId]);

  const state = useSyncExternalStore(hub.subscribe, hub.getState);
  const events = state.subscriptions[subscriptionId]?.events ?? NO_EVENTS;
  const version = useMemo(() => refreshVersion(events, isTeamRefreshEvent), [events]);

  const [team, setTeam] = useState<TeamDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<TeamDetailResponse>(teamDetailPath(teamName))
      .then((loaded) => {
        if (cancelled) return;
        setTeam(loaded);
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(errorText(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [api, teamName, version]);

  const slots = team !== null ? teamSlotRows(team.members) : [];
  const repos = team !== null ? teamRepoRows(team.repos) : [];
  const unmatched = team?.unmatchedInstances ?? [];

  /** 实例行：名字 + 状态徽章，点进它的 Agent 详情页（导航，不是控制）。 */
  function instanceButton(instance: TeamInstanceLike) {
    const stateView = agentStateView(instance.state);
    return (
      <button
        key={instance.id}
        type="button"
        className={styles.instanceRow}
        onClick={() => onSelect({ kind: 'agent', id: instance.id })}
      >
        <span className={styles.instanceName}>{instance.name}</span>
        <span className={`${styles.badge} ${TONE_BADGE_CLASS[stateView.tone]}`}>
          {stateView.labelKey !== null ? t(stateView.labelKey) : stateView.raw}
        </span>
      </button>
    );
  }

  return (
    <div className={styles.inspector}>
      {/* ---- 顶部导航（编制要改就去团队详情页；检查器自己一个写请求都不发） ---- */}
      <section className={styles.section} aria-label={t('inspector.team.title')}>
        <h2 className={styles.sectionTitle}>
          {t('inspector.team.title')}
          {team !== null ? (
            <span className={styles.count}>
              {t('inspector.team.memberCount', { count: formatNumber(team.memberCount) })}
            </span>
          ) : null}
        </h2>
        <button
          type="button"
          className={styles.navButton}
          onClick={() => onSelect({ kind: 'team-detail', name: teamName })}
        >
          {t('inspector.team.openDetail')}
        </button>
      </section>

      {/* ---- 编制区（成员位是槽，instances 才是活人） ---- */}
      <section className={styles.section} aria-label={t('inspector.team.membersTitle')}>
        <h2 className={styles.sectionTitle}>{t('inspector.team.membersTitle')}</h2>
        {error !== null ? (
          <p className={styles.error}>{t('inspector.team.loadError', { message: error })}</p>
        ) : team === null ? (
          <p className={styles.loading}>{t('inspector.team.loading')}</p>
        ) : slots.length === 0 ? (
          <p className={styles.empty}>{t('inspector.team.membersEmpty')}</p>
        ) : (
          <div className={styles.slotList}>
            {slots.map((slot) => (
              <div key={slot.name} className={styles.slotBox}>
                <div className={styles.slotHead}>
                  <span className={styles.slotName}>{slot.name}</span>
                  {/* role / vendor 是内核数据（manager|leader|worker、厂商 id），原样直显 */}
                  <span className={styles.memberMeta}>{slot.role}</span>
                  <span className={styles.memberMeta}>{slot.vendor}</span>
                  <span
                    className={
                      slot.instantiated
                        ? `${styles.badge} ${styles.badgeAccent}`
                        : `${styles.badge} ${styles.slotIdle}`
                    }
                  >
                    {slot.instantiated
                      ? t('inspector.team.instanceCount', {
                          count: formatNumber(slot.instanceCount),
                        })
                      : t('inspector.team.noInstance')}
                  </span>
                </div>
                {slot.instances.map(instanceButton)}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ---- 管辖范围区（exists 必须展示） ---- */}
      <section className={styles.section} aria-label={t('inspector.team.scopeTitle')}>
        <h2 className={styles.sectionTitle}>
          {t('inspector.team.scopeTitle')}
          {repos.length > 0 ? (
            <span className={styles.count}>{formatNumber(repos.length)}</span>
          ) : null}
        </h2>
        {error !== null ? (
          <p className={styles.error}>{t('inspector.team.loadError', { message: error })}</p>
        ) : team === null ? (
          <p className={styles.loading}>{t('inspector.team.loading')}</p>
        ) : repos.length === 0 ? (
          <p className={styles.empty}>{t('inspector.team.scopeEmpty')}</p>
        ) : (
          <div className={styles.repoList}>
            {repos.map((repo) => (
              <div key={repo.name} className={styles.repoRow}>
                <span className={styles.repoHead}>
                  <span className={styles.slotName}>{repo.name}</span>
                  <span className={`${styles.badge} ${TONE_BADGE_CLASS[repo.tone]}`}>
                    {t(repo.statusKey)}
                  </span>
                </span>
                <span className={styles.mono}>{repo.path}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ---- 不在编制内的实例（藏起来 = 有人在烧额度而看不见） ---- */}
      {unmatched.length > 0 ? (
        <section className={styles.section} aria-label={t('inspector.team.unmatchedTitle')}>
          <h2 className={styles.sectionTitle}>
            {t('inspector.team.unmatchedTitle')}
            <span className={styles.count}>{formatNumber(unmatched.length)}</span>
          </h2>
          <div className={styles.slotBox}>{unmatched.map(instanceButton)}</div>
        </section>
      ) : null}
    </div>
  );
}
