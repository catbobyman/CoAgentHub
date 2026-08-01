import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_HOME_NOTE_FILES, renderAgentHomeNotes } from '../../src/kernel/prompts/agent-home.js';

/**
 * per-Agent 家目录指令文件（07 号票路线 C，§十五 C1 平台层）。
 *
 * 这里钉的是两条：事实要素齐全（模型不靠猜），以及措辞纪律——只写陈述句，
 * 不写"必须/禁止"这类越权句式（Kimi 会忽略它们，"写了没生效"是红线）。
 */

const INPUT = {
  agentName: 'coding-dev',
  role: 'worker',
  homeDir: '/home/u/.coagenthub/agents/agt_01',
  tasksRoot: '/home/u/.coagenthub/tasks',
  worktreesRoot: '/home/u/.coagenthub/worktrees',
};

describe('家目录指令文件（prompts/agent-home）', () => {
  it('三件套：CLAUDE.md / AGENTS.md / .kimi-code/AGENTS.md', () => {
    assert.deepEqual([...AGENT_HOME_NOTE_FILES], [
      'CLAUDE.md',
      'AGENTS.md',
      '.kimi-code/AGENTS.md',
    ]);
  });

  it('内容自带全部事实要素：身份、家目录、任务目录根、worktree 根', () => {
    const text = renderAgentHomeNotes(INPUT);
    assert.match(text, /coding-dev/);
    assert.match(text, /worker/);
    assert.ok(text.includes(INPUT.homeDir), '要说出家目录自己的绝对路径');
    assert.ok(text.includes(INPUT.tasksRoot), '要说出任务目录根');
    assert.ok(text.includes(INPUT.worktreesRoot), '要说出 worktree 根');
    // 两个关键事实：恒定不变、不是 git 仓库（设计 §三 C4 的如实声明）
    assert.match(text, /不变|保持不变/);
    assert.match(text, /不是 git 仓库/);
  });

  it('措辞纪律：只有陈述句，没有越权句式（写了也不生效，生效靠协议层）', () => {
    const text = renderAgentHomeNotes(INPUT);
    for (const forbidden of ['必须', '禁止', '务必', '不得', '你不能', '你不要']) {
      assert.ok(!text.includes(forbidden), `家目录指令文件不该出现越权句式「${forbidden}」`);
    }
    // 执法内容的去向要如实指出来——模型不该以为这份文件是纪律的来源
    assert.match(text, /协议层/);
  });
});
