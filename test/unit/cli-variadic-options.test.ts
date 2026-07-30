import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Command } from 'commander';
import { buildProgram } from '../../src/cli/index.js';

/**
 * 整棵命令树的一道闸门：**中文占位符 + `...` 会静默地不生效**。
 *
 * commander 判定"这个选项收多个值"用的是
 *
 * ```js
 * this.variadic = /\w\.\.\.[>\]]$/.test(flags);
 * ```
 *
 * 而 `\w` 只认 ASCII。本仓库的选项占位符**全是中文**（`<成员...>` / `<名称...>`），
 * 于是 `--member a --member b` 会安静地只留下 b：选项照样解析、照样有值、
 * 不报任何错——正是本项目明令禁止的"设了没生效且不报错"。
 *
 * 05 号票的 `team create --member` 就这么栽过一次：`workers.map is not a function`
 * 直到跑真 CLI 才炸出来，而全套单测与 API 测试都是绿的（它们不经 commander）。
 *
 * 所以这里不修个案，而是把规则钉在整棵树上：**凡是 flags 里写了 `...`，
 * commander 就必须真的把它当成变长选项**。做不到就换成显式收集器
 * （见 cli/team-commands.ts 的 `--member`）。
 */

/** 深度遍历命令树，收集 (命令路径, 选项) 二元组。 */
function walk(command: Command, path: string[] = []): Array<{ where: string; option: any }> {
  const here = [...path, command.name()];
  const own = (command.options ?? []).map((option: any) => ({
    where: here.join(' '),
    option,
  }));
  const children = (command.commands ?? []).flatMap((child: Command) => walk(child, here));
  return [...own, ...children];
}

describe('CLI 选项：中文占位符不许静默吃掉变长语义', () => {
  it('凡是 flags 里带 `...` 的选项，commander 都必须认成变长', () => {
    const offenders = walk(buildProgram())
      .filter((entry) => String(entry.option.flags).includes('...'))
      .filter((entry) => entry.option.variadic !== true)
      .map((entry) => `${entry.where} ${entry.option.flags}`);

    assert.deepEqual(
      offenders,
      [],
      '这些选项写了 `...` 但 commander 没当成变长（多半是占位符用了中文，' +
        'commander 的 /\\w\\.\\.\\.[>\\]]$/ 里 \\w 只认 ASCII）。' +
        '要么把占位符改成 ASCII 结尾，要么改用显式收集器：\n  ' +
        offenders.join('\n  '),
    );
  });

  it('反过来也要成立：真的收多个值的选项，要么变长、要么有收集器', () => {
    // 只查本票新增的 team 那一组：它的 --member 明确承诺"可重复给多个"
    const teamOptions = walk(buildProgram()).filter((entry) => entry.where.includes('team'));
    const member = teamOptions.find(
      (entry) => String(entry.option.flags).startsWith('--member'),
    );
    assert.ok(member !== undefined, 'team create 没有 --member 选项');
    assert.ok(
      member.option.variadic === true || typeof member.option.parseArg === 'function',
      '--member 承诺可重复给多个，但既不是变长也没有收集器——重复给会只留下最后一个',
    );
  });
});
