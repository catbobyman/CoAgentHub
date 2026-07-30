import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../helpers/pg-server.js';
import { cliEnv } from '../helpers/cli-env.js';
import { daemonFetch } from '../helpers/api-auth.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

let pgServer: FakePgServer;
/** COAGENTHUB_HOME = 数据根本身（见 shared/paths.ts），每个用例一个临时根做隔离。 */
let dataRoot: string;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 跑真正的 CLI 入口（经 tsx），拿到退出码与分流后的输出。 */
function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 90_000,
        windowsHide: true,
        env: cliEnv({ dataRoot, pgUrl: pgServer.url, extraEnv: extraEnv }),
        ...{ encoding: 'utf8' as const },
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException).code === 'number'
            ? ((error as unknown as { code: number }).code)
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

before(async () => {
  pgServer = await startFakePgServer();
});

after(async () => {
  await pgServer?.stop();
});

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-e2e-'));
});

/** 每个用例结束都要把守护停掉，避免残留进程占端口。 */
async function withDaemon(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } finally {
    await runCli(['daemon', 'stop']);
  }
}

describe('coagent daemon 生命周期', () => {
  it('start 拉起守护进程并落 daemon.json（pid / port 可读）', async () => {
    await withDaemon(async () => {
      const started = await runCli(['daemon', 'start']);
      assert.equal(started.code, 0, `daemon start 失败：${started.stderr}`);

      const stateFile = path.join(dataRoot, 'daemon.json');
      assert.ok(fs.existsSync(stateFile), 'daemon.json 应已生成');
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(typeof state.pid, 'number');
      assert.ok(state.port > 0);

      // 守护进程真的在监听
      const health: any = await (await fetch(`http://127.0.0.1:${state.port}/api/health`)).json();
      assert.equal(health.status, 'ok');
      assert.equal(health.pid, state.pid);
    });
  });

  it('重复 start 幂等：不报错、不起第二个进程、pid 不变', async () => {
    await withDaemon(async () => {
      await runCli(['daemon', 'start']);
      const stateFile = path.join(dataRoot, 'daemon.json');
      const first = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

      const second = await runCli(['daemon', 'start']);
      assert.equal(second.code, 0);
      assert.match(second.stdout + second.stderr, /已在运行|已经在运行/);

      const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(after.pid, first.pid, '幂等 start 不应替换已有守护进程');
    });
  });

  it('daemon status 在运行时报运行中，停机后报未运行且退出码不同', async () => {
    await withDaemon(async () => {
      await runCli(['daemon', 'start']);
      const up = await runCli(['daemon', 'status']);
      assert.equal(up.code, 0);
      assert.match(up.stdout, /运行中/);

      await runCli(['daemon', 'stop']);
      const down = await runCli(['daemon', 'status']);
      assert.notEqual(down.code, 0, '守护未运行时 status 应以非零退出码表达');
      assert.match(down.stdout + down.stderr, /未运行|没有运行/);
    });
  });

  it('daemon stop 优雅停机，进程真的退出', async () => {
    await runCli(['daemon', 'start']);
    const state = JSON.parse(
      fs.readFileSync(path.join(dataRoot, 'daemon.json'), 'utf8'),
    );
    const stopped = await runCli(['daemon', 'stop']);
    assert.equal(stopped.code, 0);

    await new Promise((r) => setTimeout(r, 500));
    assert.throws(
      () => process.kill(state.pid, 0),
      '守护进程应已退出',
    );
  });

  it('daemon logs 输出守护进程日志', async () => {
    await withDaemon(async () => {
      await runCli(['daemon', 'start']);
      const logs = await runCli(['daemon', 'logs']);
      assert.equal(logs.code, 0);
      assert.ok(logs.stdout.length > 0, '应有日志内容');
      assert.match(logs.stdout, /守护进程|CoAgenthub/);
    });
  });

  it('daemon stop 在未运行时给出清晰提示而非堆栈', async () => {
    const res = await runCli(['daemon', 'stop']);
    assert.match(res.stdout + res.stderr, /未运行|没有运行/);
    assert.ok(!/at .*\.ts:\d+/.test(res.stderr), '不应打印堆栈');
  });
});

describe('coagent status', () => {
  it('守护运行时输出工作台摘要', async () => {
    await withDaemon(async () => {
      await runCli(['daemon', 'start']);
      const res = await runCli(['status']);
      assert.equal(res.code, 0);
      assert.match(res.stdout, /运行中/);
    });
  });

  it('守护未运行时报清晰前置错误，退出码 7，且不打堆栈', async () => {
    const res = await runCli(['status', '--no-daemon-start']);
    assert.equal(res.code, 7, '前置依赖未满足应为退出码 7');
    assert.match(res.stdout + res.stderr, /未运行|没有运行/);
    assert.ok(!/at .*\.ts:\d+/.test(res.stderr), '不应打印堆栈');
  });

  it('--json 输出机器可读结构，stdout 是纯 JSON', async () => {
    await withDaemon(async () => {
      await runCli(['daemon', 'start']);
      const res = await runCli(['status', '--json']);
      assert.equal(res.code, 0);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.daemon.status, 'running');
    });
  });
});

describe('事件持久性：守护进程重启后事件不丢（真相在 PG）', () => {
  it('重启守护进程后，之前经 REST 追加的事件仍可查', async () => {
    await withDaemon(async () => {
      await runCli(['daemon', 'start']);
      const stateFile = path.join(dataRoot, 'daemon.json');
      const before = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

      const posted: any = await (
        await daemonFetch(dataRoot, `http://127.0.0.1:${before.port}/api/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'agent.message',
            teamId: 'tem_core',
            taskId: 'tsk_042',
            payload: { text: '重启前写入' },
          }),
        })
      ).json();
      assert.match(posted.id, /^evt_/);

      await runCli(['daemon', 'stop']);
      await new Promise((r) => setTimeout(r, 500));
      const restarted = await runCli(['daemon', 'start']);
      assert.equal(restarted.code, 0, `重启失败：${restarted.stderr}`);

      const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.notEqual(after.pid, before.pid, '应是一个新进程');

      const body: any = await (
        await daemonFetch(dataRoot, `http://127.0.0.1:${after.port}/api/events?taskId=tsk_042`)
      ).json();
      assert.equal(body.events.length, 1, '重启后事件必须还在');
      assert.equal(body.events[0].id, posted.id);
      assert.deepEqual(body.events[0].payload, { text: '重启前写入' });
    });
  });
});

describe('CLI 基本纪律', () => {
  it('--help 列出 daemon 与 status 命令', async () => {
    const res = await runCli(['--help']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /daemon/);
    assert.match(res.stdout, /status/);
  });

  it('未知命令退出码 2（用法错误）', async () => {
    const res = await runCli(['definitely-not-a-command']);
    assert.equal(res.code, 2);
  });

  it('--version 输出版本号', async () => {
    const res = await runCli(['--version']);
    assert.equal(res.code, 0);
    assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
  });
});
