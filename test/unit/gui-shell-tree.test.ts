import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTree,
  collectKeys,
  type ConversationSummary,
  type ProjectSummary,
  type TaskSummary,
  type TreeSection,
  type TreeSources,
} from '../../gui/src/shell/tree.js';
import { decodeHash, encodeHash, type SelectedObject } from '../../gui/src/shell/routing.js';

/**
 * 左树构建纯函数（SPEC §12.1）：REST fixture → 树节点。
 * 覆盖票面点名的四轴：排序、节点不重复、独立工作的归属判定、已归档分区。
 */

const T0 = '2026-08-01T00:00:00.000Z';
const T1 = '2026-08-01T01:00:00.000Z';
const T2 = '2026-08-01T02:00:00.000Z';
const T3 = '2026-08-01T03:00:00.000Z';
const T4 = '2026-08-01T04:00:00.000Z';

function project(id: string, overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return { id, name: `名字-${id}`, status: 'active', updatedAt: T0, ...overrides };
}

function task(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `任务-${id}`,
    status: 'in_progress',
    projectId: null,
    updatedAt: T0,
    ...overrides,
  };
}

function conversation(
  id: string,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return { id, title: `会话-${id}`, status: 'open', updatedAt: T0, ...overrides };
}

function sources(overrides: Partial<TreeSources> = {}): TreeSources {
  return { projects: [], tasks: [], conversations: [], inboxCount: 0, ...overrides };
}

function section(tree: TreeSection[], id: TreeSection['id']): TreeSection {
  const found = tree.find((s) => s.id === id);
  assert.ok(found !== undefined, `分区 ${id} 必须存在`);
  return found;
}

describe('gui 左树构建（纯函数）', () => {
  it('分区骨架固定四段，收件箱 badge 用 count 字段原值', () => {
    const tree = buildTree(sources({ inboxCount: 42 }));
    assert.deepEqual(
      tree.map((s) => s.id),
      ['work', 'projects', 'standalone', 'archived'],
    );
    const inbox = section(tree, 'work').nodes[0];
    assert.ok(inbox !== undefined);
    assert.equal(inbox.key, 'inbox');
    assert.equal(inbox.badge, 42);
    assert.deepEqual(inbox.select, { kind: 'inbox' });
  });

  it('项目按最近活动排序：活动时间取项目自身与其活任务 updatedAt 的最大值', () => {
    const tree = buildTree(
      sources({
        projects: [
          project('prj_old', { updatedAt: T0 }),
          project('prj_self_recent', { updatedAt: T3 }),
          // 自身 updatedAt 很旧，但有一条 T4 的活任务 → 应排到最前
          project('prj_task_recent', { updatedAt: T1 }),
        ],
        tasks: [
          task('tsk_a', { projectId: 'prj_task_recent', updatedAt: T4 }),
          // 已了结任务不参与活动时间（也不进树）
          task('tsk_done', { projectId: 'prj_old', status: 'completed', updatedAt: T4 }),
        ],
      }),
    );
    assert.deepEqual(
      section(tree, 'projects').nodes.map((n) => n.key),
      ['project:prj_task_recent', 'project:prj_self_recent', 'project:prj_old'],
    );
  });

  it('项目子节点只收本项目的未了结任务，按 updatedAt 降序', () => {
    const tree = buildTree(
      sources({
        projects: [project('prj_1')],
        tasks: [
          task('tsk_old', { projectId: 'prj_1', updatedAt: T1 }),
          task('tsk_new', { projectId: 'prj_1', updatedAt: T3 }),
          task('tsk_completed', { projectId: 'prj_1', status: 'completed', updatedAt: T4 }),
          task('tsk_cancelled', { projectId: 'prj_1', status: 'cancelled', updatedAt: T4 }),
          // submitted 是"已了结待验收"（isSettledStatus）但不是 isTaskSettled——必须在树上
          task('tsk_submitted', { projectId: 'prj_1', status: 'submitted', updatedAt: T2 }),
        ],
      }),
    );
    const nodes = section(tree, 'projects').nodes[0]?.children ?? [];
    assert.deepEqual(
      nodes.map((n) => n.key),
      ['task:tsk_new', 'task:tsk_submitted', 'task:tsk_old'],
    );
  });

  it('独立工作的归属判定：无 projectId 的任务与 open 会话进独立工作，混排按活动降序', () => {
    const tree = buildTree(
      sources({
        conversations: [
          conversation('conv_new', { updatedAt: T3 }),
          conversation('conv_closed', { status: 'closed', updatedAt: T4 }),
        ],
        tasks: [
          task('tsk_standalone', { projectId: null, updatedAt: T2 }),
          task('tsk_settled_standalone', { projectId: null, status: 'completed', updatedAt: T4 }),
        ],
      }),
    );
    assert.deepEqual(
      section(tree, 'standalone').nodes.map((n) => n.key),
      ['conversation:conv_new', 'task:tsk_standalone'],
    );
  });

  it('归属判定防丢：projectId 指向树上不存在的项目（已归档/已删）时落独立工作', () => {
    const tree = buildTree(
      sources({
        projects: [project('prj_archived', { status: 'archived' })],
        tasks: [
          task('tsk_orphan_archived', { projectId: 'prj_archived', updatedAt: T2 }),
          task('tsk_orphan_missing', { projectId: 'prj_ghost', updatedAt: T1 }),
        ],
      }),
    );
    assert.deepEqual(
      section(tree, 'standalone').nodes.map((n) => n.key),
      ['task:tsk_orphan_archived', 'task:tsk_orphan_missing'],
    );
    // 已归档项目本身在已归档分区，且不带子节点（树深与"只放活跃工作"约束）
    const archived = section(tree, 'archived').nodes;
    assert.deepEqual(
      archived.map((n) => n.key),
      ['project:prj_archived'],
    );
    assert.equal(archived[0]?.children, undefined);
  });

  it('已归档分区只收 status=archived 的项目，其余状态都留在项目分区', () => {
    const tree = buildTree(
      sources({
        projects: [
          project('prj_active', { status: 'active' }),
          project('prj_draft', { status: 'draft' }),
          project('prj_paused', { status: 'paused' }),
          project('prj_completed', { status: 'completed' }),
          project('prj_archived_1', { status: 'archived', updatedAt: T1 }),
          project('prj_archived_2', { status: 'archived', updatedAt: T3 }),
        ],
      }),
    );
    assert.deepEqual(
      new Set(section(tree, 'projects').nodes.map((n) => n.key)),
      new Set(['project:prj_active', 'project:prj_draft', 'project:prj_paused', 'project:prj_completed']),
    );
    // 已归档内部同样按最近活动降序
    assert.deepEqual(
      section(tree, 'archived').nodes.map((n) => n.key),
      ['project:prj_archived_2', 'project:prj_archived_1'],
    );
  });

  it('节点不重复：满配 fixture 下全树键唯一（先证明树非空，空集会说谎）', () => {
    const tree = buildTree(
      sources({
        projects: [
          project('prj_1', { updatedAt: T2 }),
          project('prj_2', { updatedAt: T1 }),
          project('prj_archived', { status: 'archived' }),
        ],
        tasks: [
          task('tsk_1', { projectId: 'prj_1' }),
          task('tsk_2', { projectId: 'prj_1', updatedAt: T3 }),
          task('tsk_3', { projectId: 'prj_2' }),
          task('tsk_4', { projectId: null }),
          task('tsk_5', { projectId: 'prj_archived' }),
        ],
        conversations: [conversation('conv_1')],
        inboxCount: 7,
      }),
    );
    const keys = collectKeys(tree);
    assert.ok(keys.length >= 10, `满配 fixture 树上应有至少 10 个节点，实得 ${keys.length}`);
    assert.equal(new Set(keys).size, keys.length, `节点键出现重复：${keys.join(', ')}`);
  });

  it('树深不超过 3：分区 → 项目 → 任务，任务节点不再有子节点', () => {
    const tree = buildTree(
      sources({
        projects: [project('prj_1')],
        tasks: [task('tsk_1', { projectId: 'prj_1' })],
      }),
    );
    for (const s of tree) {
      for (const top of s.nodes) {
        for (const child of top.children ?? []) {
          assert.equal(child.children, undefined, `第三层节点 ${child.key} 不得再有子节点`);
        }
      }
    }
  });
});

