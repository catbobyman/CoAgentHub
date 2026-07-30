import { CoagentError } from '../../shared/errors.js';
import type { EventLog } from '../events/event-log.js';
import { ACTOR_HUMAN, ACTOR_KERNEL } from '../events/types.js';
import { InboxProjection, type InboxItem } from '../inbox/projection.js';

/**
 * 逐操作审批的内核侧（15 号票；SPEC §2 约束 5、§4、§7、§13）。
 *
 * ## 它是什么
 *
 * Claude Code 的 `--permission-prompt-tool` 把"这一步危险操作要不要放行"变成一次
 * **MCP 工具调用**：CLI 在模型要动某个需要授权的工具时，转而调我们指定的那个工具，
 * 拿到 `allow` 才继续、拿到 `deny` 就把拒绝理由回给模型。本服务就是那次调用的
 * 另一端——它把请求变成人的收件箱条目（SPEC §4：Inbox 是对 `notification.*` 的投影），
 * 然后**挂起**，直到人在 CLI/GUI 上批或拒。
 *
 * 于是 SPEC §13 那句"审批请求进 Inbox → approve 后操作继续、reject 后 Agent 收到
 * 拒绝并可继续对话"在这里闭环，不需要任何轮询。
 *
 * ## 在途请求刻意只在内存里，不落表
 *
 * 等在这条请求上的是一次**在飞的 HTTP 请求**（Agent 的 CLI 进程正卡在那次 MCP 调用上）。
 * 内核一旦重启，那个连接必然已经断了——把在途请求持久化只会造出一批"库里说在等、
 * 而根本没有人在等"的幽灵，也就是第二个权威。所以：
 *   - 事件日志里**有**完整记录（请求、决定、超时），审计与 GUI 时间流一条不缺；
 *   - "还在等谁"这份**易失**状态只在内存里，停机时统一按拒绝收口（见 {@link shutdown}）。
 *
 * ## 超时是必须的，不是保险丝
 *
 * 没有超时的话，一次没人处理的审批会把那个 Agent 的这一步操作永久挂住，而症状是
 * "Worker 不动了"——与进程崩溃、与回合卡死长得一模一样。到点按**拒绝**收口
 * （不是放行）：无人值守时把危险操作默认放行，正是逐操作审批要防的那件事。
 */

export const APPROVAL_EVENT_TYPES = {
  /** 审批请求（Inbox 条目本体）。 */
  requested: 'notification.approval.requested',
  /** 审批有了结论：人批了 / 人拒了 / 超时 / 内核停机。 */
  decided: 'approval.request.decided',
} as const;

/** 一次审批的结局。四档都要能在事件流里分辨——它们对"下一步该做什么"的含义完全不同。 */
export type ApprovalOutcome = 'approved' | 'rejected' | 'timeout' | 'kernel_shutdown';

export interface ApprovalRequestInput {
  agent: { id: string; name: string; teamId: string | null; projectId: string | null };
  /** CLI 想动的那个工具名（Bash / Write / mcp__xxx__yyy …）。 */
  toolName: string;
  /** 工具入参原样带上——人要看的正是"它到底想跑哪条命令"。 */
  toolInput: Record<string, unknown>;
  /** CLI 给的这次工具调用 id；有它就能幂等（同一次调用重试不产生第二条待办）。 */
  toolUseId?: string | null;
}

export interface ApprovalResult {
  outcome: ApprovalOutcome;
  /** 人给的一句话（批注 / 拒绝理由）；超时与停机由内核填。 */
  note: string | null;
  /** 这条审批对应的收件箱条目 id（= 请求事件 id）。 */
  itemId: string;
}

/** 内核工具面拿得到的窄接口——MCP 工具只需要"提一次请求然后等结论"。 */
export interface ApprovalPort {
  request(input: ApprovalRequestInput): Promise<ApprovalResult>;
}

interface Pending {
  itemId: string;
  agentId: string;
  agentName: string;
  toolName: string;
  teamId: string | null;
  projectId: string | null;
  /**
   * 同一条请求可能有多个等待者：CLI 重试同一次工具调用时，幂等键让事件只落一条，
   * 但确实有两次 HTTP 请求各自在等一个答复。给每一个都答复，不然那一次会挂到超时。
   */
  waiters: Array<(result: ApprovalResult) => void>;
  timer: NodeJS.Timeout;
}

export interface ApprovalServiceOptions {
  eventLog: EventLog;
  /** 多久没人处理就按拒绝收口。0 = 不超时（**不推荐**，见文件头）。 */
  timeoutMs: number;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
}

