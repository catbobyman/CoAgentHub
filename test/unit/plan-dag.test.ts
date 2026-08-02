import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAN_NODE_MARKS,
  detectCycles,
  markMatchesTaskStatus,
  parsePlan,
  unreadyDependencies,
} from '../../src/kernel/observers/plan.js';

/**
 * plan.md 最小语法解析与 DAG 判定（SPEC §8.5）。
 *
 * 这是 09 号票的纯函数底座：解析出错的后果全都很安静——把 Leader 的散文误当节点，
 * 项目图上就会冒出鬼节点；把真节点漏掉，strict 闸门就会以为"这单没对应节点"而放行。
 * 所以边界都在这里钉死，观察者本身只负责"什么时候调它"。
 */
describe('plan.md 解析（SPEC §8.5 最小语法）', () => {
  it('四种状态标记都认，节点 id 取反引号里的第一个 token', () => {
    const plan = parsePlan(
      [
        '# 项目计划',
        '',
        '随便写的散文，不该被当成节点。',
        '',
        '- [ ] `api-design` 设计 REST 面',
        '- [~] `impl-core` 实现内核',
        '- [x] `spike` 技术预研',
        '- [!] `deploy` 上线',
      ].join('\n'),
    );
    assert.deepEqual(
      plan.nodes.map((n) => [n.id, n.mark]),
      [
        ['api-design', 'todo'],
        ['impl-core', 'doing'],
        ['spike', 'done'],
        ['deploy', 'blocked'],
      ],
    );
    assert.deepEqual([...PLAN_NODE_MARKS].sort(), ['blocked', 'doing', 'done', 'todo']);
    assert.equal(plan.problems.length, 0, '这份计划没毛病，不该报任何问题');
  });

  it('depends_on 与 assigned_to 在行内任意位置都解析得到，依赖支持逗号或空格分隔', () => {
    const plan = parsePlan(
      [
        '- [x] `a` 打地基',
        '- [x] `b` 搭骨架',
        '- [ ] `c` 铺瓦 depends_on: a, b assigned_to: worker-roofer',
        '- [ ] `d` 收尾 assigned_to: worker-x depends_on: c',
      ].join('\n'),
    );
    const c = plan.nodes.find((n) => n.id === 'c');
    const d = plan.nodes.find((n) => n.id === 'd');
    assert.deepEqual(c?.dependsOn, ['a', 'b']);
    assert.equal(c?.assignedTo, 'worker-roofer');
    assert.deepEqual(d?.dependsOn, ['c'], 'assigned_to 写在前面也不该把依赖吃掉');
    assert.equal(d?.assignedTo, 'worker-x');
  });

  it('有标记但没 id 的行不算节点——没有 id 就无从对账，宁可不认', () => {
    const plan = parsePlan(['- [ ] 想想办法', '- [x] `real` 这条才算'].join('\n'));
    assert.deepEqual(
      plan.nodes.map((n) => n.id),
      ['real'],
    );
    assert.equal(plan.unparsed.length, 1, '像节点却认不出 id 的行要留痕，供人排查');
    assert.match(plan.unparsed[0]!.text, /想想办法/);
  });

  it('无标记的行不算节点：Leader 的普通列表不该变成鬼节点', () => {
    const plan = parsePlan(['- 参考资料：`api-design` 那份文档', '- 另见 depends_on 的用法'].join('\n'));
    assert.equal(plan.nodes.length, 0);
    assert.equal(plan.unparsed.length, 0, '压根不像节点的行不必留痕，否则散文会刷屏');
  });

  it('重复 id 与指向不存在节点的依赖进 problems，但已解析的节点照样留下', () => {
    const plan = parsePlan(
      ['- [ ] `dup` 第一次', '- [ ] `dup` 第二次', '- [ ] `x` 指望不存在的东西 depends_on: ghost'].join(
        '\n',
      ),
    );
    assert.deepEqual(
      plan.nodes.map((n) => n.id),
      ['dup', 'x'],
      '重复的后来者不覆盖先到者，节点总数也不该被问题行带崩',
    );
    const kinds = plan.problems.map((p) => p.kind).sort();
    assert.deepEqual(kinds, ['duplicate_node', 'unknown_dependency']);
  });

  it('自依赖单列一类：它是最常见的手滑，混进"环"里读起来像深层问题', () => {
    const plan = parsePlan('- [ ] `loop` 自己等自己 depends_on: loop');
    assert.deepEqual(
      plan.problems.map((p) => p.kind),
      ['self_dependency'],
    );
  });
});

