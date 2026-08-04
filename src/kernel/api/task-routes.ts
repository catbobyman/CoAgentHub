import type { Express, Request, Response } from 'express';
import { CoagentError } from '../../shared/errors.js';
import { ACTOR_HUMAN } from '../events/types.js';
import type { EventLog } from '../events/event-log.js';
import type { TaskService } from '../tasks/service.js';
import type { ApprovalService } from '../approvals/service.js';
import type { WorktreeService } from '../worktrees/service.js';
import {
  readResultDocument,
  readTaskFileContent,
  statTaskDirEntries,
} from '../tasks/directory.js';
import {
  assignTaskSchema,
  cancelTaskSchema,
  conversationEventsQuerySchema,
  conversationMessageSchema,
  createConversationSchema,
  createTaskSchema,
  inboxApproveSchema,
  inboxDismissSchema,
  inboxQuerySchema,
  inboxRejectSchema,
  listConversationsQuerySchema,
  listTasksQuerySchema,
  parseOrThrow,
  reassignTaskSchema,
  startWorkSchema,
  taskEventsQuerySchema,
  taskFileContentQuerySchema,
  taskMessageSchema,
  taskTransitionSchema,
  worktreeDiffQuerySchema,
} from './schemas.js';

/**
 * 任务 / 会话 / 收件箱的 REST 面（SPEC §13：CLI 与 GUI 共享同一套 Kernel API）。
 *
 * **这里没有"设置任务状态"的通用端点，这是故意的。** 每个状态动作都有显式、
 * 严格校验的入口（pause / resume / retry / reassign / cancel），与 Worker MCP、
 * 派单方 MCP、人的收件箱放行/打回一起落在 {@link TaskService} 的同一批方法上。
 * 开一个 `PATCH /api/tasks/:id {status}` 才会成为绕过状态机的后门，因此始终拒绝。
 */
