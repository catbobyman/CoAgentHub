import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLineSplitter } from '../../src/kernel/adapters/jsonl.js';
import {
  buildCmdShellInvocation,
  forceKillProcessTree,
  needsCmdShell,
  posixProcessGroupTarget,
  resolveExecutable,
  spawnCli,
} from '../../src/kernel/adapters/spawn.js';

describe('POSIX 进程树边界', () => {
  it('急停向独立进程组发信号，而不是只杀直接子进程', () => {
    assert.equal(posixProcessGroupTarget(4321), -4321);
  });

  it('真实急停会连同 CLI 派生的孙进程一起终止', { skip: process.platform === 'win32' }, async () => {
    const child = spawnCli({
      command: process.execPath,
      args: [
        '-e',
        "const {spawn}=require('node:child_process');" +
          "const tool=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});" +
          "process.stdout.write(String(tool.pid)+'\\n');setInterval(()=>{},1000);",
      ],
      cwd: process.cwd(),
      env: process.env,
      installHint: '测试 Node 进程',
    });
    let output = '';
    const grandchildPid = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        output += chunk;
        const line = output.split('\n')[0];
        if (line !== undefined && /^\d+$/.test(line)) resolve(Number(line));
      });
    });

    try {
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      await forceKillProcessTree(child);
      await closed;
      let alive = true;
      for (let attempt = 0; attempt < 40 && alive; attempt += 1) {
        try {
          process.kill(grandchildPid, 0);
          await new Promise((resolve) => setTimeout(resolve, 25));
        } catch (error) {
          alive = (error as NodeJS.ErrnoException).code !== 'ESRCH';
        }
      }
      assert.equal(alive, false, `孙进程 ${grandchildPid} 不应在急停后存活`);
    } finally {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // 已随进程组退出。
      }
      if (child.exitCode === null && child.signalCode === null) {
        await forceKillProcessTree(child).catch(() => undefined);
      }
    }
  });
});

/**
 * 子进程外壳的两块通用逻辑（三家适配器共用，12/14 号票直接复用）。
 *
 * 1. NDJSON 行拆分：stdout 的分块边界与行边界毫无关系，一条 JSON 可能被劈成三块，
 *    也可能三条挤在一块里。拆错的后果是 JSON.parse 失败 → 事件被当作"未识别"丢掉。
 * 2. Windows 上 `.cmd` 垫片的调起：npm 全局安装的 CLI（Codex、Kimi 大概率如此）
 *    在 Windows 上是 `xxx.cmd`，Node 不能直接 spawn，必须经 cmd.exe，而 cmd.exe
 *    有自己的一层解析——带空格的提示词参数在这里最容易被劈开。
 */

describe('NDJSON 行拆分', () => {
  it('分块边界与行边界无关时仍能还原出完整的行', () => {
    const split = createLineSplitter();
    assert.deepEqual(split('{"a":1}\n{"b":'), ['{"a":1}']);
    assert.deepEqual(split('2}\n'), ['{"b":2}']);
  });

  it('一块里挤多行时全部拆出', () => {
    const split = createLineSplitter();
    assert.deepEqual(split('a\nb\nc\n'), ['a', 'b', 'c']);
  });

  it('CRLF 行尾（Windows 管道）被正确剥掉', () => {
    const split = createLineSplitter();
    assert.deepEqual(split('{"a":1}\r\n'), ['{"a":1}']);
  });

  it('flush 交出末尾没有换行的残行', () => {
    const split = createLineSplitter();
    assert.deepEqual(split('尾巴没换行'), []);
    assert.deepEqual(split.flush(), ['尾巴没换行']);
    assert.deepEqual(split.flush(), [], 'flush 后缓冲区应清空');
  });

  it('超长残行被强制切断，不会把内存吃光', () => {
    const split = createLineSplitter({ maxLineLength: 32 });
    const out = split('x'.repeat(100));
    assert.ok(out.length > 0, '超过上限应立刻吐出来而不是无限攒着');
    assert.ok(
      out.every((line) => line.length <= 32),
      '吐出来的每段都不该超过上限',
    );
    // 缓冲区里剩下的也必须已经收在上限内
    assert.ok(split.flush().every((line) => line.length <= 32));
  });
});

/**
 * npm 全局安装在同一个目录里放**两个**同名文件：给 POSIX shell 用的无扩展名 sh 脚本
 * （`codex`）和给 Windows 用的批处理垫片（`codex.cmd`）。12 号票在真机上踩到：
 * 先试无扩展名会命中那个 sh 脚本，Node 直接 spawn 它必然失败，症状是
 * "CLI 明明装了却起不来"，而 probe 那一关还是过的（execFile 走的是同一条错路）。
 */
