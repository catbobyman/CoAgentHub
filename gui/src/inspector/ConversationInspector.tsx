/**
 * ConversationInspector（28 号票三档 3B）：选中对象是会话时的检查器右栏。
 *
 * 四个区，**全只读、零控制按钮**（与任务七区同一条红线：检查器可被顶栏开关
 * 隐藏，介入原语不得依赖可隐藏面板）。区内那两个按钮是**导航**——成员要增删
 * 就跳它的协作空间详情页、关联对象点进各自的时间流，导航不算控制
 * （Inspector.tsx 头注释）：
 *
 * 1. 基本信息：GET /api/conversations/:id 的本体字段（标题/发起人/两个时间）。
 * 2. 线程状态：GET /api/spaces/conversation:<id> 的 `space.status`（active/frozen）。
 *    **刻意不显示 `conversation.status`**：v1 内核没有任何写 closed 的路径，
 *    那一格永远是 open——一格永不变化的假信息比没有这格更糟。真正会变的、
 *    真正决定"这条线还能不能说话"的，是它那个协作空间的冻结态。
 * 3. 参与者：成员权威取**空间响应的 members**（自带 addedBy/addedAt 审计字段），
 *    不是 `conversation.participants`（那份只有 id，看不出是谁拉进来的）。
 *    Agent 成员的展示名从 GET /api/agents 清单 join——内核不做这个 join。
 * 4. 关联对象：`links` 逐条，可点进对应对象（project/task/team/agent）。
 *
 * 订阅：filter {conversationId}，since:null（快照来自 REST，事件只当刷新铃，
 * 不做乐观更新）。会话主体空间的 space.* 事件带 conversationId 关联，
 * 所以线程状态与成员的变化同样能被这条订阅听见。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, formatDateTime, formatNumber } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import type { TaskStatusTone } from '../store/task-status.js';
import {
  conversationDetailPath,
  conversationLinkRows,
  conversationSpaceDetailPath,
  conversationSubscriptionId,
  isConversationRefreshEvent,
  isMembersRefreshEvent,
  joinAgent,
  memberSource,
  refreshVersion,
  spaceStatusView,
  type AgentProfile,
  type ConversationLinkLike,
} from './inspector-logic.js';
import styles from './inspector.module.css';

const NO_EVENTS: readonly KernelEvent[] = [];

/** 语义色调 → 本 css module 的徽章类（tone 语义在逻辑层，绑定留在视图层）。 */
const TONE_BADGE_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.badgeAccent ?? '',
  warn: styles.badgeWarn ?? '',
  ok: styles.badgeOk ?? '',
  danger: styles.badgeDanger ?? '',
};

// ---------------------------------------------------------------------------
// 响应形状（只声明用到的字段）
// ---------------------------------------------------------------------------

interface ConversationDetail {
  id: string;
  title: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  links: ConversationLinkLike[];
}

interface SpaceMemberItem {
  type: 'human' | 'agent' | 'team';
  id: string;
  addedBy: string;
  addedAt: string;
}

interface SpaceDetailResponse {
  space: { id: string; status: string };
  members: SpaceMemberItem[];
  memberCount: number;
}