export interface TaskRoutesOptions {
  taskService: TaskService;
  eventLog: EventLog;
  /**
   * 逐操作审批（15 号票）。给了之后收件箱的 approve/reject 才认得审批条目。
   *
   * 不给 = 平台没有逐操作审批这回事，此时也不可能存在审批条目——
   * 产生条目的唯一入口是审批服务自己（见 approvals/service.ts），
   * 所以"忘了注入 → 审批条目批不掉"这种半截状态在结构上不存在。
   */
  approvals?: Pick<ApprovalService, 'decideByInboxRef'>;
  /**
   * worktree 台账与差异的只读查询（28 号票三档，任务检查器）。
   *
   * 可选注入，照 server.ts 的按服务条件挂载风格：不给就不挂
   * /api/tasks/:id/worktrees 那一组端点——挂上一组永远 500 的路由比 404 更糟，
   * 404 至少如实说了"这套装配里没有这个能力"。
   */
  worktrees?: Pick<WorktreeService, 'listByTask' | 'checkCleanliness' | 'diffSummary' | 'diffPatch'>;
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
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        title: input.title ?? null,
        assignee: input.agent ?? null,
        teamId: input.teamId ?? null,
        projectId: input.projectId ?? null,
        planNodeId: input.nodeId ?? null,
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
        ...(input.requiresHumanAcceptance !== undefined
          ? { requiresHumanAcceptance: input.requiresHumanAcceptance }
          : {}),
        ...(input.direct !== undefined ? { direct: input.direct } : {}),
        ...(input.requireManager !== undefined ? { requireManager: input.requireManager } : {}),
      });
      // 201 的含义在两条路上不同：直派创建了任务，manager 模式只创建了会话
      // （任务要等 Manager 判断可以开工才存在，SPEC §4）。两者都确实创建了对象，
      // 所以状态码一致；客户端靠 routing.mode 与 task 是否为 null 区分。
      res.status(201).json(result);
    }),
  );

  // -------------------------------------------------------------------------
  // 任务
  // -------------------------------------------------------------------------

  app.post(
    '/api/tasks',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(createTaskSchema, req.body ?? {}, '创建任务');
      const task = await taskService.create({
        title: input.title,
        spec: input.spec,
        delegatedBy: input.actor ?? ACTOR_HUMAN,
        teamId: input.teamId ?? null,
        projectId: input.projectId ?? null,
        conversationId: input.conversationId ?? null,
        ...(input.requiresHumanAcceptance !== undefined
          ? { requiresHumanAcceptance: input.requiresHumanAcceptance }
          : {}),
      });
      res.status(201).json(task);
    }),
  );

  app.get(
    '/api/tasks',
    wrap(async (req: Request, res: Response) => {
      const filter = parseOrThrow(listTasksQuerySchema, req.query, '任务查询');
      const pageSize = filter.limit ?? 50;
      const tasks = await taskService.list({ ...filter, limit: pageSize });
      const last = tasks.at(-1);

      // count 若只是 tasks.length，很容易被 CLI/GUI 当成总数；但 list 有 limit，
      // 那个数字只代表本页。这里显式返回 keyset 游标，并用下一条探测区分
      // “恰好满一页”与“后面确实还有”，无需扫描或聚合全表。
      let nextCursor: string | null = null;
      if (tasks.length === pageSize && last !== undefined) {
        const next = await taskService.list({
          ...filter,
          afterId: last.id,
          limit: 1,
        });
        if (next.length > 0) nextCursor = last.id;
      }
      res.json({ tasks, nextCursor });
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

  app.post(
    '/api/tasks/:id/assign',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(assignTaskSchema, req.body ?? {}, '指派任务');
      const task = await taskService.assign({
        taskId: String(req.params.id),
        actor: input.actor ?? ACTOR_HUMAN,
        assignee: input.assignee,
        note: input.note ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      });
      res.json(task);
    }),
  );

  /**
   * 撤单（SPEC §7 的人类介入原语之一："暂停/恢复/取消任务"）。
   *
   * 派单方有 `cancel_task` 工具，人也必须有对应的一条——否则 `cancelled` 就成了
   * 一个只有 Agent 到得了的状态，而人眼看着一个跑偏的任务却按不了停。
   * 与收件箱的放行/打回同样落在 {@link TaskService} 上，不是直写状态。
   */
  app.post(
    '/api/tasks/:id/cancel',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(cancelTaskSchema, req.body ?? {}, '撤单');
      const task = await taskService.cancel({
        taskId: String(req.params.id),
        actor: input.actor ?? ACTOR_HUMAN,
        reason: input.reason,
      });
      res.json(task);
    }),
  );

  app.post(
    '/api/tasks/:id/pause',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(taskTransitionSchema, req.body ?? {}, '暂停任务');
      const task = await taskService.pause({
        taskId: String(req.params.id),
        actor: input.actor ?? ACTOR_HUMAN,
        note: input.note ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      });
      res.json(task);
    }),
  );

  app.post(
    '/api/tasks/:id/resume',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(taskTransitionSchema, req.body ?? {}, '恢复任务');
      const task = await taskService.resume({
        taskId: String(req.params.id),
        actor: input.actor ?? ACTOR_HUMAN,
        note: input.note ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      });
      res.json(task);
    }),
  );

  app.post(
    '/api/tasks/:id/retry',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(taskTransitionSchema, req.body ?? {}, '重试任务');
      const task = await taskService.retry({
        taskId: String(req.params.id),
        actor: input.actor ?? ACTOR_HUMAN,
        note: input.note ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      });
      res.json(task);
    }),
  );

  app.post(
    '/api/tasks/:id/reassign',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(reassignTaskSchema, req.body ?? {}, '改派任务');
      const task = await taskService.reassign({
        taskId: String(req.params.id),
        actor: input.actor ?? ACTOR_HUMAN,
        assignee: input.assignee,
        note: input.note ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      });
      res.json(task);
    }),
  );

  /**
   * 人往任务线程插话（15 号票；SPEC §7 人类介入原语之首、§13 `coagent say`）。
   *
   * ## 这个端点收的是 21 号票记下的缺口
   *
   * `.scratch/v1/design/21-delivery-semantics.md` §6.2：「v1 没有任何 CLI/REST 能让人
   * 往任务线程发消息」，于是"人发起消息重开因果链"那条内核能力在产品面上没有落点。
   * 这里就是那个落点——它同时是 `coagent say task:<id>` 的落地端点。
   *
   * ## 与 `/api/agents/:ref/messages` 的分工
   *
   * 那条是"直接对某个 Agent 说话"，消息只属于那个 Agent 的流；这条是"对着这件事
   * 说话"，消息进任务线程，线程上的**每一位**（派单方 + 承接方）都收得到。
   * 只投给承接方的话，派单方会拿着旧的验收标准去验收，而它不知道标准变过。
   */
  app.post(
    '/api/tasks/:id/messages',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(taskMessageSchema, req.body ?? {}, '消息');
      const task = await taskService.get(String(req.params.id));
      const posted = await taskService.postHumanTaskMessage({
        taskId: task.id,
        text: input.text,
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
        ...(input.interrupt !== undefined ? { interrupt: input.interrupt } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });
      // 202：消息已受理并已投递，但对方是不是照做了要看线程。
      // deliveredTo / undelivered 都必须回给客户端——"没投出去"与"投出去了还没回"
      // 在任何视图里长得一模一样，而只有内核知道是哪一种（SPEC §13：不静默）。
      res.status(202).json({
        taskId: task.id,
        eventId: posted.event.id,
        deliveredTo: posted.deliveredTo,
        undelivered: posted.undelivered,
        interrupt: posted.interrupt,
      });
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
  // 任务检查器只读面（28 号票三档）。全部 GET、全部现算、不落任何状态——
  // 响应形状是钉死的契约，GUI 侧按它编码，字段名不改。
  // -------------------------------------------------------------------------

  /** 任务目录八项骨架的现状投影（协议顺序，见 tasks/directory.ts TASK_DIR_ENTRIES）。 */
  app.get(
    '/api/tasks/:id/files',
    wrap(async (req: Request, res: Response) => {
      const task = await taskService.get(String(req.params.id));
      res.json({ taskId: task.id, entries: statTaskDirEntries(task.dir) });
    }),
  );

  /** 任务目录内单文件内容。路径逃逸判定在读函数里（词法 + realpath 两道）。 */
  app.get(
    '/api/tasks/:id/files/content',
    wrap(async (req: Request, res: Response) => {
      const task = await taskService.get(String(req.params.id));
      const query = parseOrThrow(taskFileContentQuerySchema, req.query, '任务文件查询');
      const file = readTaskFileContent(task.dir, query.path);
      res.json({
        taskId: task.id,
        path: query.path,
        size: file.size,
        truncated: file.truncated,
        content: file.content,
      });
    }),
  );

  const worktrees = options.worktrees;
  if (worktrees !== undefined) {
    /**
     * worktree 台账 + active 现场的干净度现算。
     *
     * clean 三态：true/false 是对 active 现场的现算结论；null 有两种情形且都如实——
     * 非 active（现场已收，无从现算）与检查本身失败（原因在 cleanDetail）。
     * 台账字段原样透出（台账是真相源，检查器不改写任何一列）。
     */
    app.get(
      '/api/tasks/:id/worktrees',
      wrap(async (req: Request, res: Response) => {
        const task = await taskService.get(String(req.params.id));
        const records = await worktrees.listByTask(task.id);
        const items = [];
        for (const record of records) {
          if (record.state !== 'active') {
            items.push({ ...record, clean: null, cleanDetail: null });
            continue;
          }
          const cleanliness = await worktrees.checkCleanliness(record.worktreePath);
          items.push(
            cleanliness.indeterminate
              ? { ...record, clean: null, cleanDetail: cleanliness.detail }
              : {
                  ...record,
                  clean: cleanliness.clean,
                  cleanDetail: cleanliness.clean ? null : cleanliness.detail,
                },
          );
        }
        res.json({ taskId: task.id, worktrees: items });
      }),
    );

    /**
     * worktree 对基线的差异：无 file = 变更清单（工作树对 baseCommit，
     * **含未提交变更**——检查器答的是"Agent 此刻改了什么"），带 file = 单文件 patch。
     *
     * 404 与 409 是两句不同的话：台账里根本没这个仓库（派单没带它）是 404；
     * 台账有、但现场已按清理档收掉（state 非 active）是 409——后者 GUI 要按
     * details.reason === 'worktree_unavailable' 判别并引导人去看台账留痕。
     */
    app.get(
      '/api/tasks/:id/worktrees/:repo/diff',
      wrap(async (req: Request, res: Response) => {
        const task = await taskService.get(String(req.params.id));
        const query = parseOrThrow(worktreeDiffQuerySchema, req.query, 'worktree 差异查询');
        const repoName = String(req.params.repo);
        const record = (await worktrees.listByTask(task.id)).find(
          (row) => row.repoName === repoName,
        );
        if (record === undefined) {
          throw new CoagentError(
            'not_found',
            `任务 ${task.id} 在仓库 "${repoName}" 没有 worktree 台账记录。` +
              `这个任务开过哪些现场，看 GET /api/tasks/${task.id}/worktrees。`,
            { details: { taskId: task.id, repoName } },
          );
        }
        if (record.state !== 'active') {
          throw new CoagentError(
            'conflict',
            `任务 ${task.id} 在仓库 "${repoName}" 的 worktree 现场已不在盘上` +
              `（state=${record.state}），差异无从现算。` +
              '分支若还留在源仓库里（清理不删分支），可在那里直接 git diff；' +
              '台账与清理留痕看 worktrees 端点。',
            {
              details: {
                reason: 'worktree_unavailable',
                taskId: task.id,
                repoName,
                state: record.state,
              },
            },
          );
        }
        if (query.file === undefined) {
          const summary = await worktrees.diffSummary({
            worktreePath: record.worktreePath,
            baseCommit: record.baseCommit,
          });
          res.json({
            taskId: task.id,
            repoName,
            base: record.baseCommit,
            files: summary.files,
            totalAdditions: summary.totalAdditions,
            totalDeletions: summary.totalDeletions,
          });
          return;
        }
        const { patch, truncated } = await worktrees.diffPatch({
          worktreePath: record.worktreePath,
          baseCommit: record.baseCommit,
          file: query.file,
        });
        res.json({
          taskId: task.id,
          repoName,
          base: record.baseCommit,
          file: query.file,
          patch,
          truncated,
        });
      }),
    );
  }

  // -------------------------------------------------------------------------
  // 会话（SPEC §4：一等线程对象）
  // -------------------------------------------------------------------------

  app.get(
    '/api/conversations',
    wrap(async (req: Request, res: Response) => {
      const query = parseOrThrow(listConversationsQuerySchema, req.query, '会话查询');
      const conversations = await taskService.listConversations(query.limit);
      res.json({ conversations, count: conversations.length });
    }),
  );

  app.post(
    '/api/conversations',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(createConversationSchema, req.body ?? {}, '会话');
      const conversation = await taskService.createConversation({
        title: input.title,
        ...(input.actor !== undefined ? { createdBy: input.actor } : {}),
        ...(input.participants !== undefined ? { participants: input.participants } : {}),
      });
      res.status(201).json(conversation);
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

  /** 会话线程 = 事件按 conversation_id 的投影（SPEC §7）。 */
  app.get(
    '/api/conversations/:id/events',
    wrap(async (req: Request, res: Response) => {
      const conversation = await taskService.getConversation(String(req.params.id));
      const query = parseOrThrow(conversationEventsQuerySchema, req.query, '会话线程查询');
      const events = await options.eventLog.query({ ...query, conversationId: conversation.id });
      res.json({ conversationId: conversation.id, events, count: events.length });
    }),
  );

  /**
   * 人在人机频道里说话（SPEC §4、§14 的澄清回合）。
   *
   * 内核会顺带把这句话投给线程上的 Agent 参与者（通常就是 Manager）——
   * 只落库不投递的话，人回答完澄清问题之后 Manager 永远不会醒过来。
   */
  app.post(
    '/api/conversations/:id/messages',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(conversationMessageSchema, req.body ?? {}, '消息');
      const conversation = await taskService.getConversation(String(req.params.id));
      const posted = await taskService.postConversationMessage({
        conversationId: conversation.id,
        text: input.text,
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });
      res.status(202).json({
        conversationId: conversation.id,
        eventId: posted.event.id,
        // 到底投给了谁必须回给客户端：一条没投出去的消息与一条已投递的消息
        // 在会话线程里长得一模一样（SPEC §13：不静默）
        deliveredTo: posted.deliveredTo,
      });
    }),
  );

  // -------------------------------------------------------------------------
  // 收件箱（SPEC §4：投影，不是真相源）
  // -------------------------------------------------------------------------

  app.get(
    '/api/inbox',
    wrap(async (req: Request, res: Response) => {
      const query = parseOrThrow(inboxQuerySchema, req.query, '收件箱查询');
      // 没有 cursor 的时候，省略 limit 就是“全部可达”；显式 limit 只是展示窗口。
      // 先在同一份完整投影上计数再裁窗口，避免 count 假装成总数。
      const allItems = await inbox.list(
        query.includeResolved === undefined
          ? {}
          : { includeResolved: query.includeResolved },
      );
      const items = query.limit === undefined ? allItems : allItems.slice(0, query.limit);
      res.json({ items, count: allItems.length });
    }),
  );

  /**
   * `:ref` 既可以是条目 id（evt_…），也可以是 `task:<任务 id>`。
   * 解析在内核（TaskService.getInboxItem），CLI 与 GUI 原样透传即可。
   */
  app.get(
    '/api/inbox/:id',
    wrap(async (req: Request, res: Response) => {
      const item = await taskService.getInboxItem(String(req.params.id));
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

  /**
   * 收件箱里有两族条目，approve/reject 对它们的含义不同（15 号票）：
   *
   *   - **任务验收条目** → 推任务状态机（submitted → completed / revision）；
   *   - **逐操作审批条目** → 放行或拒绝一个**正挂着的操作**，Agent 那一步立刻继续。
   *
   * 人不该被逼着先分辨自己面对的是哪一族——他看到的都是"收件箱里的一条待办"，
   * 动作也都是批或拒。所以这里先问审批服务一句；它返回 null 就走任务那条路。
   * 判"什么算审批条目"只有审批服务一个说法（见 ApprovalService.decideByInboxRef），
   * 在这里照着事件类型字符串再判一次的话，将来加第二种审批就会有一处漏改。
   */
  const decideApproval = async (
    ref: string,
    outcome: 'approved' | 'rejected',
    note: string | null,
  ): Promise<Record<string, unknown> | null> => {
    const settled = await options.approvals?.decideByInboxRef(ref, { outcome, note });
    if (settled === undefined || settled === null) return null;
    return {
      kind: 'approval',
      item: settled.item,
      outcome: settled.outcome,
      note: settled.note,
      // stale 必须如实回：内核重启过、或它早就超时收口了，此刻没有任何在飞的操作
      // 在等这个答复。不说的话人会以为自己刚放行了一个操作，而那个操作几小时前
      // 就被拒掉了。
      stale: settled.stale,
      message: settled.stale
        ? `这条审批已经没有在等的操作了（内核重启过，或它早已超时按拒绝收口）。` +
          `条目已从收件箱清掉，但 Agent 那一步**不会**因此继续。`
        : settled.outcome === 'approved'
          ? '已放行，该 Agent 的这一步操作正在继续。'
          : '已拒绝，该 Agent 会收到拒绝理由并可继续对话。',
    };
  };

  app.post(
    '/api/inbox/:id/approve',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(inboxApproveSchema, req.body ?? {}, '放行');
      const ref = String(req.params.id);
      const approval = await decideApproval(ref, 'approved', input.note ?? null);
      if (approval !== null) {
        res.json(approval);
        return;
      }
      const result = await taskService.approveInboxItem({
        itemRef: ref,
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
      const ref = String(req.params.id);
      const approval = await decideApproval(ref, 'rejected', input.reason);
      if (approval !== null) {
        res.json(approval);
        return;
      }
      const result = await taskService.rejectInboxItem({
        itemRef: ref,
        reason: input.reason,
      });
      res.json(result);
    }),
  );

  /**
   * 划掉一条观察者提醒（09 号票）。与 approve/reject 分开是刻意的：
   * 那两条会推动任务状态机，这条什么也不推，只是把提醒标成看过了。
   */
  app.post(
    '/api/inbox/:id/dismiss',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(inboxDismissSchema, req.body ?? {}, '划掉提醒');
      const result = await taskService.dismissInboxItem({
        itemRef: String(req.params.id),
        note: input.note ?? null,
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
