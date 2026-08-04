import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  changeRowsForRepo,
  changeStatsOf,
  contextRows,
  fileDescKey,
  fileRows,
  isChangesRefreshEvent,
  isCurrentChange,
  isCurrentFile,
  isFilesRefreshEvent,
  isPlanPresent,
  splitChangePath,
  taskFilesPath,
  taskWorktreeDiffPath,
  taskWorktreesPath,
  type ContextRowModel,
  type DiffFileEntry,
  type TaskFileEntry,
} from '../../gui/src/inspector/inspector-logic.js';

/** 3A 检查器三区的纯规则（28 号票三档）：行模型构造、aria-current 判定、刷新判据。 */

// ---------------------------------------------------------------------------
// Context 区行推导
// ---------------------------------------------------------------------------

function rowOf(rows: ContextRowModel[], id: ContextRowModel['id']): ContextRowModel {
  const row = rows.find((candidate) => candidate.id === id);
  assert.ok(row !== undefined, `Context 行 ${id} 必须存在`);
  return row;
}

describe('Context 区行推导（contextRows）', () => {
  const base = {
    spec: 'spec 正文',
    planPresent: true,
    requiresHumanAcceptance: true,
    result: { status: 'SUCCESS' },
  };

  it('固定四行且次序为 规格/计划/验收/结果', () => {
    const rows = contextRows(base);
    assert.deepEqual(
      rows.map((row) => row.id),
      ['spec', 'plan', 'acceptance', 'result'],
    );
  });

  it('任务规格：spec 非 null → 已提供(ok)；null → 未提供(neutral)', () => {
    const provided = rowOf(contextRows(base), 'spec');
    assert.deepEqual(provided.value, { kind: 'key', key: 'inspector.context.provided' });
    assert.equal(provided.tone, 'ok');

    const missing = rowOf(contextRows({ ...base, spec: null }), 'spec');
    assert.deepEqual(missing.value, { kind: 'key', key: 'inspector.context.missing' });
    assert.equal(missing.tone, 'neutral');
  });

  it('执行计划：planPresent → 已产出(ok)；否则 未产出(neutral)', () => {
    const present = rowOf(contextRows(base), 'plan');
    assert.deepEqual(present.value, { kind: 'key', key: 'inspector.context.planPresent' });
    assert.equal(present.tone, 'ok');

    const missing = rowOf(contextRows({ ...base, planPresent: false }), 'plan');
    assert.deepEqual(missing.value, { kind: 'key', key: 'inspector.context.planMissing' });
    assert.equal(missing.tone, 'neutral');
  });

  it('验收方式：requiresHumanAcceptance → 人工验收(accent)；否则 自动验收(neutral)', () => {
    const human = rowOf(contextRows(base), 'acceptance');
    assert.deepEqual(human.value, { kind: 'key', key: 'inspector.context.acceptanceHuman' });
    assert.equal(human.tone, 'accent');

    const auto = rowOf(contextRows({ ...base, requiresHumanAcceptance: false }), 'acceptance');
    assert.deepEqual(auto.value, { kind: 'key', key: 'inspector.context.acceptanceAuto' });
    assert.equal(auto.tone, 'neutral');
  });

  it('结果文档：有 result → status 内核文本原样透传；null → 未产出', () => {
    const submitted = rowOf(contextRows(base), 'result');
    assert.deepEqual(submitted.value, { kind: 'raw', text: 'SUCCESS' });
    assert.equal(submitted.tone, 'accent');

    const missing = rowOf(contextRows({ ...base, result: null }), 'result');
    assert.deepEqual(missing.value, { kind: 'key', key: 'inspector.context.resultMissing' });
    assert.equal(missing.tone, 'neutral');
  });
});

describe('plan.md 在场判据（isPlanPresent）', () => {
  function entry(overrides: Partial<TaskFileEntry> & { name: string }): TaskFileEntry {
    return { kind: 'file', present: true, size: 10, childNames: null, ...overrides };
  }

  it('plan.md present → true', () => {
    assert.equal(isPlanPresent([entry({ name: 'spec.md' }), entry({ name: 'plan.md' })]), true);
  });

  it('plan.md 在清单里但 present=false → false', () => {
    assert.equal(isPlanPresent([entry({ name: 'plan.md', present: false })]), false);
  });

  it('清单里没有 plan.md → false（空清单同理）', () => {
    assert.equal(isPlanPresent([entry({ name: 'spec.md' })]), false);
    assert.equal(isPlanPresent([]), false);
  });
});

// ---------------------------------------------------------------------------
// Changes 区行模型
// ---------------------------------------------------------------------------

describe('变更路径拆分（splitChangePath：文件名在前、目录在后）', () => {
  it('嵌套路径 → 文件名 + 目录', () => {
    assert.deepEqual(splitChangePath('src/kernel/worktrees/git.ts'), {
      fileName: 'git.ts',
      dirPath: 'src/kernel/worktrees',
    });
  });

  it('仓根文件 → 目录为空串（视图不渲染次列）', () => {
    assert.deepEqual(splitChangePath('README.md'), { fileName: 'README.md', dirPath: '' });
  });
});

