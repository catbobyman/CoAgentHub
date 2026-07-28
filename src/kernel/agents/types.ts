import type { VendorId } from '../adapters/types.js';

/**
 * Agent 生命周期状态（SPEC §6）。
 *
 * 三态是规格定的主干：
 * - `active`   常驻进程在
 * - `sleeping` 无进程 + 会话存档，定向消息可唤醒
 * - `disabled` 显式停用，消息不唤醒（须人工启用）
 *
 * `error` 是第四个、也是本票新增的：监督重试耗尽后的终态。它在形态上等于
 * sleeping（无进程），但**不自动唤醒**且带"需人工处理"的语义——把它折进 sleeping
 * 会让一个反复崩溃的 Agent 在每条消息到来时都重启一遍，把额度烧光还看不出异常。
 * 10 号票补全三态时可重新裁决是否折叠。
 */
export type AgentState = 'active' | 'sleeping' | 'disabled' | 'error';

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
