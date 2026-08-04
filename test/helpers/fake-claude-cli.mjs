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
 *   emitRateLimitEvent  true 或 { status, resetsAt, rateLimitType, overageStatus,
 *                     overageDisabledReason, isUsingOverage }：每回合发一条
 *                     rate_limit_event 播报行（形状照 2.1.220 已登录状态的真实输出，
 *                     见 adapters/claude-code/normalize.ts 的 normalizeRateLimitEvent）。
 *                     status 'rejected' 即"额度耗尽"，11 号票据此验冻结/解冻链路。
 *   emitUnknownLine 发一行未来版本的未知事件
 *   emitApiError    以 is_api_error_message 形态发平台错误
 *   turnDelayMs     回合里的文本与 result 之间停这么久（用于验"回合中到达的消息排队"）
 *   ignoreSigterm   收到 SIGTERM 不退（用于验强杀升级）
 *   ignoreStdinEnd  stdin 关闭也不退（用于验优雅终止的超时升级）
 *   mcpStatus       'connected' | 'failed'
 *   worker          真的走一遍 Worker 的内核 MCP 工具面（见下）
 *   manager         真的走一遍 Manager 的内核 MCP 工具面（见下）
 *   leader          真的走一遍 Leader 的内核 MCP 工具面（06 号票，见 runLeaderFlow）
 *   leaderStateFile Leader 跨回合记住"Manager 派给我的那个任务是哪个"
 *
 * `worker.peerAsk` / `worker.replyTo`（21 号票，见 runWorkerFlow）：让两个假
 * Worker 真的用 kind: request 互相唤醒一次，验"Worker 提问 → 对方回答 →
 * Worker 收到回答继续干活"这条端到端链路，不止是平台单侧各自的模拟。
 *
 * ## 一份配置，三种角色
 *
 * Manager / Leader / Worker 是同一个 CoAgenthub 守护进程拉起来的几个进程，共享
 * 同一份 COAGENT_FAKE_BEHAVIOR。所以这个假 CLI **从内核注入的平台协议层提示词里
 * 认出自己是谁**（`CoAgenthub 平台协议（Manager）` / `（Team Leader）` / `（Worker）`）
 * ——这同时也顺带验证了"协议层真的按角色注入了"，注入错了假 CLI 会当场演错角色。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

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
 *   coding       { file, content }（20 号票）：派单消息里带编码现场时，真的在
 *                worktree 里写这个文件、git 提交到任务分支，并在 result.md 里
 *                填「代码落点」段（坐标全部从派单消息解析，与台账一致）——
 *                编码任务的 submit 缺这段会被内核拒收。
 *   peerAsk      { to, requestType, question }（21 号票）：ack + get_task 之后，
 *                先用 kind: request 向 `to` 提一个问题，本回合到此为止——不写
 *                result.md、不 submit_task，等对方的回信把自己重新唤醒。
 *   replyTo      { requestType, answer }（21 号票）：纯"应答方"角色，不承接任何
 *                自己的任务；收到一条 kind: request 的消息就照配置回一句话
 *                （taskId 取自来信里提到的那个、to 取来信"来自 XXX"里的那个），
 *                不走 ack/get_task/submit 那一套。
 */
/** 内核注入的平台协议层里写着我是谁。认不出就当 Worker（与内核的最小权限一致）。 */
function detectRole() {
  if (!promptFile || !fs.existsSync(promptFile)) return 'worker';
  const prompt = fs.readFileSync(promptFile, 'utf8');
  if (/平台协议（Manager）/.test(prompt)) return 'manager';
  if (/平台协议（Team Leader）/.test(prompt)) return 'leader';
  return 'worker';
}

