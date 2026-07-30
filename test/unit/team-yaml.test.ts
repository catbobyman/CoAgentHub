import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CoagentError } from '../../src/shared/errors.js';
import { parseYaml, stringifyYaml } from '../../src/kernel/teams/yaml.js';

/**
 * team.yaml / repos.yaml 的 YAML 子集解析器（05 号票）。
 *
 * ## 为什么这些测试大半在验"报错"
 *
 * 团队是**文件资产**，人会亲手改这些文件（票上第 1 条：手改文件即生效）。
 * 于是"写错了要知道"就是这条链的另一半——一个静默吞掉的拼写错误，症状是
 * "我明明配了 codex，起来的还是 claude-code"，而这正是本项目明令禁止的
 * "设了没生效且不报错"。所以解析器对**子集之外的一切写法一律报错**，
 * 而不是尽力猜一个意思出来。
 *
 * 每条 assert.throws 都要带上行号：人要能直接跳到那一行去改。
 */

const parse = (text: string): unknown => parseYaml(text, { file: 'team.yaml' });

function expectFailure(text: string, ...patterns: RegExp[]): CoagentError {
  let caught: unknown;
  try {
    parseYaml(text, { file: 'team.yaml' });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CoagentError, `本该报错，实际解析成功：${text}`);
  const error = caught as CoagentError;
  assert.equal(error.code, 'invalid_request');
  for (const pattern of patterns) {
    assert.match(error.message, pattern);
  }
  return error;
}

describe('YAML 子集：能读的写法', () => {
  it('平铺映射，值按最小隐式类型收敛', () => {
    assert.deepEqual(
      parse(['name: coding', 'enabled: true', 'count: 3', 'note:', 'nil: null'].join('\n')),
      { name: 'coding', enabled: true, count: 3, note: null, nil: null },
    );
  });

  it('缩进嵌套映射', () => {
    assert.deepEqual(parse(['a:', '  b:', '    c: 1', '  d: 2', 'e: 3'].join('\n')), {
      a: { b: { c: 1 }, d: 2 },
      e: 3,
    });
  });

  it('块序列：标量项与映射项', () => {
    assert.deepEqual(
      parse(
        [
          'members:',
          '  - name: dev',
          '    vendor: codex',
          '  - name: review',
          '    vendor: claude-code',
          'tags:',
          '  - a',
          '  - b',
        ].join('\n'),
      ),
      {
        members: [
          { name: 'dev', vendor: 'codex' },
          { name: 'review', vendor: 'claude-code' },
        ],
        tags: ['a', 'b'],
      },
    );
  });

  it('序列项里可以再嵌一层映射与序列', () => {
    assert.deepEqual(
      parse(['- name: a', '  tools:', '    - read', '    - write', '- name: b'].join('\n')),
      [{ name: 'a', tools: ['read', 'write'] }, { name: 'b' }],
    );
  });

  it('行内序列（flow）只收单行标量列表', () => {
    assert.deepEqual(parse('tools: [read, write, "bash x"]'), {
      tools: ['read', 'write', 'bash x'],
    });
    assert.deepEqual(parse('tools: []'), { tools: [] });
  });

  it('引号包裹的标量原样保留，不做隐式类型收敛', () => {
    assert.deepEqual(parse(['a: "true"', "b: '3'", 'c: "带 # 号与 : 冒号"'].join('\n')), {
      a: 'true',
      b: '3',
      c: '带 # 号与 : 冒号',
    });
  });

  it('双引号支持常见转义，单引号只有 \'\' 一种', () => {
    assert.deepEqual(parse(['a: "第一行\\n第二行\\t制表"', "b: 'it''s'"].join('\n')), {
      a: '第一行\n第二行\t制表',
      b: "it's",
    });
  });

  it('注释与空行被忽略；行尾注释要前置空白才算注释', () => {
    assert.deepEqual(
      parse(['# 头部说明', '', 'a: 1   # 行尾说明', 'b: "x#y"', 'c: x#y'].join('\n')),
      { a: 1, b: 'x#y', c: 'x#y' },
    );
  });

  it('文档起始的 --- 可有可无', () => {
    assert.deepEqual(parse(['---', 'a: 1'].join('\n')), { a: 1 });
  });

  it('块标量 | 保留换行，|- 去掉末尾换行', () => {
    const parsed = parse(
      ['keep: |', '  第一行', '  第二行', 'strip: |-', '  只有这一行'].join('\n'),
    ) as Record<string, string>;
    assert.equal(parsed.keep, '第一行\n第二行\n');
    assert.equal(parsed.strip, '只有这一行');
  });

  it('空文件与只有注释的文件解析成空映射，而不是抛错', () => {
    assert.deepEqual(parse(''), {});
    assert.deepEqual(parse('# 什么都没写\n\n'), {});
  });

  it('CRLF 与 BOM 都能读——Windows 上记事本存出来就是这个样子', () => {
    assert.deepEqual(parse('\uFEFFa: 1\r\nb: 2\r\n'), { a: 1, b: 2 });
  });
});

