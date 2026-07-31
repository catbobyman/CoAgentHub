import { createInterface } from 'node:readline';
import { agentIdOfActor, type KernelEvent } from '../kernel/events/types.js';
import { CONVERSATION_EVENT_TYPES } from '../kernel/tasks/events.js';
import type { ApiClient, KernelStatus } from './api-client.js';
import { readableCwdRealpath } from './option-values.js';
import { printProgress, type OutputOptions } from './output.js';

interface StartInteractiveWorkResponse {
  conversation: { id: string; title: string };
  task: { id: string } | null;
  routing: {
    mode: 'manager' | 'direct';
    agentId: string;
    agentName: string;
    reason: string;
  };
}

interface ConversationEventsResponse {
  events: KernelEvent[];
}

const POLL_INTERVAL_MS = 150;
const EVENT_PAGE_SIZE = 1000;

/**
 * 裸 `coagent` 只有在人真的站在终端前时才进入对话。
 *
 * stdin 不是 TTY 常见于 `echo x | coagent`，stdout 不是 TTY 常见于重定向；
 * 两种情况下等输入或打印提示符都会破坏脚本。机器输出选项则更明确：调用方只要
 * 工作台的结构化摘要，不应被悄悄带进一个长运行会话。
 */
export function canEnterManagerChat(options: OutputOptions): boolean {
  return (
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true &&
    !options.json &&
    !options.jsonl &&
    !options.quiet
  );
}

function pause(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
}

function managerReply(event: KernelEvent): string | null {
  if (
    event.type !== CONVERSATION_EVENT_TYPES.message ||
    agentIdOfActor(event.actor) === null
  ) {
    return null;
  }
  return typeof event.payload.text === 'string' ? event.payload.text : null;
}

/**
 * 轮询一条既有 Conversation，并只呈现 Agent 的新发言。
 *
 * `since` 是事件序号 keyset，不会重复读旧页；满页时立即追下一页，避免把
 * `limit=1000` 当成遍历上限而漏消息。人的发言也推进游标，但不回显。
 */
async function pollManagerReplies(
  client: ApiClient,
  conversationId: string,
  shouldStop: () => boolean,
): Promise<void> {
  let cursor = 0;
  while (!shouldStop()) {
    let pageWasFull = false;
    do {
      const page = await client.get<ConversationEventsResponse>(
        `/api/conversations/${encodeURIComponent(conversationId)}/events` +
          `?since=${cursor}&limit=${EVENT_PAGE_SIZE}&order=asc`,
      );
      pageWasFull = page.events.length === EVENT_PAGE_SIZE;
      for (const event of page.events) {
        cursor = Math.max(cursor, event.seq);
        const text = managerReply(event);
        if (text !== null) process.stdout.write(`\nManager：${text}\n你> `);
      }
    } while (pageWasFull && !shouldStop());
    if (!shouldStop()) await pause();
  }
}

/**
 * 工作台摘要之后的轻量 Manager 对话（SPEC §13）。
 *
 * 首行复用 `coagent do` 的 `/api/work`，所以“建会话、唤醒 Manager、路由理由”
 * 仍由同一业务入口负责；后续行只向返回的 Conversation 追加消息。这里不创建
 * 第二套聊天 API，也不复制任何内核业务判断。
 */
export async function enterManagerChat(input: {
  client: ApiClient;
  status: KernelStatus;
  output: OutputOptions;
}): Promise<void> {
  if (!canEnterManagerChat(input.output)) return;
  if (input.status.manager?.present !== true) {
    printProgress(
      '还没有 Manager。请先运行 `coagent manager init`，再执行裸 `coagent` 开始对话。',
      input.output,
    );
    return;
  }

  const readline = createInterface({
    input: process.stdin,
    // 提示符由本模块手动写，关闭 readline 的终端控制序列，输出才能保持可读、可测。
    terminal: false,
    crlfDelay: Infinity,
  });

  let conversationId: string | null = null;
  let stopping = false;
  let failure: unknown = null;
  let poll: Promise<void> | null = null;
  let pending = Promise.resolve();

  const closed = new Promise<void>((resolve) => readline.once('close', resolve));
  const fail = (error: unknown): void => {
    if (failure === null) failure = error;
    stopping = true;
    readline.close();
  };

  printProgress(
    '已进入 Manager 对话；输入 /exit 或按 Ctrl-D 退出。首行会创建一条新会话。',
    input.output,
  );
  process.stdout.write('你> ');

  readline.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (line === '/exit') {
      stopping = true;
      readline.close();
      return;
    }
    if (line === '') {
      process.stdout.write('你> ');
      return;
    }

    pending = pending
      .then(async () => {
        if (conversationId === null) {
          const started = await input.client.post<StartInteractiveWorkResponse>('/api/work', {
            request: line,
            requireManager: true,
            // 裸 coagent 的首句话复用同一个工作入口；仓库路由也必须看到调用者 cwd。
            cwd: readableCwdRealpath(),
          });
          conversationId = started.conversation.id;
          printProgress(
            started.routing.mode === 'manager'
              ? `路由：交给 Manager ${started.routing.agentName}（${started.routing.reason}）`
              : `路由：${started.routing.agentName}（${started.routing.reason}）`,
            input.output,
          );
          if (!stopping) {
            poll = pollManagerReplies(input.client, conversationId, () => stopping).catch(fail);
          }
        } else {
          await input.client.post(
            `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
            { text: line },
          );
        }
        if (!stopping) process.stdout.write('你> ');
      })
      .catch(fail);
  });

  await closed;
  stopping = true;
  await pending;
  if (poll !== null) await poll;
  if (failure !== null) throw failure;
}
