import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KernelEvent } from '../../src/kernel/events/types.js';
import {
  appendReference,
  changeReferenceOptions,
  condenseText,
  eventReferenceLabel,
  eventReferenceOptions,
  fileReferenceOptions,
  groupTimelineItems,
  isToolEvent,
  referenceKindsFor,
  referenceToken,
  taskFilesPath,
  taskWorktreeDiffPath,
  taskWorktreesPath,
  toolGroupSummary,
  toolInputSummary,
  toolNameIndex,
  truncateText,
  type ReferenceKind,
  type TimelineItem,
} from '../../gui/src/room/room-logic.js';
import {
  taskFilesPath as inspectorFilesPath,
  taskWorktreeDiffPath as inspectorDiffPath,
  taskWorktreesPath as inspectorWorktreesPath,
} from '../../gui/src/inspector/inspector-logic.js';
import type { RoomTarget } from '../../gui/src/api/contract.js';

/**
 * 28 号票三档 3C 的两条纯规则：工具调用聚合与 composer 引用菜单。
 *
 * 守的是哪条路：
 * - 聚合按 **toolUseId** 配对而不是按顺序：一个回合里并发调用是常态，
 *   按位置配对会把 Bash 的失败按到 Read 头上；
 * - 孤儿 result（invoked 落在补收窗口外）如实计数、工具名留 null——不猜；
 * - 失败计数只数 `isError === true`：kimi 的 stdout 上没有成败位（恒 false）、
 *   codex 只认 status/exit_code，某些厂商上恒 0 是事实不是缺陷，不许"补"；
 * - 引用只产出**正文 token**，请求体形状一个键都不多——composerRequest 的
 *   body 是内核 strictObject，多一个键就 400；
 * - 非 task 房间没有 files/worktrees 端点，那两档必须消失（不发无效请求）。
 */

function evt(
  seq: number,
  type: string,
  payload: Record<string, unknown> = {},
  overrides: Partial<KernelEvent> = {},
): KernelEvent {
  return {
    seq,
    id: `evt_${seq}`,
    ts: new Date(1_722_556_800_000 + seq * 1000).toISOString(),
    type,
    actor: 'agent:agt_1',
    teamId: null,
    projectId: null,
    taskId: 'tsk_1',
    conversationId: null,
    agentId: 'agt_1',
    payload,
    idempotencyKey: null,
    ...overrides,
  };
}

const invoked = (seq: number, toolUseId: string, name: string, input: Record<string, unknown> = {}) =>
  evt(seq, 'agent.tool.invoked', { toolUseId, name, input, parentToolUseId: null });

const result = (seq: number, toolUseId: string, isError: boolean, preview = 'ok') =>
  evt(seq, 'agent.tool.result', { toolUseId, isError, preview, parentToolUseId: null });

/** 分组结果压成好读的形状（kind + 每项的 seq 列表）。 */
function shape(items: readonly TimelineItem[]): Array<[string, number[]]> {
  return items.map((item) =>
    item.kind === 'tools'
      ? (['tools', item.events.map((event) => event.seq)] as [string, number[]])
      : (['event', [item.event.seq]] as [string, number[]]),
  );
}

