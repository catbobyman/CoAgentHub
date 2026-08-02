import type { Express, Request, Response } from 'express';
import { CoagentError } from '../../shared/errors.js';
import { ACTOR_HUMAN } from '../events/types.js';
import type { EventLog } from '../events/event-log.js';
import type { ProjectDagObserver } from '../observers/plan-observer.js';
import type { ProjectService } from '../projects/service.js';
import type { ProjectRecord } from '../projects/types.js';
import {
  completeProjectSchema,
  createProjectSchema,
  listProjectsQuerySchema,
  parseOrThrow,
  projectDetailQuerySchema,
  projectEventsQuerySchema,
  projectTransitionSchema,
  setProjectLeaderSchema,
  updateProjectSchema,
} from './schemas.js';

/**
 * 项目的 REST 面（SPEC §4、§12.2、§13）。
 *
 * **这里没有"设置项目状态"的端点，这是故意的**——与任务面同一条边界：
 * 状态迁移只能经 {@link ProjectService} 的那几个方法。开一个能直写 status 的
 * `PATCH` 就等于给状态机开了一扇不过状态机的后门，而绕过它只是一次 curl 的距离。
 * `PATCH /api/projects/:ref` 确实存在，但它只改属性（goal / strict / planPath）。
 *
 * 16/17 号票的 GUI 从这里取数据：
 *   - 左树的项目列表 → `GET /api/projects`
 *   - B 型执行驾驶舱 → `GET /api/projects/:ref`（含任务、会话、最近活动）
 *   - 项目详情页的「活动」标签 → `GET /api/projects/:ref/events`（= 按 project_id 投影）
 */