describe('YAML 子集：必须报错的写法（"写错了要知道"）', () => {
  it('缩进用 Tab —— 报错并说清 YAML 不允许', () => {
    expectFailure('a:\n\tb: 1', /第 2 行/, /Tab/);
  });

  it('同一个映射里键重复 —— 不许静默取最后一个', () => {
    expectFailure('a: 1\na: 2', /第 2 行/, /重复/);
  });

  it('缩进对不齐 —— 报错而不是猜它想挂在哪一层', () => {
    expectFailure('a:\n  b: 1\n   c: 2', /第 3 行/, /缩进/);
  });

  it('多文档 —— 明确不支持', () => {
    expectFailure('a: 1\n---\nb: 2', /第 2 行/, /多文档|只支持一个文档/);
  });

  it('YAML 1.1 的 yes/no/on/off 布尔 —— 报错，只认小写 true / false', () => {
    for (const raw of ['yes', 'no', 'on', 'off', 'True', 'FALSE', 'Y', 'n']) {
      expectFailure(`enabled: ${raw}`, /true/, /false/);
    }
  });

  it('锚点、别名、标签、合并键 —— 子集之外，一律报错', () => {
    expectFailure('a: &anchor 1', /不支持/);
    expectFailure('a: *anchor', /不支持/);
    expectFailure('a: !!str 1', /不支持/);
    expectFailure('a: { b: 1 }', /不支持/);
  });

  it('折叠块标量 > —— 报错并指向 |', () => {
    expectFailure('a: >\n  x', /不支持/, /\|/);
  });

  it('冒号后没有空格 —— 报错，因为 a:b 在 YAML 里是一个标量而不是键值对', () => {
    expectFailure('members:\n  - name:dev', /冒号/);
  });

  it('裸标量里带 ": " —— 歧义，要求加引号', () => {
    expectFailure('a: x: y', /引号/);
  });

  it('同一层里映射与序列混着写 —— 报错', () => {
    expectFailure('a: 1\n- b', /第 2 行/);
  });

  it('flow 序列跨行或没闭合 —— 报错', () => {
    expectFailure('a: [1, 2', /闭合|\]/);
    expectFailure('a: [1, [2]]', /不支持|嵌套/);
  });

  /**
   * 收尾评审（标准轴）抓到的四条。前两条是**静默错值**——本文件存在的全部理由
   * 就是防这一类，所以它们各配一条锁。
   */
  it('引号没包住整个值 —— 报错，绝不读成一个悄悄变了形的字符串', () => {
    // 只看首尾引号的话，这行会被读成 `重要" 的说明 "补充`：接受了、值是错的、不报错
    const error = expectFailure('desc: "重要" 的说明 "补充"', /中间就闭合/, /整个包在引号里/);
    assert.match(error.message, /的说明/);
    expectFailure("desc: '半个", /没有闭合/);
    // 正常写法不受影响
    assert.deepEqual(parse('a: "x y"\nb: \'it\'\'s\''), { a: 'x y', b: "it's" });
  });

  it('行内序列里有杂散引号 —— 报错，不把逗号吞进字符串', () => {
    // `[a", b]` 里那个引号会把逗号吃掉，两项静默变成一项
    expectFailure('v: [a", b]', /没闭合的引号/, /吞掉/);
    assert.deepEqual(parse('v: [a, "b, c", d]'), { v: ['a', 'b, c', 'd'] });
  });

  it('序列与父键同缩进、后面还跟着兄弟键 —— 这是最常见的写法，必须读得进来', () => {
    assert.deepEqual(parse(['members:', '- a', '- b', 'name: x'].join('\n')), {
      members: ['a', 'b'],
      name: 'x',
    });
    // 映射项形态同样成立
    assert.deepEqual(
      parse(['members:', '- name: dev', '  role: worker', 'title: 队'].join('\n')),
      { members: [{ name: 'dev', role: 'worker' }], title: '队' },
    );
  });

  it('行号从 1 起算，且错误信息里带文件名', () => {
    const error = expectFailure('a: 1\nb: 2\n\ta: 3');
    assert.match(error.message, /team\.yaml/);
    assert.match(error.message, /第 3 行/);
  });
});

describe('序列化：写回的东西要能被自己读回来', () => {
  it('映射 / 序列 / 标量往返一致', () => {
    const value = {
      name: 'coding',
      title: '编码小队',
      members: [
        { name: 'dev', role: 'worker', vendor: 'claude-code', tools: ['read', 'write'] },
        { name: 'review', role: 'worker', vendor: 'codex', model: null },
      ],
      strict: true,
      count: 2,
    };
    const text = stringifyYaml(value);
    assert.deepEqual(parseYaml(text, { file: 'roundtrip.yaml' }), value);
  });

  it('会被误读成别的类型的字符串一律加引号', () => {
    const text = stringifyYaml({ a: 'true', b: '3', c: 'yes', d: 'x: y', e: '', f: '# 不是注释' });
    assert.deepEqual(parseYaml(text, { file: 'q.yaml' }), {
      a: 'true',
      b: '3',
      c: 'yes',
      d: 'x: y',
      e: '',
      f: '# 不是注释',
    });
  });

  it('多行字符串走块标量，读回来一模一样', () => {
    const value = { prompt: '第一行\n第二行\n' };
    assert.deepEqual(parseYaml(stringifyYaml(value), { file: 'q.yaml' }), value);
  });

  /**
   * 往返不变式的反例，收尾评审（标准轴）抓到的：
   * 带前导空格的多行字符串写成块标量之后，比第一行浅的行会掉出块外，
   * 于是**写出去的文件自己读不回来**——而症状是下一条命令才失败，离原因很远。
   */
  it('带前导空格的多行字符串照样往返一致（不许写出自己读不回的文件）', () => {
    for (const value of [
      { desc: '    第一行缩进了\n第二行没有\n' },
      { desc: '\t制表开头\n普通行' },
      { list: ['第一行\n第二行'] },
      { desc: '正常\n多行\n' },
    ]) {
      const text = stringifyYaml(value);
      assert.deepEqual(parseYaml(text, { file: 'q.yaml' }), value, `往返丢了：${text}`);
    }
  });

  it('空映射与空序列有明确写法', () => {
    assert.deepEqual(parseYaml(stringifyYaml({ a: {}, b: [] }), { file: 'q.yaml' }), {
      a: {},
      b: [],
    });
  });
});