describe('GUI 房间：工具调用聚合（连续折叠 + toolUseId 配对）', () => {
  it('只有 agent.tool.invoked / agent.tool.result 是工具事件', () => {
    assert.equal(isToolEvent(invoked(1, 'tu_1', 'Read')), true);
    assert.equal(isToolEvent(result(2, 'tu_1', false)), true);
    assert.equal(isToolEvent(evt(3, 'agent.message.text', { text: 'x' })), false);
    // 名字像但不是：turn.ended / approval 都不折
    assert.equal(isToolEvent(evt(4, 'agent.turn.ended')), false);
    assert.equal(isToolEvent(evt(5, 'approval.request.decided', { outcome: 'approved' })), false);
  });

  it('连续的工具事件折成一组，遇到任何非工具事件断开', () => {
    const events = [
      evt(1, 'task.lifecycle.created'),
      invoked(2, 'tu_1', 'Read'),
      result(3, 'tu_1', false),
      invoked(4, 'tu_2', 'Bash'),
      result(5, 'tu_2', false),
      evt(6, 'agent.message.text', { text: '我看完了' }),
      invoked(7, 'tu_3', 'Edit'),
      result(8, 'tu_3', false),
      evt(9, 'task.result.submitted'),
    ];
    assert.deepEqual(shape(groupTimelineItems(events)), [
      ['event', [1]],
      ['tools', [2, 3, 4, 5]],
      ['event', [6]],
      ['tools', [7, 8]],
      ['event', [9]],
    ]);
  });

  it('组 seq 取组首（渲染 key）；时间流以工具事件收尾时最后一组不丢', () => {
    const items = groupTimelineItems([
      evt(1, 'task.lifecycle.created'),
      invoked(2, 'tu_1', 'Read'),
      result(3, 'tu_1', false),
    ]);
    assert.equal(items.length, 2);
    assert.equal(items[1]?.kind, 'tools');
    assert.equal(items[1]?.seq, 2);
  });

  it('单条工具事件也成组（不保留裸卡形态：补收前后不该长成两个样子）', () => {
    assert.deepEqual(shape(groupTimelineItems([invoked(1, 'tu_1', 'Read')])), [['tools', [1]]]);
    assert.deepEqual(shape(groupTimelineItems([result(1, 'tu_1', false)])), [['tools', [1]]]);
  });

  it('空时间流 → 空数组；全是普通事件 → 一条不折', () => {
    assert.deepEqual(groupTimelineItems([]), []);
    assert.deepEqual(
      shape(groupTimelineItems([evt(1, 'task.lifecycle.created'), evt(2, 'task.status.changed')])),
      [['event', [1]], ['event', [2]]],
    );
  });

  it('invoked/result 按 toolUseId 配对，乱序（并发调用）也配得对', () => {
    // 两个调用交错回来：tu_2 的结果先到
    const summary = toolGroupSummary([
      invoked(1, 'tu_1', 'Read', { file_path: '/a.ts' }),
      invoked(2, 'tu_2', 'Bash', { command: 'npm test' }),
      result(3, 'tu_2', true, '退出码 1'),
      result(4, 'tu_1', false, '文件内容'),
    ]);
    assert.equal(summary.count, 2, '两次调用，不是四条事件');
    assert.deepEqual(
      summary.rows.map((row) => [row.name, row.state, row.preview]),
      [
        ['Read', 'ok', '文件内容'],
        ['Bash', 'error', '退出码 1'],
      ],
    );
    assert.equal(summary.failedCount, 1);
    assert.equal(summary.orphanCount, 0);
  });

  it('孤儿 result（invoked 在补收窗口外）如实计数，工具名留 null 不猜', () => {
    const summary = toolGroupSummary([
      result(1, 'tu_old', true, '权限不足'),
      invoked(2, 'tu_1', 'Read', { file_path: '/a.ts' }),
      result(3, 'tu_1', false),
    ]);
    assert.equal(summary.count, 2);
    assert.equal(summary.orphanCount, 1);
    const orphan = summary.rows[0]!;
    assert.equal(orphan.orphan, true);
    assert.equal(orphan.name, null, '结果事件不带 name，回查不到就是不知道');
    assert.equal(orphan.inputSummary, null);
    assert.equal(orphan.state, 'error');
    assert.equal(summary.rows[1]?.orphan, false);
    assert.equal(summary.failedCount, 1);
  });

  it('只有 invoked 没有 result → pending（不算失败，也不算成功）', () => {
    const summary = toolGroupSummary([invoked(1, 'tu_1', 'Bash', { command: 'sleep 60' })]);
    assert.deepEqual(
      summary.rows.map((row) => [row.state, row.orphan]),
      [['pending', false]],
    );
    assert.equal(summary.failedCount, 0);
  });

  it('失败计数只数 isError===true——kimi 恒 false 时就是 0，不许推断', () => {
    // kimi：stdout 上没有成败位，normalize 里 isError 恒 false（注释明说不许猜）
    const kimi = toolGroupSummary([
      invoked(1, 'tu_1', 'search_web', { query: 'x' }),
      result(2, 'tu_1', false, 'Error: connection refused'),
    ]);
    assert.equal(kimi.failedCount, 0, 'preview 里像错误也不算失败位');
    assert.equal(kimi.rows[0]?.state, 'ok');
    // isError 缺失（老事件）同样按非失败处理，不猜
    const legacy = toolGroupSummary([
      invoked(1, 'tu_1', 'Read'),
      evt(2, 'agent.tool.result', { toolUseId: 'tu_1', preview: 'x' }),
    ]);
    assert.equal(legacy.failedCount, 0);
  });

  it('三家厂商的工具名原样透传，一个都不翻译', () => {
    const summary = toolGroupSummary([
      invoked(1, 'a', 'Read', { file_path: '/a.ts' }),
      invoked(2, 'b', 'command_execution', { command: 'ls' }),
      invoked(3, 'c', 'mcp_tool_call', { server: 'fs', tool: 'read' }),
      invoked(4, 'd', 'search_files', { query: 'x' }),
    ]);
    assert.deepEqual(
      summary.rows.map((row) => row.name),
      ['Read', 'command_execution', 'mcp_tool_call', 'search_files'],
    );
  });

  it('时间区间取组首/组尾事件的 ts', () => {
    const events = [invoked(1, 'tu_1', 'Read'), result(2, 'tu_1', false), invoked(3, 'tu_2', 'Bash')];
    const summary = toolGroupSummary(events);
    assert.equal(summary.fromTs, events[0]!.ts);
    assert.equal(summary.toTs, events[2]!.ts);
  });

  it('入参摘要：白名单键优先，codex 的窄载荷与整包兜底都覆盖', () => {
    assert.equal(toolInputSummary({ file_path: '/repo/a.ts' }), '/repo/a.ts');
    assert.equal(toolInputSummary({ command: 'npm run\n  test' }), 'npm run test', '压成一行');
    assert.equal(toolInputSummary({ server: 'fs', tool: 'read_file' }), 'read_file', 'tool 优先于 server');
    assert.equal(toolInputSummary({ weird: 'v' }), '{"weird":"v"}', '认不出的形状整包兜底');
    assert.equal(toolInputSummary({}), null);
    assert.equal(toolInputSummary(undefined), null);
    assert.equal(toolInputSummary('a string'), null);
    assert.equal(toolInputSummary(['a']), null);
  });

  it('截断：摘要压行 + 省略号，预览保留原样字符', () => {
    assert.equal(truncateText('abcdef', 3), 'abc…');
    assert.equal(truncateText('abc', 3), 'abc');
    assert.equal(condenseText('  a\n\n b  ', 10), 'a b');
    const long = 'x'.repeat(300);
    assert.equal(toolInputSummary({ command: long })?.length, 161, '160 字 + 省略号');
  });
});

