import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveDataPaths, type DataPaths } from '../../src/shared/paths.js';
import {
  ensureKernelToken,
  generateKernelToken,
  hardenToOwnerOnly,
  looksLikeKernelToken,
  parseIcaclsPrincipals,
  readKernelTokenOrNull,
  readKernelTokenOrThrow,
} from '../../src/shared/kernel-token.js';
import { CoagentError } from '../../src/shared/errors.js';
import { removeTempDir } from '../helpers/tmpdir.js';

/**
 * 内核本地凭据的生成、幂等、轮换与**权限收敛的真实结果**（23 号票）。
 *
 * 最要紧的一组断言是权限那几条：Windows 上 `fs.chmod` 会成功返回却只映射到只读
 * 属性、ACL 一动不动——"设了没生效且不报错"。所以 hardenToOwnerOnly 的契约是
 * "回读验证后的结论"，这里就照着这个契约验：收住了要能核实，收不住必须自承。
 */

let root: string;
let paths: DataPaths;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-token-'));
  paths = resolveDataPaths({ env: { COAGENTHUB_HOME: root } });
});

afterEach(() => {
  removeTempDir(root);
});

describe('令牌的形态', () => {
  it('是 43 字符的 base64url（32 字节随机），每次都不同', () => {
    const a = generateKernelToken();
    const b = generateKernelToken();
    assert.equal(a.length, 43);
    assert.match(a, /^[A-Za-z0-9_-]+$/);
    assert.notEqual(a, b);
  });

  it('认不出的内容一律不当令牌：空、空白、含空格、太短', () => {
    assert.ok(looksLikeKernelToken(generateKernelToken()));
    for (const bad of ['', '   ', 'abc', 'has space in it aaaaaaaaaaaaaaaaaaaaaaaa', 'a'.repeat(31)]) {
      assert.equal(looksLikeKernelToken(bad), false, `不该认这个：${JSON.stringify(bad)}`);
    }
    assert.ok(looksLikeKernelToken('a'.repeat(32)));
  });
});

describe('ensureKernelToken：幂等与自愈', () => {
  it('首次生成并落在数据根下的 kernel-token 文件里', () => {
    const first = ensureKernelToken(paths);
    assert.equal(first.created, true);
    assert.equal(first.file, path.join(root, 'kernel-token'));
    assert.ok(fs.existsSync(first.file));
    assert.equal(fs.readFileSync(first.file, 'utf8').trim(), first.token);
    assert.ok(looksLikeKernelToken(first.token));
  });

  it('再次调用原样沿用同一个令牌（不轮换）', () => {
    const first = ensureKernelToken(paths);
    const second = ensureKernelToken(paths);
    assert.equal(second.created, false);
    assert.equal(
      second.token,
      first.token,
      '每次启动都换令牌会把用户开着的 `coagent watch` 当场打掉，而换它并无收益',
    );
  });

  it('文件丢失后重新生成（内核重装 / 用户手动删）', () => {
    const first = ensureKernelToken(paths);
    fs.unlinkSync(first.file);
    const regenerated = ensureKernelToken(paths);
    assert.equal(regenerated.created, true);
    assert.notEqual(regenerated.token, first.token);
  });

  it('文件被写坏（半截 / 空 / 带垃圾）时重新生成，而不是拿半截令牌上线', () => {
    for (const broken of ['', '\n', '   \n', 'not a token']) {
      fs.writeFileSync(paths.kernelTokenFile, broken);
      const ensured = ensureKernelToken(paths);
      assert.equal(ensured.created, true, `写坏成 ${JSON.stringify(broken)} 时应重建`);
      assert.ok(looksLikeKernelToken(ensured.token));
    }
  });

  it('容忍尾随空白与换行（用户拿编辑器打开过）', () => {
    const token = generateKernelToken();
    fs.writeFileSync(paths.kernelTokenFile, `${token}\r\n\n`);
    const ensured = ensureKernelToken(paths);
    assert.equal(ensured.created, false);
    assert.equal(ensured.token, token);
  });

  it('数据根还不存在时会自己建出来（首启顺序不依赖别处先跑）', () => {
    const fresh = resolveDataPaths({ env: { COAGENTHUB_HOME: path.join(root, 'nested', 'deeper') } });
    const ensured = ensureKernelToken(fresh);
    assert.ok(fs.existsSync(ensured.file));
  });

  it('令牌**没有**环境变量载体：设了同名变量也不影响文件里那一份', () => {
    // 这条不是洁癖：Agent 子进程继承守护进程的 process.env（见 adapters/spawn.ts），
    // 任何走环境变量的凭据都会被原封不动地发给每一个 Agent——正是本票要防的事。
    const ensured = ensureKernelToken(paths);
    const before = process.env.COAGENTHUB_TOKEN;
    const beforeKernel = process.env.COAGENTHUB_KERNEL_TOKEN;
    process.env.COAGENTHUB_TOKEN = 'env-supplied-token-should-be-ignored-xxxx';
    process.env.COAGENTHUB_KERNEL_TOKEN = 'env-supplied-token-should-be-ignored-yyy';
    try {
      assert.equal(ensureKernelToken(paths).token, ensured.token);
      assert.equal(readKernelTokenOrThrow(paths), ensured.token);
    } finally {
      if (before === undefined) delete process.env.COAGENTHUB_TOKEN;
      else process.env.COAGENTHUB_TOKEN = before;
      if (beforeKernel === undefined) delete process.env.COAGENTHUB_KERNEL_TOKEN;
      else process.env.COAGENTHUB_KERNEL_TOKEN = beforeKernel;
    }
  });
});