export interface ConversationInspectorProps {
  conversationId: string;
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export function ConversationInspector(props: ConversationInspectorProps) {
  const t = useT();
  const { conversationId, api, hub, onSelect } = props;
  const subscriptionId = conversationSubscriptionId(conversationId);

  useEffect(() => {
    hub.open({ id: subscriptionId, filter: { conversationId }, since: null });
    return () => hub.close(subscriptionId);
  }, [hub, conversationId, subscriptionId]);

  const state = useSyncExternalStore(hub.subscribe, hub.getState);
  const events = state.subscriptions[subscriptionId]?.events ?? NO_EVENTS;
  const version = useMemo(() => refreshVersion(events, isConversationRefreshEvent), [events]);
  // Agent 画像清单只在成员变动时重取：会话里每说一句话都重拉一次全量 /api/agents
  // 是白烧请求，而成员没变时那份清单里与本会话有关的行一个字都不会变
  const membersVersion = useMemo(() => refreshVersion(events, isMembersRefreshEvent), [events]);

  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [space, setSpace] = useState<SpaceDetailResponse | null>(null);
  const [spaceError, setSpaceError] = useState<string | null>(null);
  const [agents, setAgents] = useState<Map<string, AgentProfile> | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<ConversationDetail>(conversationDetailPath(conversationId))
      .then((loaded) => {
        if (cancelled) return;
        setDetail(loaded);
        setDetailError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setDetailError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, conversationId, version]);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<SpaceDetailResponse>(conversationSpaceDetailPath(conversationId))
      .then((loaded) => {
        if (cancelled) return;
        setSpace(loaded);
        setSpaceError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setSpaceError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, conversationId, version]);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<{ agents: AgentProfile[] }>('/api/agents')
      .then((response) => {
        if (cancelled) return;
        setAgents(new Map(response.agents.map((agent) => [agent.id, agent])));
      })
      .catch(() => {
        // 画像只是名字的补充：拉不到时成员行退回显示 id，不报错打断整区
        if (!cancelled) setAgents(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [api, conversationId, membersVersion]);

  /** actor 串（human / agent:<id> / kernel …）→ 展示名；认不出原样直显。 */
  function actorText(actor: string): string {
    const source = memberSource(actor);
    if (source.kind === 'human') return t('inspector.members.human');
    if (source.kind === 'agent') return joinAgent(agents, source.agentId).name;
    return actor;
  }

  function memberName(member: SpaceMemberItem): string {
    if (member.type === 'human') return t('inspector.members.human');
    if (member.type === 'agent') return joinAgent(agents, member.id).name;
    return member.id;
  }

  function memberSourceText(addedBy: string): string {
    const source = memberSource(addedBy);
    switch (source.kind) {
      case 'kernel':
        return t('inspector.members.addedBy.kernel');
      case 'human':
        return t('inspector.members.addedBy.human');
      case 'agent':
        return t('inspector.members.addedBy.agent', {
          name: joinAgent(agents, source.agentId).name,
        });
      case 'unknown':
        return t('inspector.members.addedBy.unknown', { raw: source.raw });
    }
  }

  const statusView = space !== null ? spaceStatusView(space.space.status) : null;
  const linkRows = detail !== null ? conversationLinkRows(detail.links) : [];

  return (
    <div className={styles.inspector}>
      {/* ---- 基本信息区 ---- */}
      <section className={styles.section} aria-label={t('inspector.conversation.title')}>
        <h2 className={styles.sectionTitle}>{t('inspector.conversation.title')}</h2>
        {detailError !== null ? (
          <p className={styles.error}>
            {t('inspector.conversation.loadError', { message: detailError })}
          </p>
        ) : detail === null ? (
          <p className={styles.loading}>{t('inspector.conversation.loading')}</p>
        ) : (
          <dl className={styles.detailList}>
            <div className={styles.detailRow}>
              <dt>{t('inspector.conversation.titleLabel')}</dt>
              <dd>{detail.title}</dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.conversation.createdBy')}</dt>
              <dd>{actorText(detail.createdBy)}</dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.conversation.createdAt')}</dt>
              <dd>{formatDateTime(new Date(detail.createdAt))}</dd>
            </div>
            <div className={styles.detailRow}>
              <dt>{t('inspector.conversation.updatedAt')}</dt>
              <dd>{formatDateTime(new Date(detail.updatedAt))}</dd>
            </div>
          </dl>
        )}
      </section>

      {/* ---- 线程状态区（空间的 active/frozen；conversation.status 不显示） ---- */}
      <section className={styles.section} aria-label={t('inspector.conversation.spaceStatus')}>
        <h2 className={styles.sectionTitle}>{t('inspector.conversation.spaceStatus')}</h2>
        {spaceError !== null ? (
          <p className={styles.error}>
            {t('inspector.conversation.loadError', { message: spaceError })}
          </p>
        ) : statusView === null ? (
          <p className={styles.loading}>{t('inspector.conversation.loading')}</p>
        ) : (
          <span className={`${styles.badge} ${TONE_BADGE_CLASS[statusView.tone]}`}>
            {/* 认不出的状态原样直显（内核文本不猜标签） */}
            {statusView.labelKey !== null ? t(statusView.labelKey) : statusView.raw}
          </span>
        )}
        <p className={styles.note}>{t('inspector.conversation.spaceStatusHint')}</p>
      </section>

      {/* ---- 参与者区（权威在空间成员；增删入口在协作空间详情页） ---- */}
      <section className={styles.section} aria-label={t('inspector.conversation.membersTitle')}>
        <h2 className={styles.sectionTitle}>
          {t('inspector.conversation.membersTitle')}
          {space !== null ? (
            <span className={styles.count}>{formatNumber(space.memberCount)}</span>
          ) : null}
        </h2>
        {spaceError !== null ? (
          <p className={styles.error}>{t('inspector.members.loadError', { message: spaceError })}</p>
        ) : space === null ? (
          <p className={styles.loading}>{t('inspector.members.loading')}</p>
        ) : space.members.length === 0 ? (
          <p className={styles.empty}>{t('inspector.conversation.membersEmpty')}</p>
        ) : (
          <div className={styles.memberList}>
            {space.members.map((member) => (
              <div key={`${member.type}:${member.id}`} className={styles.memberRow}>
                <span className={styles.memberName}>{memberName(member)}</span>
                <span className={styles.memberMeta}>{t(`inspector.members.type.${member.type}`)}</span>
                <span className={styles.memberMeta}>
                  {formatDateTime(new Date(member.addedAt))}
                </span>
                <span className={`${styles.badge} ${styles.memberSource}`}>
                  {memberSourceText(member.addedBy)}
                </span>
              </div>
            ))}
          </div>
        )}
        {space !== null ? (
          <button
            type="button"
            className={styles.navButton}
            onClick={() => onSelect({ kind: 'space', id: space.space.id })}
          >
            {t('inspector.conversation.manageMembers')}
          </button>
        ) : null}
      </section>

      {/* ---- 关联对象区（links 逐条可点） ---- */}
      <section className={styles.section} aria-label={t('inspector.conversation.linksTitle')}>
        <h2 className={styles.sectionTitle}>
          {t('inspector.conversation.linksTitle')}
          {linkRows.length > 0 ? (
            <span className={styles.count}>{formatNumber(linkRows.length)}</span>
          ) : null}
        </h2>
        {detailError !== null ? (
          <p className={styles.error}>
            {t('inspector.conversation.loadError', { message: detailError })}
          </p>
        ) : detail === null ? (
          <p className={styles.loading}>{t('inspector.conversation.loading')}</p>
        ) : linkRows.length === 0 ? (
          <p className={styles.empty}>{t('inspector.conversation.linksEmpty')}</p>
        ) : (
          <div className={styles.linkList}>
            {linkRows.map((row) => {
              const target = row.target;
              // 认不出的 targetType：条目照显（有关联这件事不能瞒），只是不可点
              const label = row.labelKey !== null ? t(row.labelKey) : row.targetType;
              if (target === null) {
                return (
                  <div key={`${row.targetType}:${row.targetId}`} className={styles.linkRow}>
                    <span className={styles.memberMeta}>{label}</span>
                    <span className={styles.mono}>{row.targetId}</span>
                  </div>
                );
              }
              return (
                <button
                  key={`${row.targetType}:${row.targetId}`}
                  type="button"
                  className={`${styles.linkRow} ${styles.linkRowButton}`}
                  onClick={() => onSelect(target)}
                >
                  <span className={styles.memberMeta}>{label}</span>
                  <span className={styles.mono}>{row.targetId}</span>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