/** 连上内核工具面，返回一个 callTool 的薄封装。 */
async function connectKernelTools(clientName) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import(
    '@modelcontextprotocol/sdk/client/streamableHttp.js'
  );
  const config = JSON.parse(fs.readFileSync(mcpConfigFile, 'utf8'));
  const url = config.mcpServers?.coagenthub?.url;
  if (!url) throw new Error('注入的 MCP 配置里没有 coagenthub 端点');

  const client = new Client({ name: clientName, version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  const call = async (name, args) => {
    // 工具名照真 CLI 的 MCP 命名（mcp__<server>__<tool>），内核只当字符串透传
    const toolUseId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    emit(assistantToolUse(toolUseId, `mcp__coagenthub__${name}`, args ?? {}));
    const result = await client.callTool({ name, arguments: args });
    const body = (result.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    const isError = result.isError === true;
    emit(userToolResult(toolUseId, body, isError));
    return { isError, text: body };
  };
  return { client, call };
}

/**
 * ## manager 行为：把 04 号票的人机频道 → 派单 → 验收 → 汇报走通
 *
 * 与 worker 行为同款理由：本机 `claude` 未登录，真 Manager 端到端跑不通。
 * 这个假 Manager 按内核投给它的消息类型分派，全部经**真的** MCP 工具面动作。
 * 被验证的是平台这一侧的每一层；**没被验证的是真实模型会不会这么做**。
 *
 * 行为配置 `manager`：
 *   mode         'clarify'（默认，先问一轮再派）| 'delegate'（直接派）| 'ignore'
 *   assignee     派给谁，默认 'w1'
 *   question     澄清时问的话
 *   review       'accept'（默认）| 'revise'（先打回一次再通过）| 'cancel'
 *   requiresHumanAcceptance  派单时是否标"需人工验收"
 */
let managerAsked = false;
let managerRevised = false;

async function runManagerFlow(text) {
  const config = behavior.manager ?? {};
  if (config.mode === 'ignore') return;

  const conversationId = /会话 id：(cnv_[A-Za-z0-9]+)/.exec(text)?.[1] ?? null;
  const taskId = /任务 id：(tsk_[A-Za-z0-9]+)/.exec(text)?.[1] ?? null;
  const { client, call } = await connectKernelTools('fake-claude-manager');

  try {
    // 【待你验收】：对照 spec 验收（这里只演流程，不做语义判断）
    if (/【待你验收】/.test(text) && taskId) {
      const detail = await call('get_task', { taskId });
      emit(assistantText(`[manager] get_task → ${detail.isError ? '失败' : '成功'}`));

      if (config.review === 'cancel') {
        const cancelled = await call('cancel_task', { taskId, reason: '需求已作废。' });
        emit(assistantText(`[manager] cancel_task → ${cancelled.isError ? cancelled.text : '成功'}`));
        return;
      }
      if (config.review === 'revise' && !managerRevised) {
        managerRevised = true;
        const revised = await call('request_revision', {
          taskId,
          reason: '结论只有两条，spec.md 要求三条，请补齐第三条。',
        });
        emit(assistantText(`[manager] request_revision → ${revised.isError ? revised.text : '成功'}`));
        return;
      }
      const accepted = await call('accept_result', { taskId, note: '对照 spec.md 核对无误。' });
      emit(assistantText(`[manager] accept_result → ${accepted.isError ? accepted.text : '成功'}`));
      return;
    }

    // 【去汇报】：任务关单了，回人机频道给人一份最终报告
    if (/【去汇报】/.test(text) && conversationId) {
      const reported = await call('send_message', {
        conversationId,
        text: `最终报告：任务 ${taskId ?? ''} 已完成并验收通过，产出在任务目录的 deliverables/ 下。`,
      });
      emit(assistantText(`[manager] send_message(报告) → ${reported.isError ? reported.text : '成功'}`));
      return;
    }

    // 【人机频道】：先澄清，再在"可以开工"时才物化任务（SPEC §4 的核心行为）
    if (/【人机频道】/.test(text) && conversationId) {
      if (config.mode !== 'delegate' && !managerAsked) {
        managerAsked = true;
        const asked = await call('send_message', {
          conversationId,
          text: config.question ?? '需求收到。请确认一下：这份报告要给谁看、要不要包含数据来源？',
        });
        emit(assistantText(`[manager] send_message(澄清) → ${asked.isError ? asked.text : '成功'}`));
        return;
      }
      const delegated = await call('delegate_task', {
        title: config.title ?? '写一份 X 调研报告',
        spec: '调研 X，给出 3 条结论，写进 deliverables/report.md。验收标准：结论满 3 条且有依据。',
        assignee: config.assignee ?? 'w1',
        conversationId,
        ...(config.requiresHumanAcceptance !== undefined
          ? { requiresHumanAcceptance: config.requiresHumanAcceptance }
          : {}),
      });
      emit(assistantText(`[manager] delegate_task → ${delegated.isError ? delegated.text : '成功'}`));
      return;
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * ## leader 行为：把 06 号票的三层验收链走通
 *
 * 与 manager / worker 同款理由：本机 `claude` 未登录，真 Leader 端到端跑不通。
 * 这个假 Leader 按内核投给它的消息类型分派，全部经**真的** MCP 工具面动作，
 * 演的正是 Leader 的**双重身份**——对上 ack/submit，对下 delegate/accept。
 *
 * 行为配置 `leader`：
 *   subtasks   [{ title, spec, assignee, repos? }]，收到派单后拆成这些子任务；
 *              repos 原样透传给 delegate_task（20 号票：编码子任务要带目标仓库，
 *              内核才会为 Worker 建 worktree）
 *   review     'accept'（默认）| 'revise'（第一个子任务先打回一次）
 *   summary    交回 Manager 时写进自己 result.md 的摘要
 *   followUpAfterAccept  （20 号票：评审/综合波次）第一次 accept_result 成功后
 *              追派一个后续子任务，只派一次：
 *              { title, assignee, specTemplate, repoName?, reposBaseOnDevBranch?,
 *                reposDefault? }。specTemplate 里的 {devBranch} 换成刚验收任务的
 *              分支名（coagent/task/<taskId>），{devBase} 换成从该任务 worktree.md
 *              现读的 base commit——派单方验收时本该真的打开投影看；用了 {devBase}
 *              却读不到时当场 throw（不静默换空串），替换后有残留 {xxx} 占位符也
 *              throw（防笔误）。两个 repos 旗标对应设计素材 20 §六.2 的两个候选：
 *              评审现场以开发分支为 base（true），或按默认 base 建现场、靠 spec
 *              点名分支名去 diff（reposDefault）。
 *              已知边界："只派一次"靠 followUpSent 标记，它只随 leaderStateFile
 *              跨进程存续——未配 leaderStateFile 时进程重启后标记丢失，可能重复
 *              追派；需跨进程去重的场景必须配 leaderStateFile。
 *
 * ## 它怎么知道"该收尾了"
 *
 * 每验收完一个子任务就 `list_tasks`（scope 默认就是"我派出去的"）数一遍还剩几个
 * 没收尾。数到 0 才写自己的 result.md 并 submit_task。**刻意不靠计数器**——
 * 计数器在进程被重启之后就归零了，而 Leader 是常驻进程但会休眠。
 */
const leaderState = { taskId: null, dir: null, resultPath: null, revised: false, followUpSent: false };

function readLeaderState() {
  if (leaderState.taskId !== null) return leaderState;
  if (!behavior.leaderStateFile) return leaderState;
  try {
    Object.assign(leaderState, JSON.parse(fs.readFileSync(behavior.leaderStateFile, 'utf8')));
  } catch {
    /* 还没写过 */
  }
  return leaderState;
}

function writeLeaderState() {
  if (!behavior.leaderStateFile) return;
  fs.writeFileSync(behavior.leaderStateFile, JSON.stringify(leaderState), 'utf8');
}

/**
 * 把一次注入切成一条条以【…】开头的段。
 *
 * 一个回合里到达的多条消息会被内核合成"历史区 + 当前消息"一个包（见
 * prompts/injection.ts），而 Leader 天然会撞上这一档：两个 Worker 几乎同时提交，
 * 两条【待你验收】就并进同一个包里。只认包里的最后一条的话，另一个子任务会
 * 永远停在 submitted——那正是这条链上最难查的失败形态。
 */
function messageSegments(text) {
  const segments = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^【[^】]+】/.test(line)) {
      current = [line];
      segments.push(current);
    } else if (current !== null) {
      current.push(line);
    }
  }
  return segments.map((lines) => lines.join('\n'));
}

async function runLeaderFlow(text) {
  for (const segment of messageSegments(text)) await runLeaderSegment(segment);
}

async function runLeaderSegment(text) {
  const config = behavior.leader ?? {};
  const { client, call } = await connectKernelTools('fake-claude-leader');
  try {
    // ---- 对上：Manager 派给我的整块活 ----
    if (/^【派单】/.test(text)) {
      const taskId = /任务 id：(tsk_[A-Za-z0-9]+)/.exec(text)?.[1] ?? null;
      if (taskId === null) return;
      const acked = await call('ack_task', { taskId });
      emit(assistantText(`[leader] ack_task → ${acked.isError ? acked.text : '成功'}`));

      const planPath = /你的计划：(.+)/.exec(text)?.[1]?.trim() ?? null;
      leaderState.taskId = taskId;
      leaderState.dir = /任务目录：(.+)/.exec(text)?.[1]?.trim() ?? null;
      leaderState.resultPath = /你的结果：(.+)/.exec(text)?.[1]?.trim() ?? null;
      writeLeaderState();

      // plan.md 归 Leader（SPEC §8.5）：写在**自己那个**任务目录里
      const subtasks = config.subtasks ?? [];
      if (planPath) {
        fs.writeFileSync(
          planPath,
          [
            '# 执行计划',
            '',
            ...subtasks.map(
              (sub, index) => `- [ ] node-${index + 1} ${sub.title}　assigned_to: ${sub.assignee}`,
            ),
            '',
          ].join('\n'),
          'utf8',
        );
      }

      for (const sub of subtasks) {
        const delegated = await call('delegate_task', {
          title: sub.title,
          spec: sub.spec,
          assignee: sub.assignee,
          ...(sub.repos !== undefined ? { repos: sub.repos } : {}),
        });
        emit(
          assistantText(
            `[leader] delegate_task(${sub.assignee}) → ${delegated.isError ? delegated.text : '成功'}`,
          ),
        );
      }
      return;
    }

    // ---- 对下：某个 Worker 交上来了，我来验收 ----
    if (/^【待你验收】/.test(text)) {
      const taskId = /任务 id：(tsk_[A-Za-z0-9]+)/.exec(text)?.[1] ?? null;
      if (taskId === null) return;
      const detail = await call('get_task', { taskId });
      emit(assistantText(`[leader] get_task → ${detail.isError ? '失败' : '成功'}`));

      if (config.review === 'revise' && !leaderState.revised) {
        leaderState.revised = true;
        writeLeaderState();
        const revised = await call('request_revision', {
          taskId,
          reason: 'spec 要求带一个示例，你的产出里没有，请补上。',
        });
        emit(assistantText(`[leader] request_revision → ${revised.isError ? revised.text : '成功'}`));
        return;
      }

      const accepted = await call('accept_result', { taskId, note: '对照 spec.md 核对无误。' });
      emit(assistantText(`[leader] accept_result → ${accepted.isError ? accepted.text : '成功'}`));

      // 20 号票的评审/综合波次：第一个子任务验收通过后，把"评审这次改动 /
      // 综合这批材料"作为**独立子任务**追派下去（开发与评审分离）。只派一次；
      // 派完再数未收尾数，新子任务自己会占一个名额，不会提前交总产出。
      const followUp = config.followUpAfterAccept;
      if (!accepted.isError && followUp && !leaderState.followUpSent) {
        leaderState.followUpSent = true;
        writeLeaderState();
        const devBranch = `coagent/task/${taskId}`;
        // {devBase} 从刚验收任务的 worktree.md（内核投影）现读 base commit——
        // 验收方该真的打开它看。读不到而 specTemplate 又用了 {devBase} 时**当场
        // throw 带原因**——静默换成空串会让"git diff ...HEAD"这种残句进 spec，
        // 评审拿到的判据是坏的却没有任何报错。
        let devBase = '';
        let devBaseWhy = '该任务的验收消息里没有"Worker 的结果"路径，无从定位 worktree.md';
        const acceptedResultPath = /Worker 的结果：(.+)/.exec(text)?.[1]?.trim() ?? null;
        if (acceptedResultPath !== null) {
          const projectionPath = path.join(path.dirname(acceptedResultPath), 'worktree.md');
          try {
            const projection = fs.readFileSync(projectionPath, 'utf8');
            devBase = /- base：.+?（([0-9a-f]{40})）/.exec(projection)?.[1] ?? '';
            if (devBase === '') devBaseWhy = `${projectionPath} 里没有 base commit 行`;
          } catch {
            devBaseWhy = `读不到 ${projectionPath}（非编码任务没有编码投影）`;
          }
        }
        const specTemplate = String(followUp.specTemplate ?? '');
        if (specTemplate.includes('{devBase}') && devBase === '') {
          throw new Error(`specTemplate 用了 {devBase} 但解析不到 base commit：${devBaseWhy}`);
        }
        const followUpSpec = specTemplate
          .replaceAll('{devBranch}', devBranch)
          .replaceAll('{devBase}', devBase);
        // 替换后扫残留 {xxx}：占位符名笔误（如 {devBrach}）不该静默进 spec
        const leftovers = followUpSpec.match(/\{[A-Za-z][A-Za-z0-9]*\}/g);
        if (leftovers !== null) {
          throw new Error(
            `specTemplate 替换后仍残留占位符 ${[...new Set(leftovers)].join('、')}——疑似笔误，不许静默进 spec`,
          );
        }
        const followUpRepos = followUp.reposBaseOnDevBranch === true
          ? [{ name: followUp.repoName, base: devBranch }]
          : followUp.reposDefault === true
            ? [{ name: followUp.repoName }]
            : undefined;
        const followUpDelegated = await call('delegate_task', {
          title: followUp.title,
          spec: followUpSpec,
          assignee: followUp.assignee,
          ...(followUpRepos !== undefined ? { repos: followUpRepos } : {}),
        });
        emit(
          assistantText(
            `[leader] delegate_task(追派 ${followUp.assignee}) → ${followUpDelegated.isError ? followUpDelegated.text : '成功'}`,
          ),
        );
      }

      // 还剩几个子任务没收尾？数到 0 才轮到"把团队总产出交上去"这一步。
      //
      // **显式给一个大 limit 并核对没被截断**：拿一页默认列表去"数还剩几个"正是
      // 本项目栽过四次的形态（list_tasks 默认 limit 50）。截断之后这个数会静静地
      // 停住，而症状是团队总产出提前交上去、或者永远不交，两种都不报错。
      const listed = await call('list_tasks', { limit: 200 });
      const total = Number(/共 (\d+) 个任务/.exec(listed.text)?.[1] ?? '0');
      if (total >= 200) throw new Error(`子任务超过一页（${total}），这个计数不可信`);
      const open = (listed.text.match(/\[(assigned|in_progress|revision|blocked|submitted)\]/g) ?? [])
        .length;
      emit(assistantText(`[leader] 共 ${total} 个子任务，还剩 ${open} 个没收尾`));
      if (open > 0) return;

      const state = readLeaderState();
      if (state.resultPath) {
        fs.writeFileSync(
          state.resultPath,
          [
            '# 结果',
            '',
            '状态：SUCCESS',
            '',
            '## 摘要',
            '',
            config.summary ?? '团队的两个子任务均已验收通过。',
            '',
          ].join('\n'),
          'utf8',
        );
      }
      const submitted = await call('submit_task', { taskId: state.taskId });
      emit(
        assistantText(`[leader] submit_task(团队总产出) → ${submitted.isError ? submitted.text : '成功'}`),
      );
      return;
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** peerAsk 用：跨回合记住"我已经问出去了"，第二次被唤醒时别重新 ack（会报错）。 */
const peerAskState = { asked: false, taskId: null, resultPath: null, deliverables: null };

/**
 * 派单消息里的编码现场行（prompts/dispatch.ts 的 worktreeBriefing）：
 * `- 仓库 core（/path）：在 <wt> 里干活，改动提交到分支 coagent/task/tsk_x（base main @ <40hex>）。`
 * 解析失败返回 null——调用方据此判断"这不是编码任务"。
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

/** 在 worktree 里真的写文件并提交一笔（20 号票：dev 在 worktree 干活的最小真实版）。 */
function commitInWorktree(worktreePath, file, content) {
  const target = path.join(worktreePath, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  const git = (args) =>
    execFileSync('git', args, { cwd: worktreePath, encoding: 'utf8' }).trim();
  git(['add', '.']);
  git(['-c', 'user.email=fake-worker@example.com', '-c', 'user.name=fake-worker', 'commit', '-m', `feat: ${file}`]);
  return git(['rev-parse', 'HEAD']);
}

async function finishWorkerTask(call, worker, taskId, resultPath, deliverables, codeLocations = null) {
  if (resultPath) {
    const status = worker.mode === 'blocked' ? 'BLOCKED' : (worker.resultStatus ?? 'SUCCESS');
    const summary = worker.summary ?? '假 Worker 已按需求完成，产出在 deliverables/。';
    if (deliverables && worker.mode !== 'blocked') {
      fs.writeFileSync(path.join(deliverables, 'report.md'), '# 报告\n\n假 Worker 的产出。\n', 'utf8');
    }
    const lines = [`# 结果`, '', `状态：${status}`, '', '## 摘要', '', summary, ''];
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
  emit(assistantText(`[worker] submit_task → ${submitted.isError ? `失败：${submitted.text}` : '成功'}`));
}

async function runWorkerFlow(text) {
  const worker = behavior.worker ?? {};
  if (worker.mode === 'ignore') return;

  // ## 检查顺序很重要
  //
  // `behavior.worker` 是**同一份** JSON，被同一个守护进程下的每一个 Worker 子进程
  // 共用（见 manager-e2e.test.ts 的说明：环境变量在守护进程第一次启动时就定死了，
  // 之后没有办法按 Agent 分别注入）。所以 `peerAsk` 与 `replyTo` 可以同时出现在
  // 同一份配置里，让"提问的那个"与"回答的那个"两个假 CLI 进程各自从**自己的
  // 运行时状态**（而不是配置本身）分辨自己此刻该干什么：
  //
  //   1. 先判"这是不是我自己问出去之后收到的回信"（靠 per-进程的 `peerAskState`，
  //      只有真的调用过 peerAsk 发送的那个进程这个标记才会是 true）；
  //   2. 走不到 1 才判"这是不是别人问我的一条 request"（`replyTo`）。
  //
  // 顺序反过来的话，提问方收到对方的回信时会先被 replyTo 分支拦下，
  // 把"我的回信"误当成"有人在问我"，两边就开始互相回信，永远收不了尾。

  // peerAsk 场景的第二次唤醒：这是我自己问出去之后收到的回信，直接收尾，
  // 不要重新走 ack/get_task（此刻早已是 in_progress，重新 ack 会被状态机拒绝）。
  if (worker.peerAsk && peerAskState.asked && /^【request/.test(text.trim())) {
    emit(assistantText(`[worker] 收到回信，继续完成任务：${text.slice(0, 60)}…`));
    const { client, call } = await connectKernelTools('fake-claude-worker');
    try {
      await finishWorkerTask(call, worker, peerAskState.taskId, peerAskState.resultPath, peerAskState.deliverables);
    } finally {
      await client.close().catch(() => undefined);
    }
    return;
  }

  // 纯"应答方"角色（21 号票）：不承接自己的任务，收到一条 kind: request
  // 就照配置回一句话。taskId 取自来信（对方任务的 id），to 取来信"来自 XXX"。
  if (worker.replyTo && /^【request/.test(text.trim())) {
    const fromName = /来自\s+(\S+)/.exec(text)?.[1] ?? null;
    const askerTaskId = /任务 id：(tsk_[A-Za-z0-9]+)/.exec(text)?.[1] ?? null;
    if (fromName === null || askerTaskId === null) return;
    const { client, call } = await connectKernelTools('fake-claude-peer');
    try {
      const replied = await call('send_message', {
        taskId: askerTaskId,
        kind: 'request',
        to: fromName,
        requestType: worker.replyTo.requestType ?? 'action',
        text: worker.replyTo.answer ?? '收到，可以继续。',
      });
      emit(assistantText(`[worker] send_message(回信给 ${fromName}) → ${replied.isError ? replied.text : '成功'}`));
    } finally {
      await client.close().catch(() => undefined);
    }
    return;
  }

  const taskId = /任务 id：(tsk_[A-Za-z0-9]+)/.exec(text)?.[1] ?? null;
  if (taskId === null) return;

  const { client, call } = await connectKernelTools('fake-claude-worker');

  try {
    if (worker.skipAck !== true) {
      const acked = await call('ack_task', { taskId });
      emit(assistantText(`[worker] ack_task → ${acked.isError ? '失败' : '成功'}`));
    }

    const detail = await call('get_task', { taskId });
    emit(assistantText(`[worker] get_task → ${detail.isError ? '失败' : '成功'}`));
    const resultPath = /你的结果：(.+)/.exec(detail.text)?.[1]?.trim() ?? null;
    const deliverables = /交付物：(.+)/.exec(detail.text)?.[1]?.trim() ?? null;

    await call('send_message', { taskId, text: '[worker] 已读需求，开始干活。' });

    if (worker.peerAsk) {
      const asked = await call('send_message', {
        taskId,
        kind: 'request',
        to: worker.peerAsk.to,
        requestType: worker.peerAsk.requestType ?? 'question',
        text: worker.peerAsk.question ?? '需要你确认一件事。',
      });
      emit(
        assistantText(
          `[worker] send_message(request) → ${asked.isError ? asked.text : '成功，等对方回信'}`,
        ),
      );
      peerAskState.asked = true;
      peerAskState.taskId = taskId;
      peerAskState.resultPath = resultPath;
      peerAskState.deliverables = deliverables;
      return; // 本回合到此为止，等对方的回信把自己重新唤醒
    }

    // 20 号票：编码任务的"干活"最小真实版——在派单消息点名的 worktree 里写文件、
    // 提交到任务分支，result.md 带上与台账一致的「代码落点」段。
    let codeLocations = null;
    if (worker.coding && worker.mode !== 'blocked') {
      const wt = parseDispatchWorktree(text);
      if (wt !== null) {
        const head = commitInWorktree(
          wt.worktreePath,
          worker.coding.file ?? 'feature.ts',
          worker.coding.content ?? 'export const feature = true;\n',
        );
        codeLocations = [{ repoName: wt.repoName, branch: wt.branch, baseCommit: wt.baseCommit, head }];
        emit(assistantText(`[worker] 已在 ${wt.branch} 提交 ${worker.coding.file ?? 'feature.ts'}（${head.slice(0, 7)}）`));
      }
    }

    await finishWorkerTask(call, worker, taskId, resultPath, deliverables, codeLocations);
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

/**
 * 工具调用块（真 Claude Code 调工具时必然输出的两块，见
 * src/kernel/adapters/claude-code/normalize.ts:218-236 的解析）。
 *
 * 此前这个假 CLI **真的**经 MCP 调了工具，却只 emit 一条"成功"文本——
 * 于是内核归一化不出 agent.tool.* 事件，整条工具事件链在假环境里是空的。
 * 28 号票三档 3C 的内核改动（工具事件挂 taskId）要在冒烟里验，就必须先把
 * 这层模拟补全：调了什么工具、成没成功，照真 CLI 的格式说出来。
 */
function assistantToolUse(toolUseId, name, input) {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: toolUseId, name, input }],
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: randomUUID(),
  };
}

function userToolResult(toolUseId, text, isError) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          is_error: isError,
          content: [{ type: 'text', text }],
        },
      ],
    },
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

  // 额度播报行（11 号票）：形状照抄 2.1.220 已登录状态每回合一次的真实输出——
  // 外层 rate_limit_event、内层 rate_limit_info。status 'rejected' 即耗尽，
  // 冻结/解冻链路测试靠它；默认 'allowed'（正常播报，只更新快照不该冻结）。
  if (behavior.emitRateLimitEvent) {
    const rl = behavior.emitRateLimitEvent === true ? {} : behavior.emitRateLimitEvent;
    emit({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: rl.status ?? 'allowed',
        resetsAt: rl.resetsAt ?? Math.floor(Date.now() / 1000) + 3600,
        rateLimitType: rl.rateLimitType ?? 'five_hour',
        overageStatus: rl.overageStatus ?? 'rejected',
        overageDisabledReason: rl.overageDisabledReason ?? 'out_of_credits',
        isUsingOverage: rl.isUsingOverage ?? false,
      },
      uuid: randomUUID(),
      session_id: sessionId,
    });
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

  if (mcpConfigFile && (behavior.worker || behavior.manager || behavior.leader)) {
    // 角色由内核注入的协议层决定，不由配置决定——注入错了要能当场暴露
    const role = detectRole();
    try {
      if (role === 'manager' && behavior.manager) await runManagerFlow(text);
      else if (role === 'leader' && behavior.leader) await runLeaderFlow(text);
      else if (role === 'worker' && behavior.worker) await runWorkerFlow(text);
    } catch (error) {
      emit(assistantText(`[${role}] 流程异常：${error?.message ?? error}`));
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

  // 让回合"跑一会儿"。用于验 SPEC §6 的排队语义：回合中到达的消息不该打断它，
  // 而该在 result 之后合成一个「历史区 + 当前消息」的包注入。
  // 没有这一档的话假 CLI 快到无法制造"回合中"这个窗口，那条语义就测不到。
  const turnDelayMs =
    behavior.turnDelayMsByTurn?.[String(turn)] ??
    behavior.turnDelayMs;
  if (turnDelayMs) {
    await new Promise((r) => setTimeout(r, turnDelayMs));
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
