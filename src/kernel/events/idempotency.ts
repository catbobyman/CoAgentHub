import { createHash } from 'node:crypto';
import type { EventLog } from './event-log.js';
import { ACTOR_KERNEL } from './types.js';

/**
 * 领域服务的两件公共基建：**per-对象串行链**与**客户端幂等**。
 *
 * 两者都是 03/04 号票在任务域里踩出来的，08 号票的项目域要一字不差地沿用，
 * 所以抽到这里而不是抄第二份——抄一份就意味着"幂等键怎么算作用域"这条约定
 * 会在两个域里慢慢分叉，而分叉的症状（工具报成功、状态没动）恰恰最难查。
 */

/**
 * 幂等调用的结果存根事件。
 *
 * 不是业务事件，因此**不挂任何关联字段**——挂了它就会出现在对应的时间流里，
 * 把一条给机器看的记录混进给人看的流。主体 id 放在 payload 里，仍可审计。
 */
export const IDEMPOTENCY_EVENT_TYPE = 'kernel.idempotency.recorded';

/**
 * 把同一个键上的操作排成队。
 *
 * 事件后处理若不串行化，事件日志的 seq 顺序就会与真实发生顺序不一致，
 * 而 seq 是 GUI 时间流与断线补收的排序依据，一乱就没法信了。
 *
 * **每个域一条独立的链**（任务按任务 id、Agent 按 Agent id、项目按项目 id）：
 * 刻意不合成一条全局链，否则一个慢任务会把整个 Workspace 的事件都堵住。
 */
export class SerialChains {
  private readonly chains = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.chains.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }
}

/** 幂等键的作用域（SPEC §10）：`工具名:调用方:主体:客户端键`。 */
export interface IdempotencyScope {
  callerId: string;
  /** 这次操作的主体对象（任务 id / 会话 id / 项目名…）；没有就给 null */
  subjectId: string | null;
  key?: string | null;
}

/**
 * 一次调用的内容指纹，用于把"重试同一次调用"与"换了内容却复用键"区分开。
 *
 * 各段按长度前缀拼接：直接用分隔符拼的话，`("ab","c")` 与 `("a","bc")` 会撞成同一个
 * 指纹，而那意味着两次内容不同的调用被当成同一次重试——正是这个函数要防的事。
 */
export const fingerprint = (...parts: string[]): string =>
  createHash('sha256')
    .update(parts.map((part) => `${part.length}:${part}`).join('|'))
    .digest('hex')
    .slice(0, 16);

/**
 * 客户端幂等（SPEC §10：全员幂等）。
 *
 * 做法：把上一次的返回值存进一条带幂等键的事件，重复调用直接回放它，
 * **副作用一次都不会重做**。刻意不建幂等表——事件表已有 idempotency_key
 * 唯一索引，再建一张表就是同一件事的第二份真相。
 */
export class IdempotencyGuard {
  constructor(private readonly eventLog: EventLog) {}

  async run<T>(scope: string, context: IdempotencyScope, run: () => Promise<T>): Promise<T> {
    const key = context.key;
    if (!key) return run();
    // 键必须带上**调用方与主体**两个维度。只用 `工具名:客户端键` 的话，
    // 一个 Agent 在下一个对象上复用同一个键（模型极爱用 "1" / "retry"）就会
    // 拿回上一次的结果，而这次的操作静默不生效——这是最难查的一类失败：
    // 工具报成功、日志里没有错误、只有状态没动。
    const fullKey = `${scope}:${context.callerId}:${context.subjectId ?? '-'}:${key}`;
    const prior = await this.eventLog.findByIdempotencyKey(fullKey);
    if (prior !== null) return prior.payload.result as T;

    const result = await run();
    const { event, created } = await this.eventLog.appendDetailed({
      type: IDEMPOTENCY_EVENT_TYPE,
      actor: ACTOR_KERNEL,
      idempotencyKey: fullKey,
      payload: {
        scope,
        subjectId: context.subjectId,
        callerId: context.callerId,
        result: result as unknown,
      },
    });
    // 竞态：另一个并发调用抢先记下了结果，以它为准，保证两边返回同一份
    return created ? result : (event.payload.result as T);
  }
}