describe('客户端读取：读不到时的错误要能自诊断', () => {
  it('readKernelTokenOrNull 读不到给 null（停机兜底路径靠它）', () => {
    assert.equal(readKernelTokenOrNull(paths), null);
    const ensured = ensureKernelToken(paths);
    assert.equal(readKernelTokenOrNull(paths), ensured.token);
  });

  it('readKernelTokenOrThrow 指出真实路径与真实数据根，且不写死 ~/.coagenthub', () => {
    let error: unknown;
    try {
      readKernelTokenOrThrow(paths);
    } catch (e) {
      error = e;
    }
    assert.ok(error instanceof CoagentError);
    // precondition_failed 而不是 unauthorized：文件不在是**要人去环境里动手**的那一档
    // （shared/errors.ts 里 22 号票定的分界），退出码 7 才能让脚本分清
    // "环境没就绪"与"命令写错了"
    assert.equal(error.code, 'precondition_failed');
    assert.equal(error.exitCode, 7);
    assert.ok(
      error.message.includes(paths.kernelTokenFile),
      `文案必须给出真实路径，实得：${error.message}`,
    );
    assert.ok(error.message.includes(root), '要给出本次用的数据根，便于比对 COAGENTHUB_HOME');
    assert.ok(
      !error.message.includes('~/.coagenthub'),
      '写死 ~/.coagenthub 在 COAGENTHUB_HOME 被改过之后就是假话（25 号票记过这个毛病）',
    );
    assert.equal((error.details as any)?.tokenFile, paths.kernelTokenFile);
  });
});

describe('文件权限收敛：结论必须是验证过的，不是尝试过的', () => {
  it('新生成的令牌文件收敛成功，且理由说得出手段', () => {
    const ensured = ensureKernelToken(paths);
    assert.equal(
      ensured.permission.hardened,
      true,
      `本机应能收敛权限，实得：${ensured.permission.detail}`,
    );
    assert.equal(
      ensured.permission.mechanism,
      process.platform === 'win32' ? 'windows-acl' : 'posix-mode',
    );
    assert.ok(ensured.permission.detail.length > 0);
  });

  it('每次启动都重收一遍（文件可能是从备份里恢复的，带着源位置的权限）', () => {
    const first = ensureKernelToken(paths);
    if (process.platform === 'win32') {
      // 把 ACL 打回"继承父目录"，模拟从别处拷进来的文件
      spawnSync('icacls', [first.file, '/reset'], { windowsHide: true });
    } else {
      fs.chmodSync(first.file, 0o644);
    }
    const second = ensureKernelToken(paths);
    assert.equal(second.created, false);
    assert.equal(second.permission.hardened, true, second.permission.detail);
  });

  it('收敛不成时如实回报，不抛错也不假装成功', () => {
    // 用一个不存在的文件制造失败：两个平台的收敛动作都会在这上面失败
    const missing = path.join(root, 'no-such-file');
    const report = hardenToOwnerOnly(missing);
    assert.equal(report.hardened, false);
    assert.equal(report.mechanism, 'none');
    assert.ok(report.detail.length > 0, '失败必须带上可读的原因');
  });

  it('实测收敛结果：只有当前用户能访问', () => {
    const ensured = ensureKernelToken(paths);
    if (process.platform === 'win32') {
      const shown = spawnSync('icacls', [ensured.file], { windowsHide: true, encoding: 'latin1' });
      const principals = parseIcaclsPrincipals(String(shown.stdout ?? ''), ensured.file);
      assert.equal(
        principals.length,
        1,
        `ACL 上应只剩当前用户一条，实得：${principals.join('、')}`,
      );
      assert.ok(
        principals[0]!.toLowerCase().endsWith(os.userInfo().username.toLowerCase()),
        `实得主体 ${principals[0]}`,
      );
    } else {
      assert.equal(fs.statSync(ensured.file).mode & 0o777, 0o600);
    }
  });
});

describe('icacls 输出解析（纯函数，不依赖平台）', () => {
  const file = 'D:\\tmp\\coagenthub\\kernel-token';

  it('取出全部 ACE 主体，含带空格的与首行那一条', () => {
    const output = [
      `${file} NT AUTHORITY\\SYSTEM:(I)(F)`,
      '                                BUILTIN\\Administrators:(I)(F)',
      '                                HOST-PC\\someone:(I)(M,DC)',
      '                                S-1-5-21-1-2-3-4:(I)(M)',
      '',
      '已成功处理 1 个文件; 处理 0 个文件时失败',
      '',
    ].join('\r\n');
    assert.deepEqual(parseIcaclsPrincipals(output, file), [
      'NT AUTHORITY\\SYSTEM',
      'BUILTIN\\Administrators',
      'HOST-PC\\someone',
      'S-1-5-21-1-2-3-4',
    ]);
  });

  it('收敛后只剩一条', () => {
    const output = `${file} HOST-PC\\me:(F)\r\n\r\n已成功处理 1 个文件; 处理 0 个文件时失败\r\n`;
    assert.deepEqual(parseIcaclsPrincipals(output, file), ['HOST-PC\\me']);
  });

  it('不依赖 icacls 的语言：英文汇总行同样被滤掉', () => {
    const output = `${file} HOST-PC\\me:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;
    assert.deepEqual(parseIcaclsPrincipals(output, file), ['HOST-PC\\me']);
  });

  it('大小写不同的路径回显也认（icacls 原样回显传入的写法）', () => {
    const output = `${file.toUpperCase()} HOST-PC\\me:(F)\r\n`;
    assert.deepEqual(parseIcaclsPrincipals(output, file), ['HOST-PC\\me']);
  });
});
