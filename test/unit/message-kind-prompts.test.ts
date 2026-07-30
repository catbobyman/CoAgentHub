import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MANAGER_PROTOCOL_PROMPT, WORKER_PROTOCOL_PROMPT } from '../../src/kernel/prompts/protocol.js';

/**
 * 提示词内容的回归锁（21 号票）。
 *
 * 这不是在测"模型会不会用对"——那要接真实 CLI 才验得出来（见
 * test/integration/agent-messaging-e2e.test.ts 的真实 CLI 部分）。这里锁的是
 * "指导文字还在不在"：`request(approval)` 与 `submit_task` 的分界是推演 §4.4
 * 点名的真实风险，若哪天有人编辑提示词时把这句话删了，这条测试要能当场炸出来，
 * 而不是等到某次真实跑批里 Worker 把验收请求当成拍板请求发出去才被发现。
 */

describe('平台协议层提示词：kind 三档与 approval/submit_task 分界（21 号票）', () => {
  it('Worker 提示词教了三档 kind 分别什么时候用', () => {
    assert.match(WORKER_PROTOCOL_PROMPT, /inform/);
    assert.match(WORKER_PROTOCOL_PROMPT, /request/);
    assert.match(WORKER_PROTOCOL_PROMPT, /escalate/);
    assert.match(WORKER_PROTOCOL_PROMPT, /不投递|不唤醒/);
  });

  it('Worker 提示词明确切开 request(approval) 与 submit_task 的分界', () => {
    assert.match(WORKER_PROTOCOL_PROMPT, /request\(approval\)/);
    assert.match(WORKER_PROTOCOL_PROMPT, /submit_task/);
    // 两条规矩都要在，不能只提其中一句
    assert.match(WORKER_PROTOCOL_PROMPT, /活干完了.*submit_task|只能用.*submit_task/);
    assert.match(WORKER_PROTOCOL_PROMPT, /拍板/);
  });

  it('Manager/派单方提示词同样教了三档 kind，且知道 request(approval) 不是验收', () => {
    assert.match(MANAGER_PROTOCOL_PROMPT, /inform/);
    assert.match(MANAGER_PROTOCOL_PROMPT, /request/);
    assert.match(MANAGER_PROTOCOL_PROMPT, /escalate/);
    assert.match(MANAGER_PROTOCOL_PROMPT, /request\(approval\)[`\s]*不是验收/);
    assert.match(MANAGER_PROTOCOL_PROMPT, /accept_result/);
  });
});