/** 工具入参在收件箱标题/正文里的截断长度——命令本身要看得全，超长入参不该撑爆事件。 */
const INPUT_PREVIEW_LIMIT = 2000;
const TITLE_LIMIT = 90;

function previewInput(input: Record<string, unknown>): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  return text.length <= INPUT_PREVIEW_LIMIT ? text : `${text.slice(0, INPUT_PREVIEW_LIMIT)}…（已截断）`;
}

/** 标题里那一行"它想干什么"。命令类工具优先印命令本身——那才是人要判断的东西。 */
function summarizeInput(input: Record<string, unknown>): string {
  for (const key of ['command', 'file_path', 'path', 'url', 'pattern', 'query']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.length <= TITLE_LIMIT ? value : `${value.slice(0, TITLE_LIMIT)}…`;
    }
  }
  const keys = Object.keys(input);
  return keys.length === 0 ? '（无参数）' : `参数：${keys.join('、')}`;
}

export class ApprovalService implements ApprovalPort {
  private readonly pending = new Map<string, Pending>();
  private readonly inbox: InboxProjection;
  private stopped = false;

  constructor(private readonly options: ApprovalServiceOptions) {
    this.inbox = new InboxProjection(options.eventLog);
  }

  /** 当前还挂着几条（`/api/status` 与测试用）。 */
  pendingCount(): number {
    return this.pending.size;
  }

  /**
   * 提一次审批请求，挂起到人给出结论。
   *
   * **事件先落库，再挂起**——与 supervisor.send / postTaskMessage 同一条纪律：
   * 先挂起的话，内核在写事件之前被杀，人永远不会知道有过这次请求，而 Agent 那边
   * 只表现为"卡住了"。
   */
  async request(input: ApprovalRequestInput): Promise<ApprovalResult> {
    if (this.stopped) {
      throw new CoagentError(
        'precondition_failed',
        '内核正在停机，不再受理新的审批请求。这一步操作按拒绝处理。',
        { details: { agentId: input.agent.id, toolName: input.toolName } },
      );
    }

    const summary = summarizeInput(input.toolInput);
    const event = await this.options.eventLog.append({
      type: APPROVAL_EVENT_TYPES.requested,
      actor: ACTOR_KERNEL,
      agentId: input.agent.id,
      teamId: input.agent.teamId,
      projectId: input.agent.projectId,
      // **刻意不挂 taskId。** 任务被验收/打回时内核会把该任务名下所有待办一并
      // resolve（TaskService.resolveTaskNotifications）——一条正卡着某个操作的
      // 审批请求被那条路顺手清掉的话，等在这里的 Agent 永远等不到答复，
      // 而收件箱里干干净净。审批的生死只由本服务掌握。
      ...(input.toolUseId
        ? { idempotencyKey: `approval:${input.agent.id}:${input.toolUseId}` }
        : {}),
      payload: {
        needsHuman: true,
        severity: 'warn',
        agentName: input.agent.name,
        toolName: input.toolName,
        toolUseId: input.toolUseId ?? null,
        title: `${input.agent.name} 要执行 ${input.toolName}：${summary}`,
        detail:
          `Agent「${input.agent.name}」请求执行工具 ${input.toolName}。\n\n` +
          `入参：\n${previewInput(input.toolInput)}\n\n` +
          `批准前请看清它到底要动什么。这一步操作正**挂起等你**，` +
          `${this.options.timeoutMs > 0 ? `${Math.round(this.options.timeoutMs / 60000)} 分钟内没人处理会按拒绝收口。` : '没有超时，不处理它会一直等。'}`,
        hint: `放行：coagent inbox approve <条目 id>；拒绝：coagent inbox reject <条目 id> --reason "…"`,
      },
    });

    // 幂等键命中时拿回的是**首次**那条事件；此时可能已经有人在等它了，合并进去即可。
    const existing = this.pending.get(event.id);
    if (existing !== undefined) {
      return new Promise<ApprovalResult>((resolve) => existing.waiters.push(resolve));
    }

    return new Promise<ApprovalResult>((resolve) => {
      const entry: Pending = {
        itemId: event.id,
        agentId: input.agent.id,
        agentName: input.agent.name,
        toolName: input.toolName,
        teamId: input.agent.teamId,
        projectId: input.agent.projectId,
        waiters: [resolve],
        timer: setTimeout(() => {
          void this.settle(event.id, {
            outcome: 'timeout',
            actor: ACTOR_KERNEL,
            note:
              `${Math.round(this.options.timeoutMs / 60000)} 分钟内没有人处理这条审批，内核按**拒绝**收口。` +
              '（默认放行会让"无人值守时把危险操作放过去"变成常态，正是逐操作审批要防的那件事。）',
          });
        }, this.options.timeoutMs > 0 ? this.options.timeoutMs : 2 ** 31 - 1),
      };
      // 不 unref：审批在等的是人，而"等人"期间内核本来就该活着。真要停机时
      // shutdown() 会把它们一并收口，不依赖定时器自己到点。
      this.pending.set(event.id, entry);
    });
  }

