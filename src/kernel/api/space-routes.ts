import type { Express, Request, Response } from 'express';
import { CoagentError } from '../../shared/errors.js';
import { ACTOR_HUMAN } from '../events/types.js';
import type { EventLog } from '../events/event-log.js';
import type { CollaborationSpaceService } from '../spaces/service.js';
import { formatMemberRef, parseMemberRef } from '../spaces/state-machine.js';
import {
  addSpaceMemberSchema,
  createSpaceSchema,
  listSpaceMembersQuerySchema,
  listSpacesQuerySchema,
  parseOrThrow,
  reachabilityQuerySchema,
  removeSpaceMemberSchema,
  spaceDetailQuerySchema,
  spaceTransitionSchema,
} from './schemas.js';

/**
 * 协作空间的 REST 面（24 号票；SPEC §13：CLI 与 GUI 共享同一套 Kernel API）。
 *
 * ## 这里没有"设置成员名单"的端点，也没有"改状态"的端点
 *
 * 成员只能一个一个加/删（`POST|DELETE /members`），每次都带 actor 进事件与成员行——
 * 一次 `PUT {members: [...]}` 无法回答"是谁把张三踢出去的"，而人加的与 Agent 加的
 * 在事后排查时意义完全不同（票上第 11 条验收标准）。
 *
 * 状态只能经 `/freeze`、`/unfreeze` 迁移，两者都落在领域服务的状态机上。
 *
 * ## 也没有"编辑底层 allowlist"的端点，这是本票的红线
 *
 * `conversations.participants` 是成员表的派生投影。给它开一个编辑入口会立刻造出
 * 第二个权威——正是 AgentTeams allowlist 漂移的根因。要改可见范围只有这一条路：
 * 改协作空间的成员。
 */
