import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from '../helpers/tmpdir.js';
import {
  TASK_DIR_ENTRIES,
  createTaskDirectory,
  readResultDocument,
  readSpec,
  taskDirLayout,
} from '../../src/kernel/tasks/directory.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * 任务目录协议（SPEC §8.2）。
 *
 * 目录骨架是 delegate 原子化的第二步，也是 Worker 干活的物理现场。
 * 这里钉住的是"骨架必须一次到位"——缺 progress/ 或 deliverables/ 时 Worker 会
 * 自己造一个位置放东西，各 Worker 造的还不一样，观察者（09 号票）就无从执法了。
 */

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-taskdir-'));
});

afterEach(() => {
  removeTempDir(root);
});

describe('任务目录骨架 (SPEC §8.2)', () => {
  it('建出规格里点名的全部条目', () => {
    const dir = path.join(root, 'tsk_1');
    createTaskDirectory(dir, { title: '写调研报告', spec: '## 需求\n\n调研 X。' });

    assert.deepEqual([...TASK_DIR_ENTRIES].sort(), [
      'deliverables',
      'input',
      'plan.md',
      'progress',
      'result.md',
      'spec.md',
      'workspace',
      'worktree.md',
    ]);
    for (const entry of TASK_DIR_ENTRIES) {
      assert.ok(fs.existsSync(path.join(dir, entry)), `缺少 ${entry}`);
    }
    for (const sub of ['input', 'progress', 'deliverables', 'workspace']) {
      assert.ok(fs.statSync(path.join(dir, sub)).isDirectory(), `${sub} 应当是目录`);
    }
  });

  it('spec.md 落的是派单方给的需求正文', () => {
    const dir = path.join(root, 'tsk_2');
    createTaskDirectory(dir, { title: '加限流', spec: '给订单服务加限流，QPS 上限 100。' });
    const spec = readSpec(dir);
    assert.match(spec, /加限流/);
    assert.match(spec, /QPS 上限 100/);
  });

  it('plan.md 与 result.md 是给 Worker 的模板，且模板状态是待填写的', () => {
    const dir = path.join(root, 'tsk_3');
    createTaskDirectory(dir, { title: 't', spec: 's' });
    assert.match(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'), /Worker 所有/);
    assert.throws(() => readResultDocument(dir), CoagentError);
  });

  it('Worker 写完 result.md 后能读出结构化状态', () => {
    const dir = path.join(root, 'tsk_4');
    createTaskDirectory(dir, { title: 't', spec: 's' });
    fs.writeFileSync(path.join(dir, 'result.md'), '状态：SUCCESS\n\n## 摘要\n\n干完了。\n', 'utf8');
    const parsed = readResultDocument(dir);
    assert.equal(parsed.status, 'SUCCESS');
    assert.equal(parsed.summary, '干完了。');
  });

  it('已存在的目录不被覆盖——重复建目录不该抹掉 Worker 的活', () => {
    const dir = path.join(root, 'tsk_5');
    createTaskDirectory(dir, { title: 't', spec: 's' });
    fs.writeFileSync(path.join(dir, 'result.md'), '状态：SUCCESS\n\n干完了。', 'utf8');
    assert.throws(
      () => createTaskDirectory(dir, { title: 't', spec: 's' }),
      (error: unknown) => {
        assert.ok(error instanceof CoagentError);
        assert.equal(error.code, 'conflict');
        return true;
      },
    );
    assert.match(fs.readFileSync(path.join(dir, 'result.md'), 'utf8'), /干完了/);
  });

  it('layout 给出各条目的绝对路径，别处不再拼字符串', () => {
    const layout = taskDirLayout(path.join(root, 'tsk_6'));
    assert.equal(layout.spec, path.join(root, 'tsk_6', 'spec.md'));
    assert.equal(layout.result, path.join(root, 'tsk_6', 'result.md'));
    assert.equal(layout.workspace, path.join(root, 'tsk_6', 'workspace'));
  });
});
