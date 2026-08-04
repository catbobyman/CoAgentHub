/**
 * 外壳数据流：REST 列表初载 + 一条无过滤 tail 订阅触发相关域的节流刷新。
 *
 * 设计（票面第 4 条）：
 * - 初载四路并发：/api/projects、/api/tasks、/api/conversations、/api/inbox；
 *   收件箱 badge 用响应的 count 字段（投影总数），items 一条都不消费——
 *   "禁止用带 limit 的列表做遍历或计数"红线的正读法。
 * - hub.open({ id: 'shell:tail' })：无过滤、无 since（只要新事件）。收到事件后
 *   按类型第一段（域）标脏，1.5s 尾沿节流后只刷新脏了的域：
 *     task.*         → 任务列表（项目排序随之重算，因为活动时间取自任务）
 *     project.*      → 项目列表
 *     conversation.* → 会话列表
 *     notification.* → 收件箱计数
 *     emergency.*    → 任务列表 + Kernel 状态（急停会批量改任务态）
 *     kernel.*       → Kernel 状态行
 *   不做"每事件全量刷"。
 * - Kernel 状态行另在连接 reconnecting→open 恢复时刷一次（断线窗口内 daemon
 *   可能重启过，状态行不该等下一条 kernel.* 事件才追上）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient, ApiErrorShape, TimelineHub } from '../api/contract.js';
import { toErrorShape } from '../api/client.js';
import {
  buildTree,
  type ConversationSummary,
  type ProjectSummary,
  type TaskSummary,
  type TreeSection,
  type TreeSources,
} from './tree.js';

/** 外壳的无过滤 tail 订阅 id（全 GUI 唯一，房间订阅用各自的 id 前缀）。 */
export const SHELL_TAIL_SUBSCRIPTION_ID = 'shell:tail';

/** 树列表的展示上限：导航树不是穷举视图，翻页/计数一律回列表页（后续票）。 */
/**
 * 三份清单各拉多少条。**导出**：它同时是全局搜索的天花板（搜的就是这三份
 * 清单，窗口外的对象搜不到），搜索层要按它给用户写明能力边界——
 * 镜像一份常量就等于多一处"改了这边忘了那边"的分叉点（3C 复核时收拢）。
 */
export const LIST_LIMIT = 200;
const REFRESH_THROTTLE_MS = 1500;

/** 会触发左树/状态行刷新的事件域；其余域（agent.* 高频流等）外壳不消费。 */
const REFRESH_DOMAINS = new Set(['task', 'project', 'conversation', 'notification', 'emergency', 'kernel']);

/** /api/status 里外壳消费的部分（KernelStatus 的结构投影，字段以 server.ts 为准）。 */
export interface KernelDaemonSummary {
  status: string;
  version: string;
  pid: number;
  uptimeSec: number;
}

export interface ShellData {
  tree: TreeSection[];
  sources: TreeSources;
  loading: boolean;
  loadError: ApiErrorShape | null;
  kernel: KernelDaemonSummary | null;
  refreshKernel: () => void;
}

const EMPTY_SOURCES: TreeSources = {
  projects: [],
  tasks: [],
  conversations: [],
  inboxCount: 0,
};