export interface SpaceRoutesOptions {
  spaceService: CollaborationSpaceService;
  eventLog: EventLog;
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

export function registerSpaceRoutes(app: Express, options: SpaceRoutesOptions): void {
  const { spaceService, wrap } = options;

  app.get(
    '/api/spaces',
    wrap(async (req: Request, res: Response) => {
      const query = parseOrThrow(listSpacesQuerySchema, req.query, '协作空间查询');
      const spaces = await spaceService.list({
        ...(query.kind !== undefined ? { kind: query.kind } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.member !== undefined ? { member: parseMemberRef(query.member) } : {}),
        ...(query.afterId !== undefined ? { afterId: query.afterId } : {}),
        ...(query.order !== undefined ? { order: query.order } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
      res.json({ spaces, count: spaces.length });
    }),
  );

  /**
   * 人的编排入口：建一个协作空间并把 Agent 拉进来。
   *
   * **人无边界**——可以跨项目、跨团队拉任何 Agent。这不是应急入口，而是项目初衷
   * （用户定案：「人可以把不同 agent 拉进来，自己组建一套 agent 团队，这是人类需要
   * 有的权利」）。所以这里刻意没有任何"只能拉同项目的人"之类的校验。
   */
  app.post(
    '/api/spaces',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(createSpaceSchema, req.body ?? {}, '协作空间');
      const created = await spaceService.createConversationSpace({
        title: input.title,
        createdBy: input.actor ?? ACTOR_HUMAN,
        ...(input.members !== undefined
          ? { members: input.members.map((ref) => parseMemberRef(ref)) }
          : {}),
        idempotencyKey: input.idempotencyKey ?? null,
      });
      const detail = await spaceService.detail(created.space.id);
      res.status(201).json({ ...detail, conversation: created.conversation });
    }),
  );

  /**
   * 可达性：这两位能不能互相发消息（21 号票的判定同款，同一个函数）。
   *
   * 挂成一条端点是因为"消息为什么没送到"会是最常问的问题之一，而让人自己比对
   * 两份空间列表等于把判定逻辑复制到人的脑子里，复制品迟早与内核不一致。
   *
   * **必须注册在 `/:ref` 之前**：express 按注册顺序匹配，反过来的话
   * `reachability` 会被当成一个空间引用，报出一句与真实原因毫无关系的"找不到空间"。
   */
  app.get(
    '/api/spaces/reachability',
    wrap(async (req: Request, res: Response) => {
      const query = parseOrThrow(reachabilityQuerySchema, req.query, '可达性查询');
      const result = await spaceService.reachabilityBetween({
        from: parseMemberRef(query.from),
        to: parseMemberRef(query.to),
      });
      res.json(result);
    }),
  );

  /**
   * `:ref` 既是空间 id（`spc_…`），也可以是它锚定的对象
   * （`conversation:cnv_…` / `task:tsk_…` / `project:prj_…`）。
   * 解析在内核（{@link CollaborationSpaceService.resolve}），CLI 与 GUI 原样透传。
   */
  app.get(
    '/api/spaces/:ref',
    wrap(async (req: Request, res: Response) => {
      const query = parseOrThrow(spaceDetailQuerySchema, req.query, '协作空间详情查询');
      const detail = await spaceService.detail(
        String(req.params.ref),
        query.memberLimit ?? undefined,
      );
      res.json(detail);
    }),
  );

  /** 成员枚举：**keyset 分页**，不是"这就是全部"。走完要靠 nextCursor 继续问。 */
  app.get(
    '/api/spaces/:ref/members',
    wrap(async (req: Request, res: Response) => {
      const query = parseOrThrow(listSpaceMembersQuerySchema, req.query, '成员查询');
      if ((query.afterType === undefined) !== (query.afterId === undefined)) {
        throw new CoagentError(
          'invalid_request',
          'keyset 游标要成对给：afterType 与 afterId 必须同时出现（它们是主键的后两段）。',
          { details: { afterType: query.afterType ?? null, afterId: query.afterId ?? null } },
        );
      }
      const space = await spaceService.resolve(String(req.params.ref));
      const page = await spaceService.listMembers(space.id, {
        ...(query.afterType !== undefined && query.afterId !== undefined
          ? { after: { type: query.afterType, id: query.afterId } }
          : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
      // 总数走 SQL 聚合，不是 members.length——后者在成员超过一页之后会静静地说谎
      const memberCount = await spaceService.countMembers(space.id);
      res.json({ spaceId: space.id, ...page, memberCount });
    }),
  );

  app.post(
    '/api/spaces/:ref/members',
    wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(addSpaceMemberSchema, req.body ?? {}, '加成员');
      const result = await spaceService.addMember({
        spaceRef: String(req.params.ref),
        member: parseMemberRef(input.member),
        actor: input.actor ?? ACTOR_HUMAN,
        note: input.note ?? null,
      });
      res.status(result.added ? 201 : 200).json({
        spaceId: result.space.id,
        member: formatMemberRef(result.member),
        // 幂等命中（本来就在里面）与真的加进去了必须分得开：事件流里只有后者会多一行
        added: result.added,
        memberCount: result.memberCount,
      });
    }),
  );

  app.delete(
    '/api/spaces/:ref/members/:member',
    wrap(async (req: Request, res: Response) => {
      // DELETE 的请求体不是所有客户端都会发，所以 actor/note 也接受查询串
      const input = parseOrThrow(
        removeSpaceMemberSchema,
        Object.keys(req.body ?? {}).length > 0 ? req.body : req.query,
        '移除成员',
      );
      const result = await spaceService.removeMember({
        spaceRef: String(req.params.ref),
        member: parseMemberRef(decodeURIComponent(String(req.params.member))),
        actor: input.actor ?? ACTOR_HUMAN,
        note: input.note ?? null,
      });
      res.json({
        spaceId: result.space.id,
        member: formatMemberRef(result.member),
        removed: result.removed,
        memberCount: result.memberCount,
      });
    }),
  );

  for (const trigger of ['freeze', 'unfreeze'] as const) {
    app.post(
      `/api/spaces/:ref/${trigger}`,
      wrap(async (req: Request, res: Response) => {
        const input = parseOrThrow(
          spaceTransitionSchema,
          req.body ?? {},
          trigger === 'freeze' ? '冻结' : '解冻',
        );
        const space = await spaceService[trigger]({
          spaceRef: String(req.params.ref),
          actor: input.actor ?? ACTOR_HUMAN,
          note: input.note ?? null,
        });
        res.json(space);
      }),
    );
  }

  /**
   * 显式挡住"直接改成员名单 / 直接改状态"的意图。
   *
   * 不加这条的话它们会落到兜底的 404「未知接口」，而 404 读起来像"这个功能还没做"，
   * 于是下一个人就会去把它做出来——而那恰恰是本票要根除的第二个权威。
   */
  for (const method of ['patch', 'put'] as const) {
    app[method]('/api/spaces/:ref', () => {
      throw new CoagentError(
        'invalid_request',
        '协作空间不支持整体改写。成员请逐个 `POST|DELETE /api/spaces/:ref/members`' +
          '（每次都记下是谁改的）；状态请用 `POST /api/spaces/:ref/freeze|unfreeze`。',
      );
    });
    app[method]('/api/spaces/:ref/members', () => {
      throw new CoagentError(
        'invalid_request',
        '成员名单不支持整体覆盖：那样就没法回答"是谁把某个成员移出去的"。' +
          '请逐个 `POST /api/spaces/:ref/members` 或 `DELETE /api/spaces/:ref/members/:member`。',
      );
    });
  }
}