  /**
   * 人在收件箱里给了结论。
   *
   * **返回 null = 这个条目不是审批请求**，调用方（REST 路由）据此继续走任务验收
   * 那条路。做成"先问一句"而不是在路由里判类型，是为了让"什么算审批条目"只有
   * 本服务一个说法——路由层照着事件类型字符串再判一次的话，将来加第二种审批
   * 就会有一处漏改。
   */
  async decideByInboxRef(
    ref: string,
    decision: { outcome: 'approved' | 'rejected'; actor?: string; note: string | null },
  ): Promise<{ item: InboxItem; outcome: ApprovalOutcome; note: string | null; stale: boolean } | null> {
    let item: InboxItem;
    try {
      item = await this.inbox.get(ref.trim());
    } catch {
      // 不是条目 id（可能是 `task:<id>` 这种任务引用）——那就不归本服务管
      return null;
    }
    if (item.type !== APPROVAL_EVENT_TYPES.requested) return null;

    const settled = await this.settle(item.id, {
      outcome: decision.outcome,
      actor: decision.actor ?? ACTOR_HUMAN,
      note: decision.note,
    });
    return { item, outcome: decision.outcome, note: decision.note, stale: settled.stale };
  }

  /**
   * 给一条审批下结论：落事件 → 从收件箱里划掉 → 答复所有等待者。
   *
   * `stale` 表示"事件与收件箱都处理了，但**没有任何在飞的操作**在等这个答复"
   * ——内核重启过、或者它早就超时收口了。这一条必须如实回给人：否则他会以为
   * 自己刚刚放行了一个操作，而那个操作其实几小时前就被拒绝掉了。
   */
  private async settle(
    itemId: string,
    decision: { outcome: ApprovalOutcome; actor: string; note: string | null },
  ): Promise<{ stale: boolean }> {
    const entry = this.pending.get(itemId);
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      this.pending.delete(itemId);
    }

    await this.options.eventLog
      .append({
        type: APPROVAL_EVENT_TYPES.decided,
        actor: decision.actor,
        ...(entry !== undefined
          ? { agentId: entry.agentId, teamId: entry.teamId, projectId: entry.projectId }
          : {}),
        // 同一条审批只该有一个结论。没有这个键的话，人的重复点击会在时间流里
        // 堆出两条互相矛盾的"已批准"。
        idempotencyKey: `approval-decision:${itemId}`,
        payload: {
          targetEventId: itemId,
          outcome: decision.outcome,
          note: decision.note,
          ...(entry !== undefined ? { agentName: entry.agentName, toolName: entry.toolName } : {}),
          stale: entry === undefined,
        },
      })
      .catch((error) => this.options.onError?.(error));

    // 从收件箱里划掉（SPEC §4：原始记录保留，只追加一条指回它的标记）
    await this.inbox
      .get(itemId)
      .then((item) =>
        this.inbox.resolve({
          item,
          action: decision.outcome,
          actor: decision.actor,
          note: decision.note,
        }),
      )
      .catch((error) => this.options.onError?.(error));

    if (entry === undefined) return { stale: true };

    const result: ApprovalResult = {
      outcome: decision.outcome,
      note: decision.note,
      itemId,
    };
    for (const waiter of entry.waiters) waiter(result);
    this.options.onLog?.(
      `审批 ${itemId}（${entry.agentName} 的 ${entry.toolName}）结论：${decision.outcome}。`,
    );
    return { stale: false };
  }

  /**
   * 停机收口：把还挂着的审批一律按拒绝答复。
   *
   * 不收口的话，那些 MCP 请求会挂到 HTTP 层超时，而 Agent 侧看到的是一个含糊的
   * 网络错误——它无从知道"这一步没被放行"。按拒绝答复则是一句它读得懂的话。
   */
  async shutdown(): Promise<void> {
    this.stopped = true;
    const ids = [...this.pending.keys()];
    for (const id of ids) {
      await this.settle(id, {
        outcome: 'kernel_shutdown',
        actor: ACTOR_KERNEL,
        note: '内核停机，这条审批没有等到人的结论，按拒绝收口。重启后可以让 Agent 重新尝试这一步。',
      }).catch((error) => this.options.onError?.(error));
    }
  }
}