describe('PATH 解析：Windows 上 PATHEXT 必须先于无扩展名', () => {
  it('同目录下同时有 codex 与 codex.cmd 时，Windows 上选 .cmd', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-pathext-'));
    try {
      fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\nexec node x\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'codex.cmd'), '@echo off\r\n', 'utf8');
      const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };

      // 扩展名的大小写照抄 PATHEXT（Windows 文件系统不区分大小写，不影响调起）
      assert.equal(
        resolveExecutable('codex', env, 'win32')?.toLowerCase(),
        path.join(dir, 'codex.cmd').toLowerCase(),
      );
      // POSIX 上恰恰相反：那里只有无扩展名的那个是可执行文件
      assert.equal(resolveExecutable('codex', env, 'linux'), path.join(dir, 'codex'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('命令本身已带扩展名时照样找得到（无扩展名兜底那一档）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-pathext2-'));
    try {
      fs.writeFileSync(path.join(dir, 'foo.cmd'), '@echo off\r\n', 'utf8');
      const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      assert.equal(resolveExecutable('foo.cmd', env, 'win32'), path.join(dir, 'foo.cmd'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('找不到就返回 null，由调用方翻译成"CLI 没装"', () => {
    assert.equal(resolveExecutable('绝不会存在的命令-xyz', { PATH: '' }, 'linux'), null);
  });
});

describe('Windows .cmd 垫片调起', () => {
  it('.exe 与无扩展名的可执行文件不需要 cmd 外壳', () => {
    assert.equal(needsCmdShell('C:\\bin\\claude.exe'), false);
    assert.equal(needsCmdShell('/usr/local/bin/claude'), false);
  });

  it('.cmd / .bat 需要 cmd 外壳（大小写不敏感）', () => {
    assert.equal(needsCmdShell('C:\\npm\\codex.cmd'), true);
    assert.equal(needsCmdShell('C:\\npm\\codex.BAT'), true);
  });

  it('调起的是 cmd.exe，并用 /d /s /c 三件套（与 Node shell:true 同款但参数不被拼坏）', () => {
    const { command, args, windowsVerbatimArguments } = buildCmdShellInvocation('a.cmd', ['x']);
    assert.match(command.toLowerCase(), /cmd(\.exe)?$/);
    assert.deepEqual(args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(windowsVerbatimArguments, true);
  });

  /**
   * 真跑一遍 cmd 垫片，验参数原样送达。
   *
   * 断言字符串长什么样是没意义的——真正要的性质是"我给的参数数组，被调起方
   * 一字不差地收到"。所以这里造一个真的 .cmd，让它把每个参数打一行回来。
   * 只在 Windows 跑（首要目标平台），其他平台跳过。
   */
  it('含 cmd 元字符的参数被当场拒绝（而不是拼出一条别的命令）', () => {
    assert.throws(
      () => buildCmdShellInvocation('a.cmd', ['--prompt', 'a&whoami']),
      /元字符/,
      '带 & 的参数必须报错',
    );
    assert.throws(() => buildCmdShellInvocation('a.cmd', ['%PATH%']), /元字符/);
    assert.throws(() => buildCmdShellInvocation('a.cmd', ['多\n行']), /元字符/);
  });

  /**
   * 真跑一遍 npm 形状的 .cmd 垫片，验参数原样送达。
   *
   * 断言拼出来的字符串长什么样是没意义的——真正要的性质是"我给的参数数组，
   * 被最终那个程序一字不差地收到"。所以这里造的垫片就是 npm 全局安装的形状
   * （`xxx.cmd` 里转手调 node），并让它把 argv 打成 JSON——绕开 batch `echo`
   * 走控制台 OEM 代码页的坑（那是 echo 的问题，不是参数传递的问题）。
   *
   * 垫片自己的路径也带空格（`C:\Program Files\…` 就是这个形状）。
   */
  it('真 npm 形状 .cmd 垫片：带空格与中文的参数原样送达最终程序', { skip: process.platform !== 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-cmd shim-'));
    const printer = path.join(dir, 'print-argv.mjs');
    const shim = path.join(dir, 'fake cli.cmd');
    fs.writeFileSync(printer, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${printer}" %*\r\n`, 'utf8');

    const tricky = [
      '--append-system-prompt-file',
      path.join(dir, '提示 词.txt'),
      'plain',
      '--session-id',
      'abc-123',
    ];
    try {
      const child = spawnCli({
        command: shim,
        args: tricky,
        cwd: dir,
        env: process.env,
        installHint: '（测试垫片）',
      });
      let stdout = '';
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stdin!.end();
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      assert.equal(code, 0, `垫片应正常退出，实得 ${code}`);
      assert.deepEqual(JSON.parse(stdout.trim()), tricky, '参数必须一字不差地穿过 cmd.exe 抵达最终程序');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
