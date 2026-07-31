import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CoagentError } from '../../src/shared/errors.js';
import { resolveTeamRef } from '../../src/cli/team-commands.js';

describe('CLI team 目标引用', () => {
  it('裸名称与 team:<名称> 等价', () => {
    assert.equal(resolveTeamRef('research'), 'research');
    assert.equal(resolveTeamRef('team:research'), 'research');
  });

  it('显式类型写错时是 usage 错误，不伪装成团队不存在', () => {
    assert.throws(
      () => resolveTeamRef('agent:agt_one'),
      (error: unknown) =>
        error instanceof CoagentError &&
        error.code === 'invalid_request' &&
        /team/.test(error.message),
    );
  });
});
