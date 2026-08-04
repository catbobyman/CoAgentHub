import type { NormalizedEvent, NormalizedEventKind } from '../adapters/types.js';
import type { AppendEventInput } from '../events/types.js';
import { actorForAgent, ACTOR_HUMAN, ACTOR_KERNEL } from '../events/types.js';
import type { AgentRecord } from './types.js';

/**
 * Agent 域的内核事件类型（SPEC §7：新增语义加事件类型，而不是加表）。
 *
 * 命名遵守 `<域>.<对象>.<动作>`。三家 CLI 的输出在 adapters 层已经归一化成
 * 厂商中立的 {@link NormalizedEvent}，到这里再统一翻译成事件类型——
 * **因此 12/14 号票的 Codex/Kimi 适配器完全不需要认识这个文件**，
 * 它们只要产出正确的 NormalizedEvent，事件就自动与 Claude 的同构。
 */
export const AGENT_EVENT_TYPES = {
  created: 'agent.lifecycle.created',
  stateChanged: 'agent.lifecycle.state_changed',

  processStarted: 'agent.process.started',
  processExited: 'agent.process.exited',
  /** 崩溃后续接原会话（SPEC §6 有限次 resume 重试） */
  processResumed: 'agent.process.resumed',
  /** 重试耗尽，不再自动拉起 */
  processFailed: 'agent.process.failed',

  /** CLI 侧会话已建立，session id 确认 */
  sessionStarted: 'agent.session.started',

  /** 注入给 Agent 的消息（人或别的 Agent 说的） */
  messageUser: 'agent.message.user',
  /** 已经入日志、但被并发急停持久作废，永不参与断线补投。 */
  messageCancelled: 'agent.message.cancelled',
  /**
   * 消息被排进队列，等这一回合结束再注入（SPEC §6：新消息默认排队）。
   *
   * 单独一条事件而不是只靠 message.user：排队与立即投递在时间流上必须能区分，
   * 否则"Manager 明明发了消息、Worker 三分钟后才开始动"看着像投递丢了。
   */
  messageQueued: 'agent.message.queued',
  /**
   * 一次消息包已注入（可能含历史区）。payload 带条数与游标推进到哪。
   *
   * 这是"消息真的进了 CLI"的唯一权威记录，per-Agent 消费游标就是跟着它推进的。
   */
  messageDelivered: 'agent.message.delivered',
  /** 掉线/崩溃期间没送到的消息，这次补投了（SPEC §7 断线补收） */
  messageRedelivered: 'agent.message.redelivered',
  messageText: 'agent.message.text',
  messageThinking: 'agent.message.thinking',

  toolInvoked: 'agent.tool.invoked',
  toolResult: 'agent.tool.result',

  turnEnded: 'agent.turn.ended',
  /**
   * 一个正在跑的回合被**打断**了（15 号票；SPEC §6：人可打断，Agent 间永不互相打断）。
   *
   * 只有打断真的执行了才发——排队的那条走 {@link messageQueued}。两者必须能在
   * 时间流上一眼分辨：GUI 的 A 型时间流要在"人插进来"这一刻画一条线，
   * 而"消息排到回合之后"在观感上是完全不同的一件事。
   *
   * payload.by 是打断者（`mayInterrupt` 只放行人与内核，所以只可能是这两者）。
   */
  turnInterrupted: 'agent.turn.interrupted',

  /**
   * 额度状态播报（SPEC §2 约束 2 的一等故障态，11 号票据此冻结厂商池）。
   *
   * **不等于"已经耗尽"**：厂商每回合播报一次当前窗口状态时也走这个类型，
   * 该不该停派一律看 payload 里的 `exhausted`。
   */
  quotaLimited: 'agent.quota.limited',
  /** CLI 的带外提示（钩子失败、升级提醒…）。severity 在 payload 里 */
  streamNotice: 'agent.stream.notice',
  /** CLI 报出的错误（认证失败、MCP 没连上…），不等于进程崩溃 */
  error: 'agent.error',
  /** 没认出来的输出行——CLI 升级的早期预警信号，刻意入库而不是丢弃 */
  streamUnrecognized: 'agent.stream.unrecognized',

  /** 空闲超过 idleTimeout，内核优雅休眠了它（SPEC §6） */
  idleSlept: 'agent.lifecycle.idle_slept',
  /**
   * 内核启动/周期对账修正了一处漂移（SPEC §6：启动对账 + 低频对账定时器兜底）。
   *
   * payload 说明修了什么（库里写着 active 但没有进程…）。刻意入库：
   * 对账**静默**修复是最坏的形态——它同时藏起了"平台上次不是干净停的"这条信息。
   */
  reconciled: 'agent.lifecycle.reconciled',
} as const;

