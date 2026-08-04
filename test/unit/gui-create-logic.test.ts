/**
 * 28 号票纯逻辑层（gui/src/create/create-logic.ts）：标题推导、payload 构造、
 * 可提交性判定、成功落点。
 *
 * 覆盖重点：
 * - startWorkSchema / createProjectSchema 都是 strictObject——payload 用 deepEqual
 *   断言**键的全集**，多一个键内核就 400（title 空时不带键是判决表的一行）；
 * - title 上限恰为 200：截断后不许再补省略号（201 字会被 max(200) 拒）；
 * - 可提交性三个拦截理由（request 空 / manager 不在 / 直接模式没选人）逐格判定；
 * - 直接模式响应 task 为 null 时落点为 null（调用方按错误处理，不硬跳）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_NAME_MAX,
  TITLE_MAX,
  buildProjectPayload,
  buildWorkPayload,
  defaultMode,
  deriveTitle,
  newWorkValidation,
  projectNameValid,
  workSelection,
} from '../../gui/src/create/create-logic.js';

describe('deriveTitle：需求首行推导（截 200 字内）', () => {
  it('空串与纯空白返回空串（空串不发 title 字段，由内核自行推导）', () => {
    assert.equal(deriveTitle(''), '');
    assert.equal(deriveTitle('   \n\t\n  '), '');
  });

  it('单行取整行并 trim', () => {
    assert.equal(deriveTitle('  修复登录超时  '), '修复登录超时');
  });

  it('多行取第一个非空行（跳过前导空行，CRLF 也认）', () => {
    assert.equal(deriveTitle('\n\r\n  标题行\r\n正文第一段\n正文第二段'), '标题行');
  });

  it('超长截到恰好 200 字且不补省略号（201 字会被 schema max(200) 拒）', () => {
    const long = '长'.repeat(300);
    const title = deriveTitle(long);
    assert.equal(title.length, TITLE_MAX);
    assert.equal(title, '长'.repeat(200));
  });

  it('恰好 200 字不动', () => {
    const exact = 'a'.repeat(200);
    assert.equal(deriveTitle(exact), exact);
  });
});

describe('defaultMode：Manager 可用即默认 Manager 模式', () => {
  it('可用 → manager；不可用 → direct', () => {
    assert.equal(defaultMode(true), 'manager');
    assert.equal(defaultMode(false), 'direct');
  });
});

describe('buildWorkPayload：两模式的键全集（strictObject，多一键就 400）', () => {
  it('manager 模式只带 request + requireManager，不夹带 direct/agent/title', () => {
    assert.deepEqual(buildWorkPayload({ mode: 'manager', request: '做个东西' }), {
      request: '做个东西',
      requireManager: true,
    });
  });

  it('直接模式 + 人工验收 + 标题：五键齐全', () => {
    assert.deepEqual(
      buildWorkPayload({
        mode: 'direct',
        request: '做个东西',
        agentId: 'agt_1',
        acceptance: 'human',
        title: '  做个东西  ',
      }),
      {
        request: '做个东西',
        agent: 'agt_1',
        direct: true,
        requiresHumanAcceptance: true,
        title: '做个东西',
      },
    );
  });

  it('自动验收 → requiresHumanAcceptance:false（不是省略该键）', () => {
    const payload = buildWorkPayload({
      mode: 'direct',
      request: 'r',
      agentId: 'agt_1',
      acceptance: 'auto',
      title: 't',
    });
    assert.equal(payload.requiresHumanAcceptance, false);
  });

  it('title 空白（含纯空格）不带键——title:"" 会被 min(1) 拒', () => {
    for (const title of ['', '   ', '\n\t']) {
      const payload = buildWorkPayload({
        mode: 'direct',
        request: 'r',
        agentId: 'agt_1',
        acceptance: 'human',
        title,
      });
      assert.equal('title' in payload, false, `title=${JSON.stringify(title)} 不该带键`);
    }
  });

  it('title 超长在构造处兜底截到 200（手改绕过 maxLength 时的最后一道闸）', () => {
    const payload = buildWorkPayload({
      mode: 'direct',
      request: 'r',
      agentId: 'agt_1',
      acceptance: 'human',
      title: 'x'.repeat(300),
    });
    assert.equal(payload.title?.length, TITLE_MAX);
  });
});

describe('newWorkValidation：可提交性判决表', () => {
  it('request 空白最先拦（两个模式一致，与其他缺项并存时也先报它）', () => {
    assert.equal(
      newWorkValidation({ mode: 'manager', request: '  ', agentId: null, managerAvailable: false }),
      'empty_request',
    );
    assert.equal(
      newWorkValidation({ mode: 'direct', request: '', agentId: null, managerAvailable: true }),
      'empty_request',
    );
  });

  it('manager 模式但 manager 不在 → manager_unavailable', () => {
    assert.equal(
      newWorkValidation({ mode: 'manager', request: 'r', agentId: null, managerAvailable: false }),
      'manager_unavailable',
    );
  });

  it('直接模式没选执行者 → no_agent（manager 可用与否无关）', () => {
    assert.equal(
      newWorkValidation({ mode: 'direct', request: 'r', agentId: null, managerAvailable: true }),
      'no_agent',
    );
    assert.equal(
      newWorkValidation({ mode: 'direct', request: 'r', agentId: null, managerAvailable: false }),
      'no_agent',
    );
  });

  it('两模式各自的可提交格：返回 null', () => {
    assert.equal(
      newWorkValidation({ mode: 'manager', request: 'r', agentId: null, managerAvailable: true }),
      null,
    );
    assert.equal(
      newWorkValidation({ mode: 'direct', request: 'r', agentId: 'agt_1', managerAvailable: false }),
      null,
    );
  });
});

describe('workSelection：提交成功后的落点', () => {
  it('manager 模式进会话房间（task 本就为 null）', () => {
    assert.deepEqual(
      workSelection('manager', { conversation: { id: 'cnv_1' }, task: null }),
      { kind: 'conversation', id: 'cnv_1' },
    );
  });

  it('直接模式进任务房间', () => {
    assert.deepEqual(
      workSelection('direct', { conversation: { id: 'cnv_1' }, task: { id: 'tsk_1' } }),
      { kind: 'task', id: 'tsk_1' },
    );
  });

  it('直接模式 task 为 null → null（调用方按错误处理，不硬跳）', () => {
    assert.equal(workSelection('direct', { conversation: { id: 'cnv_1' }, task: null }), null);
  });
});

describe('buildProjectPayload / projectNameValid：新建项目（裁决 4）', () => {
  it('goal 空白不带键；activate 恒为 true；name 发 trim 后的值', () => {
    assert.deepEqual(buildProjectPayload({ name: '  登陆改造  ', goal: '   ' }), {
      name: '登陆改造',
      activate: true,
    });
  });

  it('goal 非空带键（trim 后）', () => {
    assert.deepEqual(buildProjectPayload({ name: 'p', goal: ' 把登录重做 ' }), {
      name: 'p',
      goal: '把登录重做',
      activate: true,
    });
  });

  it('名称判定：空/纯空白不合法，200 字合法，201 字不合法（trim 后判定）', () => {
    assert.equal(projectNameValid(''), false);
    assert.equal(projectNameValid('   '), false);
    assert.equal(projectNameValid('n'.repeat(PROJECT_NAME_MAX)), true);
    assert.equal(projectNameValid('n'.repeat(PROJECT_NAME_MAX + 1)), false);
    assert.equal(projectNameValid(`  ${'n'.repeat(PROJECT_NAME_MAX)}  `), true);
  });
});