describe('变更统计（changeStatsOf：additions null = 二进制）', () => {
  it('数字计数 → counts', () => {
    assert.deepEqual(changeStatsOf({ additions: 12, deletions: 0 }), {
      kind: 'counts',
      additions: 12,
      deletions: 0,
    });
  });

  it('additions 或 deletions 为 null → binary', () => {
    assert.deepEqual(changeStatsOf({ additions: null, deletions: null }), { kind: 'binary' });
    assert.deepEqual(changeStatsOf({ additions: null, deletions: 3 }), { kind: 'binary' });
  });
});

describe('Changes 行模型（changeRowsForRepo）', () => {
  const files: DiffFileEntry[] = [
    { path: 'src/app.ts', status: 'M', additions: 5, deletions: 2 },
    { path: 'added.ts', status: 'A', additions: 40, deletions: 0 },
    { path: 'gone/legacy.ts', status: 'D', additions: 0, deletions: 33 },
    { path: 'assets/logo.png', status: 'M', additions: null, deletions: null },
  ];
  const none = { kind: 'task' as const };

  it('清单顺序保持、路径拆分与统计逐行成立', () => {
    const rows = changeRowsForRepo('core', files, none);
    assert.deepEqual(
      rows.map((row) => row.path),
      ['src/app.ts', 'added.ts', 'gone/legacy.ts', 'assets/logo.png'],
    );
    assert.deepEqual(rows[0]?.stats, { kind: 'counts', additions: 5, deletions: 2 });
    assert.equal(rows[0]?.fileName, 'app.ts');
    assert.equal(rows[0]?.dirPath, 'src');
    // del=0：counts 照记，负项由视图整个不渲染
    assert.deepEqual(rows[1]?.stats, { kind: 'counts', additions: 40, deletions: 0 });
    // 删除文件照常成行（+0 −33）
    assert.deepEqual(rows[2]?.stats, { kind: 'counts', additions: 0, deletions: 33 });
    assert.equal(rows[2]?.status, 'D');
    // 二进制
    assert.deepEqual(rows[3]?.stats, { kind: 'binary' });
  });

  it('repoName 逐行携带（多仓分组渲染的键）', () => {
    const rows = changeRowsForRepo('core', files, none);
    assert.ok(rows.every((row) => row.repoName === 'core'));
  });

  it('选中态是 task-diff 且 repo+file 相符的那一行 current=true，其余 false', () => {
    const rows = changeRowsForRepo(
      'core',
      files,
      { kind: 'task-diff', repo: 'core', file: 'added.ts' },
    );
    assert.deepEqual(
      rows.map((row) => row.current),
      [false, true, false, false],
    );
  });
});

describe('aria-current 判定（isCurrentChange / isCurrentFile）', () => {
  it('task-diff：repo 与 file 都相符才点亮', () => {
    const selected = { kind: 'task-diff', repo: 'core', file: 'src/app.ts' };
    assert.equal(isCurrentChange(selected, 'core', 'src/app.ts'), true);
    assert.equal(isCurrentChange(selected, 'core', 'other.ts'), false);
    assert.equal(isCurrentChange(selected, 'web', 'src/app.ts'), false);
  });

  it('task-diff 的 file 缺省（diff 视图回落首文件）→ 不点亮任何行', () => {
    assert.equal(isCurrentChange({ kind: 'task-diff', repo: 'core' }, 'core', 'src/app.ts'), false);
  });

  it('选中态不是 task-diff → 一律不点亮', () => {
    assert.equal(isCurrentChange({ kind: 'task' }, 'core', 'src/app.ts'), false);
    assert.equal(
      isCurrentChange({ kind: 'task-file', path: 'src/app.ts' }, 'core', 'src/app.ts'),
      false,
    );
  });

  it('task-file：path 相符点亮；kind 或 path 不符不点亮', () => {
    assert.equal(isCurrentFile({ kind: 'task-file', path: 'plan.md' }, 'plan.md'), true);
    assert.equal(isCurrentFile({ kind: 'task-file', path: 'plan.md' }, 'spec.md'), false);
    assert.equal(isCurrentFile({ kind: 'task', path: 'plan.md' }, 'plan.md'), false);
  });
});

// ---------------------------------------------------------------------------
// 刷新判据（事件只当刷新铃）
// ---------------------------------------------------------------------------

describe('Changes 区刷新判据（isChangesRefreshEvent）', () => {
  it('task.worktree.* 前缀与 agent.tool.result 命中', () => {
    assert.equal(isChangesRefreshEvent('task.worktree.created'), true);
    assert.equal(isChangesRefreshEvent('task.worktree.cleaned'), true);
    assert.equal(isChangesRefreshEvent('agent.tool.result'), true);
  });

  it('无关事件不命中（tool.invoked 尚未产生变更，也不命中）', () => {
    assert.equal(isChangesRefreshEvent('agent.tool.invoked'), false);
    assert.equal(isChangesRefreshEvent('task.status.changed'), false);
    assert.equal(isChangesRefreshEvent('space.member.added'), false);
    assert.equal(isChangesRefreshEvent('notification.quota.frozen'), false);
  });
});

