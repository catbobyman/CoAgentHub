import { displayWidth, formatFields, type Field } from './format.js';
import type { KernelEvent } from '../kernel/events/types.js';
import { AGENT_EVENT_TYPES, NOTIFICATION_EVENT_TYPES } from '../kernel/agents/events.js';
import { renderTaskEventLine } from './task-render.js';
import { renderProjectEventLine } from './project-render.js';

/**
 * Agent 与其事件流的人类可读渲染。
 *
 * 单独成文件是为了让 `agent logs`（查历史）与 `watch`（订实时）**共用同一套渲染**——
 * 两者看的本来就是同一批事件（SPEC §7：事件只存一份，各视图按字段投影），
 * 渲染要是各写各的，同一条事件在两个命令下长得不一样，用户会以为是两回事。
 */

export interface AgentView {
  id: string;
  name: string;
  vendor: string;
  role: string;
  cwd: string;
  state: string;
  sessionId: string | null;
  sessionEstablished: boolean;
  model: string | null;
  resumeAttempts: number;
  lastError: string | null;
  /** per-Agent 消费游标（SPEC §7 断线补收）：seq ≤ 它的定向消息已确认送达 CLI */
  deliveredSeq?: number;
  /** 最近一次有事发生的时刻（ISO）。idleTimeout 自动休眠的判据 */
  lastActiveAt?: string;
  createdAt: string;
  updatedAt: string;
  pid?: number | null;
}

const STATE_LABEL: Record<string, string> = {
  active: '运行中',
  sleeping: '休眠',
  disabled: '已停用',
  error: '异常',
};

export const stateLabel = (state: string): string => STATE_LABEL[state] ?? state;

export function renderAgentDetail(agent: AgentView): string {
  const fields: Field[] = [
    ['id', agent.id],
    ['名称', agent.name],
    ['厂商', agent.vendor],
    ['角色', agent.role],
    ['状态', stateLabel(agent.state)],
    ['工作目录', agent.cwd],
  ];
  if (agent.pid !== undefined) fields.push(['进程', agent.pid === null ? '（无）' : String(agent.pid)]);
  fields.push(['模型', agent.model ?? '（CLI 默认）']);
  fields.push([
    '会话',
    agent.sessionId === null
      ? '（尚未分配）'
      : `${agent.sessionId}${agent.sessionEstablished ? '' : '（尚未建立）'}`,
  ]);
  if (agent.resumeAttempts > 0) fields.push(['连续重试', `${agent.resumeAttempts} 次`]);
  if (agent.lastActiveAt) fields.push(['最近活动', agent.lastActiveAt]);
  if (agent.lastError) fields.push(['最近错误', agent.lastError]);
  fields.push(['创建于', agent.createdAt]);
  return formatFields(fields);
}

export function renderAgentTable(agents: AgentView[]): string {
  if (agents.length === 0) {
    return '还没有 Agent。用 `coagent agent create <名称> --cwd <目录>` 建一个。';
  }
  const headers = ['名称', '厂商', '角色', '状态', '工作目录'];
  const rows = agents.map((a) => [a.name, a.vendor, a.role, stateLabel(a.state), a.cwd]);
  const widths = headers.map((header, index) =>
    Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[index]!))),
  );
  const line = (cells: string[]): string =>
    cells
      .map((cell, index) => cell + ' '.repeat(widths[index]! - displayWidth(cell)))
      .join('  ')
      .trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

