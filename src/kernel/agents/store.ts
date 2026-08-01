import { randomBytes } from 'node:crypto';
import type { Queryable } from '../db/queryable.js';
import { CoagentError } from '../../shared/errors.js';
import { newId } from '../../shared/ids.js';
import { teamLeaderConflict } from './types.js';
import type { AgentRecord, AgentState, CreateAgentInput, ListAgentsFilter } from './types.js';
import type { VendorId } from '../adapters/types.js';

/**
 * agents 表的读写。
 *
 * 与 event-log.ts 同款纪律：**列名下划线 ↔ 字段名小驼峰的转换只在这一个文件里做**，
 * 别处一律只见小驼峰。
 */

interface AgentRow {
  id: string;
  name: string;
  vendor: string;
  role: string;
  cwd: string;
  state: string;
  session_id: string | null;
  session_established: boolean;
  model: string | null;
  system_prompt: string | null;
  team_id: string | null;
  project_id: string | null;
  resume_attempts: number | string;
  last_error: string | null;
  delivered_seq: number | string;
  last_active_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `id, name, vendor, role, cwd, state, session_id, session_established,
       model, system_prompt, team_id, project_id, resume_attempts, last_error,
       delivered_seq, last_active_at, created_at, updated_at`;

/**
 * MCP 工具面的调用者凭据（SPEC §10）。
 *
 * **刻意不放进 {@link AgentRecord}**：AgentRecord 会被 `GET /api/agents/:ref` 原样
 * 序列化给客户端，凭据跟着一起出现在 `coagent agent list --json` 里毫无必要。
 * 需要它的只有两处——建 Agent 时写一份、MCP 端点按它反查身份——都在本文件内。
 */
function newMcpToken(): string {
  return randomBytes(24).toString('base64url');
}

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

/** Postgres 唯一约束冲突（23505）。pg 与 PGlite 都把它放在 error.code 上。 */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

function managerConflict(existing: AgentRecord): CoagentError {
  return new CoagentError(
    'conflict',
    `Manager 是 Workspace 单例（SPEC §5），已经有一个了：「${existing.name}」（${existing.id}）。` +
      `要换掉它请先删除或停用现有的那个；只是想唤醒它用 \`coagent agent wake ${existing.name}\`。`,
    { details: { role: 'manager', agentId: existing.id, name: existing.name } },
  );
}

function toRecord(row: AgentRow): AgentRecord {
  return {
    id: row.id,
    name: row.name,
    vendor: row.vendor as VendorId,
    role: row.role as AgentRecord['role'],
    cwd: row.cwd,
    state: row.state as AgentState,
    sessionId: row.session_id,
    sessionEstablished: row.session_established === true,
    model: row.model,
    systemPrompt: row.system_prompt,
    teamId: row.team_id,
    projectId: row.project_id,
    resumeAttempts: Number(row.resume_attempts),
    lastError: row.last_error,
    // BIGINT 在 pg 驱动里回来是字符串，在 PGlite 里是 number —— 两边都收敛为 number
    deliveredSeq: Number(row.delivered_seq),
    lastActiveAt: toIso(row.last_active_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export class AgentStore {
  constructor(private readonly db: Queryable) {}

  /**
   * 建记录。`cwd` 在这里重新收回到**必填**：家目录默认值是监督者的决定，
   * 落到存储层时 cwd 必须已经是确定的最终值（它一旦写进去就没有更新通道）。
   *
   * `id` 通常由本层生成；监督者在"默认 per-Agent 家目录"路径上需要先知道 id
   * 才能拼出家目录路径（<agents>/<agentId>/），那种情况由调用方传入。
   */
  async create(
    input: CreateAgentInput & { cwd: string; sessionId: string; id?: string },
  ): Promise<AgentRecord> {
    const existing = await this.findByName(input.name);
    if (existing !== null) {
      throw new CoagentError(
        'conflict',
        `已存在名为 "${input.name}" 的 Agent（${existing.id}）。名称要唯一，否则 agent:<name> 有歧义。`,
        { details: { name: input.name, agentId: existing.id } },
      );
    }

    const role = input.role ?? 'worker';
    // Manager 是 Workspace 单例（SPEC §5）。数据库唯一索引是真正的执法者
    // （并发下服务层的"先查再建"必然有窗口），这里先查一次只为把它翻译成人话——
    // 直接冒出来的会是一句 duplicate key value violates unique constraint。
    if (role === 'manager') {
      const existing = await this.findManager();
      if (existing !== null) throw managerConflict(existing);
    }
    // 同款：一个团队一个活着的 Leader（迁移 009 的唯一索引在执法，这里只翻译成人话）
    if (role === 'leader' && input.teamId) {
      const live = await this.liveLeadersOf(input.teamId);
      if (live.length > 0) throw teamLeaderConflict(input.teamId, live);
    }

    let rows: AgentRow[];
    try {
      ({ rows } = await this.db.query<AgentRow>(
        `INSERT INTO agents
         (id, name, vendor, role, cwd, state, session_id, session_established,
          model, system_prompt, team_id, project_id, mcp_token)
       VALUES ($1,$2,$3,$4,$5,$6,$7,false,$8,$9,$10,$11,$12)
       RETURNING ${COLUMNS}`,
        [
          input.id ?? newId('agent'),
          input.name,
          input.vendor,
          role,
          input.cwd,
          'sleeping',
          input.sessionId,
          input.model ?? null,
          input.systemPrompt ?? null,
          input.teamId ?? null,
          input.projectId ?? null,
          newMcpToken(),
        ],
      ));
    } catch (error) {
      if (role === 'manager' && isUniqueViolation(error)) {
        const existing = await this.findManager();
        if (existing !== null) throw managerConflict(existing);
      }
      if (role === 'leader' && input.teamId && isUniqueViolation(error)) {
        const live = await this.liveLeadersOf(input.teamId);
        if (live.length > 0) throw teamLeaderConflict(input.teamId, live);
      }
      throw error;
    }
    return toRecord(rows[0]!);
  }

  /**
   * 一个团队里**活着的** Leader（SPEC §5：一个团队一个 Leader）。
   *
   * 判据与迁移 009 的唯一索引逐字一致（`role = 'leader' AND state <> 'disabled'`）——
   * 两处分叉的话，这里查得到而索引拦不住（或反过来）都只会在运行时出现，
   * 而症状是"报错说已经有 Leader 了，可我一个都看不见"。
   *
   * **不带 limit**：它的用途是判"有没有"与拼一句错误信息，拿一页去数是本项目的红线。
   * 一个团队的活 Leader 至多一个，这里返回列表只是为了把索引失效那种异常状态如实说出来。
   */
  async liveLeadersOf(teamId: string): Promise<AgentRecord[]> {
    const { rows } = await this.db.query<AgentRow>(
      `SELECT ${COLUMNS} FROM agents
        WHERE team_id = $1 AND role = 'leader' AND state <> 'disabled'
        ORDER BY id ASC`,
      [teamId],
    );
    return rows.map(toRecord);
  }

  /** 当前的 Manager（SPEC §5 单例）；没有就是 null。 */
  async findManager(): Promise<AgentRecord | null> {
    const { rows } = await this.db.query<AgentRow>(
      `SELECT ${COLUMNS} FROM agents WHERE role = 'manager' ORDER BY id ASC LIMIT 1`,
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /** 按 MCP 凭据反查 Agent。认不出返回 null——调用方必须拒绝，不能默认成某个 Agent。 */
  async findByMcpToken(token: string): Promise<AgentRecord | null> {
    if (token === '') return null;
    const { rows } = await this.db.query<AgentRow>(
      `SELECT ${COLUMNS} FROM agents WHERE mcp_token = $1`,
      [token],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /** 取该 Agent 的 MCP 凭据，用于构造注入给它的 --mcp-config。 */
  async mcpTokenOf(agentId: string): Promise<string> {
    const { rows } = await this.db.query<{ mcp_token: string }>(
      'SELECT mcp_token FROM agents WHERE id = $1',
      [agentId],
    );
    if (rows.length === 0) {
      throw new CoagentError('agent_not_found', `找不到 Agent "${agentId}"`, {
        details: { agentId },
      });
    }
    return rows[0]!.mcp_token;
  }

  async findById(id: string): Promise<AgentRecord | null> {
    const { rows } = await this.db.query<AgentRow>(
      `SELECT ${COLUMNS} FROM agents WHERE id = $1`,
      [id],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /** 按 id 取，找不到就抛。与 {@link resolve} 的区别是它不接受名称。 */
  async require(id: string): Promise<AgentRecord> {
    const found = await this.findById(id);
    if (found === null) {
      throw new CoagentError('agent_not_found', `找不到 Agent "${id}"`, { details: { agentId: id } });
    }
    return found;
  }

  async findByName(name: string): Promise<AgentRecord | null> {
    const { rows } = await this.db.query<AgentRow>(
      `SELECT ${COLUMNS} FROM agents WHERE name = $1`,
      [name],
    );
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }

  /**
   * 按 id 或名称解析（SPEC §13：名称仅作便利别名）。
   *
   * 先按 id 再按名称，找不到抛 `agent_not_found`——SPEC §10 点名要求的专用码，
   * CLI 据此得到退出码 3。
   */
  async resolve(idOrName: string): Promise<AgentRecord> {
    const found = (await this.findById(idOrName)) ?? (await this.findByName(idOrName));
    if (found === null) {
      throw new CoagentError('agent_not_found', `找不到 Agent "${idOrName}"（按 id 与名称都查过了）`, {
        details: { ref: idOrName },
      });
    }
    return found;
  }

  async list(filter: ListAgentsFilter = {}): Promise<AgentRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filter.state !== undefined) where.push(`state = ${bind(filter.state)}`);
    if (filter.role !== undefined) where.push(`role = ${bind(filter.role)}`);
    if (filter.vendor !== undefined) where.push(`vendor = ${bind(filter.vendor)}`);
    if (filter.teamId !== undefined) where.push(`team_id = ${bind(filter.teamId)}`);
    if (filter.projectId !== undefined) where.push(`project_id = ${bind(filter.projectId)}`);

    const { rows } = await this.db.query<AgentRow>(
      `SELECT ${COLUMNS} FROM agents
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id ASC`,
      params,
    );
    return rows.map(toRecord);
  }

  /**
   * 局部更新**非状态字段**。只写传进来的字段，updated_at 自动推进。
   *
   * `state` 刻意不在这里（沿用任务域与项目域的同一条纪律）：状态只能经
   * {@link transitionState} 的**条件更新**改动，绕过状态判定就写不进去。
   * 留一个"直接设状态"的口子的代价，在任务域已经付过一次——每个写入点各带一套
   * "什么时候能改成什么"，最后谁也说不清真状态是什么。
   */
  async update(
    id: string,
    patch: Partial<
      Pick<
        AgentRecord,
        | 'sessionId'
        | 'sessionEstablished'
        | 'resumeAttempts'
        | 'lastError'
        | 'model'
        | 'deliveredSeq'
      >
    > & { touchActive?: boolean },
  ): Promise<AgentRecord> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };

    if (patch.deliveredSeq !== undefined) sets.push(`delivered_seq = ${bind(patch.deliveredSeq)}`);
    if (patch.touchActive === true) sets.push('last_active_at = now()');
    if (patch.sessionId !== undefined) sets.push(`session_id = ${bind(patch.sessionId)}`);
    if (patch.sessionEstablished !== undefined)
      sets.push(`session_established = ${bind(patch.sessionEstablished)}`);
    if (patch.resumeAttempts !== undefined)
      sets.push(`resume_attempts = ${bind(patch.resumeAttempts)}`);
    if (patch.lastError !== undefined) sets.push(`last_error = ${bind(patch.lastError)}`);
    if (patch.model !== undefined) sets.push(`model = ${bind(patch.model)}`);
    sets.push('updated_at = now()');

    const { rows } = await this.db.query<AgentRow>(
      `UPDATE agents SET ${sets.join(', ')} WHERE id = ${bind(id)} RETURNING ${COLUMNS}`,
      params,
    );
    if (rows.length === 0) {
      throw new CoagentError('agent_not_found', `找不到 Agent "${id}"`, { details: { agentId: id } });
    }
    return toRecord(rows[0]!);
  }

  /**
   * 单调推进消息消费游标。
   *
   * 急停会把当时仍待投递的消息整体作废，而正常投递也会推进同一游标；两条路径
   * 可以并发，因此必须在 SQL 内取 GREATEST。先读后写或普通 update 都可能让较晚
   * 的旧写把游标倒退，导致已经取消的消息在守护重启后复活。
   */
  async advanceDeliveredSeq(id: string, deliveredSeq: number): Promise<AgentRecord> {
    const { rows } = await this.db.query<AgentRow>(
      `UPDATE agents
          SET delivered_seq = GREATEST(delivered_seq, $2), updated_at = now()
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id, deliveredSeq],
    );
    if (rows.length === 0) {
      throw new CoagentError('agent_not_found', `找不到 Agent "${id}"`, {
        details: { agentId: id },
      });
    }
    return toRecord(rows[0]!);
  }

  /**
   * 状态迁移的**唯一**写入口：带 expected 的条件更新。
   *
   * 返回 null 表示"读到判定之间状态被别人改了"（并发的休眠 / 停用 / 崩溃重试），
   * 调用方必须把它当成一次没发生的迁移，而不是当成成功。
   *
   * `from` 是允许的当前状态集合而不是单个值：`active → active` 这类"确认在跑"的
   * 幂等迁移是合法的（进程重启后重新落 active），列举出来比在调用方写 if 更清楚。
   *
   * `lastError` 可选：迁移的同时把"为什么"记下来。清零重试计数刻意**不**在这里
   * 顺带做——那是 wake 与"回合成功"两条路径各自的语义，塞进这个方法会让调用方
   * 以为每次迁移都会清零。
   */
  async transitionState(
    id: string,
    from: readonly AgentState[],
    to: AgentState,
    options: { lastError?: string | null } = {},
  ): Promise<AgentRecord | null> {
    const sets = ['state = $2', 'updated_at = now()'];
    const params: unknown[] = [id, to];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (options.lastError !== undefined) sets.push(`last_error = ${bind(options.lastError)}`);

    let rows: AgentRow[];
    try {
      ({ rows } = await this.db.query<AgentRow>(
        `UPDATE agents SET ${sets.join(', ')}
       WHERE id = $1 AND state = ANY(${bind([...from])})
       RETURNING ${COLUMNS}`,
        params,
      ));
    } catch (error) {
      // 从 disabled 迁出来时会撞上「一个团队一个活着的 Leader」那条唯一索引
      // （迁移 009）。这一档必须翻译成人话：这里恰恰是最容易走到的那条路——
      // 服务层拒绝第二个 Leader 时给的建议就是"先 disable 现有的再起新的"，
      // 于是 disable L1 → 起 L2 → **enable L1** 这个序列由错误信息本身教出来。
      // 不翻译的话，人在最后一步收到的是一句 duplicate key value violates…
      if (!isUniqueViolation(error)) throw error;
      const current = await this.findById(id);
      if (current?.role === 'leader' && current.teamId) {
        const live = (await this.liveLeadersOf(current.teamId)).filter((a) => a.id !== id);
        if (live.length > 0) throw teamLeaderConflict(current.teamId, live);
      }
      throw error;
    }
    return rows.length > 0 ? toRecord(rows[0]!) : null;
  }
}
