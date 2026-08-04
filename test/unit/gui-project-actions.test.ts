import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_STATUSES,
  PROJECT_TRIGGERS,
  allowedProjectTriggers,
  type ProjectStatus,
} from '../../src/kernel/projects/state-machine.js';
import {
  ALL_PROJECT_ACTIONS_DISABLED,
  PROJECT_ACTION_BUTTONS,
  PROJECT_ACTION_TRIGGERS,
  PROJECT_NOTE_MAX,
  completeProjectPayload,
  projectActionMatrix,
  projectActionPath,
  projectNotePayload,
  type ProjectActionMatrix,
} from '../../gui/src/dashboard/project-actions.js';

/**
 * 项目生命周期动作条判定层（28 号票二档）。
 *
 * 守的是哪条路：按钮启用错了即"设了没生效"红线——亮着按下去 400，或该亮的
 * 不亮把人锁在介入原语之外。唯一真相是 projects/state-machine.ts 的
 * allowedProjectTriggers，GUI 侧不许出现第二份迁移表。判决表照红线 §三.4
 * 风格：先枚举完全部状态 × 5 按钮再一次 deepEqual，逐组 assert 会少报一半分叉。
 */
describe('GUI 项目动作按钮矩阵（全状态 × 5 按钮判决表）', () => {
  it('判决表：期望值从 state-machine.ts 的 TRANSITIONS 手推，与 projectActionMatrix 派生结果一次对质', () => {
    // 手推依据（src/kernel/projects/state-machine.ts 的迁移表）：
    //   activate: draft → active
    //   pause:    active → paused
    //   resume:   paused → active
    //   complete: active, paused → completed（draft 完成是撒谎，状态机拒绝）
    //   archive:  draft, active, paused, completed → archived（归档是收纳不是成功判定）
    const EXPECTED: Record<ProjectStatus, ProjectActionMatrix> = {
      draft: { activate: true, resume: false, pause: false, complete: false, archive: true },
      active: { activate: false, resume: false, pause: true, complete: true, archive: true },
      paused: { activate: false, resume: true, pause: false, complete: true, archive: true },
      completed: { activate: false, resume: false, pause: false, complete: false, archive: true },
      archived: { activate: false, resume: false, pause: false, complete: false, archive: false },
    };

    // 状态清单遍历内核导出（别手写）：状态机加状态，这里自动跟着比
    const actual = Object.fromEntries(
      PROJECT_STATUSES.map((status) => [status, projectActionMatrix(status)]),
    );
    assert.deepEqual(actual, EXPECTED);
  });

  it('与唯一真相自洽：每格启用值恰等于 allowedProjectTriggers 是否含对应触发器（状态机改表，这里自动跟）', () => {
    for (const status of PROJECT_STATUSES) {
      const matrix = projectActionMatrix(status);
      const allowed = new Set(allowedProjectTriggers(status));
      for (const button of PROJECT_ACTION_BUTTONS) {
        assert.equal(
          matrix[button],
          allowed.has(PROJECT_ACTION_TRIGGERS[button]),
          `${status} 态的 ${button} 按钮与 allowedProjectTriggers 分叉`,
        );
      }
    }
  });

  it('按钮 ↔ 触发器一一对应且恰好覆盖全部 PROJECT_TRIGGERS——漏一个触发器就有一个介入原语进不了 GUI', () => {
    const mapped = PROJECT_ACTION_BUTTONS.map((button) => PROJECT_ACTION_TRIGGERS[button]);
    assert.equal(new Set(mapped).size, mapped.length, '两个按钮共用一个触发器必然有一个是摆设');
    assert.deepEqual([...mapped].sort(), [...PROJECT_TRIGGERS].sort());
  });

  it('全禁用兜底与按钮清单同构（加按钮忘了加兜底会让新按钮在加载态误亮）', () => {
    assert.deepEqual(Object.keys(ALL_PROJECT_ACTIONS_DISABLED).sort(), [...PROJECT_ACTION_BUTTONS].sort());
    assert.ok(Object.values(ALL_PROJECT_ACTIONS_DISABLED).every((enabled) => enabled === false));
  });
});

describe('GUI 项目动作端点与请求体', () => {
  it('activate 与 resume 共用 POST /api/projects/:ref/resume（project-routes.ts 一个动词双语义），其余各归各', () => {
    assert.equal(projectActionPath('activate', 'p1'), '/api/projects/p1/resume');
    assert.equal(projectActionPath('resume', 'p1'), '/api/projects/p1/resume');
    assert.equal(projectActionPath('pause', 'p1'), '/api/projects/p1/pause');
    assert.equal(projectActionPath('complete', 'p1'), '/api/projects/p1/complete');
    assert.equal(projectActionPath('archive', 'p1'), '/api/projects/p1/archive');
  });

  it('ref 经 URL 编码（项目可按名称引用，名称里带 / 或空格不能把路径撑破）', () => {
    assert.equal(
      projectActionPath('pause', 'my project/x'),
      '/api/projects/my%20project%2Fx/pause',
    );
  });

  it('complete 请求体：勾 force 发 {force:true}；不勾发 {} 而非 {force:false}——"没说"与"显式说不"是两回事', () => {
    assert.deepEqual(completeProjectPayload(true), { force: true });
    assert.deepEqual(completeProjectPayload(false), {});
    assert.ok(!('force' in completeProjectPayload(false)));
  });

  it('终态说明 note（主脑裁决：projectTransitionSchema.note 承接票面"理由"）：trim 后非空才带键', () => {
    assert.deepEqual(projectNotePayload(''), {});
    assert.deepEqual(projectNotePayload('   '), {}, 'trim 后空串不带键（strictObject 纪律）');
    assert.deepEqual(projectNotePayload(' 目标已达成 '), { note: '目标已达成' });
    // 组合进 complete：force 与 note 各自独立进出
    assert.deepEqual(completeProjectPayload(true, ' 收工说明 '), { force: true, note: '收工说明' });
    assert.deepEqual(completeProjectPayload(false, '收工说明'), { note: '收工说明' });
    assert.deepEqual(completeProjectPayload(true, '   '), { force: true });
    assert.deepEqual(completeProjectPayload(false, ''), {});
  });

  it('note 长度上限与内核 schema 对齐（schemas.ts:565 的 max(20000)）', () => {
    assert.equal(PROJECT_NOTE_MAX, 20_000);
  });
});
