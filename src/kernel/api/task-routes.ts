import type { Express, Request, Response } from 'express';
import { CoagentError } from '../../shared/errors.js';
import type { EventLog } from '../events/event-log.js';
import type { TaskService } from '../tasks/service.js';
import { readResultDocument } from '../tasks/directory.js';
import {
  conversationMessageSchema,
  createConversationSchema,
  inboxApproveSchema,
  inboxQuerySchema,
  inboxRejectSchema,
  listTasksQuerySchema,
  parseOrThrow,
  startWorkSchema,
  taskEventsQuerySchema,
} from './schemas.js';

/**
 * 任务 / 会话 / 收件箱的 REST 面（SPEC §13：CLI 与 GUI 共享同一套 Kernel API）。
 *
 * **这里没有"设置任务状态"的端点，这是故意的。** 状态迁移只有三个入口：
 * Worker 的 MCP 工具、人的收件箱放行/打回、以及 04 号票要加的派单方工具——
 * 三者都落在 {@link TaskService} 的同一批方法上。开一个 `PATCH /api/tasks/:id`
 * 就等于给状态机开了一扇不过状态机的后门。
 */
export interface TaskRoutesOptions {
  taskService: TaskService;
  eventLog: EventLog;
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

export function registerTaskRoutes(app: Express, options: TaskRoutesOptions): void {
  const { taskService, wrap } = options;
  const inbox = taskService.inboxProjection();

  // -------------------------------------------------------------------------
  // coagent do
  // -------------------------------------------------------------------------

  app.post(
    '/api/work',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(startWorkSchema, req.body, '工作');
      const result = await taskService.startWork({
        request: input.request,
        title: input.title ?? null,
        assignee: input.agent ?? null,
        teamId: input.teamId ?? null,
        projectId: input.projectId ?? null,
        ...(input.requiresHumanAcceptance !== undefined
          ? { requiresHumanAcceptance: input.requiresHumanAcceptance }
          : {}),
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
      });
      res.status(201).json(result);
    }),
  );

  // -------------------------------------------------------------------------
  // 任务
  // -------------------------------------------------------------------------

  app.get(
    '/api/tasks',
    wrap(async (req: Request, res: Response) => {
      const filter = parseOrThrow(listTasksQuerySchema, req.query, '任务查询');
      const tasks = await taskService.list(filter);
      res.json({ tasks, count: tasks.length });
    }),
  );

  app.get(
    '/api/tasks/:id',
    wrap(async (req: Request, res: Response) => {
      const task = await taskService.get(String(req.params.id));
      // spec.md / result.md 是磁盘文件（SPEC §8.1 内容落盘），随详情一并读出来给客户端，
      // 免得 CLI/GUI 各自去猜路径再读盘——那等于把任务目录协议复制一份到客户端。
      let spec: string | null = null;
      try {
        spec = taskService.readSpec(task);
      } catch {
        spec = null;
      }
      let result: { status: string; summary: string } | null = null;
      try {
        result = readResultDocument(task.dir);
      } catch {
        result = null;
      }
      res.json({ ...task, spec, result });
    }),
  );

  /** 任务线程 = 事件按 task_id 的投影（SPEC §7）。 */
  app.get(
    '/api/tasks/:id/events',
    wrap(async (req: Request, res: Response) => {
      const task = await taskService.get(String(req.params.id));
      const query = parseOrThrow(taskEventsQuerySchema, req.query, '任务线程查询');
      const events = await options.eventLog.query({ ...query, taskId: task.id });
      res.json({ taskId: task.id, events, count: events.length });
    }),
  );

  // -------------------------------------------------------------------------
  // 会话（SPEC §4：一等线程对象）
  // -------------------------------------------------------------------------

  app.post(
    '/api/conversations',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(createConversationSchema, req.body, '会话');
      const conversation = await taskService.createConversation(input);
      res.status(201).json(conversation);
    }),
  );

  app.get(
    '/api/conversations',
    wrap(async (_req: Request, res: Response) => {
      const conversations = await taskService.listConversations();
      res.json({ conversations, count: conversations.length });
    }),
  );

  app.get(
    '/api/conversations/:id',
    wrap(async (req: Request, res: Response) => {
      const conversation = await taskService.getConversation(String(req.params.id));
      const links = await taskService.listConversationLinks(conversation.id);
      res.json({ ...conversation, links });
    }),
  );

  app.post(
    '/api/conversations/:id/messages',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(conversationMessageSchema, req.body, '消息');
      const event = await taskService.postConversationMessage({
        conversationId: String(req.params.id),
        text: input.text,
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
      });
      res.status(201).json(event);
    }),
  );

  // -------------------------------------------------------------------------
  // 收件箱（SPEC §4：投影，不是真相源）
  // -------------------------------------------------------------------------

  app.get(
    '/api/inbox',
    wrap(async (req: Request, res: Response) => {
      const query = parseOrThrow(inboxQuerySchema, req.query, '收件箱查询');
      const items = await inbox.list(query);
      res.json({ items, count: items.length });
    }),
  );

  app.get(
    '/api/inbox/:id',
    wrap(async (req: Request, res: Response) => {
      const item = await inbox.get(String(req.params.id));
      const task = item.taskId === null ? null : await taskService.get(item.taskId);
      let result: { status: string; summary: string } | null = null;
      if (task !== null) {
        try {
          result = readResultDocument(task.dir);
        } catch {
          result = null;
        }
      }
      res.json({ ...item, task, result });
    }),
  );

  app.post(
    '/api/inbox/:id/approve',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(inboxApproveSchema, req.body ?? {}, '放行');
      const result = await taskService.approveInboxItem({
        itemId: String(req.params.id),
        note: input.note ?? null,
        ...(input.force !== undefined ? { force: input.force } : {}),
      });
      res.json(result);
    }),
  );

  app.post(
    '/api/inbox/:id/reject',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(inboxRejectSchema, req.body ?? {}, '打回');
      const result = await taskService.rejectInboxItem({
        itemId: String(req.params.id),
        reason: input.reason,
      });
      res.json(result);
    }),
  );

  /**
   * 显式挡住"直接改状态"的意图。
   *
   * 不加这条的话，`PATCH /api/tasks/:id` 会落到兜底的 404「未知接口」，
   * 而 404 读起来像"这个功能还没做"，于是下一个人就会去把它做出来。
   * 这里明说它是被设计排除的，并指向正确的入口。
   */
  for (const method of ['patch', 'put'] as const) {
    app[method]('/api/tasks/:id', () => {
      throw new CoagentError(
        'invalid_request',
        '任务状态不能直接改写（SPEC §8.1：状态入库、只能经受控入口迁移）。' +
          'Worker 用 MCP 工具 ack_task / submit_task；人用 `coagent inbox approve|reject`。',
      );
    });
  }
}
