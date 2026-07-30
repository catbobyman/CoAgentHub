import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEADER_PROTOCOL_PROMPT,
  MANAGER_PROTOCOL_PROMPT,
  WORKER_PROTOCOL_PROMPT,
  PROTOCOL_PROMPTS,
  composeSystemPrompt,
} from '../../src/kernel/prompts/protocol.js';
import { TASK_DIR_ENTRIES } from '../../src/kernel/tasks/directory.js';
import { LEADER_MCP_TOOLS } from '../../src/kernel/mcp/leader-tools.js';
import { MANAGER_MCP_TOOLS } from '../../src/kernel/mcp/manager-tools.js';

/**
 * 平台协议层的**不变量**（06 号票）。
 *
 * 这些不是在测"模型会不会照做"——那要接真实 CLI（见 leader-e2e.test.ts）。
 * 这里锁的是几条只要有人编辑提示词就可能被无声破坏的性质：协议与工具面对不上、
 * 协议与任务目录协议对不上、协议自己跟自己打架。三者的共同症状都是
 * "某个 Agent 去调一个不存在的工具 / 去写一个不存在的目录 / 卡住不动"，
 * 而运行时不会有任何报错。
 */

/** 提示词里提到的内核工具名（反引号包着的那些）。 */
function toolsMentionedIn(prompt: string): Set<string> {
  const known = new Set([
    ...LEADER_MCP_TOOLS,
    ...MANAGER_MCP_TOOLS,
    'ack_task',
    'submit_task',
  ] as readonly string[]);
  const found = new Set<string>();
  for (const match of prompt.matchAll(/`([a-z_]+)`/g)) {
    if (known.has(match[1]!)) found.add(match[1]!);
  }
  return found;
}

describe('Leader 平台协议层与工具面必须对得上 (06 号票)', () => {
  it('协议里提到的每一个内核工具，Leader 真的有', () => {
    const granted = new Set<string>(LEADER_MCP_TOOLS);
    // 「你没有 spawn_worker / … 」那一段是刻意点名它没有的工具，
    // 从核对里剔掉，否则这条测试会把"明说自己没有"当成"提到了却没有"。
    const disclaimed = LEADER_PROTOCOL_PROMPT.slice(
      LEADER_PROTOCOL_PROMPT.indexOf('**你没有**'),
    ).slice(0, 300);
    for (const tool of toolsMentionedIn(LEADER_PROTOCOL_PROMPT)) {
      if (disclaimed.includes(`\`${tool}\``)) continue;
      assert.ok(granted.has(tool), `Leader 协议层提到了它没有的工具 \`${tool}\``);
    }
  });

  it('Manager 专属组在 Leader 协议里只以"你没有"的形态出现', () => {
    for (const exclusive of MANAGER_MCP_TOOLS) {
      const mentions = [...LEADER_PROTOCOL_PROMPT.matchAll(new RegExp(exclusive, 'g'))];
      if (mentions.length === 0) continue;
      assert.match(
        LEADER_PROTOCOL_PROMPT,
        new RegExp(`\\*\\*你没有\\*\\*[^\\n]*${exclusive}|没有[^\\n]{0,60}${exclusive}`),
        `\`${exclusive}\` 出现在 Leader 协议里，但没有说清它没有这个工具`,
      );
    }
  });

  it('Leader 承接方那一对必须被明确教到：漏了它，团队总产出永远交不上去', () => {
    for (const tool of ['ack_task', 'submit_task']) {
      assert.match(LEADER_PROTOCOL_PROMPT, new RegExp(`\`${tool}\``));
    }
    // 反过来：Manager 那份不能教它接单（它头顶只有人，人机频道走的是会话）
    assert.doesNotMatch(MANAGER_PROTOCOL_PROMPT, /`ack_task`/);
  });
});

describe('三份协议层与任务目录协议对得上 (SPEC §8.2)', () => {
  /**
   * `TASK_DIR_ENTRIES` 的注释写着"新增条目必须同时更新平台协议层提示词，
   * 否则 Worker 不知道它存在"。那句话此前没有任何东西守着它。
   */
  it('骨架的每一个条目都出现在三份协议层里', () => {
    const layers: Array<[string, string]> = [
      ['Worker', WORKER_PROTOCOL_PROMPT],
      ['Leader', LEADER_PROTOCOL_PROMPT],
      ['Manager', MANAGER_PROTOCOL_PROMPT],
    ];
    for (const entry of TASK_DIR_ENTRIES) {
      // 目录条目在提示词里一律带尾斜杠写（input/ progress/ …），文件条目原样
      const needle = entry.endsWith('.md') ? entry : `${entry}/`;
      for (const [role, prompt] of layers) {
        assert.ok(prompt.includes(needle), `${role} 的协议层没提任务目录条目 ${needle}`);
      }
    }
  });
});

describe('协议层不能自相矛盾 (06 号票的不越级)', () => {
  it('Leader 验不下去时被指向 Manager，不是人', () => {
    assert.match(LEADER_PROTOCOL_PROMPT, /上报 Manager 由它裁决/);
    // 同一句话在 Manager 那份里指向人——共用一份模板，只有这一句跟着角色变
    assert.match(MANAGER_PROTOCOL_PROMPT, /把情况告诉人由人裁决/);
    assert.doesNotMatch(
      LEADER_PROTOCOL_PROMPT,
      /把情况告诉人由人裁决/,
      'Leader 没有人机频道那条会话，指示它去找人等于教它越级',
    );
  });

  it('Leader 被告知 escalate 要发在哪条线程上——这是真实会踩的坑', () => {
    // 发在自己派出去的子任务上，那条线程的派单方就是它自己，内核只能转人
    assert.match(LEADER_PROTOCOL_PROMPT, /必须发在 Manager 派给你的那个任务线程上/);
    assert.match(LEADER_PROTOCOL_PROMPT, /发在你派出去的子任务上没有用/);
  });
});

describe('按角色取协议层', () => {
  it('三个角色各有一份，认不出的角色一份都没有', () => {
    assert.deepEqual(Object.keys(PROTOCOL_PROMPTS).sort(), ['leader', 'manager', 'worker']);
    // 未知角色刻意取不到协议层：给它一份不属于自己的纪律，比不给更难排查
    assert.equal(composeSystemPrompt('未来某个新角色', null), null);
    assert.equal(composeSystemPrompt('未来某个新角色', '我是谁'), '# 你的身份\n\n我是谁\n');
  });

  it('三层顺序固定：协议层 → 身份层 → 动态层', () => {
    const composed = composeSystemPrompt('leader', '我是甲', '# 你当前的处境')!;
    assert.ok(composed.indexOf('平台协议（Team Leader）') < composed.indexOf('我是甲'));
    assert.ok(composed.indexOf('我是甲') < composed.indexOf('你当前的处境'));
  });
});
