import type { VendorId } from '../adapters/types.js';

/**
 * Agent 生命周期状态（SPEC §6）。
 *
 * SPEC §6 写的是三态；**本项目实际是四态，`error` 保留**（10 号票裁决，理由在下面）。
 *
 * | 状态 | 有进程 | 定向消息会唤醒它吗 | 怎么进来 | 怎么出去 |
 * |---|---|---|---|---|
 * | `active`   | 有 | 直接投递（回合中则排队） | create / wake / 消息唤醒 | sleep / disable / 崩溃 |
 * | `sleeping` | 无 | **会**，resume 原会话回原 cwd | sleep / idleTimeout / 启动对账 | 消息 / wake |
 * | `disabled` | 无 | **不会**，报 precondition_failed | disable（人显式） | enable（人显式） |
 * | `error`    | 无 | **不会**，报 precondition_failed 并说明原因 | resume 重试耗尽 | wake（重试计数清零） |
 *
 * ## 为什么保留 `error` 而不折进 `sleeping`（02 号票留下的待裁决项）
 *
 * 因为 sleeping 的**定义性属性**就是"消息可唤醒"。一个 resume 重试已经耗尽的
 * Agent（CLI 没登录、cwd 被删、配置写错）折进 sleeping 之后，每来一条定向消息
 * 就会重启一次、失败一次、再退避重试 N 次——派单、催办、验收请求都会各触发一轮。
 * 症状是账单在涨、日志在刷、而任务纹丝不动，且没有任何一处能一眼看出"这个 Agent
 * 根本起不来"。SPEC §2 约束 2 把额度耗尽定为一等故障态，把一个已知起不来的 Agent
 * 做成额度黑洞与那条约束直接冲突。
 *
 * 备选方案是"折进 sleeping + 加一个 needsHuman 标记位"，被否决：那等于把状态拆成
 * 「状态 + 一个改变状态语义的布尔」，判断"这条消息会不会唤醒它"就要读两个字段，
 * 而漏读一个的后果正是上面那个额度黑洞。四态里每个状态都能独立回答那个问题。
 *
 * 代价如实记下：SPEC §6 的字面三态与实现不一致，读规格的人会少看到一个状态。
 * 对策是所有对外面（REST 过滤、CLI `--state`、MCP `list_agents`）都把四个取值
 * 一起列出来，不存在"某处只认三个"的地方。
 */
export type AgentState = 'active' | 'sleeping' | 'disabled' | 'error';

/** 全部状态取值。REST schema、CLI 提示、MCP 工具描述一律从这里派生，杜绝某处只认三个。 */
export const AGENT_STATES = ['active', 'sleeping', 'disabled', 'error'] as const;

/**
 * 这个状态下，一条定向消息会不会把它唤醒（SPEC §7 唤醒语义的唯一判据）。
 *
 * 做成函数而不是在各处写 `state !== 'disabled' && state !== 'error'`：
 * 那种写法每多一处就多一个"新增状态时会漏改"的地方。
 */
export function wakesOnMessage(state: AgentState): boolean {
  return state === 'active' || state === 'sleeping';
}

/** 三层协调角色（SPEC §5）。02 号票只用 worker，04/06 号票铺开另两个。 */
export type AgentRole = 'manager' | 'leader' | 'worker';

export interface AgentRecord {
  id: string;
  name: string;
  vendor: VendorId;
  role: AgentRole;
  /** SPEC §2 约束 4：resume 必须回这里 */
  cwd: string;
  state: AgentState;
  sessionId: string | null;
  /** CLI 是否真正建立过这个会话；决定下次是 --resume 还是以此 id 开新会话 */
  sessionEstablished: boolean;
  model: string | null;
  systemPrompt: string | null;
  teamId: string | null;
  projectId: string | null;
  resumeAttempts: number;
  lastError: string | null;
  /**
   * per-Agent 消费游标（SPEC §7 断线补收）：seq ≤ 它的定向消息已确认写进 CLI。
   *
   * 大于它的是"记了账但没送到"，下次拉起进程时补投。见迁移 006 的说明。
   */
  deliveredSeq: number;
  /** 最近一次有事发生的时刻（ISO）。idleTimeout 自动休眠的判据。 */
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAgentInput {
  name: string;
  vendor: VendorId;
  cwd: string;
  role?: AgentRole;
  model?: string | null;
  systemPrompt?: string | null;
  teamId?: string | null;
  projectId?: string | null;
  /** 默认 true：建完就把进程拉起来。false 则建成 sleeping，等消息唤醒。 */
  autoStart?: boolean;
}

export interface ListAgentsFilter {
  state?: AgentState;
  /** 按三层角色过滤（SPEC §5）。任务派单要靠它挑出 Worker。 */
  role?: string;
  vendor?: VendorId;
  teamId?: string;
  projectId?: string;
}
