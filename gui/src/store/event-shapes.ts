import type { KernelEvent } from '../../../src/kernel/events/types.js';

/**
 * 事件分类器：时间流卡片按事件类型 `<域>.<对象>.<动作>` 的**域**分组渲染
 * （events/types.ts 的既有约定，别另立分类），其上再叠四个形态家族
 * （briefing codex-16-19.md §五 P0-7）——组件按可辨识联合的 kind/variant
 * 选择专属形态，认不出的事件落回 generic 按域兜底渲染。
 *
 * 分类器只读事件、不吞事件：任何输入都返回一个形态，绝不抛错——
 * 这是渲染路径，数据里出现怪类型时 GUI 要能展示原始 payload 而不是白屏。
 */

/** `<域>.<对象>.<动作>` 的第一段。不合三段式的类型原样返回（兜底渲染用）。 */
export function domainOf(type: string): string {
  const dot = type.indexOf('.');
  return dot === -1 ? type : type.slice(0, dot);
}

// ---------------------------------------------------------------------------
// 形态家族（可辨识联合）
// ---------------------------------------------------------------------------

/** 监督事件族（design/16-api-surface.md §2.3）。 */
export interface SupervisionShape {
  kind: 'supervision';
  variant:
    | 'monitor_nudged'
    | 'process_exited'
    | 'process_resumed'
    | 'process_failed'
    | 'task_blocked'
    | 'agent_failed'
    | 'reconciled';
  /** monitor_nudged 专属：payload.delivered 必须如实展示（没投到就是没投到） */
  delivered?: boolean;
}

/**
 * worktree 清理结果族（§2.4）。
 *
 * `task.worktree.cleaned` 按 payload 的 removed/downgraded 拆成三种**含义不同**
 * 的形态，不许合并成一句"已清理"：
 *   - removed=true           → 'removed'（真删）
 *   - removed=false, downgraded=true → 'kept_downgraded'（脏降级 keep，附原因）
 *   - removed=false, downgraded=false → 'kept'（按策略保留）
 * `cleanup_failed` 是非终态（可重试），retryable 只在它身上为 true。
 */
export interface WorktreeShape {
  kind: 'worktree';
  variant:
    | 'created'
    | 'removed'
    | 'kept'
    | 'kept_downgraded'
    | 'downgraded'
    | 'cleanup_failed'
    | 'handoff_unhealthy';
  /** 只有 cleanup_failed 为 true——它不是终局，卡片要给出重试入口 */
  retryable: boolean;
  policy?: string;
  /** kept_downgraded / downgraded 的降级原因 */
  downgradeReason?: string;
}

/** 人工介入生效族（§2.5）。 */
export interface InterventionShape {
  kind: 'intervention';
  variant:
    | 'human_message'
    | 'human_interrupt'
    | 'message_undelivered'
    | 'turn_interrupted'
    | 'paused'
    | 'status_changed'
    | 'reassigned'
    | 'reassign_completed'
    | 'reassign_rolled_back'
    | 'cancelled'
    | 'emergency_stop';
  /** status_changed 专属：是哪个人侧触发器生效了 */
  trigger?: string;
  /**
   * reassigned 专属：'pending' 表示通知未收口——组件见到后续的
   * reassign_rolled_back 即判改派已撤销，不得继续等 completed
   * （tasks/events.ts:93-99 的收口二选一）。
   */
  notificationState?: string;
}

/** 审批结局（§2.6）：四档 outcome 视觉上必须两两可辨识。 */
export interface ApprovalShape {
  kind: 'approval';
  outcome: 'approved' | 'rejected' | 'timeout' | 'kernel_shutdown';
  /** 只有 approved 是放行；timeout 是自动拒绝，kernel_shutdown 同样按拒绝收口 */
  released: boolean;
}

/** 家族之外的事件：按域分组兜底渲染。 */
export interface GenericShape {
  kind: 'generic';
  domain: string;
}

export type EventShape =
  | SupervisionShape
  | WorktreeShape
  | InterventionShape
  | ApprovalShape
  | GenericShape;

// ---------------------------------------------------------------------------
// 判别
// ---------------------------------------------------------------------------

const APPROVAL_OUTCOMES = ['approved', 'rejected', 'timeout', 'kernel_shutdown'] as const;
type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

/**
 * task.status.changed 里算"人工介入"的触发器（resume/retry 等没有专属事件，
 * 只能从 trigger 认；机器触发器 ack/submit/accept/redispatch/block 不冒充人）。
 * 名字与 state-machine.ts 的 TASK_TRIGGERS 对齐。
 */
const HUMAN_STATUS_TRIGGERS = new Set([
  'pause_task',
  'resume_task',
  'retry_task',
  'reassign_task',
  'cancel_task',
]);

