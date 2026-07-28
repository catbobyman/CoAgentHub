import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractLogMessage,
  formatStartupProgress,
  latestLogMessage,
} from '../../src/cli/daemon-control.js';

/**
 * 01 票的真实体验问题：首次 `coagent daemon start` 要拉 PostgreSQL 镜像，
 * 在配了失效国内镜像加速器的机器上可能静默数分钟，与卡死无法区分。
 *
 * 对策是让 CLI 在等待期间持续转述守护进程日志里的当前步骤 + 已等待时长。
 * 这里锁住那套文案与提取逻辑。
 */

describe('守护进程启动等待期间的进度反馈', () => {
  it('从日志行里提取人类可读消息，丢掉时间戳与级别', () => {
    assert.equal(
      extractLogMessage('2026-07-28T10:00:00.000Z [info] 正在拉取镜像 postgres:17-alpine'),
      '正在拉取镜像 postgres:17-alpine',
    );
    assert.equal(
      extractLogMessage('2026-07-28T10:00:00.000Z [warn] 某个警告 {"a":1}'),
      '某个警告 {"a":1}',
    );
  });

  it('不认识的行返回 null，不把噪声当进度转述给用户', () => {
    assert.equal(extractLogMessage('at Object.<anonymous> (foo.ts:1:1)'), null);
    assert.equal(extractLogMessage(''), null);
  });

  it('进度文案带已等待时长与当前步骤，让用户能分辨慢与死', () => {
    const message = formatStartupProgress(15_000, '正在拉取镜像 postgres:17-alpine');
    assert.match(message, /15 秒/, '必须报已等待时长');
    assert.match(message, /正在拉取镜像 postgres:17-alpine/, '必须转述当前在做什么');
  });

  it('步骤文案自带省略号时不重复拼出「……」', () => {
    const message = formatStartupProgress(3_000, '正在拉取镜像 postgres:17-alpine…');
    assert.ok(!message.includes('……'), `实得：${message}`);
    assert.match(message, /正在拉取镜像 postgres:17-alpine…已等待 3 秒/);
  });

  it('拿不到当前步骤时仍给出有意义的等待提示', () => {
    const message = formatStartupProgress(8_000, null);
    assert.match(message, /8 秒/);
    assert.match(message, /启动中|等待/);
    assert.ok(!message.includes('null'));
  });

  it('等待较久时提示这是首次拉镜像的一次性成本，并给出可查的日志位置', () => {
    const message = formatStartupProgress(45_000, '正在拉取镜像 postgres:17-alpine');
    assert.match(message, /首次|镜像/, '超过一定时长要解释为什么这么久');
  });

  it('latestLogMessage 取日志里最后一条可读消息', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-log-'));
    const file = path.join(dir, 'daemon.log');
    fs.writeFileSync(
      file,
      [
        '2026-07-28T10:00:00.000Z [info] CoAgenthub 守护进程启动中',
        '2026-07-28T10:00:01.000Z [info] 本地没有镜像 postgres:17-alpine，正在拉取',
        '   at somewhere.ts:1:1',
        '',
      ].join('\n'),
    );

    assert.equal(
      latestLogMessage(file),
      '本地没有镜像 postgres:17-alpine，正在拉取',
      '应跳过非日志行，取最后一条真正的日志消息',
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('日志文件不存在时返回 null 而不是抛错', () => {
    assert.equal(latestLogMessage(path.join(os.tmpdir(), 'definitely-missing-coagent.log')), null);
  });

  /**
   * 回归：日志是追加写、从不轮转。不设字节下界的话，本次启动的第一次心跳会把
   * **上一次运行**的最后一行当成"当前步骤"转述出去——正好是心跳要消除的那种困惑。
   */
  it('只转述本次启动之后新增的日志，不会误报上一次运行的最后一步', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-log2-'));
    const file = path.join(dir, 'daemon.log');

    const previousRun = '2026-07-28T09:00:00.000Z [info] 上一次运行的最后一步\n';
    fs.writeFileSync(file, previousRun);
    const offset = fs.statSync(file).size;

    // 本次启动尚未写任何日志：没有"当前步骤"，而不是拿旧的顶上
    assert.equal(latestLogMessage(file, offset), null);

    fs.appendFileSync(file, '2026-07-28T10:00:00.000Z [info] 本次运行正在拉取镜像\n');
    assert.equal(latestLogMessage(file, offset), '本次运行正在拉取镜像');

    // 不给下界时仍是"整份日志的最后一条"，兼容 daemon logs 之类的用法
    assert.equal(latestLogMessage(file), '本次运行正在拉取镜像');

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
