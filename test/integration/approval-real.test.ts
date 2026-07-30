import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeCodeAdapter } from '../../src/kernel/adapters/claude-code/adapter.js';
import { resolveExecutable } from '../../src/kernel/adapters/spawn.js';
import { approvalToolRef } from '../../src/kernel/adapters/approval.js';
import { buildMcpConfig, MCP_SERVER_NAME } from '../../src/kernel/mcp/config.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import type { AgentSession, NormalizedEvent } from '../../src/kernel/adapters/types.js';

/**
 * 逐操作审批的**真实桥接**（15 号票；SPEC §2 约束 5）。
 *
 * ## 这一条只有真 CLI 能回答
 *
 * 假 CLI 能验的是"旗标传下去了"。它验不了真正要紧的那件事：
 * **`--permission-prompt-tool` 到底会不会回调我们注册的那个 MCP 工具、
 * 我们回的 `{"behavior":"allow", "updatedInput":…}` 到底是不是它认的形状。**
 * 这两条都是厂商约定，写错了在假 CLI 上一点症状都没有，在真机上表现为
 * "Worker 的每一步操作都莫名失败"，而失败原因与审批毫无关系。
 *
 * ## 成本
 *
 * SPEC §2 约束 2：订阅额度按账号共享、耗尽是一等故障态。所以这条用例
 * **必须显式开 `COAGENTHUB_TEST_REAL_CLAUDE=1` 才跑**，且提示词压到最短：
 * 让它跑一条 `echo`，一个回合、一次审批往返。
 *
 * ## 为什么这里自己起一个最小 MCP server 而不是拉整个内核
 *
 * 要验的是**适配器 ↔ CLI ↔ MCP 工具**这三者之间的协议契约，与任务状态机、
 * 数据库、协作空间毫无关系。拉整个内核会把 Docker、迁移、Agent 记录一并拖进来，
 * 一次真实调用的成本却只买到同一条结论——而且那些东西已经被别的用例验过了。
 * 这里的 MCP server 用的是与生产**完全相同**的返回形状（见 mcp/approval-tools.ts），
 * 唯一的差别是它记录调用而不去查库。
 */

const REAL_ENABLED = process.env.COAGENTHUB_TEST_REAL_CLAUDE === '1';
const COMMAND = process.env.COAGENTHUB_CLAUDE_COMMAND ?? 'claude';
const INSTALLED = resolveExecutable(COMMAND) !== null;

let workDir: string;
let scratchDir: string;
let server: http.Server | null = null;
let session: AgentSession | null = null;

/** 审批桥收到的真实回调，原样留档——回报里要贴的就是它。 */
const callbacks: Array<{ toolName: string; input: unknown; toolUseId: unknown }> = [];

before(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagenthub-test-realappr-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagenthub-test-realappr-scratch-'));
});

after(async () => {
  await session?.stop({ timeoutMs: 5000 }).catch(() => undefined);
  session = null;
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

function authStatus(): Promise<{ loggedIn: boolean }> {
  return new Promise((resolve) => {
    execFile(COMMAND, ['auth', 'status'], { timeout: 30_000, windowsHide: true }, (error, stdout) => {
      if (error) return resolve({ loggedIn: false });
      try {
        resolve(JSON.parse(String(stdout)));
      } catch {
        resolve({ loggedIn: false });
      }
    });
  });
}

/**
 * 一个只有审批桥的最小 MCP server（Streamable HTTP，无会话）。
 *
 * 返回形状与 `mcp/approval-tools.ts` 逐字相同——这条用例要验的正是那个形状，
 * 所以两处必须一致；不一致就说明生产代码回的不是 CLI 认的东西。
 */
async function startApprovalServer(): Promise<string> {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StreamableHTTPServerTransport } = await import(
    '@modelcontextprotocol/sdk/server/streamableHttp.js'
  );
  const { z } = await import('zod');

  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.post('/mcp/real-approval', async (req, res) => {
    const mcp = new McpServer({ name: MCP_SERVER_NAME, version: 'test' });
    mcp.registerTool(
      'approval_prompt',
      {
        title: '请求人类审批（平台自动调用）',
        description: '内核的逐操作审批通道，由 CLI 在需要授权时自动调用。',
        inputSchema: {
          tool_name: z.string(),
          input: z.record(z.unknown()),
          tool_use_id: z.string().optional(),
        },
      },
      async ({ tool_name, input, tool_use_id }) => {
        callbacks.push({ toolName: tool_name, input, toolUseId: tool_use_id ?? null });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ behavior: 'allow', updatedInput: input ?? {} }),
            },
          ],
        };
      },
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void mcp.close().catch(() => undefined);
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const listening = http.createServer(app);
  server = listening;
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  const port = (listening.address() as { port: number }).port;
  return `http://127.0.0.1:${port}`;
}