/**
 * 需要人处理的通知（SPEC §4：Inbox 是投影）。
 *
 * Inbox 不是一张表，而是对 `notification.*` 这一族事件的投影。
 * 03/15 号票补 Inbox 时按前缀订阅即可，不必逐个登记类型。
 */
export const NOTIFICATION_EVENT_TYPES = {
  agentFailed: 'notification.agent.failed',
  /**
   * Agent 主动请求人介入（SPEC §10 的 `request_human`）。
   *
   * 15 号票会把"人类介入原语"铺开（插话、暂停、改派、急停）；本票只落最基本的
   * 那一半——Agent 说"我需要人来决定"，人在收件箱里看得见。没有它的话，
   * Manager 遇到需要拍板的事只能 send_message，而那条消息淹在会话流里没人会注意。
   */
  humanRequested: 'notification.agent.human_requested',
  /**
   * 厂商额度池被冻结（11 号票；SPEC §6：停派 + 通知你 + 记录重置时间）。
   *
   * 由 quota/pool.ts 的冻结消费者发出：订到 `agent.quota.limited` 且
   * `exhausted === true` 时冻结该厂商池。payload 带 vendor / reason /
   * resetAtEpochSec / pending（排队数），resetAtEpochSec 为 null 表示厂商没说
   * 什么时候恢复——那种冻结不自动解，只能靠人工。
   */
  quotaFrozen: 'notification.quota.frozen',
  /** 冻结窗口到点（或人工）解冻，该厂商池恢复派单。payload 带将恢复的 pending 数。 */
  quotaUnfrozen: 'notification.quota.unfrozen',
} as const;

/** 归一化事件 → 内核事件类型。三家共用这一张表，事件同构就落在这里。 */
const KIND_TO_TYPE: Record<NormalizedEventKind, string> = {
  session: AGENT_EVENT_TYPES.sessionStarted,
  text: AGENT_EVENT_TYPES.messageText,
  thinking: AGENT_EVENT_TYPES.messageThinking,
  tool_use: AGENT_EVENT_TYPES.toolInvoked,
  tool_result: AGENT_EVENT_TYPES.toolResult,
  turn_end: AGENT_EVENT_TYPES.turnEnded,
  rate_limit: AGENT_EVENT_TYPES.quotaLimited,
  notice: AGENT_EVENT_TYPES.streamNotice,
  error: AGENT_EVENT_TYPES.error,
  unrecognized: AGENT_EVENT_TYPES.streamUnrecognized,
};

/**
 * 一个回合的触发上下文（谁让它跑起来的、为哪个任务/会话跑）。
 *
 * 由监督者按当前回合传入（supervisor 的 turnCorrelation）。给 null 时行为与
 * 28 号票三档之前完全一致——不挂任务/会话关联。
 */
export interface TurnContext {
  taskId: string | null;
  conversationId: string | null;
}

/**
 * 把一条归一化事件翻译成待写入事件日志的记录。
 *
 * 关联字段（agentId / teamId / projectId）在这里一次性挂上——SPEC §7 的
 * "消息只存一份，各视图按字段过滤投影"全靠它们，漏了就等于事件落库却
 * 在任何视图里都看不见（`coagent watch agent:<id>` 首当其冲）。
 *
 * `vendor` 一律进 payload：额度冻结是按厂商分池的（SPEC §6），
 * 11 号票要能只凭事件就知道该冻哪个池。
 *
 * ## 为什么只有工具事件挂 taskId（28 号票三档 3C）
 *
 * 此前**所有** Agent 事件都不挂 taskId，后果是任务房间（订阅按 taskId 精确过滤）
 * 里一条工具调用都看不到：实测一个真任务产生 42 条工具事件，它的时间流里是 0 条。
 * 人在 GUI 里问「它现在到底在干什么」，界面答不出来。
 *
 * 挂的只有 `tool_use` / `tool_result` 两类，`text` / `thinking` 刻意不挂：
 * 工具调用是**对世界的改动**（读写文件、跑命令、发消息），属于"这个任务发生了
 * 什么"的事实；模型的中间文本是内心独白，塞进任务时间流只会把真正的事实淹掉。
 * 要看全量独白仍走 `GET /api/agents/:ref/logs`（那条按 agentId 投影，不受此影响）。
 *
 * 历史事件不追溯——已经落库的工具事件仍然没有 taskId，它们在任务房间里依旧不可见。
 */
