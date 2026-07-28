import WebSocket from 'ws';
import { CoagentError, toErrorCode } from '../shared/errors.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import type { KernelEvent } from '../kernel/events/types.js';

/**
 * `coagent watch <type:id>` 的 WebSocket 订阅（SPEC §13）。
 *
 * 走 WS 而不是轮询 REST：GUI 与 CLI 必须订同一条流（SPEC §7），
 * 轮询会让两边看到的顺序与延迟不一致，"我在 CLI 里看到的和 GUI 上不一样"
 * 这种问题极难排查。
 */

export interface WatchFilter {
  teamId?: string;
  projectId?: string;
  taskId?: string;
  conversationId?: string;
  agentId?: string;
  types?: string[];
}

export interface WatchOptions {
  state: DaemonState;
  filter: WatchFilter;
  /**
   * 从哪个游标开始补投。
   * 给 0 = 从头补全部历史；不给 = 只要新事件（SPEC §7 断线补收用的就是这个游标）。
   */
  since?: number | undefined;
  onEvent: (event: KernelEvent) => void;
  /** 收到 subscribed 确认时回调，用于打"正在监听…"的进度提示 */
  onReady?: (latestSeq: number) => void;
  /** 给了就在收到第 n 条事件后自行结束（脚本与测试用，避免永远挂着） */
  maxEvents?: number | undefined;
  /** 给了就在这么久之后自行结束 */
  timeoutMs?: number | undefined;
  /** 外部中断信号（Ctrl-C） */
  signal?: AbortSignal | undefined;
}

/** 建立订阅并持续投递，直到被中断/超时/收满。解决即表示已干净收尾。 */
export function watchEvents(options: WatchOptions): Promise<void> {
  const { state, filter, onEvent } = options;
  const url = `ws://${state.host}:${state.port}/ws`;

  return new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(url);
    let received = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      try {
        socket.close();
      } catch {
        /* 已经断了就算了 */
      }
      if (error === undefined) resolve();
      else reject(error);
    };

    const onAbort = (): void => finish();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => finish(), options.timeoutMs);
    }

    socket.on('open', () => {
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          id: 'watch',
          filter,
          // null 表示"只要新事件"；WsHub 的补投逻辑按这个值分支
          since: options.since ?? null,
        }),
      );
    });

    socket.on('message', (raw: WebSocket.RawData) => {
      let message: any;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.type === 'subscribed') {
        options.onReady?.(message.latestSeq);
        return;
      }
      if (message.type === 'error') {
        // 这是一个跨进程的错误码还原点：内核抛的 agent_not_found 要能一路变成
        // CLI 退出码 3。判定规则只有 toErrorCode 一处（见 shared/errors.ts），
        // 在这里写死码会让 WS 这条路与 REST 那条路给出不同的退出码。
        finish(
          new CoagentError(
            toErrorCode(message.error?.code),
            message.error?.message ?? '订阅被内核拒绝',
            message.error?.details ? { details: message.error.details } : {},
          ),
        );
        return;
      }
      if (message.type !== 'event') return;

      onEvent(message.event as KernelEvent);
      received += 1;
      if (options.maxEvents !== undefined && received >= options.maxEvents) finish();
    });

    socket.on('error', (error: Error) => {
      finish(
        new CoagentError(
          'precondition_failed',
          `无法连接内核事件流（${url}）：${error.message}。守护进程可能刚刚停止。`,
          { cause: error },
        ),
      );
    });

    // 守护进程停机会主动断开；这属于正常收尾，不该报错
    socket.on('close', () => finish());
  });
}