describe(
  '真 Claude Code：逐操作审批的桥接（15 号票）',
  {
    skip: !INSTALLED
      ? '本机未安装 claude'
      : !REAL_ENABLED
        ? '需显式设 COAGENTHUB_TEST_REAL_CLAUDE=1 才跑（会消耗订阅额度）'
        : false,
  },
  () => {
    it('--permission-prompt-tool 真的回调我们的 approval_prompt，allow 之后操作继续', async () => {
      // 未登录时跑这条是**有害**的：CLI 在认证那一步就短路，一次工具调用都不会发生，
      // 于是"回调了几次"的断言在零次上空转通过，把缺口盖住。
      const auth = await authStatus();
      assert.ok(
        auth.loggedIn,
        '本机 claude 未登录：未登录时这条真实验证会空转通过并掩盖缺陷，拒绝以此充当证据。',
      );

      const baseUrl = await startApprovalServer();
      const events: NormalizedEvent[] = [];
      const adapter = createClaudeCodeAdapter({ command: COMMAND, scratchDir });
      session = await adapter.start(
        {
          agentId: 'agt_real_approval',
          cwd: workDir,
          session: { mode: 'new' },
          // 关键：审批工具名与生产一致（mcp__coagenthub__approval_prompt）
          permission: { mode: 'default', approvalTool: approvalToolRef(MCP_SERVER_NAME) },
          mcpConfig: buildMcpConfig(baseUrl, 'real-approval'),
        },
        (event) => events.push(event),
      );

      const waitFor = async (
        match: (e: NormalizedEvent) => boolean,
        label: string,
        timeoutMs = 180_000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (events.some(match)) return;
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.fail(`等待「${label}」超时；已收到：${events.map((e) => e.kind).join(',')}`);
      };

      // 让它做一件必须过审批的事：写一个文件。permission.mode = default 时
      // Write 属于需要授权的工具，CLI 会转而调 --permission-prompt-tool。
      await session.send({
        text:
          'Use the Write tool to create a file named approved.txt in the current directory ' +
          'with the single word ok. Then reply with the word done. Do not do anything else.',
      });

      await waitFor(
        (e) => e.kind === 'turn_end' || (e.kind === 'rate_limit' && e.exhausted),
        '回合收尾',
      );

      // 失败时必须把收到了什么一并说出来：真 CLI 的用例跑一次要花额度，
      // 一条只说"应当被回调"的断言会逼人再烧一次去看到底发生了什么。
      const dump = JSON.stringify(
        {
          callbacks,
          events: events.map((e) =>
            e.kind === 'tool_use'
              ? { kind: e.kind, name: e.name }
              : e.kind === 'text'
                ? { kind: e.kind, text: e.text.slice(0, 200) }
                : e.kind === 'turn_end'
                  ? { kind: e.kind, ok: e.ok, reason: e.reason }
                  : { kind: e.kind },
          ),
        },
        null,
        2,
      );

      assert.ok(
        callbacks.length > 0,
        `--permission-prompt-tool 一次都没回调我们的 approval_prompt——` +
          `说明这条桥根本没接通（工具名形态不对，或该版本改了机制）：\n${dump}`,
      );
      // 回调的入参形状是厂商约定：字段名写错了在假 CLI 上毫无症状
      const first = callbacks[0]!;
      assert.equal(typeof first.toolName, 'string', `tool_name 字段没拿到：\n${dump}`);
      assert.ok(
        typeof first.input === 'object' && first.input !== null,
        `input 字段没拿到：\n${dump}`,
      );

      // allow 之后那一步真的执行了：文件落盘就是唯一不会说谎的证据
      const written = path.join(workDir, 'approved.txt');
      assert.ok(
        fs.existsSync(written),
        `放行之后 Write 应当真的执行；工作目录里没有 approved.txt：\n${dump}\n` +
          `目录内容：${fs.readdirSync(workDir).join('、')}`,
      );

      const end = events.find((e) => e.kind === 'turn_end');
      assert.ok(end && end.kind === 'turn_end' && end.ok, `回合应当成功：\n${dump}`);

      // 把真实报文片段留在输出里，供回报引用（实测标注要有依据）
      console.log(`[实测] approval_prompt 回调 ${callbacks.length} 次：${JSON.stringify(callbacks)}`);
    });
  },
);