export interface ProjectRoutesOptions {
  projectService: ProjectService;
  /**
   * 项目 DAG 观察者（09 号票）。给了才挂 `GET /api/projects/:ref/dag`。
   *
   * 可选而不是必填：REST 层本来就是"给了哪个域就挂哪些端点"的装配方式
   * （见 server.ts 的 taskService/projectService）。缺了的症状是端点 404，
   * 而不是端点在但永远返回空图——后者才是会骗人的那种。
   */
  dagObserver?: ProjectDagObserver;
  eventLog: EventLog;
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

export function registerProjectRoutes(app: Express, options: ProjectRoutesOptions): void {
  const { projectService, dagObserver, wrap } = options;

  const ref = (req: Request): string => String(req.params.ref);

  /** 迁移端点的公共形状：解析目标 → 调领域服务 → 回新记录。 */
  const transition = (
    action: (input: {
      projectId: string;
      actor: string;
      note: string | null;
      idempotencyKey: string | null;
    }) => Promise<ProjectRecord>,
    what: string,
  ) =>
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(projectTransitionSchema, req.body ?? {}, what);
      // 先按 id 或名称解析：`coagent project pause 结算` 与 GUI 传 id 走同一条路
      const project = await projectService.resolve(ref(req));
      const updated = await action({
        projectId: project.id,
        actor: input.actor ?? ACTOR_HUMAN,
        note: input.note ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      });
      res.json(updated);
    });

  // -------------------------------------------------------------------------
  // 列表与创建
  // -------------------------------------------------------------------------

  app.get(
    '/api/projects',
    wrap(async (req: Request, res: Response) => {
      const filter = parseOrThrow(listProjectsQuerySchema, req.query, '项目查询');
      const projects = await projectService.list(filter);
      res.json({ projects, count: projects.length });
    }),
  );

  /**
   * 建项目。**直接创建与升格是同一个端点**（SPEC §4）：给了 `from` 就走
   * `promoteToProject`，它内部调的还是 `createProject`——三面共用一份创建逻辑。
   */
  app.post(
    '/api/projects',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(createProjectSchema, req.body ?? {}, '项目');
      const common = {
        name: input.name,
        goal: input.goal ?? null,
        createdBy: input.actor ?? ACTOR_HUMAN,
        leaderAgentId: input.leaderAgentId ?? null,
        ...(input.strict !== undefined ? { strict: input.strict } : {}),
        planPath: input.planPath ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      };
      const project =
        input.from === undefined
          ? await projectService.createProject({
              ...common,
              ...(input.activate !== undefined ? { activate: input.activate } : {}),
            })
          : await projectService.promoteToProject({ ...common, from: input.from });
      res.status(201).json(project);
    }),
  );

  // -------------------------------------------------------------------------
  // 单个项目
  // -------------------------------------------------------------------------

  /** `:ref` 既可以是项目 id（prj_…），也可以是项目名（SPEC §13：名称是便利别名）。 */
  app.get(
    '/api/projects/:ref',
    wrap(async (req: Request, res: Response) => {
      const query = parseOrThrow(projectDetailQuerySchema, req.query, '项目详情查询');
      const detail = await projectService.detail(ref(req), query.activityLimit ?? 20);
      // 项目本体的字段摊平在顶层（与 GET /api/tasks/:id 同款形状），
      // 关联数据挂在旁边——GUI 的驾驶舱一次请求就能画出整页。
      res.json({
        ...detail.project,
        tasks: detail.tasks,
        taskCountByStatus: detail.taskCountByStatus,
        conversationIds: detail.conversationIds,
        activity: detail.activity,
      });
    }),
  );

  /** 项目活动流 = 事件按 project_id 的投影（SPEC §7、§12.2）。 */
  app.get(
    '/api/projects/:ref/events',
    wrap(async (req: Request, res: Response) => {
      const project = await projectService.resolve(ref(req));
      const query = parseOrThrow(projectEventsQuerySchema, req.query, '项目活动流查询');
      const events = await options.eventLog.query({ ...query, projectId: project.id });
      res.json({ projectId: project.id, events, count: events.length });
    }),
  );

  /**
   * 改属性：goal / strict / plan.md 路径。
   *
   * 显式挡住"顺手把 status 也改了"的意图：strict 校验本来就会拒掉未知字段，
   * 但那句"未知字段 status"会让人以为拼错了名字，而真相是这个字段**被设计排除**。
   */
  app.patch(
    '/api/projects/:ref',
    wrap(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if ('status' in body) {
        throw new CoagentError(
          'invalid_request',
          '项目状态不能直接改写（SPEC §4：状态机入库，只能经受控入口迁移）。' +
            '用 `coagent project pause|resume|archive`，或 POST /api/projects/:ref/{resume,pause,complete,archive}。',
          { details: { field: 'status' } },
        );
      }
      const input = parseOrThrow(updateProjectSchema, body, '项目属性');
      const project = await projectService.resolve(ref(req));
      const updated = await projectService.update({
        projectId: project.id,
        actor: input.actor ?? ACTOR_HUMAN,
        ...(input.goal !== undefined ? { goal: input.goal } : {}),
        ...(input.strict !== undefined ? { strict: input.strict } : {}),
        ...(input.planPath !== undefined ? { planPath: input.planPath } : {}),
      });
      res.json(updated);
    }),
  );

  /** 换 / 删 Leader（SPEC §4：换/删 Leader 项目仍在）。 */
  app.post(
    '/api/projects/:ref/leader',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(setProjectLeaderSchema, req.body ?? {}, '项目 Leader');
      const project = await projectService.resolve(ref(req));
      const updated = await projectService.setLeader({
        projectId: project.id,
        leaderAgentId: input.leaderAgentId,
        actor: input.actor ?? ACTOR_HUMAN,
      });
      res.json(updated);
    }),
  );

  // -------------------------------------------------------------------------
  // 状态迁移（SPEC §4 的状态机，人与 GUI 的入口）
  // -------------------------------------------------------------------------

  /**
   * `resume` 同时覆盖"启动"（draft → active）与"恢复"（paused → active）。
   *
   * 对外只有一个动词是因为 SPEC §13 的命令面就只列了 `resume`，而对人来说
   * "让它跑起来"确实是同一件事；事件里仍然分得清是哪一种（见 ProjectService.activate）。
   */
  app.post('/api/projects/:ref/resume', transition((i) => projectService.activate(i), '启动项目'));
  app.post('/api/projects/:ref/pause', transition((i) => projectService.pause(i), '暂停项目'));
  app.post('/api/projects/:ref/archive', transition((i) => projectService.archive(i), '归档项目'));

  app.post(
    '/api/projects/:ref/complete',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(completeProjectSchema, req.body ?? {}, '项目收工');
      const project = await projectService.resolve(ref(req));
      const updated = await projectService.complete({
        projectId: project.id,
        actor: input.actor ?? ACTOR_HUMAN,
        note: input.note ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        ...(input.force !== undefined ? { force: input.force } : {}),
      });
      res.json(updated);
    }),
  );

  /**
   * 项目 DAG（09 号票；SPEC §8.5 第 1 件感知事：GUI 可视化）。
   *
   * 走的是 `observe` 而不是纯读的 `view`——**读取即校验**：这一次调用同时完成
   * "算出当前图"与"把新出现的问题发成事件"。分开的话，一个从没被 Agent 回合
   * 碰过的项目（比如人在外部编辑器里改了 plan.md）就永远不会产生警告，
   * 而 GUI 上明明画着那个环。
   */
  if (dagObserver !== undefined) {
    app.get(
      '/api/projects/:ref/dag',
      wrap(async (req: Request, res: Response) => {
        const project = await projectService.resolve(ref(req));
        res.json(await dagObserver.observe(project));
      }),
    );
  }

  /**
   * 显式挡住 PUT。
   *
   * 不加这条的话它会落到兜底的 404「未知接口」，而 404 读起来像"这个功能还没做"，
   * 于是下一个人就会去把它做出来——做出来的多半是一个能整体覆盖项目行的端点，
   * 那正好绕过状态机。
   */
  app.put('/api/projects/:ref', () => {
    throw new CoagentError(
      'invalid_request',
      '项目不支持整体覆盖（那会绕过状态机，SPEC §4）。' +
        '改属性用 PATCH /api/projects/:ref（goal / strict / planPath），' +
        '改状态用 POST /api/projects/:ref/{resume,pause,complete,archive}。',
    );
  });
}
