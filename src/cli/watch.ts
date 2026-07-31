import WebSocket from 'ws';
import { CoagentError, toErrorCode } from '../shared/errors.js';
import { kernelAuthHeader } from '../shared/kernel-token.js';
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
  /**
   * 内核本地凭据（23 号票）。WS 面与 REST 同源同端口、共用同一个判据，
   * 所以订阅也要带它。从 ApiClient.kernelToken 取，别在这里再读一遍文件。
   */
  token: string;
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
    // 令牌走 Authorization 头而不是查询串：查询串会进各种访问日志与 shell 历史，
    // 而这是一份长期有效的凭据。`ws` 库支持自定义头（浏览器的 WebSocket API 不支持，
    // 那是 16 号 GUI 票要单独解决的问题，见 api/server.ts 顶部的说明）。
    const socket = new WebSocket(url, { headers: kernelAuthHeader(options.token) });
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
      timer = setTimeout(
        () =>
          finish(
            new CoagentError(
              'timeout',
              `等待事件流超时（${options.timeoutMs} 毫秒）`,
              { details: { timeoutMs: options.timeoutMs, filter: options.filter } },
            ),
          ),
        options.timeoutMs,
      );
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

    /**
     * 握手就被拒（最常见的是 401）。
     *
     * 这一步早于 WebSocket 建立，所以没有 'message'，只有一个 HTTP 响应。不接它的话
     * 用户看到的是 ws 那句 "Unexpected server response: 401" —— 内核精心写的
     * 可自诊断文案（令牌文件在哪、是没带还是不对）全丢在响应体里没人读。
     * 这里读出来还原成同一个 CoagentError：REST 与 WS 两条路给出同样的码与文案。
     */
    socket.on('unexpected-response', (_request, response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        let payload: any;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          /* 非 JSON 响应体走下面的兜底文案 */
        }
        finish(
          new CoagentError(
            toErrorCode(payload?.error?.code),
            payload?.error?.message ??
              `内核拒绝了事件流订阅（HTTP ${response.statusCode ?? '未知'}）。`,
            payload?.error?.details !== undefined ? { details: payload.error.details } : {},
          ),
        );
      });
      response.on('error', () => finish(new CoagentError('internal', '读取内核拒绝原因失败')));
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
