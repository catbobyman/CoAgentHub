import type { KernelEvent } from '../../../src/kernel/events/types.js';

/**
 * 检查器 Worktrees 区的台账还原器（16 号票检查器面）。
 *
 * ## 为什么是"从事件还原"而不是 GET 一个台账端点
 *
 * worktree 台账（task_worktrees 表）**没有 REST 面**——这是登记在
 * `.scratch/v1/design/16-api-surface.md` §1.2 的现状（要开端点须主脑裁决，
 * 不许顺手开）。GUI 能拿到的只有该任务订阅里的 `task.worktree.*` 事件族，
 * 所以这里把事件流折叠成"每仓一行"的只读台账投影。
 *
 * ## 与内核台账（worktrees/types.ts 的 TaskWorktreeRecord.state）的对应
 *
 * | 事件 | 台账行 |
 * |---|---|
 * | `created`（payload.worktrees[] 逐个）| state=active，登记 branch/path/reused |
 * | `downgraded`（submit 时脏降档）| state 不变（仍 active），记降级原因，policy→downgradedTo |
 * | `cleaned` removed=true, policy=archive | state=archived，记归档落点 |
 * | `cleaned` removed=true, 其余 policy | state=removed |
 * | `cleaned` downgraded=true | state=kept，记降级原因 |
 * | `cleaned` removed=false, downgraded=false | state=kept（显式 keep 档）|
 * | `cleanup_failed` | state=cleanup_failed，记错误。**非终态**：后续 cleaned 可翻转 |
 * | `handoff_unhealthy` | state 不变，记健康警告清单 |
 *
 * 三种"清理结局"（真删 / 降级保留 / 失败）含义完全不同，不许合并成一句
 * "已清理"（briefing codex-16-19.md §五 P0-7）。
 *
 * ## 纪律
 *
 * - **纯函数**：`(events) -> rows`，无副作用无网络，node:test 可穷举判决表；
 * - **列表设计不写死单仓**：行键是 `<taskId>/<repoName>`（台账布局天然一任务多仓，
 *   一条 created 事件的 payload.worktrees[] 就可能带多仓）；
 * - **乱序容错**：先按 seq 升序排序再折叠——WS 单订阅内 seq 严格单调，
 *   但这里防御调用方拼接多来源事件的情形；
 * - **只读不吞**：认不出的 `task.worktree.*` 子类型跳过不抛错（渲染路径不许白屏）。
 */

export const WORKTREE_ROW_STATES = [
  'active',
  'kept',
  'archived',
  'removed',
  'cleanup_failed',
] as const;
export type WorktreeRowState = (typeof WORKTREE_ROW_STATES)[number];

/** 台账一行（一仓一现场）。字段拿不到时为 null，如实展示"未知"。 */
export interface WorktreeLedgerRow {
  taskId: string;
  repoName: string;
  branch: string | null;
  worktreePath: string | null;
  state: WorktreeRowState;
  /** 最近一次已知的清理档位（keep/archive/delete） */
  policy: string | null;
  /** 脏降级的如实记录（submit 降档或 cleaned 降级），无降级为 null */
  downgradeReason: string | null;
  /** archive 档的打包落点 */
  archivePath: string | null;
  /** cleanup_failed 的失败原因；翻转回其他状态时清空 */
  cleanupError: string | null;
  /** handoff_unhealthy 的问题清单；现场重建（再次 created）时清空 */
  problems: readonly string[];
  /** created 时是否复用了既有现场（回炉重派的幂等复用） */
  reused: boolean;
  /** 最后一条作用于本行的事件 seq（展示"截至何时"用） */
  lastSeq: number;
}

const WORKTREE_EVENT_PREFIX = 'task.worktree.';

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function freshRow(taskId: string, repoName: string, seq: number): WorktreeLedgerRow {
  return {
    taskId,
    repoName,
    branch: null,
    worktreePath: null,
    state: 'active',
    policy: null,
    downgradeReason: null,
    archivePath: null,
    cleanupError: null,
    problems: [],
    reused: false,
    lastSeq: seq,
  };
}

/** 行键：`<taskId>/<repoName>`——台账布局，天然一任务多仓，也容忍混流多任务事件。 */
function rowKey(taskId: string, repoName: string): string {
  return `${taskId}/${repoName}`;
}

/**
 * 把一条任务订阅里的事件流折叠成 worktree 台账行。
 *
 * 非 `task.worktree.*` 的事件直接跳过，调用方不必预过滤。
 * 输出按 taskId、repoName 排序（展示稳定，不随事件到达顺序抖动）。
 */
