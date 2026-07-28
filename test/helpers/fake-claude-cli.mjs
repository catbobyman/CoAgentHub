#!/usr/bin/env node
/**
 * 假的 Claude Code CLI，用于适配器与监督者的测试。
 *
 * ## 为什么绝大多数测试必须用它
 *
 * SPEC §2 约束 2：订阅额度按账号共享、耗尽是一等故障态。每跑一次真的 `claude`
 * 都在烧用户的额度，而适配器要验的东西（崩溃重启、resume 回原 cwd、额度事件、
 * 优雅终止、重试耗尽）恰恰需要反复跑几十次、还得能精确制造故障。
 * 所以这些一律打在这个假 CLI 上——更快、更确定、零成本。
 *
 * 输出严格照 Claude Code 2.1.220 的真实 stream-json 形状（本机实跑采集），
 * 包括几处反直觉的地方：result 行的 subtype 可能是 "success" 而 is_error 为 true、
 * mcp_servers 带 status、平台错误以 is_api_error_message 的助手消息出现。
 *
 * ## 行为控制
 *
 * 环境变量 `COAGENT_FAKE_BEHAVIOR`（JSON）：
 *   recordFile      每次被调起就往这个文件追加一行 JSON（argv / cwd / pid / sessionId）
 *   stateFile       跨进程记回合数，用于"第 N 个回合崩"
 *   crashOnStart    立刻退出，连 init 都不发（模拟 CLI 起不来）
 *   crashOnTurn     第 N 个回合发完文本就 exit(9)（模拟进程被杀 / 崩溃）
 *   alwaysCrash     每个回合都崩（用于验"重试耗尽")
 *   emitToolUse     回合中带一次工具调用与结果
 *   emitRateLimit   'retry' | 'exhausted'
 *   emitUnknownLine 发一行未来版本的未知事件
 *   emitApiError    以 is_api_error_message 形态发平台错误
 *   ignoreSigterm   收到 SIGTERM 不退（用于验强杀升级）
 *   ignoreStdinEnd  stdin 关闭也不退（用于验优雅终止的超时升级）
 *   mcpStatus       'connected' | 'failed'
 *   worker          真的走一遍内核 MCP 工具面（见下）
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const behavior = JSON.parse(process.env.COAGENT_FAKE_BEHAVIOR ?? '{}');
const argv = process.argv.slice(2);

function flagValue(name) {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null;
}

// 版本探测：真 CLI 也是打一行版本就退，且不碰模型（SPEC §2 约束 2）。
// 放在记录之前，免得探测把调起记录搅浑。
if (argv.includes('--version')) {
  process.stdout.write('2.1.220-fake (Claude Code)\n');
  process.exit(0);
}

const resumeId = flagValue('--resume');
const explicitSessionId = flagValue('--session-id');
const sessionId = resumeId ?? explicitSessionId ?? randomUUID();
const promptFile = flagValue('--append-system-prompt-file');
const mcpConfigFile = flagValue('--mcp-config');

if (behavior.recordFile) {
  fs.appendFileSync(
    behavior.recordFile,
    JSON.stringify({
      ts: new Date().toISOString(),
      pid: process.pid,
      cwd: process.cwd(),
      argv,
      sessionId,
      resumed: resumeId !== null,
      appendSystemPrompt: promptFile && fs.existsSync(promptFile)
        ? fs.readFileSync(promptFile, 'utf8')
        : null,
      mcpConfig: mcpConfigFile && fs.existsSync(mcpConfigFile)
        ? fs.readFileSync(mcpConfigFile, 'utf8')
        : null,
    }) + '\n',
    'utf8',
  );
}

if (behavior.crashOnStart) process.exit(2);

function emit(object) {
  process.stdout.write(JSON.stringify(object) + '\n');
}

/** 跨进程的回合计数：resume 之后要接着上次的数往下走。 */
function bumpTurn() {
  if (!behavior.stateFile) return 1;
  let state = { turns: 0 };
  try {
    state = JSON.parse(fs.readFileSync(behavior.stateFile, 'utf8'));
  } catch {
    /* 首次 */
  }
  state.turns = (state.turns ?? 0) + 1;
  fs.writeFileSync(behavior.stateFile, JSON.stringify(state), 'utf8');
  return state.turns;
}

/**
 * ## worker 行为：真的调内核 MCP 工具，把 03 号票的闭环跑通
 *
 * 本机的 `claude` 在无头调用下未登录（`claude auth status` 报 loggedIn:false），
 * 因此"真 Claude Code Worker 端到端"这条路目前走不通。作为替代，这个假 CLI
 * 会读内核注入给它的 `--mcp-config`，用**官方 MCP 客户端**连上**真的**内核工具面，
 * 按平台协议走一遍 ack_task → 写 result.md → send_message → submit_task。
 *
 * 这样被验证的是：MCP 配置注入路径、真的 MCP 协议往返、真的任务状态机、
 * 真的事件流。**唯一没被验证的是"真实模型会不会照着协议提示词这么做"。**
 *
 * 行为配置 `worker`：
 *   mode         'complete'（默认）| 'blocked' | 'ignore'（收到派单什么都不做）
 *   resultStatus 写进 result.md 的状态，默认 SUCCESS
 *   summary      写进 result.md 的摘要
 *   skipAck      跳过 ack_task（用于验"没接单就提交"被内核挡住）
 */
