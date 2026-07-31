import { CoagentError } from '../../shared/errors.js';
// 只取类型（编译后完全擦除，不构成运行时依赖）。抄一份状态取值的话，
// 任务域加一个状态时这里不会跟着改，症状是某一类未收尾任务从提示词里静默消失。
import type { TaskStatus } from '../tasks/state-machine.js';
import type { DynamicContext, DynamicSpaceFact, DynamicTaskFact } from './dynamic.js';

/**
 * 把动态层要的事实从三个领域里收集起来（05 号票；SPEC §9.2 第三层）。
 *
 * ## 为什么它是一个独立文件，而不是 daemon.ts 里的一段闭包
 *
 * 因为它有真实的判断要做：哪些事实查不到时该降级、列表被截断时该说什么、
 * 团队资产读不进来时提示词里该写什么。这些判断值得单测，而 daemon.ts 里的
 * 闭包只能靠起一整个内核来验。
 *
 * ## 依赖靠**结构化窄接口**，不 import 那三个服务
 *
 * 这样单测里传三个字面量对象就能跑（不必造库、不必造文件），也保证这一层
 * 拿不到那三个域的任何写入能力——它只查。
 *
 * ## 每一处失败都降级 + 留话，绝不整段消失
 *
 * 一个"团队块凭空消失"的提示词会让 Agent 以为自己是独立 Worker，然后自己找活干。
 * 所以任何一路查失败都落进 {@link DynamicContext.notes}，由渲染器写进提示词。
 */

/**
 * 把一次失败说成一句人（和模型）看得懂的话。
 *
 * **刻意不走 `toCoagentError`**：那个函数把非 CoagentError 一律折成
 * "内核内部错误，详情见守护进程日志"——那是给 REST 响应用的措辞，用在这里等于
 * 告诉 Agent "出了点事，去看你根本读不到的日志"。这一段的唯一用处就是让它知道
 * 缺的是什么，所以原始 message 必须留着。
 */
