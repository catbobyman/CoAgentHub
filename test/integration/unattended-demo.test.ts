import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const demo = fileURLToPath(
  new URL('../../examples/unattended-do.mjs', import.meta.url),
);
const fakeCli = fileURLToPath(
  new URL('../helpers/fake-unattended-cli.mjs', import.meta.url),
);

function runDemo(fakeExitCode: number) {
  return spawnSync(
    process.execPath,
    [demo, '整理发布说明', '--project', 'project:docs'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        COAGENT_DEMO_CLI: process.execPath,
        COAGENT_DEMO_CLI_ARGS: JSON.stringify([fakeCli]),
        COAGENT_DEMO_FAKE_EXIT_CODE: String(fakeExitCode),
      },
    },
  );
}

function runDefaultEntry(fakeExitCode: number) {
  return spawnSync(
    process.execPath,
    [demo, '整理发布说明'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        COAGENT_DEMO_CLI: undefined,
        COAGENT_DEMO_CLI_ARGS: undefined,
        COAGENT_DEMO_CLI_ENTRY: fakeCli,
        COAGENT_DEMO_FAKE_EXIT_CODE: String(fakeExitCode),
      },
    },
  );
}

test('无人值守演示固定走 do --wait --json，并把结构化结果留在 stdout', () => {
  const result = runDemo(0);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');

  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    task: { id: string; status: string };
    invocation: string[];
  };
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.task, { id: 'tsk_demo', status: 'completed' });
  assert.deepEqual(parsed.invocation, [
    'do',
    '整理发布说明',
    '--wait',
    '--json',
    '--project',
    'project:docs',
  ]);
});

test('无人值守演示保留审批拒绝与超时的稳定退出码，诊断只写 stderr', () => {
  const rejected = runDemo(5);
  assert.equal(rejected.status, 5);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /审批被拒/);

  const timedOut = runDemo(6);
  assert.equal(timedOut.status, 6);
  assert.equal(timedOut.stdout, '');
  assert.match(timedOut.stderr, /等待超时/);
});

test('默认入口直接交给 Node 执行 JS，不依赖 Windows 无法直接 spawn 的 coagent.cmd', () => {
  const result = runDefaultEntry(0);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as { ok: boolean; invocation: string[] };
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.invocation, ['do', '整理发布说明', '--wait', '--json']);
});

test('发布白名单包含演示脚本，安装后的 demo:unattended 不会指向缺失文件', () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.resolve(path.dirname(demo), '..', 'package.json'), 'utf8'),
  ) as { files?: string[] };
  assert.ok(packageJson.files?.includes('examples'));
});

test('发布前总会从源码构建 dist，干净 checkout 不会打出缺少 bin 的包', () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.resolve(path.dirname(demo), '..', 'package.json'), 'utf8'),
  ) as { bin?: Record<string, string>; scripts?: Record<string, string> };
  assert.equal(packageJson.bin?.coagent, './dist/cli/index.js');
  assert.equal(packageJson.scripts?.prepack, 'npm run build');
});
