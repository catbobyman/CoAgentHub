import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CoagentError,
  ERROR_HTTP_STATUS,
  ERROR_EXIT_CODE,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_REJECTED,
  EXIT_USAGE,
  toErrorPayload,
} from '../../src/shared/errors.js';

describe('结构化错误 (SPEC §10)', () => {
  it('携带机器可读 code 与中文 message', () => {
    const err = new CoagentError('agent_not_found', 'Agent agt_001 不存在');
    assert.ok(err instanceof Error);
    assert.equal(err.code, 'agent_not_found');
    assert.equal(err.message, 'Agent agt_001 不存在');
  });

  it('序列化为稳定的 API 错误载荷，details 原样透传', () => {
    const err = new CoagentError('invalid_transition', '任务不能从 completed 回到 assigned', {
      details: { from: 'completed', to: 'assigned' },
    });
    assert.deepEqual(toErrorPayload(err), {
      error: {
        code: 'invalid_transition',
        message: '任务不能从 completed 回到 assigned',
        details: { from: 'completed', to: 'assigned' },
      },
    });
  });

  it('非 CoagentError 归一化为 internal，不泄漏堆栈', () => {
    const payload = toErrorPayload(new TypeError('x.y is not a function'));
    assert.equal(payload.error.code, 'internal');
    assert.equal(typeof payload.error.message, 'string');
    assert.equal(payload.error.details, undefined);
    assert.ok(!JSON.stringify(payload).includes('is not a function'));
  });

  it('每个错误码都映射到 HTTP 状态码与 CLI 退出码', () => {
    const codes = Object.keys(ERROR_HTTP_STATUS) as (keyof typeof ERROR_HTTP_STATUS)[];
    assert.ok(codes.length > 0);
    for (const code of codes) {
      assert.equal(typeof ERROR_HTTP_STATUS[code], 'number', `${code} 缺 HTTP 状态码`);
      assert.equal(typeof ERROR_EXIT_CODE[code], 'number', `${code} 缺退出码`);
    }
  });

  it('SPEC §13 的 0–8 退出码契约逐项锁定', () => {
    assert.deepEqual(
      { ok: EXIT_OK, failure: EXIT_FAILURE, usage: EXIT_USAGE, rejected: EXIT_REJECTED },
      { ok: 0, failure: 1, usage: 2, rejected: 5 },
    );
    assert.deepEqual(ERROR_EXIT_CODE, {
      invalid_request: 2,
      unauthorized: 2,
      method_not_allowed: 2,
      not_found: 3,
      agent_not_found: 3,
      task_not_found: 3,
      project_not_found: 3,
      conflict: 4,
      invalid_transition: 4,
      precondition_failed: 7,
      quota_frozen: 8,
      timeout: 6,
      internal: 1,
    });
  });

  it('前置依赖缺失（Docker 未运行）是一等错误码，退出码稳定为 7', () => {
    const err = new CoagentError('precondition_failed', 'Docker 守护进程未运行');
    assert.equal(err.httpStatus, 412);
    assert.equal(err.exitCode, 7);
  });

  it('not_found → 404 / 退出码 3，conflict → 409 / 退出码 4', () => {
    assert.equal(new CoagentError('not_found', 'x').httpStatus, 404);
    assert.equal(new CoagentError('not_found', 'x').exitCode, 3);
    assert.equal(new CoagentError('conflict', 'x').httpStatus, 409);
    assert.equal(new CoagentError('conflict', 'x').exitCode, 4);
  });
});