function describeFailure(error: unknown): string {
  if (error instanceof CoagentError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/** 一次最多在提示词里列多少条（频道、任务各自）。超了如实说"还有更多"。 */
const MAX_LISTED = 20;

export interface DynamicAgentFact {
  id: string;
  name: string;
  role: string;
  cwd: string;
  teamId: string | null;
}

export interface DynamicTeamSource {
  roster(teamName: string): Promise<{
    team: { name: string; title: string; repos: readonly { name: string; path: string; exists: boolean }[] };
    members: ReadonlyArray<{
      member: { name: string; role: string; vendor: string; description: string | null };
      instances: ReadonlyArray<{ id: string; name: string; state: string }>;
    }>;
    unmatched: ReadonlyArray<{ id: string; name: string; state: string }>;
  }>;
}

export interface DynamicSpaceSource {
  spacesForMember(
    member: { type: 'agent'; id: string },
    options: { limit: number },
  ): Promise<ReadonlyArray<{ id: string; title: string; kind: string; status: string }>>;
}

export interface DynamicTaskSource {
  list(filter: {
    assigneeAgentId: string;
    statuses: readonly TaskStatus[];
    order: 'asc' | 'desc';
    limit: number;
  }): Promise<ReadonlyArray<{ id: string; title: string; status: string }>>;
}

export interface DynamicFactSources {
  teams: DynamicTeamSource;
  spaces: DynamicSpaceSource;
  tasks: DynamicTaskSource;
}

/**
 * 还没收尾的任务：**含 `submitted`**。
 *
 * 少了它，一个刚提交完就被重启的 Worker 在提示词里看到"你手上没活"，
 * 而它的活正卡在验收那一环——最可能的反应是把同一件事再做一遍。
 */
const UNFINISHED_STATUSES: readonly TaskStatus[] = [
  'assigned',
  'in_progress',
  'revision',
  'blocked',
  'paused',
  'submitted',
];

export async function buildDynamicContext(
  agent: DynamicAgentFact,
  sources: DynamicFactSources,
): Promise<DynamicContext | undefined> {
  const notes: string[] = [];

  let team: DynamicContext['team'] = null;
  if (agent.teamId !== null && agent.teamId.trim() !== '') {
    try {
      const roster = await sources.teams.roster(agent.teamId);
      team = {
        name: roster.team.name,
        title: roster.team.title,
        members: roster.members.map((entry) => ({
          name: entry.member.name,
          role: entry.member.role,
          vendor: entry.member.vendor,
          description: entry.member.description,
          // 一个成员位可能起了多个实例；名单里报第一个，其余靠 unmatched 那条注意
          agentName: entry.instances[0]?.name ?? null,
          state: entry.instances[0]?.state ?? null,
          isYou: entry.instances.some((instance) => instance.id === agent.id),
        })),
        repos: roster.team.repos.map((repo) => ({
          name: repo.name,
          path: repo.path,
          exists: repo.exists,
        })),
      };
      const extras = roster.members.flatMap((entry) => entry.instances.slice(1));
      if (extras.length > 0) {
        notes.push(
          `这个团队里有 ${extras.length} 个同一成员位的额外实例（${extras
            .map((instance) => instance.name)
            .join('、')}），名单里每个成员位只列了第一个。`,
        );
      }
      if (roster.unmatched.length > 0) {
        notes.push(
          `团队里还有 ${roster.unmatched.length} 个 Agent 对不上任何模板成员位` +
            `（${roster.unmatched.map((instance) => instance.name).join('、')}）——` +
            '它们多半是手写身份起出来的，也在这个团队里干活。',
        );
      }
    } catch (error) {
      // 团队目录被删/被改坏时，绝不悄悄把团队块抹掉
      notes.push(
        `平台没能读到你所属团队「${agent.teamId}」的资产：${describeFailure(error)}` +
          ' 你仍然属于这个团队，只是这次拿不到成员名单。',
      );
    }
  }

  let spaces: DynamicSpaceFact[] = [];
  try {
    // 多问一条：只有拿到 MAX_LISTED + 1 才知道"还有更多"。用恰好 MAX_LISTED
    // 去判断的话，正好这么多条时会误报被截断。
    const found = await sources.spaces.spacesForMember(
      { type: 'agent', id: agent.id },
      { limit: MAX_LISTED + 1 },
    );
    spaces = found.slice(0, MAX_LISTED).map((space) => ({
      id: space.id,
      title: space.title,
      kind: space.kind,
      status: space.status,
    }));
    if (found.length > MAX_LISTED) {
      notes.push(`你在的协作空间超过 ${MAX_LISTED} 个，上面只列了一部分。`);
    }
  } catch (error) {
    notes.push(`平台没能查到你在哪些协作空间里：${describeFailure(error)}`);
  }

  let openTasks: DynamicTaskFact[] = [];
  try {
    const found = await sources.tasks.list({
      assigneeAgentId: agent.id,
      statuses: UNFINISHED_STATUSES,
      // 升序：卡住的多半是老的（同 monitor.ts 的理由）。截断时该留下的是老的那些。
      order: 'asc',
      limit: MAX_LISTED + 1,
    });
    openTasks = found.slice(0, MAX_LISTED).map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
    }));
    if (found.length > MAX_LISTED) {
      notes.push(`你名下未收尾的任务超过 ${MAX_LISTED} 个，上面只列了最早的那些。`);
    }
  } catch (error) {
    notes.push(`平台没能查到你名下的任务：${describeFailure(error)}`);
  }

  const context: DynamicContext = {
    self: { name: agent.name, role: agent.role, cwd: agent.cwd },
    team,
    spaces,
    openTasks,
    notes,
  };
  // 什么事实都没有（独立 Worker、没进空间、手上没活、也没出错）就不注入这一层：
  // 给它一段"你的团队：（无）"只是白烧 token，还会让模型以为这是异常状态。
  if (team === null && spaces.length === 0 && openTasks.length === 0 && notes.length === 0) {
    return undefined;
  }
  return context;
}
