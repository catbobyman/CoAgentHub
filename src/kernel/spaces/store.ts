import { CoagentError } from '../../shared/errors.js';
import type { Queryable } from '../db/queryable.js';
import type { ReachabilitySpaceFact } from './reachability.js';
import {
  toSpaceKind,
  toSpaceMemberType,
  toSpaceOrigin,
  toSpaceStatus,
  toSpaceSubjectType,
  type SpaceKind,
  type SpaceMemberRef,
  type SpaceOrigin,
  type SpaceStatus,
  type SpaceSubjectType,
} from './state-machine.js';
import type {
  ListMembersPage,
  ListSpacesFilter,
  MemberCursor,
  SpaceMemberRecord,
  SpaceRecord,
} from './types.js';

/**
 * store 这一层的列表过滤条件。
 *
 * 与 {@link ListSpacesFilter} 只差一处：成员是**身份集合**而不是单个引用。
 * 一个 Agent 在成员表里可能以两种身份出现（`agent:<id>`，以及它所属团队的
 * `team:<name>`），"这个人在哪些空间里"必须把两者都算上。展开由服务层做
 * （它才认识 Agent 的团队归属），store 只管按集合查。
 */
export interface StoreListSpacesFilter extends Omit<ListSpacesFilter, 'member'> {
  members?: readonly SpaceMemberRef[];
}

/**
 * 把一组身份编成 `(member_type, member_id) IN (...)` 的 SQL 片段。
 *
 * 用元组 IN 而不是 `member_type = A AND member_id = B OR …`：后者的括号一旦
 * 写漏就会静默变成"任意 team 成员都算"，而那种越权可达是查不出来的。
 */
function memberTupleIn(
  members: readonly SpaceMemberRef[],
  alias: string,
  bind: (value: unknown) => string,
): string {
  const tuples = members.map((member) => `(${bind(member.type)}, ${bind(member.id)})`);
  return `(${alias}.member_type, ${alias}.member_id) IN (${tuples.join(', ')})`;
}

/**
 * collaboration_spaces / collaboration_space_members 的读写。
 *
 * ## 这里没有"直接设置状态"的方法，这是故意的
 *
 * 与 TaskStore / ProjectStore 完全同款：唯一的写状态入口是 {@link SpaceStore.transition}，
 * 它要求调用方给出**期望的当前状态**并做条件更新。于是合法性由状态机纯函数判定，
 * 并发下的丢失更新由 `WHERE status = $expected` 挡住。
 *
 * ## 这里也没有"覆盖整份成员名单"的方法
 *
 * 成员只能一个一个加、一个一个删（{@link SpaceStore.addMember} / {@link SpaceStore.removeMember}），
 * 每一次都带 `added_by`。给一个 `replaceMembers(ids[])` 会让审计失真：一次"把名单
 * 改成这样"的调用无法回答"是谁把张三踢出去的"，而人加的与 Agent 加的在事后排查时
 * 意义完全不同（票上第 11 条验收标准）。
 *
 * ## 计数走 SQL 聚合，枚举走 keyset 分页
 *
 * 本项目栽过四次（提交 b432014）：拿一个带 limit 的列表去"遍历"或"计数"，
 * 超过 limit 之后数字会静静地停住、遍历会静静地漏行，而且看不出它在说谎。
 * 所以 {@link SpaceStore.countMembers} 是 `COUNT(*)`，
 * {@link SpaceStore.listMembers} 是 keyset，{@link SpaceStore.allMembers} 把 keyset
 * 走到底而不是取一页就算完。
 */

