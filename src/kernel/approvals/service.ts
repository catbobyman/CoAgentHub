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
  /** 触发当前 Agent 回合的人机会话；审批结论靠它回到对应的 `do --wait`。 */
  conversationId?: string | null;
  /**
   * 触发当前回合的任务。只进 payload，不挂事件顶层 taskId：
   * 任务验收会批量 resolve 顶层 taskId 对应的 Inbox 条目，审批不能被那条路误清。
   */
  sourceTaskId?: string | null;
  /** 触发当前回合的消息游标，供审计与并发会话去串台。 */
  sourceMessageSeq?: number | null;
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
  conversationId: string | null;
  sourceTaskId: string | null;
  sourceMessageSeq: number | null;
  /**
   * 同一条请求可能有多个等待者：CLI 重试同一次工具调用时，幂等键让事件只落一条，
   * 但确实有两次 HTTP 请求各自在等一个答复。给每一个都答复，不然那一次会挂到超时。
   */
  waiters: Array<(result: ApprovalResult) => void>;
  timer: NodeJS.Timeout;
}

type AdmittedApproval =
  | { kind: 'historical'; result: ApprovalResult }
  | { kind: 'pending'; waitForDecision: Promise<ApprovalResult> };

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
  /** 同一审批的“登记等待者 / 写入决定”必须串行，否则两者之间会留下幽灵 pending。 */
  private readonly itemLocks = new Map<string, Promise<unknown>>();
  /**
   * 已通过停机闸门、但尚未完成 requested→pending setup 的请求。
   * completion token 永远 resolve；setup 自身的错误仍沿 request 原样抛给调用方。
   */
  private readonly requestAdmissions = new Set<Promise<void>>();
  private readonly inbox: InboxProjection;
  private stopped = false;

  constructor(private readonly options: ApprovalServiceOptions) {
    this.inbox = new InboxProjection(options.eventLog);
  }

  /** 当前还挂着几条（`/api/status` 与测试用）。 */
  pendingCount(): number {
    return this.pending.size;
  }

  /** stopped 检查与 admission 登记之间没有 await，shutdown 不会从缝里漏掉请求。 */
  private beginRequestAdmission(input: ApprovalRequestInput): () => void {
    if (this.stopped) {
      throw new CoagentError(
        'precondition_failed',
        '内核正在停机，不再受理新的审批请求。这一步操作按拒绝处理。',
        { details: { agentId: input.agent.id, toolName: input.toolName } },
      );
    }
    let resolveCompletion!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    this.requestAdmissions.add(completion);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.requestAdmissions.delete(completion);
      resolveCompletion();
    };
  }

  private withItemLock<T>(itemId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.itemLocks.get(itemId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.itemLocks.set(itemId, tail);
    void tail.finally(() => {
      if (this.itemLocks.get(itemId) === tail) this.itemLocks.delete(itemId);
    });
    return next;
  }

  private async historicalDecision(itemId: string): Promise<ApprovalResult | null> {
    const decided = await this.options.eventLog.findByIdempotencyKey(
      `approval-decision:${itemId}`,
    );
    if (decided === null) return null;
    const outcome = decided.payload.outcome;
    if (
      outcome !== 'approved' &&
      outcome !== 'rejected' &&
      outcome !== 'timeout' &&
      outcome !== 'kernel_shutdown'
    ) {
      throw new CoagentError('internal', `审批 ${itemId} 的历史决定缺少有效 outcome。`);
    }
    return {
      outcome,
      note: typeof decided.payload.note === 'string' ? decided.payload.note : null,
      itemId,
    };
  }

  /**
   * 提一次审批请求，挂起到人给出结论。
   *
   * **事件先落库，再挂起**——与 supervisor.send / postTaskMessage 同一条纪律：
   * 先挂起的话，内核在写事件之前被杀，人永远不会知道有过这次请求，而 Agent 那边
   * 只表现为"卡住了"。
   */
  async request(input: ApprovalRequestInput): Promise<ApprovalResult> {
    const finishAdmission = this.beginRequestAdmission(input);
    let admitted: AdmittedApproval;
    try {
      admitted = await this.admitRequest(input);
    } finally {
      // 只包 setup，绝不能把长期等待人的 Promise 也算作 admission；否则 shutdown
      // 会等 request，而 request 又在等 shutdown settle，形成自锁。
      finishAdmission();
    }
    return admitted.kind === 'historical' ? admitted.result : admitted.waitForDecision;
  }

  private async admitRequest(input: ApprovalRequestInput): Promise<AdmittedApproval> {
    const summary = summarizeInput(input.toolInput);
    const event = await this.options.eventLog.append({
      type: APPROVAL_EVENT_TYPES.requested,
      actor: ACTOR_KERNEL,
      agentId: input.agent.id,
      teamId: input.agent.teamId,
      projectId: input.agent.projectId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      // **刻意不挂 taskId。** 任务被验收/打回时内核会把该任务名下所有待办一并
      // resolve（TaskService.resolveTaskNotifications）——一条正卡着某个操作的
      // 审批请求被那条路顺手清掉的话，等在这里的 Agent 永远等不到答复，
      // 而收件箱里干干净净。审批的生死只由本服务掌握。
      ...(input.toolUseId
        ? {
            idempotencyKey:
              `approval:${input.agent.id}:` +
              `${input.conversationId ?? '-'}:${input.sourceMessageSeq ?? '-'}:` +
              `${input.toolUseId}`,
          }
        : {}),
      payload: {
        needsHuman: true,
        severity: 'warn',
        agentName: input.agent.name,
        toolName: input.toolName,
        toolUseId: input.toolUseId ?? null,
        sourceTaskId: input.sourceTaskId ?? null,
        sourceMessageSeq: input.sourceMessageSeq ?? null,
        title: `${input.agent.name} 要执行 ${input.toolName}：${summary}`,
        detail:
          `Agent「${input.agent.name}」请求执行工具 ${input.toolName}。\n\n` +
          `入参：\n${previewInput(input.toolInput)}\n\n` +
          `批准前请看清它到底要动什么。这一步操作正**挂起等你**，` +
          `${this.options.timeoutMs > 0 ? `${Math.round(this.options.timeoutMs / 60000)} 分钟内没人处理会按拒绝收口。` : '没有超时，不处理它会一直等。'}`,
        hint: `放行：coagent inbox approve <条目 id>；拒绝：coagent inbox reject <条目 id> --reason "…"`,
      },
    });

    let waitForDecision: Promise<ApprovalResult> | undefined;
    const historical = await this.withItemLock(event.id, async () => {
      // 幂等键命中时拿回的是**首次**那条事件；仍有人等它时合并等待者即可。
      const existing = this.pending.get(event.id);
      if (existing !== undefined) {
        waitForDecision = new Promise<ApprovalResult>((resolve) => existing.waiters.push(resolve));
        return null;
      }

      // pending 与历史决定的检查必须和 settle 串行。否则决定方删掉 pending、尚未把
      // 决定事件写入时，重试方会误以为这是一条新请求，并登记一个再也没人能处理的等待者。
      const decided = await this.historicalDecision(event.id);
      if (decided !== null) return decided;

      // shutdown 可能在 historicalDecision 的 await 期间关闸。再次观察 stopped 后，
      // 到 pending.set 之间保持纯同步；shutdown 正等本 admission，随后一定能快照到它。
      const admittedDuringShutdown = this.stopped;
      waitForDecision = new Promise<ApprovalResult>((resolve) => {
        const entry: Pending = {
          itemId: event.id,
          agentId: input.agent.id,
          agentName: input.agent.name,
          toolName: input.toolName,
          teamId: input.agent.teamId,
          projectId: input.agent.projectId,
          conversationId: input.conversationId ?? null,
          sourceTaskId: input.sourceTaskId ?? null,
          sourceMessageSeq: input.sourceMessageSeq ?? null,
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
      if (admittedDuringShutdown) {
        this.options.onLog?.(`审批 ${event.id} 在停机 admission 尾声完成登记，等待统一收口。`);
      }
      return null;
    });

    if (historical !== null) return { kind: 'historical', result: historical };
    if (waitForDecision === undefined) {
      throw new CoagentError('internal', `审批 ${event.id} 未登记等待者，也没有历史决定。`);
    }
    return { kind: 'pending', waitForDecision };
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
    return {
      item,
      outcome: settled.outcome,
      note: settled.note,
      stale: settled.stale,
    };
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
  ): Promise<{ stale: boolean; outcome: ApprovalOutcome; note: string | null }> {
    return this.withItemLock(itemId, () => this.settleLocked(itemId, decision));
  }

  private async settleLocked(
    itemId: string,
    decision: { outcome: ApprovalOutcome; actor: string; note: string | null },
  ): Promise<{ stale: boolean; outcome: ApprovalOutcome; note: string | null }> {
    const entry = this.pending.get(itemId);
    // requested 事件已经是 durable truth；pending 只是“当前有没有 HTTP 等待者”的
    // 易失索引。请求事件落库到 pending 登记之间，人完全可能已经从 Inbox 下决定。
    // 因而关联字段必须从请求本体恢复，不能把 pending 是否存在当成元数据是否存在。
    const requested = await this.inbox.get(itemId);
    const requestedAgentName =
      typeof requested.payload.agentName === 'string'
        ? requested.payload.agentName
        : (entry?.agentName ?? null);
    const requestedToolName =
      typeof requested.payload.toolName === 'string'
        ? requested.payload.toolName
        : (entry?.toolName ?? null);
    const requestedSourceTaskId =
      typeof requested.payload.sourceTaskId === 'string'
        ? requested.payload.sourceTaskId
        : (entry?.sourceTaskId ?? null);
    const requestedSourceMessageSeq =
      typeof requested.payload.sourceMessageSeq === 'number'
        ? requested.payload.sourceMessageSeq
        : (entry?.sourceMessageSeq ?? null);
    const decidedEvent = await this.options.eventLog.append({
      type: APPROVAL_EVENT_TYPES.decided,
      actor: decision.actor,
      agentId: requested.agentId,
      teamId: requested.teamId,
      projectId: requested.projectId,
      ...(requested.conversationId ? { conversationId: requested.conversationId } : {}),
      // 同一条审批只该有一个结论。没有这个键的话，人的重复点击会在时间流里
      // 堆出两条互相矛盾的"已批准"。
      idempotencyKey: `approval-decision:${itemId}`,
      payload: {
        targetEventId: itemId,
        outcome: decision.outcome,
        note: decision.note,
        agentName: requestedAgentName,
        toolName: requestedToolName,
        sourceTaskId: requestedSourceTaskId,
        sourceMessageSeq: requestedSourceMessageSeq,
        stale: entry === undefined,
      },
    });
    const authoritative = await this.historicalDecision(itemId);
    if (authoritative === null || decidedEvent.idempotencyKey !== `approval-decision:${itemId}`) {
      throw new CoagentError('internal', `审批 ${itemId} 的决定事件写入后无法读回。`);
    }

    if (entry !== undefined) clearTimeout(entry.timer);
    this.pending.delete(itemId);

    // 从收件箱里划掉（SPEC §4：原始记录保留，只追加一条指回它的标记）
    await this.inbox
      .resolve({
        item: requested,
        action: authoritative.outcome,
        actor: decidedEvent.actor,
        note: authoritative.note,
      })
      .catch((error) => this.options.onError?.(error));

    if (entry === undefined) {
      return { stale: true, outcome: authoritative.outcome, note: authoritative.note };
    }

    for (const waiter of entry.waiters) waiter(authoritative);
    this.options.onLog?.(
      `审批 ${itemId}（${entry.agentName} 的 ${entry.toolName}）结论：${authoritative.outcome}。`,
    );
    return { stale: false, outcome: authoritative.outcome, note: authoritative.note };
  }

  /**
   * 停机收口：把还挂着的审批一律按拒绝答复。
   *
   * 不收口的话，那些 MCP 请求会挂到 HTTP 层超时，而 Agent 侧看到的是一个含糊的
   * 网络错误——它无从知道"这一步没被放行"。按拒绝答复则是一句它读得懂的话。
   */
  async shutdown(): Promise<void> {
    this.stopped = true;
    // 关闸之后不会再有新 admission；先等已经进门的 setup 完成，它们要么原样抛出
    // requested 写入错误，要么同步登记到 pending，随后由下面统一 kernel_shutdown。
    while (this.requestAdmissions.size > 0) {
      await Promise.all([...this.requestAdmissions]);
    }
    const ids = [...this.pending.keys()];
    for (const id of ids) {
      const decision = {
        outcome: 'kernel_shutdown',
        actor: ACTOR_KERNEL,
        note: '内核停机，这条审批没有等到人的结论，按拒绝收口。重启后可以让 Agent 重新尝试这一步。',
      } as const;
      await this.withItemLock(id, async () => {
        try {
          await this.settleLocked(id, decision);
        } catch (error) {
          // 停机的首要契约是不把在途 MCP 请求留给 HTTP 超时。审计写失败时不能
          // 反过来把这条请求永久挂住；但也不能 resolve Inbox 或伪造 durable decision。
          // 所以只在持有 item lock 时完成易失的拒绝答复，并把原始失败交给 onError。
          const entry = this.pending.get(id);
          if (entry !== undefined) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            const result: ApprovalResult = {
              outcome: decision.outcome,
              note: decision.note,
              itemId: id,
            };
            for (const waiter of entry.waiters) waiter(result);
            this.options.onLog?.(
              `审批 ${id}（${entry.agentName} 的 ${entry.toolName}）已按 kernel_shutdown 易失收口；决定事件未确认落库。`,
            );
          }
          this.options.onError?.(error);
        }
      });
    }
  }
}
