import { type Express, type Request, type Response } from 'express';
import type { AgentSupervisor } from '../agents/supervisor.js';
import type { EventLog } from '../events/event-log.js';
import {
  agentLogsQuerySchema,
  agentMessageSchema,
  createAgentSchema,
  emptyBodySchema,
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
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

export function registerAgentRoutes(app: Express, options: AgentRoutesOptions): void {
  const { supervisor, eventLog, wrap } = options;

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
}
