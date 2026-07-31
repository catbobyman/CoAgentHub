import { CoagentError } from '../../shared/errors.js';
import type { AgentSupervisor } from '../agents/supervisor.js';
import type { EventLog } from '../events/event-log.js';
import type { ProjectService } from '../projects/service.js';
import type { TeamAssetLookup } from '../teams/types.js';
import type { TaskService } from '../tasks/service.js';
import type { ListTasksFilter, TaskRecord } from '../tasks/types.js';

export const EMERGENCY_EVENT_TYPES = {
  stopped: 'emergency.stop.completed',
} as const;

export type EmergencyTarget =
  | { type: 'task'; ref: string }
  | { type: 'project'; ref: string }
  | { type: 'team'; ref: string }
  | { type: 'agent'; ref: string }
  | { type: 'all' };

const TARGET_TYPES = ['task', 'project', 'team', 'agent'] as const;

/** CLI/REST 共用的 `type:ref` 解析；all 必须走显式 `--all` / `all:true`。 */
export function parseEmergencyTarget(value: string): Exclude<EmergencyTarget, { type: 'all' }> {
  const separator = value.indexOf(':');
  const type = value.slice(0, separator);
  const ref = separator < 0 ? '' : value.slice(separator + 1).trim();
  if (!TARGET_TYPES.includes(type as (typeof TARGET_TYPES)[number]) || ref === '') {
    throw new CoagentError(
      'invalid_request',
      `急停目标必须是 task:<id> / project:<id或名称> / team:<名称> / agent:<id或名称>；实得 "${value}"。`,
      { details: { target: value, allowedTypes: [...TARGET_TYPES] } },
    );
  }
  return { type: type as (typeof TARGET_TYPES)[number], ref };
}

export interface EmergencyStopRequest {
  target: EmergencyTarget;
  actor: string;
  reason?: string | null;
}

export interface EmergencyStopSummary {
  target: EmergencyTarget;
  actor: string;
  reason: string | null;
  pausedTaskIds: string[];
  stoppedAgentIds: string[];
  failures: EmergencyStopFailure[];
  counts: {
    pausedTasks: number;
    stoppedAgents: number;
  };
}

export interface EmergencyStopFailure {
  kind: 'agent' | 'task' | 'scope';
  id: string;
  message: string;
}

export interface EmergencyServiceOptions {
  eventLog: EventLog;
  tasks: Pick<TaskService, 'get' | 'list' | 'pause'>;
  projects: Pick<ProjectService, 'resolve'>;
  teams: TeamAssetLookup;
  agents: Pick<AgentSupervisor, 'get' | 'list' | 'emergencyStopMany'>;
}

const ACTIVE_TASK_STATUSES = ['assigned', 'in_progress'] as const;
const EMERGENCY_SCOPE_STATUSES = ['assigned', 'in_progress', 'paused'] as const;
const TASK_PAGE_SIZE = 200;

interface ResolvedScope {
  tasks: TaskRecord[];
  extraAgentIds: string[];
  correlation: {
    taskId?: string;
    projectId?: string;
    teamId?: string;
    agentId?: string;
  };
}

/**
 * 人类范围急停的唯一编排入口。
 *
 * 这里不判断“谁算人”。所有调用都先用空目标穿过 AgentSupervisor 的中断闸门，
 * 再改任务状态；这样既不会复制权限判据，也不会让越权请求先暂停一半任务。
 */
export class EmergencyService {
  constructor(private readonly options: EmergencyServiceOptions) {}

  async stop(request: EmergencyStopRequest): Promise<EmergencyStopSummary> {
    const reason = request.reason ?? null;
    await this.options.agents.emergencyStopMany([], { actor: request.actor, reason });

    const scope = await this.resolveScope(request.target);
    const execution = await this.processClosure(request.target, scope, request.actor, reason);

    const summary: EmergencyStopSummary = {
      target: request.target,
      actor: request.actor,
      reason,
      pausedTaskIds: execution.paused.map((item) => item.id),
      stoppedAgentIds: execution.stopped.map((agent) => agent.id),
      failures: execution.failures,
      counts: {
        pausedTasks: execution.paused.length,
        stoppedAgents: execution.stopped.length,
      },
    };
    await this.options.eventLog.append({
      type: EMERGENCY_EVENT_TYPES.stopped,
      actor: request.actor,
      ...scope.correlation,
      payload: { ...summary },
    });
    if (summary.failures.length > 0) {
      throw new CoagentError(
        'internal',
        `急停已停止 ${summary.counts.stoppedAgents} 个 Agent、暂停 ${summary.counts.pausedTasks} 个任务，但有 ${summary.failures.length} 项失败。`,
        { details: { summary } },
      );
    }
    return summary;
  }