const SUPERVISION_BY_TYPE: Record<string, SupervisionShape['variant']> = {
  'task.monitor.nudged': 'monitor_nudged',
  'agent.process.exited': 'process_exited',
  'agent.process.resumed': 'process_resumed',
  'agent.process.failed': 'process_failed',
  'notification.task.blocked': 'task_blocked',
  'notification.agent.failed': 'agent_failed',
  'agent.lifecycle.reconciled': 'reconciled',
};

const INTERVENTION_BY_TYPE: Record<string, InterventionShape['variant']> = {
  'task.thread.message_undelivered': 'message_undelivered',
  'agent.turn.interrupted': 'turn_interrupted',
  'task.lifecycle.paused': 'paused',
  'task.lifecycle.reassign_notifications_completed': 'reassign_completed',
  'task.lifecycle.reassign_rolled_back': 'reassign_rolled_back',
  'task.lifecycle.cancelled': 'cancelled',
  'emergency.stop.completed': 'emergency_stop',
};

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function classifyEvent(event: KernelEvent): EventShape {
  const { type, payload } = event;

  // ---- 监督事件族 ------------------------------------------------------
  const supervision = SUPERVISION_BY_TYPE[type];
  if (supervision !== undefined) {
    if (supervision === 'monitor_nudged') {
      return { kind: 'supervision', variant: supervision, delivered: payload['delivered'] === true };
    }
    return { kind: 'supervision', variant: supervision };
  }

  // ---- worktree 清理结果族 ---------------------------------------------
  if (type === 'task.worktree.created') {
    return { kind: 'worktree', variant: 'created', retryable: false };
  }
  if (type === 'task.worktree.cleaned') {
    const policy = asString(payload['policy']);
    if (payload['removed'] === true) {
      return { kind: 'worktree', variant: 'removed', retryable: false, ...(policy !== undefined ? { policy } : {}) };
    }
    if (payload['downgraded'] === true) {
      const downgradeReason = asString(payload['downgradeReason']);
      return {
        kind: 'worktree',
        variant: 'kept_downgraded',
        retryable: false,
        ...(policy !== undefined ? { policy } : {}),
        ...(downgradeReason !== undefined ? { downgradeReason } : {}),
      };
    }
    return { kind: 'worktree', variant: 'kept', retryable: false, ...(policy !== undefined ? { policy } : {}) };
  }
  if (type === 'task.worktree.downgraded') {
    const downgradeReason = asString(payload['detail']);
    return {
      kind: 'worktree',
      variant: 'downgraded',
      retryable: false,
      ...(downgradeReason !== undefined ? { downgradeReason } : {}),
    };
  }
  if (type === 'task.worktree.cleanup_failed') {
    const policy = asString(payload['policy']);
    return {
      kind: 'worktree',
      variant: 'cleanup_failed',
      retryable: true,
      ...(policy !== undefined ? { policy } : {}),
    };
  }
  if (type === 'task.worktree.handoff_unhealthy') {
    return { kind: 'worktree', variant: 'handoff_unhealthy', retryable: false };
  }

  // ---- 人工介入生效族 ---------------------------------------------------
  if (type === 'task.thread.message') {
    // 只有 kind='human' 的插话算介入；Agent 间 inform/request/escalate 归通用 task 域
    if (payload['kind'] === 'human') {
      return {
        kind: 'intervention',
        variant: payload['interrupt'] === true ? 'human_interrupt' : 'human_message',
      };
    }
    return { kind: 'generic', domain: domainOf(type) };
  }
  if (type === 'task.status.changed') {
    const trigger = asString(payload['trigger']);
    if (trigger !== undefined && HUMAN_STATUS_TRIGGERS.has(trigger)) {
      return { kind: 'intervention', variant: 'status_changed', trigger };
    }
    return { kind: 'generic', domain: domainOf(type) };
  }
  if (type === 'task.lifecycle.reassigned') {
    const notificationState = asString(payload['notificationState']);
    return {
      kind: 'intervention',
      variant: 'reassigned',
      ...(notificationState !== undefined ? { notificationState } : {}),
    };
  }
  const intervention = INTERVENTION_BY_TYPE[type];
  if (intervention !== undefined) {
    return { kind: 'intervention', variant: intervention };
  }

  // ---- 审批四档 ---------------------------------------------------------
  if (type === 'approval.request.decided') {
    const outcome = payload['outcome'];
    if (typeof outcome === 'string' && (APPROVAL_OUTCOMES as readonly string[]).includes(outcome)) {
      return {
        kind: 'approval',
        outcome: outcome as ApprovalOutcome,
        released: outcome === 'approved',
      };
    }
    // 未知 outcome 不许猜（timeout 都按拒绝收口了，瞎猜放行更不行）——落回通用形态
    return { kind: 'generic', domain: domainOf(type) };
  }

  return { kind: 'generic', domain: domainOf(type) };
}