describe('GUI 房间：composer 引用菜单（档位裁剪 + token 构造）', () => {
  it('判决表：三种房间的可用档位（没有端点的档必须消失）', () => {
    const CASES: Array<{ target: RoomTarget; expected: ReferenceKind[] }> = [
      // 文件/变更是任务级端点；成员名册只有团队详情给得出
      { target: { kind: 'task', id: 'tsk_1' }, expected: ['file', 'change', 'event'] },
      { target: { kind: 'conversation', id: 'conv_1' }, expected: ['event'] },
      { target: { kind: 'team', name: 'core' }, expected: ['event', 'member'] },
    ];
    for (const { target, expected } of CASES) {
      assert.deepEqual([...referenceKindsFor(target)], expected, JSON.stringify(target));
    }
  });

  it('非 task 房间一律不出现 file/change 档（否则会去打不存在的端点）', () => {
    for (const target of [
      { kind: 'conversation', id: 'conv_1' },
      { kind: 'team', name: 'core' },
    ] as RoomTarget[]) {
      const kinds = referenceKindsFor(target);
      assert.equal(kinds.includes('file'), false);
      assert.equal(kinds.includes('change'), false);
    }
  });

  it('判决表：四档 token 文本（结尾都带一个空格）', () => {
    const CASES: Array<[ReferenceKind, string, string]> = [
      ['file', 'spec.md', '[文件: spec.md] '],
      ['change', 'src/paths.ts', '[变更: src/paths.ts] '],
      ['event', '内核发现策略不一致', '[事件: 内核发现策略不一致] '],
      ['member', 'reviewer-core', '@reviewer-core '],
    ];
    for (const [kind, name, expected] of CASES) {
      assert.equal(referenceToken(kind, name), expected, `${kind}/${name}`);
    }
  });

  it('空名字不产出 token（调用侧据此不插入）', () => {
    for (const kind of ['file', 'change', 'event', 'member'] as ReferenceKind[]) {
      assert.equal(referenceToken(kind, '   '), '');
    }
  });

  it('追加 token：正文非空且不以空白结尾时补一个空格', () => {
    assert.equal(appendReference('', '[文件: a.md] '), '[文件: a.md] ');
    assert.equal(appendReference('看看', '[文件: a.md] '), '看看 [文件: a.md] ');
    assert.equal(appendReference('看看 ', '[文件: a.md] '), '看看 [文件: a.md] ');
    assert.equal(appendReference('看看\n', '@bob '), '看看\n@bob ');
    assert.equal(appendReference('看看', ''), '看看', '空 token 不动正文');
  });

  it('文件候选：只收已存在的；目录出一层子文件，目录本体不可引用', () => {
    assert.deepEqual(
      fileReferenceOptions([
        { name: 'spec.md', kind: 'file', present: true, childNames: null },
        { name: 'plan.md', kind: 'file', present: false, childNames: null },
        { name: 'progress', kind: 'dir', present: true, childNames: ['day1.md', 'day2.md'] },
        { name: 'deliverables', kind: 'dir', present: false, childNames: null },
        { name: 'workspace', kind: 'dir', present: true, childNames: null },
      ]),
      ['spec.md', 'progress/day1.md', 'progress/day2.md'],
    );
  });

  it('变更候选：单仓裸路径，多仓前缀仓名', () => {
    assert.deepEqual(
      changeReferenceOptions([{ repoName: 'web', paths: ['src/a.ts', 'src/b.ts'] }]),
      ['src/a.ts', 'src/b.ts'],
    );
    assert.deepEqual(
      changeReferenceOptions([
        { repoName: 'web', paths: ['src/a.ts'] },
        { repoName: 'api', paths: ['src/a.ts'] },
      ]),
      ['web/src/a.ts', 'api/src/a.ts'],
    );
    assert.deepEqual(changeReferenceOptions([]), []);
  });

  it('事件候选：最新在前、排除工具事件、标题文本按卡片兜底链取', () => {
    const options = eventReferenceOptions([
      evt(1, 'task.lifecycle.created', { title: '任务已建立' }),
      invoked(2, 'tu_1', 'Read'),
      result(3, 'tu_1', false),
      evt(4, 'agent.message.text', { text: '我先读一遍代码\n再动手' }),
      evt(5, 'task.status.changed'),
    ]);
    assert.deepEqual(options, [
      { seq: 5, label: 'task.status.changed' },
      { seq: 4, label: '我先读一遍代码 再动手' },
      { seq: 1, label: '任务已建立' },
    ]);
  });

  it('事件候选按 limit 截，标题过长压成一行并截断', () => {
    const many = Array.from({ length: 30 }, (_, i) => evt(i + 1, 'task.status.changed'));
    assert.equal(eventReferenceOptions(many).length, 20);
    assert.equal(eventReferenceOptions(many, 3).length, 3);
    const label = eventReferenceLabel(evt(1, 'x.y.z', { title: '标'.repeat(80) }));
    assert.equal(label.length, 41, '40 字 + 省略号');
  });

  it('标题兜底链：title → summary → text → detail → message → 类型名', () => {
    assert.equal(eventReferenceLabel(evt(1, 'x.y.z', { title: 'T', summary: 'S' })), 'T');
    assert.equal(eventReferenceLabel(evt(1, 'x.y.z', { summary: 'S', text: 'X' })), 'S');
    assert.equal(eventReferenceLabel(evt(1, 'x.y.z', { detail: 'D' })), 'D');
    assert.equal(eventReferenceLabel(evt(1, 'x.y.z', { message: 'M' })), 'M');
    assert.equal(eventReferenceLabel(evt(1, 'x.y.z', { title: '  ' })), 'x.y.z', '空白标题不算标题');
    assert.equal(eventReferenceLabel(evt(1, 'x.y.z')), 'x.y.z');
  });
});