  /**
   * 进程是按 Agent 而不是按 Task 停的。一个命中范围的 Agent 若还承接范围外活动
   * 任务，物理停进程后那些任务也不可能继续；因此一并暂停，避免数据库留下
   * “仍运行”而实际已停的假状态。`all` 已经是全集，不必再展开。
   */
  private async processClosure(
    target: EmergencyTarget,
    scope: ResolvedScope,
    actor: string,
    reason: string | null,
  ): Promise<{
    paused: TaskRecord[];
    stopped: Awaited<ReturnType<AgentSupervisor['emergencyStopMany']>>;
    failures: EmergencyStopFailure[];
  }> {
    const tasksById = new Map(scope.tasks.map((task) => [task.id, task]));
    const knownAgentIds = new Set([
      ...scope.extraAgentIds,
      ...this.uniqueAssignees(scope.tasks),
    ]);
    const handledAgentIds = new Set<string>();
    const failedStopAgentIds = new Set<string>();
    const attemptedTaskIds = new Set<string>();
    const pausedById = new Map<string, TaskRecord>();
    const stoppedById = new Map<
      string,
      Awaited<ReturnType<AgentSupervisor['emergencyStopMany']>>[number]
    >();
    const failures: EmergencyStopFailure[] = [];

    for (;;) {
      // 项目/团队范围不是一次性快照：把操作期间新增或改派进范围的任务继续并入闭包。
      let refreshed: ResolvedScope;
      try {
        refreshed = await this.resolveScope(target);
      } catch (error) {
        failures.push(
          this.failure(
            'scope',
            target.type === 'all' ? 'all' : `${target.type}:${target.ref}`,
            error,
          ),
        );
        break;
      }
      for (const task of refreshed.tasks) {
        tasksById.set(task.id, task);
        if (task.assigneeAgentId !== null) knownAgentIds.add(task.assigneeAgentId);
      }
      for (const agentId of refreshed.extraAgentIds) knownAgentIds.add(agentId);

      // 已停 Agent 若被在途消息重新唤醒，重新纳入本轮停止集合。
      for (const agentId of knownAgentIds) {
        if (!handledAgentIds.has(agentId) || failedStopAgentIds.has(agentId)) continue;
        try {
          if ((await this.options.agents.get(agentId)).state === 'active') {
            handledAgentIds.delete(agentId);
          }
        } catch (error) {
          failedStopAgentIds.add(agentId);
          failures.push(this.failure('agent', agentId, error));
        }
      }

      const pendingAgentIds = [...knownAgentIds]
        .filter(
          (agentId) =>
            !handledAgentIds.has(agentId) && !failedStopAgentIds.has(agentId),
        )
        .sort();
      for (const agentId of pendingAgentIds) handledAgentIds.add(agentId);

      // 急停的关键顺序：先让命中的进程停止，再修改任务状态。
      const stopResults = await Promise.allSettled(
        pendingAgentIds.map((agentId) =>
          this.options.agents.emergencyStopMany([agentId], { actor, reason }),
        ),
      );
      for (let index = 0; index < stopResults.length; index += 1) {
        const agentId = pendingAgentIds[index]!;
        const result = stopResults[index]!;
        if (result.status === 'rejected') {
          failedStopAgentIds.add(agentId);
          failures.push(this.failure('agent', agentId, result.reason));
          continue;
        }
        const stopped = result.value[0];
        if (stopped === undefined) {
          failedStopAgentIds.add(agentId);
          failures.push(this.failure('agent', agentId, new Error('急停未返回目标 Agent')));
          continue;
        }
        stoppedById.set(stopped.id, stopped);
      }

      // 一个进程可能承接范围外任务；停止它后把这些任务也纳入闭包。
      const taskResults = await Promise.allSettled(
        pendingAgentIds.map((agentId) =>
          this.listTasks({ assigneeAgentId: agentId }, EMERGENCY_SCOPE_STATUSES),
        ),
      );
      for (let index = 0; index < taskResults.length; index += 1) {
        const agentId = pendingAgentIds[index]!;
        const result = taskResults[index]!;
        if (result.status === 'rejected') {
          failures.push(this.failure('agent', agentId, result.reason));
          continue;
        }
        for (const task of result.value) {
          tasksById.set(task.id, task);
          if (task.assigneeAgentId !== null) knownAgentIds.add(task.assigneeAgentId);
        }
      }

      const pendingTasks = [...tasksById.values()]
        .filter(
          (task) =>
            this.isPausable(task) &&
            !attemptedTaskIds.has(task.id) &&
            (task.assigneeAgentId === null || !failedStopAgentIds.has(task.assigneeAgentId)),
        )
        .sort((left, right) => left.id.localeCompare(right.id));
      if (pendingAgentIds.length === 0 && pendingTasks.length === 0) break;

      for (const task of pendingTasks) {
        attemptedTaskIds.add(task.id);
        try {
          const paused = await this.options.tasks.pause({
            taskId: task.id,
            actor,
            note: reason === null ? '应急停止' : `应急停止：${reason}`,
            notifyAssignee: false,
          });
          tasksById.set(paused.id, paused);
          pausedById.set(paused.id, paused);
          if (paused.assigneeAgentId !== null) knownAgentIds.add(paused.assigneeAgentId);
        } catch (error) {
          let current: TaskRecord | null = null;
          try {
            current = await this.options.tasks.get(task.id);
            tasksById.set(current.id, current);
            if (current.assigneeAgentId !== null) knownAgentIds.add(current.assigneeAgentId);
          } catch {
            // 原始 pause 错误才是本操作的根因；读取失败不覆盖它。
          }
          if (current?.status === 'paused') pausedById.set(current.id, current);
          failures.push(this.failure('task', task.id, error));
        }
      }
    }

    return {
      paused: [...pausedById.values()].sort((left, right) => left.id.localeCompare(right.id)),
      stopped: [...stoppedById.values()].sort((left, right) => left.id.localeCompare(right.id)),
      failures,
    };
  }

