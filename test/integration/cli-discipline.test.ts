import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../helpers/pg-server.js';
import { cliEnv } from '../helpers/cli-env.js';

/**
 * SPEC §13 的脚本协议纪律：stdout 只出结果/结构化数据，stderr 出进度/警告；
 * 成功、未找到、冲突、用法错误、超时有稳定退出码。
 *
 * 后续 19 号票要把命令面铺满，这些性质是那批命令的公共契约，先在这里钉住。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

let pgServer: FakePgServer;
let dataRoot: string;

function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 90_000,
        windowsHide: true,
        encoding: 'utf8',
        env: cliEnv({ dataRoot, pgUrl: pgServer.url, extraEnv }),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as unknown as { code: unknown }).code === 'number'
            ? (error as unknown as { code: number }).code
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
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-cli-'));
});

describe('CLI 脚本协议纪律 (SPEC §13)', () => {
  /**
   * 回归：未知命令曾直接 process.stderr.write + 设退出码，绕过了 output.ts，
   * 于是 --json 下 stdout 是空的，`coagent --json 拼错的命令 | jq` 直接崩。
   */
  it('未知命令在 --json 下也给结构化错误信封', async () => {
    const res = await runCli(['definitely-not-a-command', '--json']);
    assert.equal(res.code, 2, '用法错误应为退出码 2');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.error.code, 'invalid_request');
    assert.match(parsed.error.message, /未知命令/);
  });

  it('未知命令在人类模式下把错误写到 stderr，stdout 保持干净', async () => {
    const res = await runCli(['definitely-not-a-command']);
    assert.equal(res.code, 2);
    assert.equal(res.stdout.trim(), '', 'stdout 只出结果，错误不该混进去');
    assert.match(res.stderr, /未知命令/);
  });

  it('--json 时 stdout 是纯 JSON，进度信息不污染它', async () => {
    try {
      const res = await runCli(['status', '--json']);
      assert.equal(res.code, 0);
      assert.doesNotThrow(() => JSON.parse(res.stdout), 'stdout 必须可被 JSON.parse');
    } finally {
      await runCli(['daemon', 'stop']);
    }
  });

  it('--jsonl works before or after a nested command and prints one compact result line', async () => {
    for (const args of [
      ['--jsonl', 'daemon', 'stop'],
      ['daemon', 'stop', '--jsonl'],
      ['--quiet', 'daemon', 'stop', '--jsonl'],
    ]) {
      const res = await runCli(args);
      assert.equal(res.code, 0, `${args.join(' ')} failed: ${res.stderr}`);
      const lines = res.stdout.trimEnd().split('\n');
      assert.equal(lines.length, 1, 'a finite result must be exactly one JSONL record');
      assert.doesNotThrow(() => JSON.parse(lines[0]!));
      assert.equal(lines[0], JSON.stringify(JSON.parse(lines[0]!)), 'JSONL must be compact');
      assert.equal(res.stderr, '', '--jsonl must suppress non-essential progress');
    }
  });

  it('--jsonl reports command errors as one compact JSON record', async () => {
    const res = await runCli(['definitely-not-a-command', '--jsonl']);
    assert.equal(res.code, 2);
    assert.equal(res.stderr, '');
    const lines = res.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!);
    assert.equal(parsed.error.code, 'invalid_request');
    assert.equal(lines[0], JSON.stringify(parsed), 'JSONL errors must be compact');
  });

  it('--jsonl reports argument parser errors as one compact JSON record', async () => {
    const res = await runCli(['agent', 'show', '--jsonl']);
    assert.equal(res.code, 2);
    assert.equal(res.stderr, '');
    const lines = res.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!);
    assert.equal(parsed.error.code, 'invalid_request');
    assert.match(parsed.error.message, /argument|required/i);
    assert.equal(lines[0], JSON.stringify(parsed));
  });

  it('--json/--jsonl conflict wins over a later missing-argument parser error', async () => {
    const res = await runCli(['--json', '--jsonl', 'agent', 'show']);
    assert.equal(res.code, 2);
    assert.equal(res.stderr, '');

    const lines = res.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 1, 'the conflicting machine formats share one compact error record');
    const parsed = JSON.parse(lines[0]!);
    assert.equal(parsed.error.code, 'invalid_request');
    assert.match(parsed.error.message, /--json.*--jsonl|--jsonl.*--json/);
    assert.doesNotMatch(parsed.error.message, /argument|required/i);
    assert.equal(lines[0], JSON.stringify(parsed));
  });

  it('--json and --jsonl are mutually exclusive in every option position', async () => {
    for (const args of [
      ['--json', '--jsonl', 'daemon', 'stop'],
      ['daemon', 'stop', '--json', '--jsonl'],
      ['--json', 'daemon', 'stop', '--jsonl'],
      ['--jsonl', 'daemon', 'stop', '--json'],
    ]) {
      const res = await runCli(args);
      assert.equal(res.code, 2, `${args.join(' ')} must be a usage error`);
      assert.equal(res.stderr, '');
      const lines = res.stdout.trimEnd().split('\n');
      assert.equal(lines.length, 1, 'the conflict must be valid as either JSON or JSONL');
      const parsed = JSON.parse(lines[0]!);
      assert.equal(parsed.error.code, 'invalid_request');
      assert.match(parsed.error.message, /--json.*--jsonl|--jsonl.*--json/);
      assert.equal(lines[0], JSON.stringify(parsed));
    }
  });

  it('machine-output pre-scan stops at -- so option-shaped operands stay ordinary data', async () => {
    const res = await runCli([
      '--no-daemon-start',
      'say',
      '--',
      '--json',
      '--jsonl',
    ]);

    assert.equal(res.code, 7);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /守护进程/);
    assert.doesNotMatch(res.stderr, /--json.*--jsonl|--jsonl.*--json/);
  });

  it('protocol option scope scan also stops at -- so a message is never reinterpreted as a flag', async () => {
    const res = await runCli([
      '--no-daemon-start',
      'say',
      'agent:literal-target',
      '--',
      '--yes',
    ]);

    assert.equal(res.code, 7, 'the literal message should reach the normal daemon precondition');
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /守护进程/);
    assert.doesNotMatch(res.stderr, /不支持选项 --yes/);
  });

  /**
   * 端口冲突是最可能的非 Docker 首次启动故障（默认端口固定 7317，也可能有人并发
   * start）。它曾一路冒泡成 internal，用户只看到"内核内部错误，详情见守护进程日志"。
   */
  it('端口被占用时报清晰的中文错误并给出可改端口的去处', async () => {
    // 先占住一个端口，再逼内核去监听它
    const blocker = await new Promise<{ port: number; close: () => void }>((resolve) => {
      const server = net.createServer();
      server.listen(0, '127.0.0.1', () => {
        resolve({
          port: (server.address() as net.AddressInfo).port,
          close: () => server.close(),
        });
      });
    });

    try {
      const res = await runCli(['daemon', 'start'], { COAGENTHUB_PORT: String(blocker.port) });
      assert.notEqual(res.code, 0, '端口被占用时不该报成功');
      assert.match(res.stderr, /端口/, '要点明是端口问题');
      assert.match(res.stderr, new RegExp(String(blocker.port)), '要说出是哪个端口');
      assert.ok(
        !res.stderr.includes('内核内部错误'),
        `不该降级成笼统的内部错误。实得：\n${res.stderr}`,
      );
      assert.match(res.stderr, /COAGENTHUB_PORT|config\.json/, '要告诉用户去哪里改端口');
    } finally {
      blocker.close();
      await runCli(['daemon', 'stop']);
    }
  });
});
