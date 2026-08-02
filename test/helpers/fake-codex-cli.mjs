#!/usr/bin/env node
/**
 * 假的 Codex CLI（`codex exec` / `codex exec resume`），用于适配器与监督者的测试。
 *
 * ## 为什么绝大多数测试必须用它
 *
 * SPEC §2 约束 2：订阅额度按账号共享、耗尽是一等故障态。本机的 `codex` 是**登录着的**，
 * 每跑一次真的 `codex exec` 都在烧用户的 ChatGPT 额度；而适配器要验的东西
 * （崩溃重启、resume 续接、退化路径不被误判成崩溃、额度事件、优雅终止）恰恰需要
 * 反复跑几十次、还得能精确制造故障。所以这些一律打在这个假 CLI 上。
 * 真二进制只用来回答"命令行它认不认、它的输出我们解不解得开"（codex-real.test.ts）。
 *
 * ## 输出严格照 codex-cli 0.145.0 的真实 `--json` 形状
 *
 * 本机实跑采集（见 codex-real.test.ts 的说明），包括几处反直觉的地方：
 *   - `thread.started` 用的字段名是 `thread_id` 而**不是** session_id；
 *   - 平台错误以 `item.type === "error"` 的**条目**出现，与助手消息同在
 *     `item.completed` 里——按普通文本入库就会变成"Agent 说：Model metadata not found…"；
 *   - 还有一条**顶层** `{"type":"error","message":…}`，与 `turn.failed` 内容重复；
 *   - 回合成败的权威字段是事件名（`turn.completed` / `turn.failed`）与
 *     `item.status` / `exit_code`，**不是**任何文案；
 *   - 事件流里**没有** cwd、没有模型名、没有 MCP server 状态、没有额度信息。
 *
 * ## 命令行形状
 *
 *   codex exec [OPTIONS] -                      新会话，prompt 从 stdin 读
 *   codex exec resume <THREAD_ID> [OPTIONS] -   续接，prompt 从 stdin 读
 *
 * ## 行为控制
 *
 * 环境变量 `COAGENT_FAKE_CODEX_BEHAVIOR`（JSON）——刻意与假 Claude 的
 * `COAGENT_FAKE_BEHAVIOR` **分开**，混编团队的测试里两家要能各演各的：
 *   recordFile        每次被调起就往这个文件追加一行 JSON（argv / cwd / pid / threadId / prompt）
 *   stateFile         跨进程记回合数与 thread id（一次性进程之间靠它续接）
 *   crashOnStart      立刻 exit(2)，连 thread.started 都不发
 *   crashOnTurn N     第 N 个回合发完文本就 exit(9)（回合中途进程没了）
 *   alwaysCrash       每个回合都崩（验重试耗尽）
 *   emitCommand       回合中带一次 command_execution（started + completed）
 *   commandFails      上面那次命令以 status=failed / exit_code=1 收尾
 *   emitErrorItem     发一条 item.type === "error"（平台错误伪装成条目）
 *   emitTopLevelError 发一条顶层 {"type":"error"}
 *   emitUsageLimit    额度耗尽形状（11 号票）：error 条目 + 顶层 error + turn.failed
 *                     三层同一句话，文案照 normalize 的限流正则（"hit your usage limit"），
 *                     发完即 exit(1)。值可给 { resetsAt: <epoch 秒> }，会写进
 *                     "resets_at: N" 供 normalize 提出解冻时刻
 *   emitUnknownLine   发一行未来版本的未知事件
 *   emitReasoning     发一条 reasoning 条目
 *   turnFailed        以 turn.failed 收尾，message 取该字段的值
 *   ignoreStdinEnd    stdin 关了也不退（验优雅终止的超时升级）
 *   ignoreSigterm     收到 SIGTERM 不退（验强杀升级）
 *   stdinDeadlineMs   stdin EOF 的期限：到期还没收到就记一条 stdinTimedOut 并 exit(7)
 *                     （07 号票任务 B 的防回归探针：真 CLI 会继承父进程 stdin 挂死，
 *                     内核必须 pipe + 写完即 end，退化时让测试立刻红而不是挂到超时）
 *   worker            真的走一遍 Worker 的内核 MCP 工具面（见下）
 *
 * ## 内核工具面从哪来
 *
 * Codex 没有 `--mcp-config`，内核是用 `-c mcp_servers.coagenthub.url="…"` 注进来的
 * （实测这条通道有效，`codex mcp list` 能看到）。所以这个假 CLI 从 `-c` 覆写里
 * 解析端点，用**官方 MCP 客户端**连上**真的**内核工具面走一遍平台协议。
 *
 * ## 角色从哪来
 *
 * Codex 也没有 `--append-system-prompt-file`。内核的平台协议层是**拼进首个回合的
 * prompt** 送进来的，所以角色要从 stdin 读到的文本里认——注入错了这个假 CLI 会
 * 当场演错角色，等于顺带验证了"协议层真的按角色注入了"。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const behavior = JSON.parse(process.env.COAGENT_FAKE_CODEX_BEHAVIOR ?? '{}');
const argv = process.argv.slice(2);

// 探测通道：真 CLI 的 `--version` 与 `login status` 都是打一行就退、不碰模型、
// **不读 stdin**（SPEC §2 约束 2：探测不许烧额度）。这两条必须放在最前面——
// 放在后面的话，探测会掉进下面那条"从 stdin 读 prompt"的路径，凭空跑掉一个回合，
// 把回合计数与调起记录搅浑（本条是真踩出来的：probe 一次，测试里就多一条记录）。
if (argv.includes('--version') || argv.includes('-V')) {
  process.stdout.write('codex-cli 0.145.0-fake\n');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  process.stdout.write(
    behavior.loggedOut ? 'Not logged in. Run `codex login`.\n' : 'Logged in using ChatGPT\n',
  );
  process.exit(behavior.loggedOut ? 1 : 0);
}

/** `-c key=value` 覆写表（真 CLI 的 value 按 TOML 解析，这里只需剥掉引号）。 */
function configOverrides() {
  const overrides = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '-c' && argv[i] !== '--config') continue;
    const raw = argv[i + 1];
    if (typeof raw !== 'string') continue;
    const eq = raw.indexOf('=');
    if (eq < 0) continue;
    overrides[raw.slice(0, eq)] = raw.slice(eq + 1).replace(/^"(.*)"$/, '$1');
  }
  return overrides;
}