async function runWorkerFlow(text) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import(
    '@modelcontextprotocol/sdk/client/streamableHttp.js'
  );

  const worker = behavior.worker ?? {};
  if (worker.mode === 'ignore') return;

  const taskId = /任务 id：(tsk_[A-Za-z0-9]+)/.exec(text)?.[1] ?? null;
  if (taskId === null) return;

  const config = JSON.parse(fs.readFileSync(mcpConfigFile, 'utf8'));
  const url = config.mcpServers?.coagenthub?.url;
  if (!url) throw new Error('注入的 MCP 配置里没有 coagenthub 端点');

  const client = new Client({ name: 'fake-claude-worker', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const body = (result.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    return { isError: result.isError === true, text: body };
  };

  try {
    if (worker.skipAck !== true) {
      const acked = await call('ack_task', { taskId });
      emit(assistantText(`[worker] ack_task → ${acked.isError ? '失败' : '成功'}`));
    }

    const detail = await call('get_task', { taskId });
    emit(assistantText(`[worker] get_task → ${detail.isError ? '失败' : '成功'}`));
    const resultPath = /你的结果：(.+)/.exec(detail.text)?.[1]?.trim();
    const deliverables = /交付物：(.+)/.exec(detail.text)?.[1]?.trim();

    await call('send_message', { taskId, text: '[worker] 已读需求，开始干活。' });

    if (resultPath) {
      const status =
        worker.mode === 'blocked' ? 'BLOCKED' : (worker.resultStatus ?? 'SUCCESS');
      const summary = worker.summary ?? '假 Worker 已按需求完成，产出在 deliverables/。';
      if (deliverables && worker.mode !== 'blocked') {
        fs.writeFileSync(
          path.join(deliverables, 'report.md'),
          '# 报告\n\n假 Worker 的产出。\n',
          'utf8',
        );
      }
      fs.writeFileSync(
        resultPath,
        `# 结果\n\n状态：${status}\n\n## 摘要\n\n${summary}\n`,
        'utf8',
      );
    }

    const submitted = await call('submit_task', { taskId });
    emit(assistantText(`[worker] submit_task → ${submitted.isError ? `失败：${submitted.text}` : '成功'}`));
  } finally {
    await client.close().catch(() => undefined);
  }
}

function assistantText(text) {
  return {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: randomUUID(),
  };
}

let initSent = false;
function sendInitOnce() {
  if (initSent) return;
  initSent = true;
  emit({
    type: 'system',
    subtype: 'init',
    cwd: process.cwd(),
    session_id: sessionId,
    tools: ['Bash', 'Read', 'Edit'],
    mcp_servers: mcpConfigFile
      ? [{ name: 'coagenthub', status: behavior.mcpStatus ?? 'connected' }]
      : [],
    model: flagValue('--model') ?? 'fake-model',
    permissionMode: flagValue('--permission-mode') ?? 'default',
    claude_code_version: '2.1.220-fake',
    capabilities: ['interrupt_receipt_v1'],
    apiKeySource: 'none',
    uuid: randomUUID(),
  });
}

async function handleUserMessage(text) {
  sendInitOnce();
  const turn = bumpTurn();

  if (behavior.emitUnknownLine) {
    emit({ type: 'brand_new_event_from_the_future', turn });
  }

  if (behavior.emitRateLimit === 'retry') {
    emit({ type: 'system', subtype: 'api_retry', error: 'rate_limit', attempt: 1, delayMs: 2000 });
  }

  if (behavior.emitApiError) {
    emit({
      type: 'assistant',
      message: {
        model: '<synthetic>',
        role: 'assistant',
        content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired' }],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
      error: 'authentication_failed',
      is_api_error_message: true,
    });
  }

  emit({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: `收到第 ${turn} 条：${text}` }] },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: randomUUID(),
  });

  if (behavior.worker && mcpConfigFile) {
    try {
      await runWorkerFlow(text);
    } catch (error) {
      emit(assistantText(`[worker] 流程异常：${error?.message ?? error}`));
    }
  }

  if (behavior.emitToolUse) {
    emit({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_fake', name: 'Read', input: { file_path: '/a.ts' } }],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
    });
    emit({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_fake', content: '文件内容', is_error: false }],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
    });
  }

  // 崩在这里：文本已经出去了，result 还没发 —— 正是"回合中途进程没了"的形状
  if (behavior.alwaysCrash || behavior.crashOnTurn === turn) {
    process.exit(9);
  }

  if (behavior.emitRateLimit === 'exhausted') {
    emit({
      type: 'result',
      subtype: 'success',
      is_error: true,
      terminal_reason: 'api_error',
      result: 'Claude AI usage limit reached|1900000000',
      session_id: sessionId,
      duration_ms: 12,
      num_turns: turn,
      total_cost_usd: 0,
    });
    return;
  }

  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 12,
    num_turns: turn,
    result: `收到第 ${turn} 条：${text}`,
    session_id: sessionId,
    total_cost_usd: 0.0001,
    uuid: randomUUID(),
  });
}

function handleControlRequest(message) {
  emit({
    type: 'control_response',
    response: { subtype: 'success', request_id: message.request_id ?? null },
  });
}

function extractText(message) {
  const content = message?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('');
  }
  return '';
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\n');
    if (index === -1) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length === 0) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.type === 'control_request') handleControlRequest(message);
    else if (message.type === 'user') handleUserMessage(extractText(message));
  }
});

process.stdin.on('end', () => {
  if (!behavior.ignoreStdinEnd) process.exit(0);
});

if (behavior.ignoreSigterm) {
  process.on('SIGTERM', () => {
    /* 装死，等着被 SIGKILL */
  });
}

// 保持事件循环活着，等 stdin
setInterval(() => {}, 1 << 30);
