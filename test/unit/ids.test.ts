import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ID_PREFIX, newId, parseTargetRef, formatTargetRef } from '../../src/shared/ids.js';

describe('对象 ID 与目标引用 (SPEC §13)', () => {
  it('按类型生成带前缀的 id', () => {
    assert.match(newId('task'), /^tsk_[0-9a-z]+$/);
    assert.match(newId('project'), /^prj_[0-9a-z]+$/);
    assert.match(newId('event'), /^evt_[0-9a-z]+$/);
    assert.match(newId('agent'), /^agt_[0-9a-z]+$/);
    assert.match(newId('conversation'), /^cnv_[0-9a-z]+$/);
  });

  it('id 唯一', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newId('event')));
    assert.equal(ids.size, 2000);
  });

  it('同类型 id 按生成顺序字典序单调递增（便于稳定排序）', () => {
    const a = newId('event');
    const b = newId('event');
    assert.ok(a < b, `${a} 应小于 ${b}`);
  });

  it('前缀表覆盖 v1 全部一等对象且互不重复', () => {
    const prefixes = Object.values(ID_PREFIX);
    assert.equal(new Set(prefixes).size, prefixes.length);
    for (const kind of ['task', 'project', 'agent', 'conversation', 'event', 'team'] as const) {
      assert.equal(typeof ID_PREFIX[kind], 'string');
    }
  });

  it('解析 type:id 目标引用', () => {
    assert.deepEqual(parseTargetRef('task:tsk_042'), { type: 'task', id: 'tsk_042' });
    assert.deepEqual(parseTargetRef('project:prj_007'), { type: 'project', id: 'prj_007' });
  });

  it('无前缀值按名称别名解析（SPEC §13：名称仅作便利别名）', () => {
    assert.deepEqual(parseTargetRef('team:frontend'), { type: 'team', id: 'frontend' });
  });

  it('未知类型与空引用报 invalid_request，而非静默猜测', () => {
    assert.throws(() => parseTargetRef('widget:w_1'), /invalid_request|未知目标类型/);
    assert.throws(() => parseTargetRef('tsk_042'), /invalid_request|目标引用/);
    assert.throws(() => parseTargetRef('task:'), /invalid_request|目标引用/);
  });

  it('format 与 parse 互逆', () => {
    const ref = formatTargetRef({ type: 'task', id: 'tsk_042' });
    assert.equal(ref, 'task:tsk_042');
    assert.deepEqual(parseTargetRef(ref), { type: 'task', id: 'tsk_042' });
  });
});