describe('GUI 房间：3A 只读端点路径与检查器的孪生副本必须一致', () => {
  it('三条路径两边同形（房间不 import 检查器，改用一致性测试守不分叉）', () => {
    assert.equal(taskFilesPath('tsk 1'), inspectorFilesPath('tsk 1'));
    assert.equal(taskWorktreesPath('tsk 1'), inspectorWorktreesPath('tsk 1'));
    assert.equal(taskWorktreeDiffPath('tsk 1', 'web repo'), inspectorDiffPath('tsk 1', 'web repo'));
    assert.equal(taskFilesPath('tsk_1'), '/api/tasks/tsk_1/files');
  });
});

// ---------------------------------------------------------------------------
// 跨组名字回查（实机抓的：ack_task 的 invoked 与 result 被状态迁移事件拆开）
// ---------------------------------------------------------------------------

describe('toolNameIndex：跨组的 result 认回工具名', () => {
  const invoked = {
    seq: 1,
    type: 'agent.tool.invoked',
    ts: '2026-08-04T00:00:00.000Z',
    payload: { toolUseId: 'tu_x', name: 'mcp__coagenthub__ack_task', input: {} },
  } as unknown as KernelEvent;
  const between = {
    seq: 2,
    type: 'task.status.changed',
    ts: '2026-08-04T00:00:01.000Z',
    payload: { to: 'in_progress' },
  } as unknown as KernelEvent;
  const result = {
    seq: 3,
    type: 'agent.tool.result',
    ts: '2026-08-04T00:00:02.000Z',
    payload: { toolUseId: 'tu_x', isError: false, preview: '已接单' },
  } as unknown as KernelEvent;
  const all = [invoked, between, result];

  it('不给索引时退回组内配对：result 那组是无名孤儿（旧行为）', () => {
    const summary = toolGroupSummary([result]);
    assert.equal(summary.rows[0]?.name, null);
    assert.equal(summary.rows[0]?.orphan, true);
  });

  it('给了全流索引就认得回名字，orphan 标记仍保留（确实只有结果没有发起）', () => {
    const summary = toolGroupSummary([result], toolNameIndex(all));
    assert.equal(summary.rows[0]?.name, 'mcp__coagenthub__ack_task');
    assert.equal(summary.rows[0]?.orphan, true);
    assert.equal(summary.orphanCount, 1);
  });

  it('索引只收 invoked 的名字，缺名字的 invoked 不进索引', () => {
    const nameless = {
      seq: 9,
      type: 'agent.tool.invoked',
      ts: '2026-08-04T00:00:09.000Z',
      payload: { toolUseId: 'tu_y' },
    } as unknown as KernelEvent;
    const index = toolNameIndex([invoked, nameless, between, result]);
    assert.equal(index.get('tu_x'), 'mcp__coagenthub__ack_task');
    assert.equal(index.has('tu_y'), false);
  });
});
