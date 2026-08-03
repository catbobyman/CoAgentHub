/**
 * REST 薄客户端（契约 {@link ApiClient} 的外壳实现）。
 *
 * - fetch 一律相对路径：凭据是 httpOnly cookie（23 号票的 GUI 会话载体），
 *   浏览器自动携带，这里**零凭据处理**——代码里不出现任何 token / cookie 字样。
 * - 非 2xx 还原内核结构化错误（shared/errors.ts 的 ErrorPayload.error）：
 *   code/message/details 全部可取回。emergency-stop 部分成功的摘要埋在
 *   details.summary 里，吞掉它会把部分成功显示成完全失败。
 * - 401 属应用级状态：经 onUnauthorized 回调冒到 App 层进"会话失效"全屏态，
 *   直接展示内核 401 的中文 message（内核文本按原样展示，里面已指路 coagent gui）。
 */
import { t } from '../i18n/index.js';
import type { ApiClient, ApiErrorShape } from './contract.js';

/** 携带内核结构化错误的 Error。code/message/details 与 ApiErrorShape 一致。 */
export class ApiError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  /** HTTP 状态码（401 → 会话失效、500+details.summary → 急停部分成功等分支用） */
  readonly status: number;

  constructor(status: number, shape: ApiErrorShape) {
    super(shape.message);
    this.name = 'ApiError';
    this.status = status;
    this.code = shape.code;
    this.details = shape.details;
  }
}

/** 从任意抛出物还原 ApiErrorShape（组件层展示错误时的统一入口）。 */
export function toErrorShape(error: unknown): ApiErrorShape {
  if (error instanceof ApiError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  }
  if (error instanceof Error) {
    return { code: 'internal', message: error.message };
  }
  return { code: 'internal', message: String(error) };
}

export interface CreateApiClientOptions {
  /**
   * 401 时回调（先回调后抛错）。App 层用它切换到会话失效全屏态；
   * 不在这里做重定向——凭据获取的入口是 CLI 的 `coagent gui`，GUI 侧只指路。
   */
  onUnauthorized?: (error: ApiError) => void;
}

/**
 * 单次请求上限，与 CLI 侧客户端同一个数（cli/api-client.ts）。
 *
 * 没有上限的话，守护进程在响应头之后挂住（连接池耗尽、事件写入卡死）时 fetch
 * 永不兑现：composer 的 busy、任务控制条的 pending 永远复位不了，按钮一直禁用、
 * 既不报错也不能重试，只能刷新整页——而刷新会丢掉断线时保留的草稿。
 */
const REQUEST_TIMEOUT_MS = 30_000;

export function createApiClient(options: CreateApiClientOptions = {}): ApiClient {
  async function request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(path, {
        method,
        // same-origin 是默认值，仍显式写出：这行就是"凭据处理"的全部——交给浏览器
        credentials: 'same-origin',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(body !== undefined
          ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
          : {}),
      });
    } catch (networkError) {
      // 超时要翻译成一个**能看懂的错误**再抛：直接冒 DOMException 的话，
      // 组件层的 errorText 只会显示一句 "The operation was aborted"。
      if (networkError instanceof DOMException && networkError.name === 'TimeoutError') {
        throw new ApiError(504, {
          code: 'timeout',
          message: t('shell.api.timeout', { seconds: Math.round(REQUEST_TIMEOUT_MS / 1000) }),
        });
      }
      throw networkError;
    }
    const text = await response.text();
    if (response.ok) {
      // 2xx 空响应体（理论上不该出现）按 undefined 返回，调用方类型自担
      return (text === '' ? undefined : JSON.parse(text)) as T;
    }
    let shape: ApiErrorShape = {
      code: 'internal',
      message: t('shell.api.httpError', { status: response.status }),
    };
    try {
      const parsed = JSON.parse(text) as { error?: ApiErrorShape };
      if (parsed.error !== undefined && typeof parsed.error.code === 'string') {
        shape = parsed.error;
      }
    } catch {
      // 非 JSON 错误体（代理层错误页一类）走上面的兜底文案
    }
    const error = new ApiError(response.status, shape);
    if (response.status === 401) options.onUnauthorized?.(error);
    throw error;
  }

  return {
    get: <T>(path: string) => request<T>('GET', path),
    post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
    del: <T>(path: string, body?: unknown) => request<T>('DELETE', path, body),
  };
}
