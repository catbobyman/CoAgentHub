import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { parseOrThrow, createProjectSchema, createAgentSchema } from '../../src/kernel/api/schemas.js';
import { zhErrorMap } from '../../src/shared/zod-i18n.js';
import type { CoagentError } from '../../src/shared/errors.js';

/**
 * 22 号票顺带项：`coagent project create ""` 报的是
 * `建项目参数不合法 —— name: String must contain at least 1 character(s)`。
 * 一句英文夹在中文错误里，而且它说的是数据结构，不是用户做错了什么。
 */

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as CoagentError).message;
  }
  throw new Error('本该报错却通过了');
};

const hasEnglishSentence = (text: string): boolean =>
  /[A-Za-z]{3,}\s+[A-Za-z]{3,}\s+[A-Za-z]{3,}/.test(text);

describe('zod 报错中文化（22 号票顺带项）', () => {
  it('空项目名报中文，不再直出 String must contain at least 1 character(s)', () => {
    const message = messageOf(() => parseOrThrow(createProjectSchema, { name: '' }, '建项目'));
    assert.match(message, /name/, '要指明是哪个字段');
    assert.match(message, /不能为空/);
    assert.ok(!/String must contain/.test(message));
    assert.ok(!hasEnglishSentence(message), `文案里混进了整句英文：${message}`);
  });

  it('缺必填字段说"这是必填项"，而不是 Required', () => {
    const message = messageOf(() => parseOrThrow(createProjectSchema, {}, '建项目'));
    assert.match(message, /必填/);
    assert.ok(!hasEnglishSentence(message));
  });

  it('类型不对、超长、枚举取值不对都说中文', () => {
    assert.match(
      messageOf(() => parseOrThrow(createProjectSchema, { name: 123 }, '建项目')),
      /期望字符串，实得数字/,
    );
    assert.match(
      messageOf(() => parseOrThrow(createProjectSchema, { name: 'x'.repeat(201) }, '建项目')),
      /最多 200 个字符/,
    );
    assert.match(
      messageOf(() =>
        parseOrThrow(createAgentSchema, { name: 'w', vendor: '通义', cwd: 'C:\\x' }, '建 Agent'),
      ),
      /只能是/,
    );
  });

  it('schema 自己写的中文校验语不被覆盖（refine 的话最有用，别翻译掉）', () => {
    const message = messageOf(() =>
      parseOrThrow(
        createAgentSchema,
        { name: 'w', vendor: 'claude-code', cwd: '相对路径' },
        '建 Agent',
      ),
    );
    assert.match(message, /cwd 必须是绝对路径/);
  });

  it('未知字段的小驼峰提示仍然生效（那条路由自己写文案，不经 zod 默认值）', () => {
    const message = messageOf(() =>
      parseOrThrow(createProjectSchema, { name: 'p', leader_agent_id: 'x' }, '建项目'),
    );
    assert.match(message, /小驼峰/);
    assert.match(message, /leaderAgentId/);
  });

  it('翻译不到的 issue 回落 zod 原文，而不是抹成一句"参数不合法"', () => {
    // 交集类型冲突是我们没翻的一类；它极罕见，但"翻不了就丢信息"是更糟的选择
    const schema = z.intersection(z.object({ a: z.string() }), z.object({ a: z.number() }));
    const result = schema.safeParse({ a: 'x' }, { errorMap: zhErrorMap });
    assert.equal(result.success, false);
    if (!result.success) {
      assert.ok(result.error.issues[0]!.message.length > 0, '不能变成空串');
    }
  });
});