describe('gui 对象路由 hash 编解码', () => {
  it('全部选中对象形态往返一致', () => {
    const cases: SelectedObject[] = [
      { kind: 'workspace' },
      { kind: 'inbox' },
      { kind: 'new-work' },
      { kind: 'project', id: 'prj_1' },
      { kind: 'task', id: 'tsk_1' },
      // 3A 子模式：file 路径含 /，编码后必须单段往返（encodeURIComponent 把 / 编成 %2F）
      { kind: 'task-diff', id: 'tsk_1', repo: 'main-repo' },
      { kind: 'task-diff', id: 'tsk_1', repo: 'main-repo', file: 'src/shared/paths.ts' },
      { kind: 'task-file', id: 'tsk_1', path: 'progress/01-开工.md' },
      { kind: 'conversation', id: 'conv_1' },
      { kind: 'team', name: 'fullstack-团队' },
      // 3B：团队详情页与频道时间流分开寻址，两个 kind 不许互相解码成对方
      { kind: 'team-detail', name: 'fullstack-团队' },
      { kind: 'agent', id: 'agt_worker-1' },
      { kind: 'repo', name: 'main-repo' },
      { kind: 'space', id: 'spc_0abc' },
      { kind: 'library', section: 'spaces' },
      { kind: 'library', section: 'repos' },
      { kind: 'settings' },
    ];
    for (const selected of cases) {
      assert.deepEqual(decodeHash(encodeHash(selected)), selected, encodeHash(selected));
    }
  });

  it('认不出的 hash 返回 null，空 hash 归 Workspace 根', () => {
    assert.equal(decodeHash('#/nonsense'), null);
    assert.equal(decodeHash('#/library/notasection'), null);
    assert.equal(decodeHash('#/task/'), null);
    // 3A 子模式缺段即认不出：diff 少 repo、文件预览少 path 都不是合法地址
    assert.equal(decodeHash('#/task-diff/tsk_1'), null);
    assert.equal(decodeHash('#/task-diff/tsk_1/'), null);
    assert.equal(decodeHash('#/task-file/tsk_1'), null);
    assert.equal(decodeHash('#/team-detail/'), null);
    assert.equal(decodeHash('#/agent/'), null);
    assert.equal(decodeHash('#/repo/'), null);
    assert.equal(decodeHash('#/space/'), null);
    assert.deepEqual(decodeHash(''), { kind: 'workspace' });
    assert.deepEqual(decodeHash('#/'), { kind: 'workspace' });
  });
});
