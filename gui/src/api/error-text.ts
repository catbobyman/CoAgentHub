/**
 * 展示层错误还原（16 号票收口去重）：房间与检查器此前各持一份同义实现
 * （room-logic 的 apiErrorShape+errorText / inspector-logic 的 errorMessageOf），
 * 合并到这里。契约层 client.ts 的 toErrorShape（永远还原出 ApiErrorShape，
 * 认不出兜成 code:'internal'）语义不同，保留不动。
 *
 * 这里是鸭子型判别：认得出内核结构化错误就整形返回（details 原样保留——
 * emergency-stop 部分成功的摘要埋在 details.summary，吞掉它会把部分成功
 * 显示成完全失败），认不出返回 null，errorText 兜底取 Error.message。
 */
import type { ApiErrorShape } from './contract.js';

/** 从任意抛出物里鸭子型还原内核结构化错误；认不出返回 null。 */
export function apiErrorShape(error: unknown): ApiErrorShape | null {
  if (typeof error !== 'object' || error === null) return null;
  const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
  if (typeof candidate.code !== 'string' || typeof candidate.message !== 'string') return null;
  const details =
    typeof candidate.details === 'object' && candidate.details !== null
      ? (candidate.details as Record<string, unknown>)
      : undefined;
  return { code: candidate.code, message: candidate.message, ...(details ? { details } : {}) };
}

/** 展示用错误文本：内核中文错误按原样直显，兜底取 Error.message。 */
export function errorText(error: unknown): string {
  const shaped = apiErrorShape(error);
  if (shaped !== null) return shaped.message;
  if (error instanceof Error) return error.message;
  return String(error);
}