const clip = (text: string, limit = 400): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}…`;

const str = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

/**
 * 一条事件渲染成一行（或一小段）。
 *
 * 时间戳只留时分秒：`watch` 是盯着看的，完整 ISO 串占掉半行宽度却没有信息量；
 * 要精确时间的场景走 `--json`。
 */
export function renderEventLine(event: KernelEvent): string {
  const time = event.ts.slice(11, 19);
  const payload = event.payload;
  const head = `[${time}]`;

  switch (event.type) {
    case AGENT_EVENT_TYPES.messageUser:
      return `${head} 你 → ${clip(str(payload.text))}`;
    case AGENT_EVENT_TYPES.messageText:
      return `${head} Agent → ${clip(str(payload.text))}`;
    case AGENT_EVENT_TYPES.messageThinking:
      return `${head} （思考）${clip(str(payload.text), 200)}`;
    case AGENT_EVENT_TYPES.toolInvoked:
      return `${head} 工具 ${str(payload.name)} ${clip(JSON.stringify(payload.input ?? {}), 200)}`;
    case AGENT_EVENT_TYPES.toolResult:
      return `${head} 工具结果${payload.isError ? '（失败）' : ''} ${clip(str(payload.preview), 200)}`;
    case AGENT_EVENT_TYPES.turnEnded:
      return `${head} 回合结束（${payload.ok ? '成功' : `失败：${str(payload.reason)}`}）`;
    case AGENT_EVENT_TYPES.sessionStarted:
      return `${head} 会话就绪 ${str(payload.sessionId)}（模型 ${str(payload.model) || '默认'}）`;
    case AGENT_EVENT_TYPES.processStarted:
      // "为什么起" 与 "会话续没续上" 是两回事，都得说清楚：否则唤醒一个聊过天的
      // Agent 会被显示成"首次启动"，用户会以为上下文丢了。
      return (
        `${head} 进程已启动（${payload.reason === 'wake' ? '唤醒' : '首次启动'}` +
        `${payload.resumedSession ? '，已 resume 续接原会话' : ''}）` +
        ` pid=${str(payload.pid)} cwd=${str(payload.cwd)}`
      );
    case AGENT_EVENT_TYPES.processResumed:
      return (
        `${head} 意外退出后已重启（第 ${str(payload.attempt)} 次重试` +
        `${payload.resumedSession ? '，已 resume 续接原会话' : '，原会话尚未建立故开新会话'}）` +
        ` pid=${str(payload.pid)} cwd=${str(payload.cwd)}`
      );
    case AGENT_EVENT_TYPES.processExited:
      return `${head} 进程退出（${payload.intentional ? '主动停止' : '意外退出'}，code=${str(payload.code)}）`;
    case AGENT_EVENT_TYPES.processFailed:
      return `${head} 重试耗尽，已停止自动重启`;
    case AGENT_EVENT_TYPES.quotaLimited:
      // 三种情况措辞必须分开：真实输出里大多数这类事件只是"当前窗口还好着呢"的
      // 例行播报，一律写成"额度受限…退避重试中"会让人以为平台天天在限流。
      return payload.exhausted
        ? `${head} 额度已耗尽（${str(payload.reason)}）：${clip(str(payload.detail))}`
        : payload.retryAfterMs != null
          ? `${head} 额度退避重试（${str(payload.reason)}）：${str(payload.retryAfterMs)}ms 后重试`
          : `${head} 额度状态（${str(payload.reason)}）：${clip(str(payload.detail))}`;
    case AGENT_EVENT_TYPES.streamNotice:
      return `${head} CLI 提示（${str(payload.severity)}${payload.code ? `/${str(payload.code)}` : ''}）：${clip(str(payload.text))}`;
    case AGENT_EVENT_TYPES.error:
      return `${head} 错误：${clip(str(payload.message))}`;
    case AGENT_EVENT_TYPES.streamUnrecognized:
      return `${head} 未识别的 CLI 输出（可能是版本变化）：${clip(str(payload.raw), 200)}`;
    case AGENT_EVENT_TYPES.created:
      return `${head} Agent 已创建：${str(payload.name)}（${str(payload.vendor)}）`;
    case AGENT_EVENT_TYPES.stateChanged:
      return `${head} 状态 → ${stateLabel(str(payload.state))}${payload.note ? `（${str(payload.note)}）` : ''}`;
    case AGENT_EVENT_TYPES.messageQueued:
      // 排队与立即投递必须能分辨：否则"Manager 明明发了消息、Worker 三分钟后
      // 才开始动"看着像投递丢了
      return `${head} 消息已排队（对方正在跑一个回合，来自 ${str(payload.from)}）`;
    case AGENT_EVENT_TYPES.messageDelivered:
      return Number(payload.historyCount) > 0
        ? `${head} 已注入消息包：${str(payload.count)} 条（其中 ${str(payload.historyCount)} 条进历史区）`
        : `${head} 消息已注入`;
    case AGENT_EVENT_TYPES.messageRedelivered:
      return `${head} 补投了 ${str(payload.count)} 条掉线期间没送到的消息`;
    case AGENT_EVENT_TYPES.idleSlept:
      return `${head} 空闲超时，已优雅休眠（会话保留，来消息自动唤醒）`;
    case AGENT_EVENT_TYPES.reconciled:
      return (
        `${head} 内核对账：${stateLabel(str(payload.from))} → ${stateLabel(str(payload.to))}` +
        `（${str(payload.trigger) === 'startup' ? '启动时' : '周期'}，原因 ${str(payload.reason)}）` +
        (Number(payload.pendingMessages) > 0 ? `　欠投 ${str(payload.pendingMessages)} 条消息，唤醒时会补投` : '')
      );
    case NOTIFICATION_EVENT_TYPES.humanRequested:
      return `${head} ⚠ ${str(payload.agentName)} 请你拍板：${clip(str(payload.detail))}
         ${str(payload.hint)}`;
    case NOTIFICATION_EVENT_TYPES.agentFailed:
      return `${head} ⚠ 需要你处理：${str(payload.message)}\n         ${str(payload.hint)}`;
    default:
      // 一条线程里往往混着好几个域的事件（它们带同一个 task_id 或 project_id），
      // 几套渲染在这里接力，`watch agent:` / `watch task:` / `watch project:` 与
      // `project show` 才看得到同一份可读输出。少接一棒的症状是某个域的事件
      // 突然退化成一行 JSON，而人会以为那是别的东西。
      return (
        renderTaskEventLine(event) ??
        renderProjectEventLine(event) ??
        `${head} ${event.type} ${clip(JSON.stringify(payload), 200)}`
      );
  }
}