const overrides = configOverrides();
const isResume = argv[0] === 'exec' && argv[1] === 'resume';
const resumeThreadId = isResume ? (argv[2] ?? null) : null;
const mcpUrl = overrides['mcp_servers.coagenthub.url'] ?? null;

function flagValue(name) {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null;
}

/** 跨进程状态：一次性形态下回合计数与 thread id 只能落盘续接。 */
function readState() {
  if (!behavior.stateFile) return { turns: 0 };
  try {
    return JSON.parse(fs.readFileSync(behavior.stateFile, 'utf8'));
  } catch {
    return { turns: 0 };
  }
}

function writeState(state) {
  if (!behavior.stateFile) return;
  fs.writeFileSync(behavior.stateFile, JSON.stringify(state), 'utf8');
}

const state = readState();
// 真 CLI 的 thread id 是它自己生成的 UUIDv7，内核**指定不了**——续接时必须用回报的那个
const threadId = resumeThreadId ?? state.threadId ?? randomUUID();

function emit(object) {
  process.stdout.write(JSON.stringify(object) + '\n');
}

function agentMessage(text, id) {
  return { type: 'item.completed', item: { id, type: 'agent_message', text } };
}

/** 连上内核工具面，返回一个 callTool 的薄封装。 */
async function connectKernelTools(clientName) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import(
    '@modelcontextprotocol/sdk/client/streamableHttp.js'
  );
  const client = new Client({ name: clientName, version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const body = (result.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    return { isError: result.isError === true, text: body };
  };
  return { client, call };
}

/**
 * Worker 行为：真的调内核 MCP 工具，把 03 号票的闭环用 **Codex Worker** 跑一遍。
 *
 * 行为配置 `worker`：
 *   mode         'complete'（默认）| 'blocked' | 'ignore'
 *   resultStatus 写进 result.md 的状态，默认 SUCCESS
 *   summary      写进 result.md 的摘要
 *   coding       true（20 号票）：派单消息里带编码现场时，result.md 填「代码落点」段
 *                （坐标从派单消息解析；不提交新 commit 时 head 取 worktree 的
 *                当前 HEAD）——编码任务的 submit 缺这段会被内核拒收。
 *   reviewFromSpec  true（20 号票 §六.2 实测：评审成员怎么看开发的改动）：
 *                读 spec.md，按里面点名的坐标 git diff 出本次改动，把证据写进
 *                deliverables/review.md——spec 给了 40 位 base commit 就
 *                `diff <base>...HEAD`（评审现场以开发分支为 base）；
 *                只给了分支名就 `diff HEAD...<branch>`（自己现场在默认 base 上，
 *                点名开发任务分支去 diff）。
 */
/**
 * 派单消息里的编码现场行（prompts/dispatch.ts 的 worktreeBriefing），与假 Claude 同款解析。
 */
function parseDispatchWorktree(text) {
  const match =
    /- 仓库 (\S+)（(.+?)）：在 (.+?) 里干活，改动提交到分支 (\S+)（base (.+?) @ ([0-9a-f]{40})）。/.exec(
      text,
    );
  if (match === null) return null;
  return {
    repoName: match[1],
    repoPath: match[2],
    worktreePath: match[3],
    branch: match[4],
    base: match[5],
    baseCommit: match[6],
  };
}

/**
 * 20 号票 §六.2 实测：评审成员在自己的编码现场里把"开发的本次改动"diff 出来。
 * 坐标从 spec.md 现读（spec 是派单方写的验收依据，评审的判据本来就在那里面）：
 * spec 以"基线"上下文点名 40 位 commit 就当开发的 base，diff <base>...HEAD；
 * 只给了分支名就 diff HEAD...<branch>。返回写进 review.md 的正文。
 */
function reviewDiffFromSpec(specPath, ownWorktreePath) {
  const spec = fs.readFileSync(specPath, 'utf8');
  const git = (args) =>
    execFileSync('git', args, { cwd: ownWorktreePath, encoding: 'utf8' }).trim();
  // 40-hex 必须锚在"基线"上下文里：spec 里别的 hex（示例输出、引用提交）不是 base
  const devBase = /基线[\s\S]{0,40}?([0-9a-f]{40})/.exec(spec)?.[1] ?? null;
  const devBranch = /(coagent\/task\/tsk_[A-Za-z0-9]+)/.exec(spec)?.[1] ?? null;
  let range;
  let how;
  if (devBase !== null) {
    range = `${devBase}...HEAD`;
    how = `spec 点名了开发基线 commit ${devBase}，本次改动 = git diff ${range}`;
  } else if (devBranch !== null) {
    range = `HEAD...${devBranch}`;
    how = `spec 点名了开发任务分支 ${devBranch}，本次改动 = git diff ${range}`;
  } else {
    throw new Error('spec.md 里既没有"基线"锚定的 40 位 base commit，也没有开发任务分支名，评审无从定位本次改动');
  }
  const stat = git(['diff', range, '--stat']);
  const nameOnly = git(['diff', range, '--name-only']);
  return [
    '# 评审报告',
    '',
    `看改动的方式：${how}。`,
    '',
    '## diff --stat',
    '',
    '```',
    stat,
    '```',
    '',
    '## 涉及的文件',
    '',
    '```',
    nameOnly,
    '```',
    '',
    '结论：未发现高置信度问题（假评审员只看 diff 形状，不做语义判断）。',
    '',
  ].join('\n');
}

async function runWorkerFlow(text, nextItemId) {
  const worker = behavior.worker ?? {};
  if (worker.mode === 'ignore') return;

  const taskId = /任务 id：(tsk_[A-Za-z0-9]+)/.exec(text)?.[1] ?? null;
  if (taskId === null) return;

  const { client, call } = await connectKernelTools('fake-codex-worker');
  try {
    const acked = await call('ack_task', { taskId });
    emit(agentMessage(`[codex-worker] ack_task → ${acked.isError ? '失败' : '成功'}`, nextItemId()));

    const detail = await call('get_task', { taskId });
    const resultPath = /你的结果：(.+)/.exec(detail.text)?.[1]?.trim();
    const deliverables = /交付物：(.+)/.exec(detail.text)?.[1]?.trim();
    const specPath = /需求（只读）：(.+)/.exec(detail.text)?.[1]?.trim();

    await call('send_message', { taskId, text: '[codex-worker] 已读需求，开始干活。' });

    // 20 号票：编码任务（派单消息带编码现场）的「代码落点」与评审证据
    const wt = worker.coding || worker.reviewFromSpec ? parseDispatchWorktree(text) : null;
    let codeLocations = null;
    if (wt !== null) {
      if (worker.reviewFromSpec && deliverables && specPath) {
        fs.writeFileSync(
          path.join(deliverables, 'review.md'),
          reviewDiffFromSpec(specPath, wt.worktreePath),
          'utf8',
        );
        emit(agentMessage('[codex-worker] 已把 diff 证据写进 deliverables/review.md', nextItemId()));
      }
      if (worker.coding) {
        const head = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: wt.worktreePath,
          encoding: 'utf8',
        }).trim();
        codeLocations = [{ repoName: wt.repoName, branch: wt.branch, baseCommit: wt.baseCommit, head }];
      }
    }

    if (resultPath) {
      const status = worker.mode === 'blocked' ? 'BLOCKED' : (worker.resultStatus ?? 'SUCCESS');
      const summary = worker.summary ?? '假 Codex Worker 已按需求完成，产出在 deliverables/。';
      if (deliverables && worker.mode !== 'blocked') {
        fs.writeFileSync(path.join(deliverables, 'report.md'), '# 报告\n\n假 Codex Worker 的产出。\n', 'utf8');
      }
      const lines = ['# 结果', '', `状态：${status}`, '', '## 摘要', '', summary, ''];
      if (codeLocations !== null) {
        lines.push('## 代码落点', '');
        for (const loc of codeLocations) {
          lines.push(`- 仓库：${loc.repoName}；分支：${loc.branch}；base：${loc.baseCommit}；head：${loc.head}`);
        }
        lines.push('');
      }
      fs.writeFileSync(resultPath, lines.join('\n'), 'utf8');
    }

    const submitted = await call('submit_task', { taskId });
    emit(
      agentMessage(
        `[codex-worker] submit_task → ${submitted.isError ? `失败：${submitted.text}` : '成功'}`,
        nextItemId(),
      ),
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runTurn(prompt) {
  if (behavior.recordFile) {
    fs.appendFileSync(
      behavior.recordFile,
      JSON.stringify({
        ts: new Date().toISOString(),
        pid: process.pid,
        cwd: process.cwd(),
        argv,
        threadId,
        resumed: isResume,
        mcpUrl,
        prompt,
      }) + '\n',
      'utf8',
    );
  }

  if (behavior.crashOnStart) process.exit(2);

  // 真 CLI 的第一行永远是 thread.started，早于任何模型调用
  emit({ type: 'thread.started', thread_id: threadId });

  const turn = (state.turns ?? 0) + 1;
  writeState({ ...state, turns: turn, threadId });

  if (behavior.emitUnknownLine) {
    emit({ type: 'brand_new_event_from_the_future', turn });
  }

  if (behavior.emitErrorItem) {
    // 实测形状：平台错误就是一条普通 item，只有 item.type 说了实话
    emit({
      type: 'item.completed',
      item: { id: 'item_err', type: 'error', message: 'Model metadata for `x` not found. Defaulting to fallback metadata.' },
    });
  }

  emit({ type: 'turn.started' });

  let itemSeq = 0;
  const nextItemId = () => `item_${itemSeq++}`;

  if (behavior.emitUsageLimit) {
    // 额度耗尽的实测形状（codex/normalize.ts 文件头）：平台错误先以一条普通条目
    // 出现，顶层 error 再重复一次，最后 turn.failed 收尾——三层同一句话。
    // 额度耗尽的回合没有任何助手文本，所以它在所有正常输出之前。
    const opts = behavior.emitUsageLimit === true ? {} : behavior.emitUsageLimit;
    const resets =
      typeof opts.resetsAt === 'number'
        ? ` Your usage resets at resets_at: ${opts.resetsAt}.`
        : '';
    const message =
      `You've hit your usage limit.${resets} Upgrade to Pro (https://chatgpt.com/pricing) or try again later.`;
    emit({ type: 'item.completed', item: { id: nextItemId(), type: 'error', message } });
    emit({ type: 'error', message });
    emit({ type: 'turn.failed', error: { message } });
    process.exit(1);
  }

  if (behavior.emitReasoning) {
    emit({ type: 'item.completed', item: { id: nextItemId(), type: 'reasoning', text: '先看一眼需求。' } });
  }

  if (behavior.emitCommand) {
    const id = nextItemId();
    const command = '"powershell.exe" -Command \'echo hello\'';
    emit({ type: 'item.started', item: { id, type: 'command_execution', command, aggregated_output: '', exit_code: null, status: 'in_progress' } });
    emit({
      type: 'item.completed',
      item: behavior.commandFails
        ? { id, type: 'command_execution', command, aggregated_output: 'boom', exit_code: 1, status: 'failed' }
        : { id, type: 'command_execution', command, aggregated_output: 'hello', exit_code: 0, status: 'completed' },
    });
  }

  // 慢回合：真 Codex 一个回合动辄几分钟，而"注入消息不该等回合跑完"这条性质
  // 在几百毫秒的假回合上是测不出来的（等不等都很快）
  if (behavior.holdTurnMs) await sleep(behavior.holdTurnMs);

  emit(agentMessage(`收到第 ${turn} 条：${prompt}`, nextItemId()));

  if (mcpUrl && behavior.worker) {
    try {
      await runWorkerFlow(prompt, nextItemId);
    } catch (error) {
      emit(agentMessage(`[codex-worker] 流程异常：${error?.message ?? error}`, nextItemId()));
    }
  }

  // 顶层错误行是**回合中途**的事件，不是终结行——放在崩溃之前发，正好构造出
  // "中途报了个错、然后进程没了"的形状
  if (behavior.emitTopLevelError) {
    emit({ type: 'error', message: behavior.emitTopLevelError });
  }

  // 崩在这里：文本已经出去了，turn.completed 还没发 —— 正是"回合中途进程没了"的形状
  if (behavior.alwaysCrash || behavior.crashOnTurn === turn) {
    process.exit(9);
  }

  if (behavior.turnFailed) {
    emit({ type: 'turn.failed', error: { message: behavior.turnFailed } });
    process.exit(1);
  }

  emit({
    type: 'turn.completed',
    usage: {
      input_tokens: 1000 + turn,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 10,
      reasoning_output_tokens: 0,
    },
  });
}

if (behavior.ignoreSigterm) {
  process.on('SIGTERM', () => {
    /* 装死，等着被 SIGKILL */
  });
}

// stdinDeadlineMs 探针（07 号票任务 B 的防回归）：真 `codex exec` 会继承父进程
// stdin 并挂死等待（设计 §十五.3 实测吃了 8 分钟）。内核侧的等效 "< /dev/null"
// 是 spawn 时 stdio 用 'pipe'（不继承父进程 stdin）且写完 prompt 立刻 end()。
// 若哪一端退化——stdio 改成继承、或漏了 end()——这里永远等不到 EOF；到点记一条
// stdinTimedOut 并以 7 退出，让测试立刻红且带诊断，而不是挂到超时只报一句
// "等回合结束超时"。
if (behavior.stdinDeadlineMs) {
  const deadline = setTimeout(() => {
    if (behavior.recordFile) {
      fs.appendFileSync(
        behavior.recordFile,
        JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, stdinTimedOut: true }) + '\n',
        'utf8',
      );
    }
    process.exit(7);
  }, behavior.stdinDeadlineMs);
  process.stdin.on('end', () => clearTimeout(deadline));
}

// prompt 一律从 stdin 读（真 CLI 在 prompt 参数为 `-` 或缺省时如此）。
// 内核绝不把提示词塞进 argv —— Windows 上要经 cmd.exe 垫片，元字符无法安全转义。
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdin += chunk;
});
process.stdin.on('end', () => {
  if (behavior.ignoreStdinEnd) {
    setInterval(() => {}, 1 << 30);
    return;
  }
  runTurn(stdin.trim()).then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(String(error?.stack ?? error) + '\n');
      process.exit(1);
    },
  );
});
