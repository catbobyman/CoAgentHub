/**
 * 内核统一错误码表（SPEC §10：结构化错误码）。
 *
 * 约定：
 * - code 是机器可读的稳定标识，跨 REST / WS / MCP / CLI 三面一致，永不改名；
 * - message 是给人看的中文说明，可随时润色，不承诺稳定；
 * - 新增错误码必须同时在 ERROR_HTTP_STATUS 与 ERROR_EXIT_CODE 登记，测试会强制这一点。
 *
 * quota_frozen（§6 额度冻结，11 号票）、invalid_transition（§8.3 任务状态机）、
 * agent_not_found（§10）三个码当初先行占位，现均已在用——实现方直接复用占位码，
 * 未另造新码。新增码照此办理：先在本表与 ERROR_EXIT_CODE 登记，再在用点引用。
 */
export const ERROR_HTTP_STATUS = {
  /** 请求格式/参数不合法 */
  invalid_request: 400,
  /** 目标对象不存在（通用） */
  not_found: 404,
  /** Agent 不存在（§10 点名要求的专用码） */
  agent_not_found: 404,
  /** 任务不存在 */
  task_not_found: 404,
  /** 项目不存在（§4 的一等对象，与 task/agent 同款专用码） */
  project_not_found: 404,
  /**
   * 凭据认不出来。两条路共用这个码：内核 MCP 工具面的 per-Agent token 对不上任何
   * Agent（03 号票），以及 REST/WS 面的本地凭据缺失/不符（23 号票）。
   *
   * 与 precondition_failed 的分界：这里说的是"内核收到了凭据但不认账"；
   * "令牌文件根本不在"那类**要人去环境里动手**的情况归 precondition_failed。
   */
  unauthorized: 401,
  /**
   * 与当前状态冲突（重复创建、并发修改、对已停用的 Agent 发消息等）。
   *
   * 与 precondition_failed 的分界（22 号票裁决）：**要人去环境里动手的**（Docker 没起、
   * CLI 没装、目录不存在）才是 precondition_failed；**对象自己的状态不允许这次操作的**
   * 一律 conflict。混作一谈的后果是脚本分不清"等一会儿重试"和"重试一万次也没用"。
   */
  conflict: 409,
  /** 状态机非法迁移（§8.3） */
  invalid_transition: 409,
  /** 端点存在但不接这个 HTTP 方法（如无会话 MCP 端点不接 GET/DELETE） */
  method_not_allowed: 405,
  /** 前置依赖未满足：Docker 未运行、守护未启动等 */
  precondition_failed: 412,
  /** 厂商额度池冻结，派单类操作被拒（§6） */
  quota_frozen: 423,
  /** 操作超时 */
  timeout: 504,
  /** 内核内部错误（兜底，不透出细节） */
  internal: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_HTTP_STATUS;

/**
 * CLI 退出码表（SPEC §13：成功、未找到、冲突、审批拒绝、超时有稳定退出码）。
 *
 * 0 成功 / 1 通用失败 / 2 用法错误 由 CLI 层直接使用，不经错误码表。
 * 19 号票补全命令面时沿用此表，只增不改。
 */
export const ERROR_EXIT_CODE: Record<ErrorCode, number> = {
  invalid_request: 2,
  unauthorized: 2,
  method_not_allowed: 2,
  not_found: 3,
  agent_not_found: 3,
  task_not_found: 3,
  project_not_found: 3,
  conflict: 4,
  invalid_transition: 4,
  /** 5 预留给审批拒绝（rejected），由 15 号票接入 */
  precondition_failed: 7,
  quota_frozen: 8,
  timeout: 6,
  internal: 1,
};

/** CLI 通用退出码，不与错误码表重叠。 */
export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
/** 审批拒绝，15 号票接入 Inbox reject 时使用。 */
export const EXIT_REJECTED = 5;

/**
 * 把任意字符串收敛成已登记的错误码，认不出就归 internal。
 *
 * 错误码要跨进程边界往返（内核 → REST → CLI、守护进程 → 交接文件 → CLI），
 * 每个还原点都得判一次"这是不是我们认识的码"。判定规则只能有一处，
 * 否则各处的白名单迟早不一致。
 */
export function toErrorCode(value: unknown): ErrorCode {
  return typeof value === 'string' && value in ERROR_HTTP_STATUS ? (value as ErrorCode) : 'internal';
}

export interface CoagentErrorOptions {
  /** 结构化补充信息，会原样出现在 API 错误载荷里 */
  details?: Record<string, unknown>;
  /** 底层原因，仅用于日志，不会序列化给客户端 */
  cause?: unknown;
}

/** 内核所有可预期失败都应抛这个类型，兜底 catch 才转 internal。 */
export class CoagentError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, options: CoagentErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CoagentError';
    this.code = code;
    this.details = options.details;
  }

  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }

  get exitCode(): number {
    return ERROR_EXIT_CODE[this.code];
  }
}

export interface ErrorPayload {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

/**
 * 归一化为 API 错误载荷。
 *
 * 非 CoagentError 一律折叠为 internal 且不透出原始 message——避免把内部实现细节
 * 和堆栈泄漏给客户端（01 票验收项：报清晰错误而非堆栈）。原始错误由调用方记日志。
 */
export function toErrorPayload(error: unknown): ErrorPayload {
  if (error instanceof CoagentError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }
  return { error: { code: 'internal', message: '内核内部错误，详情见守护进程日志' } };
}

/** 任意 throw 值归一化为 CoagentError，便于统一取 exitCode / httpStatus。 */
export function toCoagentError(error: unknown): CoagentError {
  if (error instanceof CoagentError) return error;
  return new CoagentError('internal', '内核内部错误，详情见守护进程日志', { cause: error });
}