describe('环依赖检测', () => {
  it('无环的图返回空', () => {
    const plan = parsePlan(['- [ ] `a`', '- [ ] `b` depends_on: a', '- [ ] `c` depends_on: a, b'].join('\n'));
    assert.deepEqual(detectCycles(plan.nodes), []);
  });

  it('找得出多节点环，环里的成员一个不落', () => {
    const plan = parsePlan(
      ['- [ ] `a` depends_on: c', '- [ ] `b` depends_on: a', '- [ ] `c` depends_on: b'].join('\n'),
    );
    const cycles = detectCycles(plan.nodes);
    assert.equal(cycles.length, 1);
    assert.deepEqual([...cycles[0]!].sort(), ['a', 'b', 'c']);
  });

  it('两个互不相干的环都要报，不能找到第一个就收工', () => {
    const plan = parsePlan(
      [
        '- [ ] `a` depends_on: b',
        '- [ ] `b` depends_on: a',
        '- [ ] `m` depends_on: n',
        '- [ ] `n` depends_on: m',
        '- [ ] `free`',
      ].join('\n'),
    );
    assert.equal(detectCycles(parsePlan('- [ ] `free`').nodes).length, 0);
    assert.equal(detectCycles(plan.nodes).length, 2, '只报一个环，人修完那个还会再撞一次');
  });
});

describe('依赖就绪判定（strict 闸门与顾问式警告共用同一判据）', () => {
  const plan = parsePlan(
    ['- [x] `done-dep`', '- [~] `doing-dep`', '- [ ] `target` depends_on: done-dep, doing-dep'].join('\n'),
  );

  it('只有标记为 done 的依赖算就绪，未就绪的原样列出来', () => {
    assert.deepEqual(unreadyDependencies(plan.nodes, 'target'), ['doing-dep']);
  });

  it('依赖全 done 时返回空', () => {
    const ready = parsePlan(['- [x] `a`', '- [ ] `t` depends_on: a'].join('\n'));
    assert.deepEqual(unreadyDependencies(ready.nodes, 't'), []);
  });

  it('指向不存在的依赖算未就绪——当"不知道"处理，绝不当"就绪"放行', () => {
    const ghost = parsePlan('- [ ] `t` depends_on: nowhere');
    assert.deepEqual(unreadyDependencies(ghost.nodes, 't'), ['nowhere']);
  });

  it('不存在的节点返回 null，与"存在且已就绪"区分得开', () => {
    assert.equal(unreadyDependencies(plan.nodes, 'no-such-node'), null);
  });
});

describe('节点标记与任务状态的相符判定', () => {
  it('干完了才算 done：任务还在跑而节点标 [x] 是漂移', () => {
    assert.equal(markMatchesTaskStatus('done', 'completed'), true);
    assert.equal(markMatchesTaskStatus('done', 'in_progress'), false);
    assert.equal(markMatchesTaskStatus('done', 'submitted'), false, '提交了还没验收，不是完成');
  });

  it('assigned 允许 todo 与 doing 两种写法：派完单还没开工，两边都说得通', () => {
    assert.equal(markMatchesTaskStatus('todo', 'assigned'), true);
    assert.equal(markMatchesTaskStatus('doing', 'assigned'), true);
    assert.equal(markMatchesTaskStatus('done', 'assigned'), false);
  });

  it('cancelled 的节点不许标 done：活没干，只是不干了', () => {
    assert.equal(markMatchesTaskStatus('done', 'cancelled'), false);
    assert.equal(markMatchesTaskStatus('blocked', 'cancelled'), true);
    assert.equal(markMatchesTaskStatus('todo', 'cancelled'), true);
  });

  it('人按下的暂停既可读作阻塞也可读作进行中，两种都不报漂移', () => {
    assert.equal(markMatchesTaskStatus('blocked', 'paused'), true);
    assert.equal(markMatchesTaskStatus('doing', 'paused'), true);
    assert.equal(markMatchesTaskStatus('done', 'paused'), false);
  });
});

/**
 * 下面这一组全部来自 09 号票实现后的对抗性审查（2026-08-02）。
 * 每一条都对应一个能让 **strict 闸门误放行** 或 **项目图上冒鬼节点** 的真实输入。
 */
