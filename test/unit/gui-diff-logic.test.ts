import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  diffFilePatchPath,
  diffSubscriptionId,
  diffSummaryPath,
  fallbackFile,
  isDiffRefreshEvent,
  parseUnifiedDiff,
  shortHash,
  splitPath,
  taskFileContentPath,
  type DiffLine,
} from '../../gui/src/diff/diff-logic.js';

/**
 * diff 面纯规则单测（28 号票三档 3A）。
 * 重点是 parseUnifiedDiff：unified diff → 行模型（双行号推进）是 GUI 侧
 * 唯一的解析逻辑，内核只回 raw patch，这里错了 diff 面就是无声的错行号。
 */

/** 断言辅助：一条行模型的四元组。 */
function lineOf(
  oldLine: number | null,
  newLine: number | null,
  text: string,
  type: DiffLine['type'],
): DiffLine {
  return { oldLine, newLine, text, type };
}

describe('parseUnifiedDiff：单 hunk 行号推进与增删混排', () => {
  const patch = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,4 @@',
    ' line1',
    '-old',
    '+new',
    '+extra',
    ' line3',
    '',
  ].join('\n');

  it('文件头（diff --git/index/---/+++）跳过，第一行输出是 hunk 头', () => {
    const parsed = parseUnifiedDiff(patch);
    assert.equal(parsed.isBinary, false);
    assert.equal(parsed.lines[0]?.type, 'hunk');
    assert.equal(parsed.lines[0]?.text, '@@ -1,3 +1,4 @@');
    // 头区四行没有以任何形态混进输出
    assert.equal(parsed.lines.some((line) => line.text.startsWith('diff --git')), false);
    assert.equal(parsed.lines.some((line) => line.text.startsWith('index ')), false);
  });

  it('hunk 头行双行号为 null；context 双侧推进、removed 只推旧侧、added 只推新侧', () => {
    const parsed = parseUnifiedDiff(patch);
    assert.deepEqual(parsed.lines, [
      lineOf(null, null, '@@ -1,3 +1,4 @@', 'hunk'),
      lineOf(1, 1, ' line1', 'context'),
      lineOf(2, null, '-old', 'removed'),
      lineOf(null, 2, '+new', 'added'),
      lineOf(null, 3, '+extra', 'added'),
      lineOf(3, 4, ' line3', 'context'),
    ]);
  });

  it('前缀字符保留在文本里（unified diff 原样）', () => {
    const parsed = parseUnifiedDiff(patch);
    assert.equal(parsed.lines[2]?.text.startsWith('-'), true);
    assert.equal(parsed.lines[3]?.text.startsWith('+'), true);
    assert.equal(parsed.lines[1]?.text.startsWith(' '), true);
  });
});