  private async resolveScope(target: EmergencyTarget): Promise<ResolvedScope> {
    if (target.type === 'task') {
      const task = await this.options.tasks.get(target.ref);
      const inEmergencyScope = EMERGENCY_SCOPE_STATUSES.includes(
        task.status as (typeof EMERGENCY_SCOPE_STATUSES)[number],
      );
      return {
        tasks: inEmergencyScope ? [task] : [],
        extraAgentIds: [],
        correlation: { taskId: task.id },
      };
    }

    if (target.type === 'project') {
      const project = await this.options.projects.resolve(target.ref);
      const activeAgents = await this.options.agents.list({
        state: 'active',
        projectId: project.id,
      });
      return {
        tasks: await this.listTasks({ projectId: project.id }, EMERGENCY_SCOPE_STATUSES),
        extraAgentIds: activeAgents.map((agent) => agent.id),
        correlation: { projectId: project.id },
      };
    }

    if (target.type === 'team') {
      const teamId = await this.options.teams.requireTeamName(target.ref);
      const activeAgents = await this.options.agents.list({ state: 'active', teamId });
      return {
        tasks: await this.listTasks({ teamId }, EMERGENCY_SCOPE_STATUSES),
        extraAgentIds: activeAgents.map((agent) => agent.id),
        correlation: { teamId },
      };
    }

    if (target.type === 'agent') {
      const agent = await this.options.agents.get(target.ref);
      return {
        tasks: await this.listTasks(
          { assigneeAgentId: agent.id },
          EMERGENCY_SCOPE_STATUSES,
        ),
        // agent 范围即便当前没有任务也必须把目标进程停下。
        extraAgentIds: [agent.id],
        correlation: { agentId: agent.id },
      };
    }

    if (target.type === 'all') {
      const activeAgents = await this.options.agents.list({ state: 'active' });
      return {
        tasks: await this.listTasks({}, ACTIVE_TASK_STATUSES),
        extraAgentIds: activeAgents.map((agent) => agent.id),
        correlation: {},
      };
    }

    const unreachable: never = target;
    throw new CoagentError('internal', `未处理的急停范围：${String(unreachable)}`);
  }

  /** 范围操作必须走完 keyset；带 limit 的单页列表绝不代表全量。 */
  private async listTasks(
    filter: Pick<ListTasksFilter, 'assigneeAgentId' | 'projectId' | 'teamId'>,
    statuses: NonNullable<ListTasksFilter['statuses']>,
  ): Promise<TaskRecord[]> {
    const tasks: TaskRecord[] = [];
    let afterId: string | undefined;
    for (;;) {
      const page = await this.options.tasks.list({
        ...filter,
        statuses,
        order: 'asc',
        limit: TASK_PAGE_SIZE,
        ...(afterId === undefined ? {} : { afterId }),
      });
      tasks.push(...page);
      if (page.length < TASK_PAGE_SIZE) return tasks;
      const next = page.at(-1)!.id;
      if (next === afterId) {
        throw new CoagentError('internal', `任务 keyset 游标没有推进：${next}`);
      }
      afterId = next;
    }
  }

  private isPausable(task: TaskRecord): boolean {
    return ACTIVE_TASK_STATUSES.includes(
      task.status as (typeof ACTIVE_TASK_STATUSES)[number],
    );
  }

  private failure(
    kind: EmergencyStopFailure['kind'],
    id: string,
    error: unknown,
  ): EmergencyStopFailure {
    return {
      kind,
      id,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  private uniqueAssignees(tasks: readonly TaskRecord[]): string[] {
    return [
      ...new Set(
        tasks
          .map((task) => task.assigneeAgentId)
          .filter((agentId): agentId is string => agentId !== null),
      ),
    ];
  }
}
