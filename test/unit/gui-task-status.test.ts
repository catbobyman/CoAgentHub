import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TASK_STATUSES } from '../../src/kernel/tasks/state-machine.js';
import {
  TASK_STATUS_TONES,
  asTaskStatus,
  taskStatusMessageKey,
  taskStatusTone,
  type TaskStatusTone,
} from '../../gui/src/store/task-status.js';
import { zhCN } from '../../gui/src/i18n/zh-CN.js';

/**
 * 任务状态展示三件套（16 号票收口去重后的共享模块 store/task-status.ts）。
 *
 * 守的是哪条路：
 * - 房间与检查器不再各抄一份"状态 → 标签键 / 色调 / 归一"，规则只此一处；
 * - 状态全集的唯一真相是内核状态机的 TASK_STATUSES——状态机加态而这里的
 *   映射/目录没跟上时，本文件的一一对应测试必红（编译层还有 MessageKey
 *   与 Record<TaskStatus, …> 两道保险）。
 */
describe('GUI 任务状态三件套（store/task-status，判决表）', () => {
  it('判决表：9 态逐格——标签键存在于基础分片目录，tone 属于语义全集', () => {
    const CASES: Array<{ status: (typeof TASK_STATUSES)[number]; tone: TaskStatusTone }> = [
      { status: 'unassigned', tone: 'neutral' },
      { status: 'assigned', tone: 'accent' },
      { status: 'in_progress', tone: 'accent' },
      { status: 'submitted', tone: 'warn' },
      { status: 'completed', tone: 'ok' },
      { status: 'revision', tone: 'warn' },
      { status: 'blocked', tone: 'danger' },
      { status: 'paused', tone: 'warn' },
      { status: 'cancelled', tone: 'neutral' },
    ];
    // MessageKey 覆盖全目录键空间，这里以宽索引形态查基础分片
    const catalog: Record<string, string> = zhCN;
    for (const { status, tone } of CASES) {
      const key = taskStatusMessageKey(status);
      assert.equal(key, `task.status.${status}`, status);
      // 标签键必须真的登记在基础分片（房间/检查器共用的文案宿主）
      const label = catalog[key];
      assert.ok(label !== undefined, `目录缺键：${key}`);
      assert.notEqual(label, '', `键 ${key} 的文案不得为空`);
      assert.equal(taskStatusTone(status), tone, status);
      assert.ok(TASK_STATUS_TONES.includes(tone), `tone ${tone} 不在语义全集里`);
    }
  });

  it('状态机的状态全集与标签映射一一对应（状态机加态此测试必红）', () => {
    // 正向：状态机的每个状态都有目录键与合法 tone
    for (const status of TASK_STATUSES) {
      assert.ok(
        `task.status.${status}` in zhCN,
        `状态机新增状态 ${status} 没有对应的 task.status.${status} 标签键`,
      );
      assert.ok(
        (TASK_STATUS_TONES as readonly string[]).includes(taskStatusTone(status)),
        `状态 ${status} 的 tone 不在语义全集里`,
      );
    }
    // 反向：目录里不许有指向不存在状态的孤儿键（删态也要清标签）
    const catalogStatuses = Object.keys(zhCN)
      .filter((key) => key.startsWith('task.status.'))
      .map((key) => key.slice('task.status.'.length));
    assert.deepEqual(catalogStatuses.sort(), [...TASK_STATUSES].sort());
  });

  it('asTaskStatus 归一：合法状态原样归一，认不出返回 null', () => {
    for (const status of TASK_STATUSES) {
      assert.equal(asTaskStatus(status), status);
    }
    assert.equal(asTaskStatus(''), null);
    assert.equal(asTaskStatus('done'), null);
    assert.equal(asTaskStatus('IN_PROGRESS'), null);
    assert.equal(asTaskStatus('task.status.completed'), null);
  });
});
