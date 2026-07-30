import { CoagentError, toErrorCode } from '../shared/errors.js';
import { kernelAuthHeader } from '../shared/kernel-token.js';
import type { DaemonState } from '../kernel/daemon-state.js';

/**
 * CLI → 内核 REST 的薄客户端。
 *
 * 存在的理由是一条性质：**内核的结构化错误码要能原样穿过 HTTP 抵达 CLI 退出码**。
 * 内核抛 CoagentError('task_not_found') → REST 回 404 + {error:{code}} → 这里还原成
 * 同一个 CoagentError → output.ts 取 exitCode 得 3。少了这一层，CLI 就只能看 HTTP
 * 状态码，`not_found` 与 `agent_not_found` 这类同状态不同码的区分会在边界上丢失。
 *
 * 后续票新增命令一律经这里访问内核，不要在命令处理器里裸写 fetch。
 */
export interface ApiClient {
  baseUrl: string;
  /**
   * 内核本地凭据（23 号票）。
   *
   * 放在客户端对象上而不是藏进 request 闭包里，只有一个理由：**WS 面同源同校验**，
   * `coagent watch` 走的是 ws:// 而不是这个 fetch，它也得带同一份令牌
   * （见 cli/watch.ts）。让调用方从这里取，好过让它自己再读一遍文件——
   * 读两遍就有两个"读不到怎么办"的分支。
   */
  kernelToken: string;
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
}

interface ErrorBody {
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
}

export interface ApiClientOptions {
  /** 内核本地凭据；由调用方从令牌文件读出（cli/index.ts 的 connectToKernel）。 */
  token: string;
  timeoutMs?: number;
}

export function createApiClient(state: DaemonState, options: ApiClientOptions): ApiClient {
  const baseUrl = `http://${state.host}:${state.port}`;
  const timeoutMs = options.timeoutMs ?? 30_000;

  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          // 每个请求都带：REST 面默认要凭据，豁免只有存活探测与 /mcp（见 api/auth.ts）。
          // 用户不需要配置任何东西——零配置是 SPEC §1.2 的产品定位。
          // 头由 kernelAuthHeader 一处拼，别在这里就地写 `Bearer ${…}`。
          ...kernelAuthHeader(options.token),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      // 连不上：守护进程刚好停了，或端口被别人占了。给可操作的中文提示而非 fetch 的
      // "TypeError: fetch failed"——这是 01 票"报清晰错误而非堆栈"在客户端侧的对应点。
      throw new CoagentError(
        'precondition_failed',
        `无法连接守护进程（${baseUrl}）。它可能刚刚停止，请执行 \`coagent daemon start\` 后重试。`,
        { details: { baseUrl }, cause: error },
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    if (response.ok) return (text.length > 0 ? JSON.parse(text) : undefined) as T;

    let payload: ErrorBody = {};
    try {
      payload = JSON.parse(text) as ErrorBody;
    } catch {
      /* 非 JSON 错误体（理论上不该发生）走下面的兜底 */
    }
    throw new CoagentError(
      toErrorCode(payload.error?.code),
      payload.error?.message ?? `内核返回 HTTP ${response.status}`,
      payload.error?.details !== undefined ? { details: payload.error.details } : {},
    );
  };

  return {
    baseUrl,
    kernelToken: options.token,
    request,
    get: <T>(path: string) => request<T>('GET', path),
    post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  };
}

/** /api/status 的响应形状。后续票往 statusProviders 里加东西时在这里补字段。 */
export interface KernelStatus {
  daemon: {
    status: string;
    version: string;
    pid: number;
    uptimeSec: number;
    startedAt: string;
  };
  events: { latestSeq: number };
  subscribers: { websocket: number };
  /** 03 号票起：任务与收件箱摘要，供 `coagent status` 的工作台视图 */
  tasks?: { total: number; byStatus: Record<string, number>; inbox: number };
  /** 08 号票起：项目摘要（SPEC §12.2 的 Workspace 工作台看的就是它） */
  projects?: { total: number; byStatus: Record<string, number> };
  /** 04 号票起：Manager 单例在不在（它决定了 `coagent do` 走哪条路） */
  manager?: { present: boolean; id?: string; name?: string; vendor?: string; state?: string };
  postgres?: {
    container: string | null;
    url: string;
    state?: string;
    detail?: string;
    storage?: { mode: 'bind' | 'volume'; source: string } | null;
  };
  [key: string]: unknown;
}
