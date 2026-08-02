/**
 * 注入给 Agent 的消息包的格式化（SPEC §6 打断语义：
 * "新消息默认排队，回合结束后以**历史区 + 当前消息**格式化注入（AgentTeams 防串台协议）"）。
 *
 * ## 这个格式解决的是一个真实的串台问题
 *
 * 一个 Agent 干完一个回合，期间攒了三条消息：派单方催进度、人插了一句改需求、
 * 内核补了一条任务超时提醒。把它们**逐条**塞进去，模型会把最后一条当成"当前指令"、
 * 前两条当成已经处理过的上文，于是改需求那条被无声地跳过。把它们**拼成一坨**塞进去
 * 更糟：模型分不清哪句是谁说的，会开始回答一个混合出来的问题。
 *
 * AgentTeams 的做法（也是这里抄的）是把消息包切成两段并显式标注：
 * 一段**历史区**（在你忙的时候到的，按时间先后，逐条带来源），一段**当前消息**
 * （这一次真正要你回应的）。模型据此知道"历史区是要读的上下文，当前消息是要做的事"。
 *
 * ## 为什么这件事必须在内核做，而不是交给适配器
 *
 * 因为它是**厂商中立的协议**。交给适配器就会出现 Claude 那家有历史区、Codex 那家
 * 只有一坨的分叉，而症状（某一家的 Worker 偶尔漏掉一条消息）几乎无法归因。
 * 内核这一层排队与格式化之后，三家收到的字节完全一样。
 */

/** 一条待注入的消息。`seq` 是事件日志游标，补投与去重都靠它。 */
export interface PendingMessage {
  /** 事件日志里那条 `agent.message.user` 的 seq；用于推进 per-Agent 消费游标 */
  seq: number;
  text: string;
  /** 谁说的：human / agent:<id> / kernel */
  actor: string;
  /** 事件时间（ISO） */
  ts: string;
  /** 这条消息属于哪个任务线程；审批关联与 GUI 时间流都沿用事件本身的维度。 */
  taskId?: string | null;
  /** 这条消息属于哪个人机会话；`do --wait` 用它隔离并发会话的审批结论。 */
  conversationId?: string | null;
  /** 频道消息与普通定向消息共用消费游标，但持久真相仍只有频道事件一份。 */
  source?: 'direct' | 'team-channel';
  /** 纯发布/发给其他成员的频道消息只进历史区，绝不能单独触发一个回合。 */
  contextOnly?: boolean;
}

/** 把频道事件渲染成 Agent 能明确辨认来源与权限边界的上下文/点名消息。 */
export function renderTeamChannelMessage(input: {
  teamName: string;
  actor: string;
  text: string;
  mode: 'publish' | 'mention' | 'coordinator';
  targeted: boolean;
}): string {
  const title =
    input.mode === 'coordinator'
      ? input.targeted
        ? '请协调者'
        : '协调请求'
      : input.mode === 'mention' && input.targeted
        ? '@你'
        : '发布';
  return [
    `【团队频道 ${title}】${input.teamName}`,
    '',
    `来自 ${input.actor}：`,
    '',
    input.text.trim(),
    '',
    input.targeted
      ? '这是一条频道里的定向消息，不是任务指派；请按你已有的角色与工具边界处理或回应。'
      : '这是团队频道上下文，不是发给你的任务指派。',
  ].join('\n');
}

/** 消息包的来源：回合中排队攒下的，还是掉线期间没送到、这次补投的。 */
export type InjectionReason = 'queued' | 'redelivered';

const HEADERS: Record<InjectionReason, string> = {
  queued: '你正在跑上一个回合时，平台替你收下了下面这些消息',
  redelivered: '下面这些消息在你不在线时到达，平台一直替你留着，现在补投给你',
};

/**
 * 把消息包渲染成一次注入的正文。
 *
 * 只有一条且没有历史时**原样返回那条消息**——绝大多数投递是这种情形，
 * 给每一条派单都套一层"历史区/当前消息"的壳只会让提示词变长、让模型多绕一层。
 */
export function renderMessagePacket(
  history: readonly PendingMessage[],
  current: { text: string } | null,
  reason: InjectionReason,
): string {
  if (history.length === 0) return current?.text ?? '';

  const lines: string[] = [
    `## 历史区（${HEADERS[reason]}，共 ${history.length} 条，按时间先后）`,
    '',
    '这一段是**上下文**，不是这一次要你做的事。逐条读完再看下面的「当前消息」；',
    '若其中有改变需求或已被后来者推翻的内容，以最靠后的为准。',
    '',
  ];

  history.forEach((message, index) => {
    lines.push(`### 第 ${index + 1} 条 —— 来自 ${message.actor}（${message.ts}）`);
    lines.push('');
    lines.push(message.text);
    lines.push('');
  });

  if (current === null) {
    // 补投场景：没有"当前消息"，最后一条历史就是要回应的那条。必须说清楚，
    // 否则模型会读完历史区然后停在那儿等一个永远不来的指令。
    lines.push('## 当前消息');
    lines.push('');
    lines.push('（没有新的指令。请从上面最后一条开始，接着把该做的事做完。）');
    return lines.join('\n');
  }

  lines.push('## 当前消息');
  lines.push('');
  lines.push(current.text);
  return lines.join('\n');
}