describe('Files 区刷新判据（isFilesRefreshEvent）', () => {
  it('worktree 投影重写 / 工具落盘 / result 提交 / 状态迁移 命中', () => {
    assert.equal(isFilesRefreshEvent('task.worktree.created'), true);
    assert.equal(isFilesRefreshEvent('agent.tool.result'), true);
    assert.equal(isFilesRefreshEvent('task.result.submitted'), true);
    assert.equal(isFilesRefreshEvent('task.status.changed'), true);
  });

  it('无关事件不命中', () => {
    assert.equal(isFilesRefreshEvent('agent.tool.invoked'), false);
    assert.equal(isFilesRefreshEvent('task.lifecycle.reassigned'), false);
    assert.equal(isFilesRefreshEvent('space.member.added'), false);
  });
});

// ---------------------------------------------------------------------------
// Files 区行模型
// ---------------------------------------------------------------------------

describe('任务目录条目 → 说明键（fileDescKey）', () => {
  it('八项协议条目逐个映射', () => {
    assert.equal(fileDescKey('spec.md'), 'inspector.files.desc.spec');
    assert.equal(fileDescKey('plan.md'), 'inspector.files.desc.plan');
    assert.equal(fileDescKey('input'), 'inspector.files.desc.input');
    assert.equal(fileDescKey('progress'), 'inspector.files.desc.progress');
    assert.equal(fileDescKey('result.md'), 'inspector.files.desc.result');
    assert.equal(fileDescKey('deliverables'), 'inspector.files.desc.deliverables');
    assert.equal(fileDescKey('workspace'), 'inspector.files.desc.workspace');
    assert.equal(fileDescKey('worktree.md'), 'inspector.files.desc.worktree');
  });

  it('带尾斜杠的目录名同样认得；认不出的名字 → null（不白屏）', () => {
    assert.equal(fileDescKey('progress/'), 'inspector.files.desc.progress');
    assert.equal(fileDescKey('unknown.md'), null);
    assert.equal(fileDescKey('notes'), null);
  });
});

describe('Files 行模型（fileRows）', () => {
  it('present 的文件可点；present=false 的不可点', () => {
    const rows = fileRows([
      { name: 'spec.md', kind: 'file', present: true, size: 120, childNames: null },
      { name: 'plan.md', kind: 'file', present: false, size: null, childNames: null },
    ]);
    assert.equal(rows[0]?.clickable, true);
    assert.equal(rows[0]?.descKey, 'inspector.files.desc.spec');
    assert.equal(rows[1]?.clickable, false);
    assert.equal(rows[1]?.present, false);
  });

  it('目录条目：本体不可点，计数 = 一层子项数，子行 path = 目录名/子名', () => {
    const rows = fileRows([
      {
        name: 'progress',
        kind: 'dir',
        present: true,
        size: null,
        childNames: ['01.md', '02.md'],
      },
    ]);
    assert.equal(rows[0]?.clickable, false);
    assert.equal(rows[0]?.count, 2);
    assert.deepEqual(rows[0]?.children, [
      { name: '01.md', path: 'progress/01.md' },
      { name: '02.md', path: 'progress/02.md' },
    ]);
  });

  it('未创建的目录：无计数、无子行', () => {
    const rows = fileRows([
      { name: 'deliverables', kind: 'dir', present: false, size: null, childNames: null },
    ]);
    assert.equal(rows[0]?.count, null);
    assert.deepEqual(rows[0]?.children, []);
  });

  it('childNames 为 null 的 present 目录：无计数、无子行（端点没给就不编）', () => {
    const rows = fileRows([
      { name: 'workspace', kind: 'dir', present: true, size: null, childNames: null },
    ]);
    assert.equal(rows[0]?.count, null);
    assert.deepEqual(rows[0]?.children, []);
  });

  it('端点给的次序原样保留（八项协议序由内核保证）', () => {
    const names = ['spec.md', 'input', 'plan.md', 'progress'];
    const rows = fileRows(
      names.map((name) => ({
        name,
        kind: 'file' as const,
        present: true,
        size: 1,
        childNames: null,
      })),
    );
    assert.deepEqual(
      rows.map((row) => row.name),
      names,
    );
  });
});

// ---------------------------------------------------------------------------
// 端点路径
// ---------------------------------------------------------------------------

describe('3A 只读端点路径（特殊字符必须编码）', () => {
  it('worktrees / diff / files 三条路径', () => {
    assert.equal(taskWorktreesPath('tsk_1'), '/api/tasks/tsk_1/worktrees');
    assert.equal(taskWorktreeDiffPath('tsk_1', 'core'), '/api/tasks/tsk_1/worktrees/core/diff');
    assert.equal(taskFilesPath('tsk_1'), '/api/tasks/tsk_1/files');
  });

  it('repo 名里的特殊字符被编码（路径段不许裂开）', () => {
    assert.equal(
      taskWorktreeDiffPath('tsk 1', 'my/repo'),
      '/api/tasks/tsk%201/worktrees/my%2Frepo/diff',
    );
  });
});