interface SpaceRow {
  id: string;
  title: string;
  kind: string;
  origin: string;
  status: string;
  created_by: string;
  subject_type: string;
  subject_id: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MemberRow {
  member_type: string;
  member_id: string;
  added_by: string;
  added_at: Date | string;
}

const COLUMN_NAMES = [
  'id',
  'title',
  'kind',
  'origin',
  'status',
  'created_by',
  'subject_type',
  'subject_id',
  'created_at',
  'updated_at',
] as const;

const COLUMNS = COLUMN_NAMES.join(', ');
/** 同一份列清单加表别名，供带 JOIN / EXISTS 的查询用——手抄第二份必然与上面分叉。 */
const COLUMNS_AS_S = COLUMN_NAMES.map((name) => `s.${name}`).join(', ');

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

function toRecord(row: SpaceRow): SpaceRecord {
  return {
    id: row.id,
    title: row.title,
    kind: toSpaceKind(row.kind),
    origin: toSpaceOrigin(row.origin),
    status: toSpaceStatus(row.status),
    createdBy: row.created_by,
    subjectType: toSpaceSubjectType(row.subject_type),
    subjectId: row.subject_id,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function toMemberRecord(row: MemberRow): SpaceMemberRecord {
  return {
    type: toSpaceMemberType(row.member_type),
    id: row.member_id,
    addedBy: row.added_by,
    addedAt: toIso(row.added_at),
  };
}

export interface CreateSpaceInput {
  id: string;
  title: string;
  kind: SpaceKind;
  origin: SpaceOrigin;
  status: SpaceStatus;
  createdBy: string;
  subjectType: SpaceSubjectType;
  subjectId: string;
}

/** 成员枚举一页多少行。够大到一次问完常见空间，够小到不把整表拉进内存。 */
const MEMBER_PAGE_SIZE = 200;

/** Postgres 唯一约束冲突。 */
const isUniqueViolation = (error: unknown): boolean =>
  typeof (error as { code?: unknown })?.code === 'string' &&
  (error as { code: string }).code === '23505';

export class SpaceStore {
  constructor(private readonly db: Queryable) {}

  async create(input: CreateSpaceInput): Promise<SpaceRecord> {
    try {
      const { rows } = await this.db.query<SpaceRow>(
        `INSERT INTO collaboration_spaces
           (id, title, kind, origin, status, created_by, subject_type, subject_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING ${COLUMNS}`,
        [
          input.id,
          input.title,
          input.kind,
          input.origin,
          input.status,
          input.createdBy,
          input.subjectType,
          input.subjectId,
        ],
      );
      return toRecord(rows[0]!);
    } catch (error) {
      // 一个 subject 一个空间是 DB 唯一约束而不是"先查再建"：后者在并发下必然有窗口，
      // 而两个空间挂同一个任务的症状极难查——消息按其中一个投递，另一个的成员
      // 安静地什么都收不到。
      if (isUniqueViolation(error)) {
        throw new CoagentError(
          'conflict',
          `${input.subjectType} ${input.subjectId} 已经有一个协作空间了，不能再开第二个。`,
          { details: { subjectType: input.subjectType, subjectId: input.subjectId }, cause: error },
        );
      }
      throw error;
    }
  }

  async findById(id: string): Promise<SpaceRecord | null> {
    const { rows } = await this.db.query<SpaceRow>(
      `SELECT ${COLUMNS} FROM collaboration_spaces WHERE id = $1`,
      [id],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  async findBySubject(
    subjectType: SpaceSubjectType,
    subjectId: string,
  ): Promise<SpaceRecord | null> {
    const { rows } = await this.db.query<SpaceRow>(
      `SELECT ${COLUMNS} FROM collaboration_spaces
        WHERE subject_type = $1 AND subject_id = $2`,
      [subjectType, subjectId],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  async require(id: string): Promise<SpaceRecord> {
    const found = await this.findById(id);
    if (found === null) {
      throw new CoagentError('not_found', `找不到协作空间 "${id}"`, { details: { spaceId: id } });
    }
    return found;
  }

  /**
   * subject 的空间，**没有就报错**。
   *
   * 用在"往这条会话/任务里投递"的路径上：subject 存在而空间不存在意味着迁移或
   * 创建链条中间断过，那是必须吵闹地失败的数据不一致，不能退化成"当它没有成员"。
   */
  async requireBySubject(
    subjectType: SpaceSubjectType,
    subjectId: string,
  ): Promise<SpaceRecord> {
    const found = await this.findBySubject(subjectType, subjectId);
    if (found === null) {
      throw new CoagentError(
        'internal',
        `${subjectType} ${subjectId} 没有对应的协作空间——成员关系与对象出现了不一致，` +
          '请把这条错误连同守护进程日志一起报上来。',
        { details: { subjectType, subjectId } },
      );
    }
    return found;
  }

  async list(filter: StoreListSpacesFilter = {}): Promise<SpaceRecord[]> {
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const where: string[] = [];
    if (filter.kind !== undefined) where.push(`s.kind = ${bind(filter.kind)}`);
    if (filter.status !== undefined) where.push(`s.status = ${bind(filter.status)}`);
    if (filter.members !== undefined && filter.members.length > 0) {
      where.push(
        `EXISTS (SELECT 1 FROM collaboration_space_members m
                  WHERE m.space_id = s.id
                    AND ${memberTupleIn(filter.members, 'm', bind)})`,
      );
    }
    const order = filter.order ?? 'desc';
    if (filter.afterId !== undefined) {
      where.push(`s.id ${order === 'asc' ? '>' : '<'} ${bind(filter.afterId)}`);
    }
    const limit = Math.min(Math.max(1, filter.limit ?? 200), 1000);

    const { rows } = await this.db.query<SpaceRow>(
      `SELECT ${COLUMNS_AS_S} FROM collaboration_spaces s
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY s.id ${order === 'asc' ? 'ASC' : 'DESC'}
       LIMIT ${bind(limit)}`,
      params,
    );
    return rows.map(toRecord);
  }

  /**
   * 条件迁移：只有当前状态确实等于 `expected` 时才改。
   *
   * 返回 null 表示"行还在，但状态已经不是期望的那个了"——调用方据此报 conflict。
   */
  async transition(
    id: string,
    expected: SpaceStatus,
    to: SpaceStatus,
  ): Promise<SpaceRecord | null> {
    const { rows } = await this.db.query<SpaceRow>(
      `UPDATE collaboration_spaces SET status = $3, updated_at = now()
        WHERE id = $1 AND status = $2 RETURNING ${COLUMNS}`,
      [id, expected, to],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /**
   * 撤销一次“空间行已更新、状态事件未写入”的迁移。
   *
   * 与任务补偿一样，不拿 `updated_at` 当并发令牌（PG 微秒经 `Date`
   * 往返会丢精度）。空间除 status 外的字段均不可变，仍全部校验，
   * 避免在多进程写者已接管该行时覆盖新事实。
   */
  async restoreTransition(
    previous: SpaceRecord,
    expectedCurrent: SpaceRecord,
  ): Promise<SpaceRecord | null> {
    const { rows } = await this.db.query<SpaceRow>(
      `UPDATE collaboration_spaces
          SET status = $2,
              updated_at = $3
        WHERE id = $1
          AND status = $4
          AND title = $5
          AND kind = $6
          AND origin = $7
          AND created_by = $8
          AND subject_type = $9
          AND subject_id = $10
        RETURNING ${COLUMNS}`,
      [
        previous.id,
        previous.status,
        previous.updatedAt,
        expectedCurrent.status,
        expectedCurrent.title,
        expectedCurrent.kind,
        expectedCurrent.origin,
        expectedCurrent.createdBy,
        expectedCurrent.subjectType,
        expectedCurrent.subjectId,
      ],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /**
   * 加一个成员。返回 false 表示它本来就在里面（幂等，不报错）。
   *
   * 幂等而不是报冲突：把同一个 Agent 拉两次是极常见的手滑，而"它已经在里面了"
   * 与"加成功了"对调用方来说结果相同。**但返回值必须区分**，否则事件流里会出现
   * 两条"加入了"，人看到的是同一件事发生了两次。
   */
  async addMember(
    spaceId: string,
    member: SpaceMemberRef,
    addedBy: string,
  ): Promise<boolean> {
    const { rows } = await this.db.query<{ member_id: string }>(
      `INSERT INTO collaboration_space_members (space_id, member_type, member_id, added_by)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (space_id, member_type, member_id) DO NOTHING
       RETURNING member_id`,
      [spaceId, member.type, member.id, addedBy],
    );
    return rows.length > 0;
  }

  /** 移除一个成员。返回 false 表示它本来就不在里面。 */
  async removeMember(spaceId: string, member: SpaceMemberRef): Promise<boolean> {
    const { rows } = await this.db.query<{ member_id: string }>(
      `DELETE FROM collaboration_space_members
        WHERE space_id = $1 AND member_type = $2 AND member_id = $3
        RETURNING member_id`,
      [spaceId, member.type, member.id],
    );
    return rows.length > 0;
  }

  async findMember(
    spaceId: string,
    member: SpaceMemberRef,
  ): Promise<SpaceMemberRecord | null> {
    const { rows } = await this.db.query<MemberRow>(
      `SELECT member_type, member_id, added_by, added_at
         FROM collaboration_space_members
        WHERE space_id = $1 AND member_type = $2 AND member_id = $3`,
      [spaceId, member.type, member.id],
    );
    return rows.length > 0 ? toMemberRecord(rows[0]!) : null;
  }

  /**
   * 成员枚举，**keyset 分页**。
   *
   * 游标是主键的后两段 (member_type, member_id)，所以翻页既稳定又不漏行——
   * 用 OFFSET 的话，翻页过程中新加的成员会把后面的行往后挤。
   */
  async listMembers(
    spaceId: string,
    options: { after?: MemberCursor; limit?: number } = {},
  ): Promise<ListMembersPage> {
    const limit = Math.min(Math.max(1, options.limit ?? MEMBER_PAGE_SIZE), 1000);
    const params: unknown[] = [spaceId];
    let cursorClause = '';
    if (options.after !== undefined) {
      params.push(options.after.type, options.after.id);
      cursorClause = 'AND (member_type, member_id) > ($2, $3)';
    }
    params.push(limit + 1);
    const { rows } = await this.db.query<MemberRow>(
      `SELECT member_type, member_id, added_by, added_at
         FROM collaboration_space_members
        WHERE space_id = $1 ${cursorClause}
        ORDER BY member_type ASC, member_id ASC
        LIMIT $${params.length}`,
      params,
    );
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).map(toMemberRecord);
    const last = page[page.length - 1];
    return {
      members: page,
      nextCursor: hasMore && last !== undefined ? { type: last.type, id: last.id } : null,
    };
  }

  /**
   * 把成员**全部**取出来。
   *
   * 存在的理由：向下同步派生投影（`conversations.participants`）需要完整名单，
   * 而"拿一页当全部"正是本项目栽过四次的那个坑（提交 b432014）。所以这里把 keyset
   * 走到底，**没有截断**。页数上限只用来防止游标逻辑写错时无限循环，撞上就抛错
   * 而不是安静地返回半份名单。
   */
  async allMembers(spaceId: string): Promise<SpaceMemberRecord[]> {
    const all: SpaceMemberRecord[] = [];
    let cursor: MemberCursor | undefined;
    for (let page = 0; page < 10_000; page += 1) {
      const result = await this.listMembers(spaceId, {
        ...(cursor !== undefined ? { after: cursor } : {}),
        limit: MEMBER_PAGE_SIZE,
      });
      all.push(...result.members);
      if (result.nextCursor === null) return all;
      cursor = result.nextCursor;
    }
    throw new CoagentError(
      'internal',
      `枚举协作空间 ${spaceId} 的成员时页数超过上限，游标推进逻辑可能出了问题。`,
      { details: { spaceId, collected: all.length } },
    );
  }

  /** 成员数。**SQL 聚合**，不是 `listMembers().length`——理由见类注释。 */
  async countMembers(spaceId: string): Promise<number> {
    const { rows } = await this.db.query<{ count: string | number }>(
      'SELECT COUNT(*) AS count FROM collaboration_space_members WHERE space_id = $1',
      [spaceId],
    );
    return Number(rows[0]?.count ?? 0);
  }

  /** 按状态计数，供 `coagent status` 的工作台摘要。同样是 SQL 聚合。 */
  async countByStatus(): Promise<Record<string, number>> {
    const { rows } = await this.db.query<{ status: string; count: string | number }>(
      'SELECT status, COUNT(*) AS count FROM collaboration_spaces GROUP BY status',
    );
    const result: Record<string, number> = {};
    for (const row of rows) result[row.status] = Number(row.count);
    return result;
  }

  /**
   * 两个成员**共处**的全部空间，含已冻结的，按 id 升序（= 创建时间序）。
   *
   * 含冻结的是刻意的：可达性判定要能分出"压根没共处"与"共处但那条线程已收尾"，
   * 两者给调用方的指引完全不同（见 reachability.ts）。
   *
   * 一条自连接查完，不是"先列 A 的空间再列 B 的空间在内存里求交集"——后者要么
   * 带 limit（于是交集会静默漏），要么把两份全表拉进内存。
   *
   * 两边都收**身份集合**（05 号票）：一个 Agent 既可能自己是成员，也可能因为
   * 它所属团队被整个拉进来而是成员。少算后者的症状是"人明明把整个团队拉进来了、
   * 队员却收不到消息"。`DISTINCT` 是必须的——两边都以两种身份命中同一个空间时
   * 自连接会出重复行，而 `via` 与 `alsoIn` 会因此把同一个空间列两遍。
   */
  async sharedSpaces(
    a: readonly SpaceMemberRef[],
    b: readonly SpaceMemberRef[],
  ): Promise<ReachabilitySpaceFact[]> {
    if (a.length === 0 || b.length === 0) return [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const { rows } = await this.db.query<{
      id: string;
      title: string;
      kind: string;
      origin: string;
      status: string;
    }>(
      `SELECT DISTINCT s.id, s.title, s.kind, s.origin, s.status
         FROM collaboration_spaces s
         JOIN collaboration_space_members ma
           ON ma.space_id = s.id AND ${memberTupleIn(a, 'ma', bind)}
         JOIN collaboration_space_members mb
           ON mb.space_id = s.id AND ${memberTupleIn(b, 'mb', bind)}
        ORDER BY s.id ASC`,
      params,
    );
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      kind: toSpaceKind(row.kind),
      origin: toSpaceOrigin(row.origin),
      status: toSpaceStatus(row.status),
    }));
  }

  /**
   * 物理删除。**仅供创建链条失败时回滚**——正常业务里空间只冻结、不消失
   * （事件日志是永久的，可见范围也该可追溯）。起这个刺眼的名字就是为了让别处
   * 不敢随手调它。成员行由外键 ON DELETE CASCADE 带走。
   */
  async hardDeleteForRollback(id: string): Promise<void> {
    await this.db.query('DELETE FROM collaboration_spaces WHERE id = $1', [id]);
  }
}
