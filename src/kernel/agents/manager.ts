import { CoagentError } from '../../shared/errors.js';
import type { VendorId } from '../adapters/types.js';
import type { AgentRecord, CreateAgentInput, ListAgentsFilter } from './types.js';

/**
 * Manager —— Workspace 单例（SPEC §5）。
 *
 * ## 为什么它值得一个自己的服务，而不是"role=manager 的普通 Agent"
 *
 * 因为"单例"是一条**领域规则**，得有唯一一处执法。三个入口会想创建它：
 * `coagent manager init`、REST `POST /api/manager`、以及将来 GUI 的"启用 Manager"。
 * 三处各写一遍"先查有没有再建"，并发下会建出两个 Manager，而两个 Manager 的症状
 * 极难查——人机频道的消息只投给其中一个，另一个照样能派单验收，两边各说各话
 * 且都"看起来正常"。所以：
 *
 *   1. 数据库有唯一索引兜底（迁移 004），并发也建不出第二个；
 *   2. 这里把唯一索引的报错翻译成一句人话，并给出"现有的那个是谁"。
 *
 * ## 为什么不自动创建
 *
 * 创建 Manager = 拉起一个真实 CLI 进程并开始烧订阅额度（SPEC §2 约束 2：额度是
 * 一等故障态）。这一步必须是人显式同意的。因此 `coagent do` 的行为是
 * **"有 Manager 就走 Manager，没有就直派 Worker 并说明原因"**，而不是替人建一个。
 */

/** Manager 默认长这样。vendor 固定 Claude Code —— SPEC §5：唯一支持审批回调的 CLI。 */
export interface ManagerDefaults {
  name: string;
  vendor: VendorId;
  /** 工作目录（SPEC §2 约束 4：resume 必回原目录），默认 ~/.coagenthub/manager */
  cwd: string;
  model?: string | null;
}

export const MANAGER_ROLE = 'manager' as const;
export const DEFAULT_MANAGER_NAME = 'manager';

/**
 * Manager 服务需要的 Agent 注册能力。
 *
 * 刻意只声明用得到的三件事而不是直接依赖 AgentSupervisor：测试里不必伪造一个
 * 会真的拉子进程的监督者，10 号票改 Agent 生命周期时这里也不受牵连。
 */
export interface ManagerRegistry {
  list(filter: ListAgentsFilter): Promise<AgentRecord[]>;
  create(input: CreateAgentInput): Promise<AgentRecord>;
}

export interface EnsureManagerInput {
  name?: string;
  vendor?: VendorId;
  cwd?: string;
  model?: string | null;
  systemPrompt?: string | null;
  /** 默认 true：Manager 是常驻角色（SPEC §5、§6），建完就把进程拉起来 */
  autoStart?: boolean;
}

export interface ManagerService {
  /** 当前的 Manager；没有就是 null。 */
  find(): Promise<AgentRecord | null>;
  /** 取 Manager，没有则报可操作的前置依赖错误。 */
  require(): Promise<AgentRecord>;
  /** 幂等地保证 Manager 存在。已存在则原样返回（created: false），不改它的配置。 */
  ensure(input?: EnsureManagerInput): Promise<{ agent: AgentRecord; created: boolean }>;
  defaults: ManagerDefaults;
}

export const MANAGER_MISSING_HINT =
  '当前 Workspace 还没有 Manager。用 `coagent manager init` 创建它（Workspace 单例，默认 Claude Code）。';

export function createManagerService(options: {
  registry: ManagerRegistry;
  defaults: ManagerDefaults;
  onLog?: (message: string) => void;
}): ManagerService {
  const { registry, defaults } = options;

  const find = async (): Promise<AgentRecord | null> => {
    const found = await registry.list({ role: MANAGER_ROLE });
    // 唯一索引保证最多一条；真出现多条属于数据损坏，取 id 最小那条并如实记日志，
    // 绝不静默地"随便挑一个"——那会让两个 Manager 的分裂表现为间歇性怪事。
    if (found.length > 1) {
      options.onLog?.(
        `数据异常：库里有 ${found.length} 个 Manager（${found.map((a) => a.name).join('、')}），` +
          '已按 id 取第一个。Manager 是 Workspace 单例，请删除多余的。',
      );
    }
    return found[0] ?? null;
  };

  return {
    defaults,
    find,

    async require(): Promise<AgentRecord> {
      const manager = await find();
      if (manager === null) {
        throw new CoagentError('precondition_failed', MANAGER_MISSING_HINT, {
          details: { role: MANAGER_ROLE },
        });
      }
      return manager;
    },

    async ensure(input: EnsureManagerInput = {}): Promise<{ agent: AgentRecord; created: boolean }> {
      const existing = await find();
      if (existing !== null) return { agent: existing, created: false };

      try {
        const agent = await registry.create({
          name: input.name ?? defaults.name,
          vendor: input.vendor ?? defaults.vendor,
          cwd: input.cwd ?? defaults.cwd,
          role: MANAGER_ROLE,
          model: input.model ?? defaults.model ?? null,
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          // Manager 是常驻角色：建完就起进程，人机频道的第一条消息不必先等冷启动
          autoStart: input.autoStart ?? true,
        });
        options.onLog?.(`Manager「${agent.name}」已就绪（${agent.vendor}，cwd=${agent.cwd}）`);
        return { agent, created: true };
      } catch (error) {
        // 并发下另一个调用抢先建成了：那正是我们想要的结果，回放它而不是报冲突。
        const raced = await find();
        if (raced !== null) return { agent: raced, created: false };
        throw error;
      }
    },
  };
}
