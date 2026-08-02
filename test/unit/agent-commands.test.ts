import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveSayTarget } from '../../src/cli/agent-commands.js';

describe('resolveSayTarget', () => {
  it('accepts a team name as a say target', () => {
    assert.deepEqual(resolveSayTarget('team:core'), { type: 'team', id: 'core' });
  });
});