export function toKernelEventInput(
  agent: AgentRecord,
  event: NormalizedEvent,
  turn: TurnContext | null = null,
): AppendEventInput {
  const base = {
    type: KIND_TO_TYPE[event.kind],
    // Agent 说的话、做的事，actor 就是它自己（SPEC §7：actor = agent:<id>）
    actor: actorForAgent(agent.id),
    agentId: agent.id,
    teamId: agent.teamId,
    projectId: agent.projectId,
  };

  /** 工具事件专用：把当前回合的任务/会话关联挂上（见本函数头注释）。 */
  const withTurn = (): Record<string, string | null> =>
    turn === null ? {} : { taskId: turn.taskId, conversationId: turn.conversationId };

  switch (event.kind) {
    case 'session':
      return {
        ...base,
        actor: ACTOR_KERNEL,
        payload: {
          vendor: agent.vendor,
          sessionId: event.sessionId,
          model: event.model,
          cwd: event.cwd,
          tools: event.tools,
          mcpServers: event.mcpServers,
        },
      };
    case 'text':
    case 'thinking':
      return { ...base, payload: { text: event.text, parentToolUseId: event.parentToolUseId } };
    case 'tool_use':
      return {
        ...base,
        ...withTurn(),
        payload: {
          toolUseId: event.toolUseId,
          name: event.name,
          input: event.input,
          parentToolUseId: event.parentToolUseId,
        },
      };
    case 'tool_result':
      return {
        ...base,
        ...withTurn(),
        payload: {
          toolUseId: event.toolUseId,
          isError: event.isError,
          preview: event.preview,
          parentToolUseId: event.parentToolUseId,
        },
      };
    case 'turn_end':
      return {
        ...base,
        payload: {
          ok: event.ok,
          text: event.text,
          costUsd: event.costUsd,
          durationMs: event.durationMs,
          numTurns: event.numTurns,
          reason: event.reason,
        },
      };
    case 'rate_limit':
      return {
        ...base,
        actor: ACTOR_KERNEL,
        payload: {
          vendor: agent.vendor,
          reason: event.reason,
          exhausted: event.exhausted,
          resetAtEpochSec: event.resetAtEpochSec,
          retryAfterMs: event.retryAfterMs,
          detail: event.detail,
          // 结构化快照原样入库：11 号票靠它区分"五小时窗口满了"与"余额没了"，
          // 两者的处置完全不同（前者等解冻，后者等人充值）。
          quota: event.quota ?? null,
        },
      };
    case 'notice':
      return {
        ...base,
        actor: ACTOR_KERNEL,
        payload: {
          vendor: agent.vendor,
          severity: event.severity,
          code: event.code,
          text: event.text,
        },
      };
    case 'error':
      return {
        ...base,
        actor: ACTOR_KERNEL,
        payload: { vendor: agent.vendor, message: event.message, detail: event.detail },
      };
    case 'unrecognized':
      return {
        ...base,
        actor: ACTOR_KERNEL,
        payload: { vendor: agent.vendor, raw: event.raw },
      };
  }
}

/** 人（或别的 Agent）注入给 Agent 的消息事件。 */
export function toInjectedMessageEvent(
  agent: AgentRecord,
  text: string,
  options: {
    actor?: string;
    interrupt?: boolean;
    idempotencyKey?: string | null;
    /**
     * 关联到任务/会话线程（SPEC §7：消息只存一份，各视图按字段过滤投影）。
     *
     * 派单消息不挂 taskId 的话，它就只出现在 `watch agent:<id>` 里，
     * 而 `watch task:<id>` —— 也就是人最可能盯着的那个视图 —— 是空的。
     */
    taskId?: string | null;
    conversationId?: string | null;
  } = {},
): AppendEventInput {
  return {
    type: AGENT_EVENT_TYPES.messageUser,
    actor: options.actor ?? ACTOR_HUMAN,
    agentId: agent.id,
    teamId: agent.teamId,
    projectId: agent.projectId,
    ...(options.taskId ? { taskId: options.taskId } : {}),
    ...(options.conversationId ? { conversationId: options.conversationId } : {}),
    payload: { text, interrupt: options.interrupt === true },
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  };
}