describe('parseUnifiedDiff：多 hunk 与省略计数的 hunk 头', () => {
  it('第二个 hunk 头把双行号重置到各自起点', () => {
    const patch = [
      '--- a/f',
      '+++ b/f',
      '@@ -1,2 +1,2 @@',
      ' a',
      '-b',
      '+B',
      '@@ -10,3 +10,2 @@ function name()',
      ' x',
      '-y',
      ' z',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(patch);
    assert.deepEqual(parsed.lines, [
      lineOf(null, null, '@@ -1,2 +1,2 @@', 'hunk'),
      lineOf(1, 1, ' a', 'context'),
      lineOf(2, null, '-b', 'removed'),
      lineOf(null, 2, '+B', 'added'),
      // hunk 头行尾的节名保留（原样文本）
      lineOf(null, null, '@@ -10,3 +10,2 @@ function name()', 'hunk'),
      lineOf(10, 10, ' x', 'context'),
      lineOf(11, null, '-y', 'removed'),
      lineOf(12, 11, ' z', 'context'),
    ]);
  });

  it('@@ -1 +1 @@（b/d 计数缺省）也认得', () => {
    const parsed = parseUnifiedDiff('@@ -1 +1 @@\n-a\n+b\n');
    assert.deepEqual(parsed.lines, [
      lineOf(null, null, '@@ -1 +1 @@', 'hunk'),
      lineOf(1, null, '-a', 'removed'),
      lineOf(null, 1, '+b', 'added'),
    ]);
  });

  it('新增文件的 @@ -0,0 +1,2 @@：旧侧从 0 起但没有旧侧行', () => {
    const parsed = parseUnifiedDiff('@@ -0,0 +1,2 @@\n+a\n+b\n');
    assert.deepEqual(parsed.lines, [
      lineOf(null, null, '@@ -0,0 +1,2 @@', 'hunk'),
      lineOf(null, 1, '+a', 'added'),
      lineOf(null, 2, '+b', 'added'),
    ]);
  });
});

describe('parseUnifiedDiff：边界形态', () => {
  it('空 patch → 空行模型、非二进制', () => {
    assert.deepEqual(parseUnifiedDiff(''), { isBinary: false, lines: [] });
    assert.deepEqual(parseUnifiedDiff('\n'), { isBinary: false, lines: [] });
  });

  it('二进制标记 → isBinary=true，无内容行', () => {
    const patch = [
      'diff --git a/logo.png b/logo.png',
      'index 1111111..2222222 100644',
      'Binary files a/logo.png and b/logo.png differ',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(patch);
    assert.equal(parsed.isBinary, true);
    assert.deepEqual(parsed.lines, []);
  });

  it('"\\ No newline at end of file" 跳过不渲染（二选一裁决钉死），行号不受影响', () => {
    const patch = [
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-old',
      '\\ No newline at end of file',
      '+new',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(patch);
    assert.deepEqual(parsed.lines, [
      lineOf(null, null, '@@ -1,2 +1,2 @@', 'hunk'),
      lineOf(1, 1, ' keep', 'context'),
      lineOf(2, null, '-old', 'removed'),
      lineOf(null, 2, '+new', 'added'),
    ]);
  });

  it('CRLF patch：逐行剥 \\r，行模型与 LF 版一致', () => {
    const lf = '@@ -1,2 +1,2 @@\n a\n-b\n+B\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    assert.deepEqual(parseUnifiedDiff(crlf), parseUnifiedDiff(lf));
    // 文本里不残留 \r
    const parsed = parseUnifiedDiff(crlf);
    assert.equal(parsed.lines.some((line) => line.text.includes('\r')), false);
  });

  it('hunk 内的空串行按 context 计数（上下文空行被裁尾随空格的形态）', () => {
    const parsed = parseUnifiedDiff('@@ -1,3 +1,3 @@\n a\n\n c\n');
    assert.deepEqual(parsed.lines, [
      lineOf(null, null, '@@ -1,3 +1,3 @@', 'hunk'),
      lineOf(1, 1, ' a', 'context'),
      lineOf(2, 2, '', 'context'),
      lineOf(3, 3, ' c', 'context'),
    ]);
  });

  it('被删内容以 -- 开头（凑成 --- 形）在 hunk 内仍按 removed 认，不误判文件头', () => {
    const parsed = parseUnifiedDiff('@@ -1,2 +1,1 @@\n a\n--- 内容行\n');
    assert.deepEqual(parsed.lines, [
      lineOf(null, null, '@@ -1,2 +1,1 @@', 'hunk'),
      lineOf(1, 1, ' a', 'context'),
      lineOf(2, null, '--- 内容行', 'removed'),
    ]);
  });
});

describe('shortHash / splitPath / fallbackFile', () => {
  it('shortHash：长十六进制截 7 位，分支名等非 hash 原样', () => {
    assert.equal(shortHash('0123456789abcdef0123456789abcdef01234567'), '0123456');
    assert.equal(shortHash('deadbeef'), 'deadbee');
    assert.equal(shortHash('main'), 'main');
    assert.equal(shortHash('abc123'), 'abc123'); // 不足 8 位不截
  });

  it('splitPath：目录/文件名拆分（eyebrow 放目录、h2 放文件名）', () => {
    assert.deepEqual(splitPath('src/kernel/git.ts'), { dir: 'src/kernel', name: 'git.ts' });
    assert.deepEqual(splitPath('README.md'), { dir: '', name: 'README.md' });
  });

  it('fallbackFile：props.file 优先，缺省落 files[0]，清单空为 null', () => {
    const files = [{ path: 'a.ts' }, { path: 'b.ts' }];
    assert.equal(fallbackFile(files, 'b.ts'), 'b.ts');
    // 显式给的文件即使不在清单也照请求（内核错误如实展示）
    assert.equal(fallbackFile(files, 'zz.ts'), 'zz.ts');
    assert.equal(fallbackFile(files, undefined), 'a.ts');
    assert.equal(fallbackFile([], undefined), null);
  });
});

describe('刷新判据与端点路径', () => {
  it('isDiffRefreshEvent：task.worktree.* 前缀与 agent.tool.result 命中，其余不响', () => {
    assert.equal(isDiffRefreshEvent('task.worktree.created'), true);
    assert.equal(isDiffRefreshEvent('task.worktree.cleaned'), true);
    assert.equal(isDiffRefreshEvent('agent.tool.result'), true);
    assert.equal(isDiffRefreshEvent('task.status.changed'), false);
    assert.equal(isDiffRefreshEvent('agent.tool.call'), false);
    assert.equal(isDiffRefreshEvent('task.worktree'), false); // 无点尾缀不算前缀命中
  });

  it('diffSubscriptionId：diff:task:<id> 命名空间', () => {
    assert.equal(diffSubscriptionId('tsk_1'), 'diff:task:tsk_1');
  });

  it('端点路径：taskId/repo/file 全部 URI 编码；file 的 / 编成 %2F 保持单参数', () => {
    assert.equal(diffSummaryPath('tsk_1', 'my-repo'), '/api/tasks/tsk_1/worktrees/my-repo/diff');
    assert.equal(
      diffFilePatchPath('tsk_1', 'my-repo', 'src/a b.ts'),
      '/api/tasks/tsk_1/worktrees/my-repo/diff?file=src%2Fa%20b.ts',
    );
    assert.equal(
      taskFileContentPath('tsk_1', 'progress/01.md'),
      '/api/tasks/tsk_1/files/content?path=progress%2F01.md',
    );
  });
});
