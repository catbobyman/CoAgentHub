import { type Express, type Request, type Response } from 'express';
import { CoagentError } from '../../shared/errors.js';
import type { AgentSupervisor } from '../agents/supervisor.js';
import type { ManagerService } from '../agents/manager.js';
import { MANAGER_MISSING_HINT } from '../agents/manager.js';
import type { EventLog } from '../events/event-log.js';
import {
  agentDisableSchema,
  agentEnableSchema,
  agentLogsQuerySchema,
  agentMessageSchema,
  createAgentSchema,
  emptyBodySchema,
  ensureManagerSchema,
  listAgentsQuerySchema,
  parseOrThrow,
} from './schemas.js';

/**
 * Agent 的 REST 面（SPEC §13：CLI 与 GUI 共享同一套 Kernel API）。
 *
 * CLI 的 `agent create|list|show|logs`、`say agent:<id>` 全部落在这些端点上，
 * 16 号票的 GUI 也用同一批——CLI 绝不直连数据库。
 *
 * 与 01 号票同款纪律：所有 schema 一律 .strict()，未知字段与未知查询参数报错而不是忽略。
 */
export interface AgentRoutesOptions {
  supervisor: AgentSupervisor;
  eventLog: EventLog;
  /** Manager 单例服务（SPEC §5）；给了才挂 /api/manager 那一组 */
  managerService?: ManagerService;
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

export function registerAgentRoutes(app: Express, options: AgentRoutesOptions): void {
  const { supervisor, eventLog, wrap } = options;

  /**
   * Manager 单例（SPEC §5）。
   *
   * **路由必须在 `/api/agents/:ref` 之前注册**——express 按注册顺序匹配，
   * 顺序反了的话 `/api/manager` 仍然能工作（不同前缀），但把它放在这里
   * 同时也是在说：Manager 不是"某个 agent"，它是 Workspace 的一个装置。
   */
  if (options.managerService !== undefined) {
    const managerService = options.managerService;

    app.get(
      '/api/manager',
      wrap(async (_req: Request, res: Response) => {
        const manager = await managerService.find();
        if (manager === null) {
          throw new CoagentError('not_found', MANAGER_MISSING_HINT, {
            details: { defaults: managerService.defaults },
          });
        }
        res.json({ ...manager, pid: supervisor.processIdOf(manager.id) });
      }),
    );

    /** 幂等：已存在就原样返回（created: false），不改它的配置。 */
    app.post(
      '/api/manager',
      wrap(async (req: Request, res: Response) => {
        const input = parseOrThrow(ensureManagerSchema, req.body ?? {}, 'Manager');
        const { agent, created } = await managerService.ensure(input);
        res
          .status(created ? 201 : 200)
          .json({ ...agent, created, pid: supervisor.processIdOf(agent.id) });
      }),
    );
  }

  app.post(
    '/api/agents',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(createAgentSchema, req.body, 'Agent');
      const agent = await supervisor.create(input);
      res.status(201).json(agent);
    }),
  );

  app.get(
    '/api/agents',
    wrap(async (req: Request, res: Response) => {
      const filter = parseOrThrow(listAgentsQuerySchema, req.query, 'Agent 查询');
      const agents = await supervisor.list(filter);
      res.json({ agents, count: agents.length });
    }),
  );

  app.get(
    '/api/agents/:ref',
    wrap(async (req: Request, res: Response) => {
      const agent = await supervisor.get(String(req.params.ref));
      res.json({ ...agent, pid: supervisor.processIdOf(agent.id) });
    }),
  );

  /**
   * Agent 的事件流。
   *
   * 这就是"事件只存一份、各视图按字段过滤投影"（SPEC §7）在 Agent 视角的投影，
   * 不是另一份日志——`coagent agent logs` 与 `coagent watch agent:<id>` 看到的是
   * 同一批行，只是一个查历史一个订实时。
   */
  app.get(
    '/api/agents/:ref/logs',
    wrap(async (req: Request, res: Response) => {
      const agent = await supervisor.get(String(req.params.ref));
      const query = parseOrThrow(agentLogsQuerySchema, req.query, 'Agent 日志查询');
      const events = await eventLog.query({ ...query, agentId: agent.id });
      res.json({ agentId: agent.id, events, count: events.length });
    }),
  );

  app.post(
    '/api/agents/:ref/messages',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(agentMessageSchema, req.body, '消息');
      const agent = await supervisor.send(String(req.params.ref), input);
      res.status(202).json({ agentId: agent.id, state: agent.state, accepted: true });
    }),
  );

  app.post(
    '/api/agents/:ref/sleep',
    wrap(async (req: Request, res: Response) => {
      parseOrThrow(emptyBodySchema, req.body ?? {}, '请求');
      const agent = await supervisor.sleep(String(req.params.ref));
      res.json(agent);
    }),
  );

  app.post(
    '/api/agents/:ref/wake',
    wrap(async (req: Request, res: Response) => {
      parseOrThrow(emptyBodySchema, req.body ?? {}, '请求');
      const agent = await supervisor.wake(String(req.params.ref));
      res.json({ ...agent, pid: supervisor.processIdOf(agent.id) });
    }),
  );

  /**
   * 显式停用 / 启用（SPEC §6 的 Disabled 态）。
   *
   * 与 sleep/wake 是**两组不同的动作**，不是同一组的别名：睡着的会被下一条消息
   * 唤醒，停用的不会。没有这两个端点的话 §6 的三态就少一态，人想让某个 Agent
   * 彻底别动只能把它删掉。
   */
  app.post(
    '/api/agents/:ref/disable',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(agentDisableSchema, req.body ?? {}, '请求');
      const agent = await supervisor.disable(String(req.params.ref), input.reason ?? null);
      res.json(agent);
    }),
  );

  app.post(
    '/api/agents/:ref/enable',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(agentEnableSchema, req.body ?? {}, '请求');
      const agent = await supervisor.enable(String(req.params.ref), {
        ...(input.start !== undefined ? { start: input.start } : {}),
      });
      res.json({ ...agent, pid: supervisor.processIdOf(agent.id) });
    }),
  );
}