export function useShellData(api: ApiClient, hub: TimelineHub): ShellData {
  const [sources, setSources] = useState<TreeSources>(EMPTY_SOURCES);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ApiErrorShape | null>(null);
  const [kernel, setKernel] = useState<KernelDaemonSummary | null>(null);

  const refreshProjects = useCallback(async () => {
    const r = await api.get<{ projects: ProjectSummary[] }>(`/api/projects?limit=${LIST_LIMIT}`);
    setSources((s) => ({ ...s, projects: r.projects }));
  }, [api]);

  const refreshTasks = useCallback(async () => {
    const r = await api.get<{ tasks: TaskSummary[] }>(
      `/api/tasks?order=desc&limit=${LIST_LIMIT}`,
    );
    setSources((s) => ({ ...s, tasks: r.tasks }));
  }, [api]);

  const refreshConversations = useCallback(async () => {
    const r = await api.get<{ conversations: ConversationSummary[] }>(
      `/api/conversations?limit=${LIST_LIMIT}`,
    );
    setSources((s) => ({ ...s, conversations: r.conversations }));
  }, [api]);

  const refreshInbox = useCallback(async () => {
    // limit=1 只为压响应体：badge 取 count（投影总数），items 不消费
    const r = await api.get<{ count: number }>('/api/inbox?limit=1');
    setSources((s) => ({ ...s, inboxCount: r.count }));
  }, [api]);

  const refreshKernel = useCallback(() => {
    void api
      .get<{ daemon: KernelDaemonSummary }>('/api/status')
      .then((r) => setKernel(r.daemon))
      .catch(() => setKernel(null)); // 状态行拿不到就显示"未知"，不打断外壳
  }, [api]);

  // 初载
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void Promise.all([refreshProjects(), refreshTasks(), refreshConversations(), refreshInbox()])
      .then(() => {
        if (!cancelled) setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoading(false);
        setLoadError(toErrorShape(error));
      });
    refreshKernel();
    return () => {
      cancelled = true;
    };
  }, [refreshProjects, refreshTasks, refreshConversations, refreshInbox, refreshKernel]);

  // tail 订阅（生命周期与外壳一致；StrictMode 的 mount→cleanup→mount 由 close/open 配对吸收）
  useEffect(() => {
    hub.open({ id: SHELL_TAIL_SUBSCRIPTION_ID });
    return () => hub.close(SHELL_TAIL_SUBSCRIPTION_ID);
  }, [hub]);

  // 域事件 → 节流刷新
  const refreshersRef = useRef({ refreshProjects, refreshTasks, refreshConversations, refreshInbox, refreshKernel });
  refreshersRef.current = { refreshProjects, refreshTasks, refreshConversations, refreshInbox, refreshKernel };

  useEffect(() => {
    let lastSeenSeq = 0;
    let lastConnection = hub.getState().connection;
    const dirty = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const flush = (): void => {
      timer = null;
      const domains = [...dirty];
      dirty.clear();
      const r = refreshersRef.current;
      for (const domain of domains) {
        if (domain === 'task') void r.refreshTasks().catch(() => {});
        else if (domain === 'project') void r.refreshProjects().catch(() => {});
        else if (domain === 'conversation') void r.refreshConversations().catch(() => {});
        else if (domain === 'notification') void r.refreshInbox().catch(() => {});
        else if (domain === 'emergency') {
          void r.refreshTasks().catch(() => {});
          r.refreshKernel();
        } else if (domain === 'kernel') r.refreshKernel();
      }
    };

    const unsubscribe = hub.subscribe(() => {
      const state = hub.getState();

      // 断线恢复：Kernel 状态行立刻刷一次（列表靠补收事件自然标脏，不全量刷）
      if (state.connection === 'open' && lastConnection === 'reconnecting') {
        refreshersRef.current.refreshKernel();
      }
      lastConnection = state.connection;

      const sub = state.subscriptions[SHELL_TAIL_SUBSCRIPTION_ID];
      if (sub === undefined) return;
      // 事件数组前缀不变（store 红线），从尾部倒扫到上次见过的 seq 即为增量
      for (let i = sub.events.length - 1; i >= 0; i--) {
        const event = sub.events[i];
        if (event === undefined || event.seq <= lastSeenSeq) break;
        const domain = event.type.split('.')[0];
        if (domain !== undefined && REFRESH_DOMAINS.has(domain)) dirty.add(domain);
      }
      lastSeenSeq = sub.deliveredSeq;
      if (dirty.size > 0 && timer === null) timer = setTimeout(flush, REFRESH_THROTTLE_MS);
    });

    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [hub]);

  return {
    tree: buildTree(sources),
    sources,
    loading,
    loadError,
    kernel,
    refreshKernel,
  };
}
