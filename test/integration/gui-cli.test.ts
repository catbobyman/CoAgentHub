import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePgServer, type FakePgServer } from '../helpers/pg-server.js';
import { cliEnv } from '../helpers/cli-env.js';
import { removeTempDir } from '../helpers/tmpdir.js';

/**
 * `coagent gui`（16 号票）：人打开 GUI 的唯一正门。
 *
 * 链路全真：真 CLI 进程、真守护进程、真 REST、真 ticket 核销。唯一不做的是
 * 拉起真浏览器（--no-open）——"默认会弹浏览器"这一步归 Playwright 冒烟与
 * 手工实测记录，测试机上弹窗口是伤害而不是覆盖。
 *
 * 它守的产品面：命令存在、参数解析对、打印的 URL 真的能一次性换出会话 cookie、
 * cookie 真的打得通 API。这些在内核层各有测试，但"CLI 拼出来的 URL 就是内核
 * 认的那一条"只有这里能证明。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

let pgServer: FakePgServer;
let dataRoot: string;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: ROOT,
        timeout: 120_000,
        windowsHide: true,
        encoding: 'utf8' as const,
        maxBuffer: 16 * 1024 * 1024,
        env: cliEnv({ dataRoot, pgUrl: pgServer.url }),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException).code === 'number'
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
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-gui-cli-'));
});

after(async () => {
  await runCli(['daemon', 'stop']);
  await pgServer?.stop();
  removeTempDir(dataRoot);
});

describe('coagent gui', () => {
  it('--no-open --json：给出一次性入口 URL，且它真的能换出会话 cookie 打通 API', async () => {
    const result = await runCli(['gui', '--no-open', '--json']);
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as {
      url: string;
      // 字段名是 openAttempted 不是 opened：spawn 异步，CLI 只担保"尝试过拉起"
      openAttempted: boolean;
      expiresAt: string;
    };
    assert.equal(payload.openAttempted, false);
    assert.match(payload.url, /^http:\/\/127\.0\.0\.1:\d+\/auth\?ticket=[0-9a-f]{64}$/);

    // URL 是真的：核销 → Set-Cookie → cookie 打得通 API（浏览器此后干的事）
    const redeemed = await fetch(payload.url, { redirect: 'manual' });
    assert.equal(redeemed.status, 302, await redeemed.text());
    const cookie = redeemed.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie !== undefined, '必须发会话 cookie');
    const baseUrl = new URL(payload.url).origin;
    const viaCookie = await fetch(`${baseUrl}/api/tasks`, { headers: { cookie } });
    assert.equal(viaCookie.status, 200);

    // 一次性：同一条 URL 第二次核销必须失败
    assert.equal((await fetch(payload.url, { redirect: 'manual' })).status, 401);
  });

  it('人类可读输出：印 URL 并说清它是一次性、短时效的', async () => {
    const result = await runCli(['gui', '--no-open']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /http:\/\/127\.0\.0\.1:\d+\/auth\?ticket=/);
    assert.match(result.stdout, /一次性|两分钟/);
  });
});
