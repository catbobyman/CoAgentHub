/**
 * Agent 生命周期写入面的纯判定层（28 号票二档）。
 *
 * 与 create-logic / spaces-logic 同款纪律：无 DOM、无 React，node:test 直测
 * （test/unit/gui-agent-actions.test.ts）。组件只消费，不复制任何一行规则。
 *
 * 内核 import 全部来自浏览器安全纯模块：
 * - agents/types：AGENT_STATES / AGENT_ROLES（只依赖 shared/errors）；
 * - adapters/types：VENDOR_IDS（零 import 的纯类型/常量模块）——
 *   schemas.ts 的 vendorSchema 就是 z.enum(['claude-code','codex','kimi'])，
 *   与 VENDOR_IDS 同一份取值（内核 quota-routes / cli/option-values 也吃它），
 *   这里不抄数组。
 */
import {
  AGENT_ROLES,
  AGENT_STATES,
  type AgentRole,
  type AgentState,
} from '../../../src/kernel/agents/types.js';
import { VENDOR_IDS, type VendorId } from '../../../src/kernel/adapters/types.js';
import type { MessageKey } from '../i18n/index.js';

export { AGENT_ROLES, AGENT_STATES, VENDOR_IDS };
export type { AgentRole, AgentState, VendorId };

// ---------------------------------------------------------------------------
// 规格 A：详情页动作条（sleep / wake / disable / enable）
// ---------------------------------------------------------------------------

/** 四个生命周期动作；端点一律 `POST /api/agents/:ref/<action>`（agent-routes.ts:126-169）。 */
export const AGENT_ACTIONS = ['sleep', 'wake', 'disable', 'enable'] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

/**
 * 启用矩阵：某状态下哪些动作内核**不会拒绝**（判据 = kernel/agents/supervisor.ts，
 * 2026-08-04 逐函数核实；transition() 在 :1819——条件不满足不报错、原样返回，
 * 所以"会被拒"只有显式 throw 的那几条）：
 *
 * - sleep（:701 起）：仅 disabled 被拒（:707-714 conflict）；transition 允许
 *   active|sleeping|error → sleeping（:723-729，注释明写"从 error 也允许睡"）。
 * - wake（:784 起）：仅 disabled 被拒（:790-797）；active 也收——wake 对 active
 *   等于"确保进程活着 + 补投欠着的消息 + 清重试计数"（:806-814），是真动作。
 * - disable（:827 起）：无任何前置拒绝；transition from 含全部四态（:831-837），
 *   disabled → disabled 幂等收下。
 * - enable（:846 起）：仅 disabled 可启用，其余状态 conflict（:848-854）。
 *
 * 组件按这张表亮灭按钮；被拒的边界情况（竞态下状态刚变）仍由内核错误体兜底如实展示。
 */
export function agentActionMatrix(state: AgentState): Record<AgentAction, boolean> {
  return {
    sleep: state !== 'disabled',
    wake: state !== 'disabled',
    disable: true,
    enable: state === 'disabled',
  };
}

/** agentDisableSchema 的 reason 上限（z.string().min(1).max(2000).nullish()）。 */
export const DISABLE_REASON_MAX = 2000;

export interface AgentActionRequest {
  path: string;
  /** 恒有值：sleep/wake 走 emptyBodySchema，必须发 `{}` 而不是空 body */
  body: Record<string, unknown>;
}

/**
 * 一次生命周期动作的请求计划（路径 + 请求体）。
 *
 * - sleep / wake：emptyBodySchema——一个多余字段都不许有，发 `{}`；
 * - enable：agentEnableSchema 的 `start` 不暴露（schema 注释明写"启用≠立刻烧额度"，
 *   默认落 sleeping 由下一条消息自然唤醒），发 `{}`；
 * - disable：reason 可选；空白不带键（min(1) 会拒空串），超长在构造处兜底截断。
 */
export function agentActionRequest(
  agentRef: string,
  action: AgentAction,
  reason = '',
): AgentActionRequest {
  const path = `/api/agents/${encodeURIComponent(agentRef)}/${action}`;
  if (action !== 'disable') return { path, body: {} };
  const trimmed = reason.trim().slice(0, DISABLE_REASON_MAX);
  return { path, body: trimmed === '' ? {} : { reason: trimmed } };
}

/** 动作 → 文案键（键全集钉死在 zh-CN-dashboard.ts「28 号票二档」段）。 */
export function agentActionMessageKey(action: AgentAction): MessageKey {
  return `dashboard.agent.action.${action}`;
}

// ---------------------------------------------------------------------------
// 规格 B：新建 Agent（payload 对齐 createAgentSchema，schemas.ts:93-121）
// ---------------------------------------------------------------------------

/** createAgentSchema 的 name 上限（z.string().min(1).max(100)）。 */
export const AGENT_NAME_MAX = 100;

/** createAgentSchema 的 cwd 上限（z.string().max(4096)）。 */
export const AGENT_CWD_MAX = 4096;

/** 角色默认 worker（schema optional，内核默认也是 worker；表单显式选显式发）。 */
export const DEFAULT_AGENT_ROLE: AgentRole = 'worker';

/** 厂商默认取 VENDOR_IDS 首位（claude-code）。 */
export const DEFAULT_AGENT_VENDOR: VendorId = VENDOR_IDS[0];

export interface AgentCreateDraft {
  name: string;
  vendor: VendorId;
  role: AgentRole;
  /** 表单原文；空白 = 留平台分配家目录（推荐形态，schema 注释原话） */
  cwd: string;
  /** checkbox；勾选 = schema 默认 autoStart:true，不勾发 autoStart:false */
  autoStart: boolean;
}

export type AgentCreatePayload = {
  name: string;
  vendor: VendorId;
  role: AgentRole;
  cwd?: string;
  autoStart?: false;
};

/**
 * POST /api/agents 的请求体。strictObject 下多一键就是 400，所以：
 * - cwd 空白**不带键**（留空由监督者分配 per-Agent 平台家目录，07 号票路线 C；
 *   绝对路径校验不在这里复刻——内核的中文错误体更准，原样展示即可）；
 * - autoStart 勾选时**不带键**（与 schema 默认 true 同义，payload 保持最小）、
 *   不勾发 `autoStart:false`；
 * - model / systemPrompt / teamId / projectId 不暴露（CLI 已覆盖，票面裁剪精神）。
 */
export function buildAgentPayload(draft: AgentCreateDraft): AgentCreatePayload {
  const cwd = draft.cwd.trim().slice(0, AGENT_CWD_MAX);
  return {
    name: draft.name.trim().slice(0, AGENT_NAME_MAX),
    vendor: draft.vendor,
    role: draft.role,
    ...(cwd === '' ? {} : { cwd }),
    ...(draft.autoStart ? {} : { autoStart: false as const }),
  };
}

/** 名称必填且 ≤100（trim 后判定，与发出去的值同源）。 */
export function agentNameValid(name: string): boolean {
  const trimmed = name.trim();
  return trimmed !== '' && trimmed.length <= AGENT_NAME_MAX;
}
