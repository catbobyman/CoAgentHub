#!/usr/bin/env node
/**
 * 假的 Kimi Code CLI（`kimi [-r <id>] -p <prompt> --output-format stream-json`），
 * 用于 Kimi 适配器与监督者的测试。
 *
 * ## 为什么绝大多数测试必须用它
 *
 * SPEC §2 约束 2：订阅额度按账号共享、耗尽是一等故障态。本机的 `kimi` 是**登录着的**
 * （OAuth），每跑一次真的 `kimi -p` 都在烧用户的额度；而适配器要验的东西
 * （崩溃重启、resume 续接、SIGTERM 截断、限流事件、优雅终止）恰恰需要反复跑几十次、
 * 还得能精确制造故障。所以这些一律打在这个假 CLI 上。
 * 真二进制只用来回答"命令行它认不认、它的输出我们解不解得开、AGENTS.md 还加载吗"
 * （kimi-real.test.ts，默认跳过）。
 *
 * ## 输出严格照 13 号报告 §3 的实测形状（0.29.2 采集，0.31.1 P2 复核无漂移）
 *
 * stdout 只有 4 类行（外加实验引擎首行 system.version）：
 *   - `{"role":"assistant","content":…}` / 带 `tool_calls`（arguments 是 JSON 字符串）；
 *   - `{"role":"tool","tool_call_id":…,"content":…}`（**没有成败位**）；
 *   - `{"role":"meta","type":"turn.step.retrying",…}`（status_code 可缺省）；
 *   - `{"role":"meta","type":"session.resume_hint",…}`——**正常结束的最后一行**，
 *     被 kill 时没有它（stdout 截断在最后一条完成的 tool 行）。
 *
 * ## 命令行形状
 *
 *   kimi [-r <sessionId>] [-m <model>] -p <prompt> --output-format stream-json [--add-dir <dir>]…
 *
 * prompt 走 **argv**（真 CLI 没有 stdin 通道，`-p -` 是字面量）。
 *
 * ## 行为控制
 *
 * 环境变量 `COAGENT_FAKE_KIMI_BEHAVIOR`（JSON）——与假 Claude/假 Codex 的分开，
 * 混编团队的测试里各家要能各演各的：
 *   recordFile        每次被调起就往这个文件追加一行 JSON（argv / cwd / pid / sessionId / prompt）
 *   stateFile         跨进程记回合数与 session id（一次性进程之间靠它续接）
 *   kimiHome          假的 Kimi 家目录：新会话时往 <kimiHome>/session_index.jsonl 追加一行
 *                     {sessionId, sessionDir, workDir}，并写一份最小的 agents/main/wire.jsonl
 *                     （metadata 1.4 + 一条 step.end，供存档增强路径测试）
 *   crashOnStart      立刻 exit(2)，什么都不发
 *   crashOnTurn N     第 N 个回合发完文本就 exit(9)（回合中途进程没了，无 resume_hint）
 *   alwaysCrash       每个回合都崩（验重试耗尽）
 *   emitTool          回合中带一次 Read 工具调用（assistant.tool_calls + tool 结果）
 *   emitRetrying      发一条 turn.step.retrying（值 = status_code；true 视为 429）
 *   emitUsageLimit    发一条 403 + "usage limit" 的 retrying（额度耗尽形态）
 *   emitUnknownLine   发一行未来版本的未知行
 *   failWith          stderr 打 `error: failed to run prompt: <值>` 并 exit(1)
 *   holdTurnMs        回合拖延毫秒数（验"注入不等回合跑完"）
 *   ignoreSigterm     收到 SIGTERM 不退（验强杀升级）
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const behavior = JSON.parse(process.env.COAGENT_FAKE_KIMI_BEHAVIOR ?? '{}');
const argv = process.argv.slice(2);

// 探测通道：真 CLI 的 `--version` 打一行就退、不碰模型（SPEC §2 约束 2：探测不许烧额度）。
// 必须放在最前面——放在后面会掉进回合路径，凭空跑掉一个回合。
if (argv.includes('--version') || argv.includes('-V')) {
  process.stdout.write('0.31.1-fake\n');
  process.exit(0);
}

function flagValue(name) {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null;
}

function flagValues(name) {
  const values = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) values.push(argv[i + 1]);
  }
  return values;
}

const resumeId = flagValue('-r') ?? flagValue('-S');
const prompt = flagValue('-p') ?? '';
const model = flagValue('-m');
const addDirs = flagValues('--add-dir');

/** 跨进程状态：一次性形态下回合计数与 session id 只能落盘续接。 */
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
// 真 CLI 的 session id 是它自己生成的（session_ + UUIDv4），内核**指定不了**
const sessionId = resumeId ?? state.sessionId ?? `session_${randomUUID()}`;

function emit(object) {
  process.stdout.write(JSON.stringify(object) + '\n');
}