describe('解析器的对抗性边界（审查发现，逐条钉死）', () => {
  it('顿号分隔的依赖照样认——内核自己的文案就是用顿号连接节点名的', () => {
    const plan = parsePlan(
      ['- [ ] `a`', '- [ ] `b`', '- [ ] `c` 收尾 depends_on: a、b'].join('\n'),
    );
    assert.deepEqual(plan.nodes.find((n) => n.id === 'c')?.dependsOn, ['a', 'b']);
    assert.equal(plan.problems.length, 0);
  });

  it('依赖里认不出来的 token 必须留痕，绝不静默丢成"没有依赖"', () => {
    const plan = parsePlan('- [ ] `x` depends_on: 设计稿');
    assert.deepEqual(plan.nodes[0]?.dependsOn, []);
    assert.deepEqual(
      plan.problems.map((p) => p.kind),
      ['unparsable_dependency'],
      '丢了它 unreadyDependencies 就返回 []，strict 闸门当成依赖全就绪放行',
    );
  });

  it('一行里写两次 depends_on 时合并，不是后一个把前一个顶掉', () => {
    const plan = parsePlan(['- [ ] `a`', '- [ ] `c`', '- [ ] `b` depends_on: a depends_on: c'].join('\n'));
    assert.deepEqual(plan.nodes.find((n) => n.id === 'b')?.dependsOn, ['a', 'c']);
  });

  it('中文散文里夹带的英文词不该变成节点', () => {
    const plan = parsePlan(
      ['- [ ] 修复 bug 3 个', '- [ ] 想想 API 怎么切', '- [ ] 实现 auth.ts 模块'].join('\n'),
    );
    assert.deepEqual(plan.nodes, [], '认成 bug / API / auth.ts 的话，项目图上全是鬼节点');
    assert.equal(plan.unparsed.length, 3);
  });

  it('散文造出的鬼节点顶掉真节点，是 strict 闸门误放行的最短路径——必须不发生', () => {
    const plan = parsePlan(
      [
        '- [ ] 先想清楚 impl-core 要怎么拆',
        '- [~] `impl-core` 实现内核 depends_on: api-design',
        '- [ ] `api-design` 设计接口',
      ].join('\n'),
    );
    const impl = plan.nodes.find((n) => n.id === 'impl-core');
    assert.deepEqual(
      impl?.dependsOn,
      ['api-design'],
      '散文行若被认成 impl-core，真节点会被当重复丢弃，闸门就拿着空依赖放行',
    );
    assert.equal(unreadyDependencies(plan.nodes, 'impl-core')?.length, 1);
  });

  it('反引号里写了非法 id 就进 unparsed，不从标题中间抠一个词出来当节点', () => {
    const plan = parsePlan('- [ ] `bad id!` 做这件事');
    assert.deepEqual(plan.nodes, []);
    assert.equal(plan.unparsed.length, 1);
  });

  it('环依赖的文案不描述一条可能不存在的路径', () => {
    // a↔b 与 b↔c 共享 b：强连通分量是 {a,b,c}，但图里没有 c→a 这条边
    const plan = parsePlan(
      [
        '- [ ] `a` depends_on: b',
        '- [ ] `b` depends_on: a, c',
        '- [ ] `c` depends_on: b',
      ].join('\n'),
    );
    const cycle = plan.problems.find((p) => p.kind === 'cycle');
    assert.ok(cycle !== undefined);
    assert.ok(!cycle!.message.includes('→'), '写成箭头链会让人去找一条根本不存在的依赖');
    assert.match(cycle!.message, /互相缠住/);
  });

  it('超长依赖链不爆栈：环检测是显式栈，不是递归', () => {
    // 递归版在约 6000 层就抛 RangeError，而那个异常会窜出 parsePlan → observe →
    // delegate_task，表现成一个不是 CoagentError 的裸崩溃。深链是合法计划。
    const lines: string[] = ['- [ ] `n0`'];
    for (let i = 1; i < 20000; i++) lines.push(`- [ ] \`n${i}\` depends_on: n${i - 1}`);
    const plan = parsePlan(lines.join('\n'));
    assert.equal(plan.nodes.length, 20000);
    assert.deepEqual(plan.problems, [], '一条直链没有任何问题，尤其不该报环');
    assert.deepEqual(unreadyDependencies(plan.nodes, 'n19999'), ['n19998']);
  });

  it('显式栈版本与递归版在环上的结论一致：共享节点的两个二元环合成一个分量', () => {
    const plan = parsePlan(
      ['- [ ] `a` depends_on: b', '- [ ] `b` depends_on: a, c', '- [ ] `c` depends_on: b'].join('\n'),
    );
    const cycles = detectCycles(plan.nodes);
    assert.equal(cycles.length, 1);
    assert.deepEqual(cycles[0], ['a', 'b', 'c']);
  });
});
