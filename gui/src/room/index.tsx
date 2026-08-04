/**
 * 任务房间（A 时间流）挂载入口：三种目标（Task / Conversation / 团队频道）
 * 共用一条时间线，任务目标多一条常驻 TaskMetaBar。
 *
 * - 挂载时 hub.open({id, filter, since: 0}) 补全历史，卸载时 hub.close——
 *   订阅 id 按目标唯一（room-logic.roomSubscriptionId）；
 * - 渲染只读 hub 的订阅状态（useSyncExternalStore），事件只存一份：
 *   REST 动作后一律等 WS 事件刷新，不做乐观更新、不做本地发送队列；
 * - 断线（connection ≠ open）时 composer 禁用 + 草稿保留在组件 state；
 *   全局断线横幅是外壳的职责，这里不重复做；
 * - 新事件自动滚底；用户上翻即暂停自动滚，给「回到最新」按钮。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useT } from '../i18n/index.js';
import type { RoomMountProps } from '../api/contract.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import { isTaskDetailRefreshEvent } from '../store/task-refresh.js';
import {
  conversationSpaceRef,
  groupTimelineItems,
  toolNameIndex,
  roomOpenInput,
  roomSubscriptionId,
  showsTaskAnchors,
} from './room-logic.js';
import { EventCard, ToolGroupCard } from './cards.js';
import { TaskMetaBar } from './TaskMetaBar.js';
import { Composer } from './Composer.js';
import styles from './room.module.css';

const NO_EVENTS: readonly KernelEvent[] = [];

/** 距底多少像素内仍算"钉在底部"（自动滚不打架的经验值）。 */
const PIN_THRESHOLD_PX = 48;

export function TimelineRoom({ target, api, hub, onSelect }: RoomMountProps) {
  const t = useT();
  const subscriptionId = roomSubscriptionId(target);
  const showTaskAnchors = showsTaskAnchors(target);

  useEffect(() => {
    hub.open(roomOpenInput(target));
    return () => hub.close(subscriptionId);
    // target 的身份由 subscriptionId 完整刻画（kind+id 拼进 id 串）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub, subscriptionId]);

  const state = useSyncExternalStore(hub.subscribe, hub.getState);
  const events = state.subscriptions[subscriptionId]?.events ?? NO_EVENTS;
  const connected = state.connection === 'open';
  const backfillRemaining = hub.backfillRemaining(subscriptionId);

  // ---- 自动滚底与「回到最新」 ---------------------------------------------
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pinned, setPinned] = useState(true);

  useEffect(() => {
    const container = scrollRef.current;
    if (container !== null && pinned) {
      container.scrollTop = container.scrollHeight;
    }
  }, [events.length, pinned]);

  function onScroll() {
    const container = scrollRef.current;
    if (container === null) return;
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    setPinned(distance < PIN_THRESHOLD_PX);
  }

  function jumpToLatest() {
    const container = scrollRef.current;
    if (container !== null) {
      container.scrollTop = container.scrollHeight;
    }
    setPinned(true);
  }

  // ---- 时间流分组：连续的 agent.tool.* 折成一张聚合卡（28 号票三档 3C） ----
  const items = useMemo(() => groupTimelineItems(events), [events]);
  // 全流工具名索引：一对 invoked/result 常被中间的业务事件拆进相邻两组
  // （ack_task 的状态迁移就是典型），跨组的 result 靠它认回自己的名字
  const toolNames = useMemo(() => toolNameIndex(events), [events]);

  // ---- TaskMetaBar 的事件驱动刷新：介入/迁移/提交事件到达即重新 GET 详情 ----
  const statusVersion = useMemo(() => {
    if (target.kind !== 'task') return 0;
    let version = 0;
    for (const event of events) {
      if (isTaskDetailRefreshEvent(event.type)) version += 1;
    }
    return version;
  }, [events, target.kind]);

  return (
    <div className={styles.room}>
      {target.kind === 'task' ? (
        <TaskMetaBar taskId={target.id} api={api} statusVersion={statusVersion} />
      ) : null}

      {/* 会话 → 它的协作空间（27 号票的成员管理在那边，这里补的只是那条路）。
          ref 传 conversation:<id>，/api/spaces/:ref 认锚定对象引用，内核零改动 */}
      {target.kind === 'conversation' ? (
        <div className={styles.roomNavBar}>
          <button
            type="button"
            className={styles.navChip}
            onClick={() => onSelect({ kind: 'space', id: conversationSpaceRef(target.id) })}
          >
            {t('room.conversation.openSpace')}
          </button>
        </div>
      ) : null}

      <div className={styles.scroll} ref={scrollRef} onScroll={onScroll} aria-label={t('room.timeline.label')}>
        {backfillRemaining > 0 ? (
          <div className={styles.backfillPill}>{t('ws.backfilling', { count: backfillRemaining })}</div>
        ) : null}
        {events.length === 0 ? (
          <p className={styles.empty}>{t('room.timeline.empty')}</p>
        ) : (
          <div className={styles.timeline}>
            {items.map((item) =>
              item.kind === 'tools' ? (
                <ToolGroupCard key={`tools:${item.seq}`} events={item.events} nameIndex={toolNames} />
              ) : (
                <EventCard
                  key={item.seq}
                  event={item.event}
                  events={events}
                  api={api}
                  onNavigate={onSelect}
                  showTaskAnchors={showTaskAnchors}
                />
              ),
            )}
          </div>
        )}
        {!pinned ? (
          <button type="button" className={styles.jumpLatest} onClick={jumpToLatest}>
            {t('room.timeline.jumpLatest')}
          </button>
        ) : null}
      </div>

      {/* events 只给引用菜单的「引用事件」档当候选源（读，不写） */}
      <Composer target={target} api={api} disabled={!connected} events={events} />
    </div>
  );
}
