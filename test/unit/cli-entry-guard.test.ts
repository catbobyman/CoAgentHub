/**
 * CLI 入口守卫：**经符号链接路径调起时也必须真的执行**。
 *
 * 守的是 2026-08-03 实机验证撞出的缺陷。`src/cli/index.ts` 末尾用
 * `pathToFileURL(process.argv[1]).href === import.meta.url` 判断"是不是被当作入口跑"，
 * 而 Node 的 ESM 加载器默认解析符号链接：`import.meta.url` 恒为**真实路径**，
 * `process.argv[1]` 却是命令行给的**字面路径**。`npm link`（和 pnpm 的软链式安装）
 * 把 `node_modules/coagenthub` 做成指向源码目录的链接，两者于是不相等，守卫恒假，
 * **所有命令静默退出 0，连 `--help` 都不打印一个字**。
 *
 * README 的「从源码运行」教的正是 `npm link`，所以这条路径是用户的正门。
 * 而仓库里其余所有 CLI 测试都用真实路径调用，一条也复现不了它——
 * 这就是为什么这个测试必须单独存在，且必须真的造一条链接出来。
 *
 * 用 `--help`：它在 commander 层就返回，不碰守护进程、不碰 Docker、不写任何目录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function runNode(entry: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', entry, '--help'],
      { cwd: ROOT, timeout: 120_000, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: number }).code === 'number'
            ? ((error as unknown as { code: number }).code ?? 1)
            : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

test('CLI 经符号链接路径调起时照样执行（npm link 的正门不能静默失灵）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-entry-guard-'));
  const link = path.join(tmp, 'linked-root');
  try {
    // Windows 上目录用 junction：不需要管理员权限，且 npm link 自己用的也是这一类
    fs.symlinkSync(ROOT, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`本机建不出符号链接，跳过：${(error as Error).message}`);
    return;
  }

  try {
    const linkedEntry = path.join(link, 'src', 'cli', 'index.ts');
    // 前提自检：链接确实指向别处，否则这个测试什么也没验到
    assert.notEqual(
      fs.realpathSync(linkedEntry).toLowerCase(),
      linkedEntry.toLowerCase(),
      '链接路径与真实路径相同，本测试无法复现目标场景',
    );

    const viaLink = await runNode(linkedEntry);
    // 断言守的是行为不是文案：有输出、且是命令面而非空白
    assert.ok(
      viaLink.stdout.trim().length > 0,
      `经链接调起时 CLI 无任何输出（入口守卫失灵）。stderr=${viaLink.stderr}`,
    );
    assert.match(viaLink.stdout, /coagent/i, `经链接调起的输出不像命令面：${viaLink.stdout.slice(0, 300)}`);
  } finally {
    fs.rmSync(link, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