/** 新会话时模拟真 CLI 的家目录副作用：session_index 追加一行 + 写一份最小 wire.jsonl。 */
function writeHomeArtifacts() {
  if (!behavior.kimiHome) return;
  const sessionDir = path.join(behavior.kimiHome, 'sessions', 'wd_fake_000000000000', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'agents', 'main'), { recursive: true });
  fs.appendFileSync(
    path.join(behavior.kimiHome, 'session_index.jsonl'),
    JSON.stringify({ sessionId, sessionDir, workDir: process.cwd() }) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(sessionDir, 'agents', 'main', 'wire.jsonl'),
    [
      JSON.stringify({ type: 'metadata', protocol_version: '1.4', created_at: Date.now() }),
      JSON.stringify({
        type: 'context.append_loop_event',
        event: {
          type: 'step.end',
          uuid: 'fake-step',
          turnId: '0',
          step: 1,
          usage: { inputOther: 100, output: 10, inputCacheRead: 0, inputCacheCreation: 0 },
          finishReason: 'end_turn',
        },
        time: Date.now(),
      }),
    ].join('\n') + '\n',
    'utf8',
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runTurn() {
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
        model,
        addDirs,
        prompt,
      }) + '\n',
      'utf8',
    );
  }

  if (behavior.crashOnStart) process.exit(2);

  // 真 CLI 在**会话创建时**就往 session_index 追加（早于任何模型调用，§6.3）
  const isNewSession = resumeId === null && state.sessionId === undefined;
  if (isNewSession) writeHomeArtifacts();

  const turn = (state.turns ?? 0) + 1;
  writeState({ ...state, turns: turn, sessionId });

  if (behavior.emitUnknownLine) {
    emit({ role: 'meta', type: 'brand_new_meta_from_the_future', turn });
  }

  if (behavior.emitRetrying) {
    const statusCode = behavior.emitRetrying === true ? 429 : behavior.emitRetrying;
    emit({
      role: 'meta',
      type: 'turn.step.retrying',
      failed_attempt: 1,
      next_attempt: 2,
      max_attempts: 10,
      delay_ms: 513.5,
      error_name: 'APIStatusError',
      error_message: 'Too Many Requests',
      status_code: statusCode,
    });
  }

  if (behavior.emitUsageLimit) {
    // 2026-07-31 偶得实测的额度耗尽形态：403 + usage limit 文案
    emit({
      role: 'meta',
      type: 'turn.step.retrying',
      failed_attempt: 1,
      next_attempt: 2,
      max_attempts: 10,
      delay_ms: 1000,
      error_name: 'APIStatusError',
      error_message: 'Forbidden: usage limit exceeded for this account',
      status_code: 403,
    });
  }

  if (behavior.emitTool) {
    const id = 'tool_fakeRead0000000000001';
    emit({
      role: 'assistant',
      tool_calls: [
        { type: 'function', id, function: { name: 'Read', arguments: '{"path":"input.txt"}' } },
      ],
    });
    emit({ role: 'tool', tool_call_id: id, content: '1\talpha\n2\tbeta' });
  }

  // 慢回合：真 Kimi 一个回合动辄几分钟，而"注入消息不该等回合跑完"这条性质
  // 在几百毫秒的假回合上是测不出来的（等不等都很快）
  if (behavior.holdTurnMs) await sleep(behavior.holdTurnMs);

  emit({ role: 'assistant', content: `收到第 ${turn} 条：${prompt}` });

  // 崩在这里：文本已经出去了，resume_hint 还没发 —— 正是"回合中途进程没了"的形状
  // （真 CLI 被 SIGTERM 是 exit 143；这里用 9 表示"非信号崩溃"，判据相同：非 0 + 无 hint）
  if (behavior.alwaysCrash || behavior.crashOnTurn === turn) {
    process.exit(9);
  }

  if (behavior.failWith) {
    // 真 CLI 的运行期错误形状（§7.1）：stderr 打 error: 行 + See log，退出 1，stdout 无终结行
    process.stderr.write(`error: failed to run prompt: ${behavior.failWith}\n`);
    process.stderr.write('See log: /fake/kimi-code/logs/kimi-code.log\n');
    process.exit(1);
  }

  // 正常结束：resume_hint 恒为最后一行（13 号报告 §3.2(h)：它是唯一的完成信号）
  emit({
    role: 'meta',
    type: 'session.resume_hint',
    session_id: sessionId,
    command: `kimi -r ${sessionId}`,
    content: `To resume this session: kimi -r ${sessionId}`,
  });
}

if (behavior.ignoreSigterm) {
  process.on('SIGTERM', () => {
    /* 装死，等着被 SIGKILL */
  });
}

// prompt 走 argv（真 CLI 没有 stdin 通道），进程不需要读任何东西
runTurn().then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(String(error?.stack ?? error) + '\n');
    process.exit(1);
  },
);