export function worktreeLedger(events: readonly KernelEvent[]): WorktreeLedgerRow[] {
  const sorted = [...events]
    .filter((event) => event.type.startsWith(WORKTREE_EVENT_PREFIX))
    .sort((a, b) => a.seq - b.seq);

  const rows = new Map<string, WorktreeLedgerRow>();

  /** 取（或建）一行并顺手记 lastSeq；repoName 缺失的畸形事件由调用处跳过。 */
  function rowOf(taskId: string, repoName: string, seq: number): WorktreeLedgerRow {
    const key = rowKey(taskId, repoName);
    const existing = rows.get(key);
    if (existing !== undefined) {
      const next = { ...existing, lastSeq: seq };
      rows.set(key, next);
      return next;
    }
    const created = freshRow(taskId, repoName, seq);
    rows.set(key, created);
    return created;
  }

  for (const event of sorted) {
    const taskId = event.taskId ?? '';
    const payload = event.payload;

    if (event.type === 'task.worktree.created') {
      // payload.worktrees[]：一条事件多仓（tasks/service.ts:2047）
      const list = Array.isArray(payload['worktrees']) ? payload['worktrees'] : [];
      for (const item of list) {
        if (typeof item !== 'object' || item === null) continue;
        const entry = item as Record<string, unknown>;
        const repoName = asString(entry['repoName']);
        if (repoName === null) continue;
        // 重建即新生命周期：清空上一轮的降级/失败/健康残留
        const base = rowOf(taskId, repoName, event.seq);
        rows.set(rowKey(taskId, repoName), {
          ...base,
          branch: asString(entry['branch']),
          worktreePath: asString(entry['worktreePath']),
          state: 'active',
          policy: null,
          downgradeReason: null,
          archivePath: null,
          cleanupError: null,
          problems: [],
          reused: entry['reused'] === true,
        });
      }
      continue;
    }

    const repoName = asString(payload['repoName']);
    if (repoName === null) continue;

    switch (event.type) {
      case 'task.worktree.downgraded': {
        // submit 时脏降档：现场仍在（active），只是清理档位降为 keep 并留原因
        const row = rowOf(taskId, repoName, event.seq);
        rows.set(rowKey(taskId, repoName), {
          ...row,
          worktreePath: asString(payload['worktreePath']) ?? row.worktreePath,
          policy: asString(payload['downgradedTo']) ?? 'keep',
          downgradeReason: asString(payload['detail']) ?? asString(payload['reason']),
        });
        break;
      }
      case 'task.worktree.cleaned': {
        const row = rowOf(taskId, repoName, event.seq);
        const policy = asString(payload['policy']);
        const removed = payload['removed'] === true;
        const downgraded = payload['downgraded'] === true;
        const state: WorktreeRowState = removed
          ? policy === 'archive'
            ? 'archived'
            : 'removed'
          : 'kept';
        rows.set(rowKey(taskId, repoName), {
          ...row,
          branch: asString(payload['branch']) ?? row.branch,
          worktreePath: asString(payload['worktreePath']) ?? row.worktreePath,
          state,
          policy,
          downgradeReason: downgraded ? asString(payload['downgradeReason']) : row.downgradeReason,
          archivePath: asString(payload['archivePath']),
          // cleaned 收口即翻转 cleanup_failed（它是非终态），错误清掉
          cleanupError: null,
        });
        break;
      }
      case 'task.worktree.cleanup_failed': {
        // 非终态：可见记录，下次 cleanup 接着清（worktrees/types.ts 台账语义）
        const row = rowOf(taskId, repoName, event.seq);
        rows.set(rowKey(taskId, repoName), {
          ...row,
          worktreePath: asString(payload['worktreePath']) ?? row.worktreePath,
          state: 'cleanup_failed',
          policy: asString(payload['policy']) ?? row.policy,
          cleanupError: asString(payload['error']),
        });
        break;
      }
      case 'task.worktree.handoff_unhealthy': {
        // 改派移交前健康复核不通过：不改状态，只如实记录问题清单
        const row = rowOf(taskId, repoName, event.seq);
        rows.set(rowKey(taskId, repoName), {
          ...row,
          branch: asString(payload['branch']) ?? row.branch,
          worktreePath: asString(payload['worktreePath']) ?? row.worktreePath,
          problems: asStringArray(payload['problems']),
        });
        break;
      }
      default:
        // 未来新增的 task.worktree.* 子类型：跳过不抛（渲染路径不许白屏）
        break;
    }
  }

  return [...rows.values()].sort((a, b) =>
    a.taskId === b.taskId
      ? a.repoName.localeCompare(b.repoName)
      : a.taskId.localeCompare(b.taskId),
  );
}
