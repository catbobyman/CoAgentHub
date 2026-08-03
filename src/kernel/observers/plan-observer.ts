import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CoagentError } from '../../shared/errors.js';
import { SerialChains } from '../events/idempotency.js';
import { ACTOR_KERNEL } from '../events/types.js';
import type { EventLog } from '../events/event-log.js';
import type { ProjectRecord } from '../projects/types.js';
import type { TaskRecord } from '../tasks/types.js';
import type { TaskStatus } from '../tasks/state-machine.js';
import { OBSERVER_EVENT_TYPES } from './events.js';
import { collectAll } from './paging.js';
import {
  type ParsedPlan,
  type PlanNode,
  type PlanNodeMark,
  acceptableMarksFor,
  markMatchesTaskStatus,
  parsePlan,
  unreadyDependencies,
} from './plan.js';

/**
 * 项目 DAG 观察者（09 号票；SPEC §8.5 的三件感知事）。
 *
 * ## 为什么没有文件监视器
 *
 * 观察发生在三个时刻——Agent 回合结束、任务状态迁移、外部显式查询——用内容哈希
 * 判断"变没变"。不架 `fs.watch` 的四条理由写在设计文档
 * `.scratch/v1/design/09-kernel-observers.md` §一，最要紧的一条是：
 * **watch 告诉你文件变了，但不告诉你是谁改的**，而观察者产出的警告里 actor 是
 * 必需信息。其次是监视器有生命周期（项目暂停/收工/改 planPath 都要拆装），
 * 漏一处的症状是观察者静默失效——没有报错，警告只是再也不来了。
 *
 * 代价：外部编辑器直接改 plan.md（不经任何 Agent 回合）要等下一次触发才反映。
 * 兜底是**读取即校验**：任何一次 DAG 查询都先比哈希，变了就当场重解析并补发事件。
 * 于是"最迟在有人关心它的那一刻，DAG 一定是新的"。
 */

export type PlanReadState = 'ok' | 'no_plan' | 'unreadable';

export interface DagNodeView {
  id: string;
  mark: PlanNodeMark;
  title: string;
  dependsOn: string[];
  assignedTo: string | null;
  line: number;
  /** 对上账的任务；没派单就是 null */
  taskId: string | null;
  taskStatus: TaskStatus | null;
  /** 标记与任务状态不符 */
  drift: boolean;
  /** 还没就绪的依赖（只有标记为 done 的依赖算就绪） */
  unreadyDependsOn: string[];
}

export interface ProjectDagView {
  projectId: string;
  projectName: string;
  strict: boolean;
  planPath: string | null;
  readState: PlanReadState;
  /** 读不出来时的原因，如实带上，不吞 */
  readError: string | null;
  /** plan.md 内容哈希；无内容时 null */
  hash: string | null;
  nodes: DagNodeView[];
  problems: ParsedPlan['problems'];
  unparsed: ParsedPlan['unparsed'];
  /**
   * 挂了 nodeId、但计划里已经没有那个节点的任务。
   *
   * 这不是错误：Leader 重写 plan.md 弃掉一条分支是 SPEC §8.5 明许的动作。
   * 但派出去的活还在跑，人得看得见"这单已经不在计划里了"。
   */
  orphanTasks: Array<{ taskId: string; planNodeId: string; status: TaskStatus }>;
}

export interface PlanObserverProjectPort {
  resolve(ref: string): Promise<ProjectRecord>;
  /** `afterId` 是 keyset 游标：观察者一律分页取全，不拿 limit 当"全部"（见 paging.ts） */
  list(filter: { leaderAgentId?: string; limit?: number; afterId?: string }): Promise<ProjectRecord[]>;
}

export interface PlanObserverTaskPort {
  list(filter: { projectId?: string; limit?: number; afterId?: string }): Promise<TaskRecord[]>;
}

export interface PlanObserverOptions {
  events: EventLog;
  projects: PlanObserverProjectPort;
  tasks: PlanObserverTaskPort;
  /** 注入点，仅供测试：默认读真实文件系统 */
  readPlanFile?: (absolutePath: string) => string;
}

const sha = (text: string): string => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

export class ProjectDagObserver {
  /**
   * 每个项目上一轮发过哪些警告（指纹集合）。
   *
   * 存在的理由是**去重**：观察在每个回合边界都会跑一次，而一个环依赖在 Leader
   * 修好之前每次都在。不去重的话，一条真警告会被自己刷成噪音，人过两分钟就
   * 不看时间流了。
   *
   * 只存在内存里：守护进程重启后每条仍在的警告会再发一次。这是刻意的——
   * 落库要么加表要么每次反查事件流，而"重启后重发一次"的代价只是时间流里
   * 多一条，比多一张表便宜得多。
   */
  private readonly emitted = new Map<string, Set<string>>();
  /** 上一次解析时的内容哈希，用于判断 plan.md 变没变 */
  private readonly lastHash = new Map<string, string | null>();
  /** 每个项目一条串行链：observe 的读-改-写不能交错，见 {@link observe} */
  private readonly chains = new SerialChains();

  constructor(private readonly options: PlanObserverOptions) {}

  private readPlan(planPath: string): { text: string | null; error: string | null } {
    const read = this.options.readPlanFile ?? ((p: string) => fs.readFileSync(p, 'utf8'));
    try {
      return { text: read(path.resolve(planPath)), error: null };
    } catch (error) {
      // 读不出来不抛：plan.md 被删/改名/权限变了都是常态，而一个观察者不该
      // 让"查项目详情"这种只读操作失败。原因如实带进视图，由调用方决定怎么显示。
      return { text: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 算一遍这个项目当前的 DAG 视图。纯读，不发事件。 */
  async view(projectRef: string): Promise<ProjectDagView> {
    const project = await this.options.projects.resolve(projectRef);
    return this.viewOf(project);
  }

  async viewOf(project: ProjectRecord): Promise<ProjectDagView> {
    const base: ProjectDagView = {
      projectId: project.id,
      projectName: project.name,
      strict: project.strict,
      planPath: project.planPath,
      readState: 'no_plan',
      readError: null,
      hash: null,
      nodes: [],
      problems: [],
      unparsed: [],
      orphanTasks: [],
    };
    if (project.planPath === null) return base;

    const { text, error } = this.readPlan(project.planPath);
    if (text === null) return { ...base, readState: 'unreadable', readError: error };

    const parsed = parsePlan(text);
    // 分页取全，不用 limit 当"全部"：截断的话 byNode 对账与 orphanTasks 都会不完整，
    // 图上节点显示"未派单"而实际已有任务，且没有任何日志（红线 2，见 paging.ts）。
    const tasks = await collectAll((afterId, limit) =>
      this.options.tasks.list({
        projectId: project.id,
        limit,
        ...(afterId === undefined ? {} : { afterId }),
      }),
    );
    const byNode = new Map<string, TaskRecord>();
    for (const task of tasks) {
      if (task.planNodeId === null) continue;
      // 同一节点被派了两单：认最早的那一单。后来者进 orphanTasks 让人看得见，
      // 而不是静默地让"这个节点对应哪一单"随查询顺序变来变去。
      const seen = byNode.get(task.planNodeId);
      if (seen === undefined || task.id < seen.id) byNode.set(task.planNodeId, task);
    }

    const nodeIds = new Set(parsed.nodes.map((n) => n.id));
    const nodes: DagNodeView[] = parsed.nodes.map((node) => {
      const task = byNode.get(node.id) ?? null;
      return {
        id: node.id,
        mark: node.mark,
        title: node.title,
        dependsOn: node.dependsOn,
        assignedTo: node.assignedTo,
        line: node.line,
        taskId: task?.id ?? null,
        taskStatus: task?.status ?? null,
        drift: task !== null && !markMatchesTaskStatus(node.mark, task.status),
        unreadyDependsOn: unreadyDependencies(parsed.nodes, node.id) ?? [],
      };
    });

    // 两类都要进这张表，否则一单会从整个视图里消失：
    //   1. 挂的节点计划里已经没有了（Leader 弃了分支——SPEC §8.5 明许的动作）；
    //   2. 挂的节点还在，但那个节点的位子已经被更早的一单占了（同节点派了两单）。
    // 第 2 类不收的话，第二单既不在 nodes 里也不在 orphanTasks 里——正是
    // byNode 那段注释说要避免的"静默地让对账对不上"。
    const orphanTasks = tasks
      .filter(
        (task) =>
          task.planNodeId !== null &&
          (!nodeIds.has(task.planNodeId) || byNode.get(task.planNodeId)?.id !== task.id),
      )
      .map((task) => ({ taskId: task.id, planNodeId: task.planNodeId!, status: task.status }));

    return {
      ...base,
      readState: 'ok',
      hash: sha(text),
      nodes,
      problems: parsed.problems,
      unparsed: parsed.unparsed,
      orphanTasks,
    };
  }

  /**
   * 观察一个项目：算视图，把**新出现的**问题发成事件。
   *
   * 返回视图供调用方顺手用（查询路径就是靠这一次调用同时完成"看"与"报"的）。
   */
  async observe(projectRef: string | ProjectRecord): Promise<ProjectDagView> {
    const project =
      typeof projectRef === 'string' ? await this.options.projects.resolve(projectRef) : projectRef;
    // **按项目串行化。** emitted 是"读旧集合 → 算 → 写新集合"，中间隔着好几个
    // await；而并发是常态：GUI 轮询 /dag 与某个回合结束时的 observeProjectsLedBy
    // 随时会撞上。不串的话有两种坏结果——同一条警告发两遍，以及更糟的那种：
    // A 观察到环 C，Leader 修好，B 观察到干净并把集合清空，A 最后落地又把
    // {C} 写回去；此后 C 再出现时会被当成"已经报过"，**永远不再发**。
    return this.chains.run(project.id, () => this.doObserve(project));
  }

  private async doObserve(project: ProjectRecord): Promise<ProjectDagView> {
    const view = await this.viewOf(project);
    if (view.readState !== 'ok') return view;

    const previousHash = this.lastHash.get(project.id) ?? null;
    if (previousHash !== view.hash) {
      await this.options.events.append({
        type: OBSERVER_EVENT_TYPES.planParsed,
        actor: ACTOR_KERNEL,
        projectId: project.id,
        payload: {
          planPath: view.planPath,
          hash: view.hash,
          nodes: view.nodes.length,
          previousHash,
        },
      });
      // **哈希在事件落库之后才推进。** 先推的话，append 抛一次（数据库瞬时错误，
      // 异常经 track 进 onError）之后每一轮都比出 previousHash === view.hash，
      // 这次变更的 planParsed 事件再也不会补发；而 GUI 正是靠这条事件决定何时
      // 重拉 DAG（events.ts 写明的用途），项目图会一直停在旧版本直到内核重启。
      this.lastHash.set(project.id, view.hash);
    }

    const fresh = new Set<string>();
    const seen = this.emitted.get(project.id) ?? new Set<string>();
    const emit = async (
      fingerprint: string,
      type: string,
      payload: Record<string, unknown>,
      taskId: string | null = null,
    ): Promise<void> => {
      fresh.add(fingerprint);
      if (seen.has(fingerprint)) return;
      await this.options.events.append({
        type,
        actor: ACTOR_KERNEL,
        projectId: project.id,
        ...(taskId !== null ? { taskId } : {}),
        payload,
      });
    };

    for (const problem of view.problems) {
      if (problem.kind === 'cycle') {
        await emit(`cycle:${(problem.cycle ?? []).join(',')}`, OBSERVER_EVENT_TYPES.cycleDetected, {
          message: problem.message,
          cycle: problem.cycle ?? [],
        });
      } else if (problem.kind === 'unknown_dependency' || problem.kind === 'self_dependency') {
        // 指纹里**不放 message**：message 带着行号，而 Leader 每重写一次计划、
        // 在上面插一个节点，同一个没修的问题就换一个行号、换一个指纹、再报一遍。
        // 去重要按"是哪个节点的哪类问题"，不是按"这句话长什么样"。
        await emit(
          `${problem.kind}:${problem.nodeId}`,
          OBSERVER_EVENT_TYPES.brokenDependency,
          { message: problem.message, nodeId: problem.nodeId, kind: problem.kind },
        );
      } else if (problem.kind === 'unparsable_dependency') {
        await emit(`${problem.kind}:${problem.nodeId}`, OBSERVER_EVENT_TYPES.brokenDependency, {
          message: problem.message,
          nodeId: problem.nodeId,
          kind: problem.kind,
        });
      }
      // duplicate_node 不发事件：它是纯书写问题，看一眼 plan.md 就明白，
      // 而且 Leader 整体重写计划的过程中很容易短暂出现。留在视图的 problems 里够了。
    }

    for (const node of view.nodes) {
      if (!node.drift) continue;
      await emit(
        `drift:${node.id}:${node.mark}:${node.taskStatus}`,
        OBSERVER_EVENT_TYPES.nodeStatusDrift,
        {
          message:
            `节点 "${node.id}" 标着 ${markLabel(node.mark)}，但它那一单 ${node.taskId} ` +
            `现在是 ${node.taskStatus}。这个状态该标成 ${acceptableMarksFor(node.taskStatus!)
              .map(markLabel)
              .join(' 或 ')}。`,
          nodeId: node.id,
          mark: node.mark,
          taskStatus: node.taskStatus,
        },
        node.taskId,
      );
    }

    this.emitted.set(project.id, fresh);
    return view;
  }

  /**
   * 派单闸门（SPEC §8.5：strict 项目把警告升级为拦截）。
   *
   * 非 strict：**永远放行**，只在依赖未就绪时留一条顾问式警告。
   * strict：nodeId 必填、节点必须存在、依赖必须全就绪，否则抛结构化错误。
   *
   * 无论拦不拦，"依赖未就绪"这条事件都先落——只报错不留痕的话，时间流里看不到
   * "有人试过越过依赖派单"，而那正是人把项目调成 strict 时想看的东西。
   */
  async assertDelegationAllowed(input: {
    project: ProjectRecord;
    nodeId: string | null;
    actor: string;
    title: string;
  }): Promise<void> {
    const { project, nodeId } = input;
    if (!project.strict && nodeId === null) return; // 散单，不查 DAG（SPEC §8.5：派单工具不查 DAG）

    if (project.strict && nodeId === null) {
      throw new CoagentError(
        'invalid_request',
        `项目「${project.name}」是 strict 项目：派单必须带上 nodeId，指明这一单对应 plan.md 里的哪个节点。` +
          '不带的话内核无从判断依赖有没有就绪，而"判不了就放行"等于这道闸门根本不存在。',
        { details: { projectId: project.id, strict: true } },
      );
    }

    const view = await this.observe(project);
    if (view.readState !== 'ok') {
      if (!project.strict) return;
      throw new CoagentError(
        'precondition_failed',
        `项目「${project.name}」是 strict 项目，但它的 plan.md ${
          view.readState === 'no_plan' ? '还没挂上' : `读不出来（${view.readError}）`
        }。strict 的全部判据都来自这份计划，读不到就没法派单。`,
        { details: { projectId: project.id, planPath: view.planPath, readState: view.readState } },
      );
    }

    const unready = unreadyDependencies(
      view.nodes.map(toPlanNode),
      nodeId!,
    );
    if (unready === null) {
      const known = view.nodes.map((n) => n.id);
      const message =
        `plan.md 里没有节点 "${nodeId}"。` +
        (known.length > 0 ? `现有节点：${known.join('、')}。` : '这份计划里一个节点都没解析出来。') +
        '先把节点写进 plan.md 再派单，否则这一单在项目图上没有位置。';
      if (!project.strict) {
        // 非 strict 不拦，但**必须留痕**。什么都不发的话，Leader 把 nodeId 打错
        // 一个字母与真的对上了账，在它那边完全没有区别——它只会在人主动敲
        // `coagent project dag` 时才出现在 orphanTasks 里。
        await this.options.events.append({
          type: OBSERVER_EVENT_TYPES.brokenDependency,
          actor: input.actor,
          projectId: project.id,
          payload: { message, nodeId, kind: 'unknown_node', knownNodes: known },
        });
        return;
      }
      throw new CoagentError('invalid_request', message, {
        details: { projectId: project.id, nodeId, knownNodes: known },
      });
    }
    if (unready.length === 0) return;

    await this.options.events.append({
      type: OBSERVER_EVENT_TYPES.dependencyNotReady,
      actor: input.actor,
      projectId: project.id,
      payload: {
        message:
          `节点 "${nodeId}" 的依赖还没就绪就派单了：${unready.join('、')}` +
          `（只有标成 [x] 的依赖算就绪）。`,
        nodeId,
        unready,
        strict: project.strict,
        blocked: project.strict,
        title: input.title,
      },
    });
    if (!project.strict) return; // SPEC §8.5：警告不拦截

    // conflict 而不是 precondition_failed：22 号票的裁决是"**对象自己的状态**不允许
    // 这次操作"一律 conflict，要人去环境里动手的才是 precondition_failed
    // （见 shared/errors.ts）。依赖没干完是计划自己的状态，与紧挨着的
    // requireProjectOpenForWork（项目暂停 → conflict）必须同一个退出码。
    throw new CoagentError(
      'conflict',
      `项目「${project.name}」是 strict 项目：节点 "${nodeId}" 的依赖 ${unready.join('、')} ` +
        '还没完成（只有标成 [x] 的依赖算就绪）。要么先把它们干完，要么改 plan.md 去掉这条依赖——' +
        '改计划是你的权限，绕过闸门不是。',
      { details: { projectId: project.id, nodeId, unready } },
    );
  }

  /** plan.md 里现有的节点（只读，不发事件）。给派单提示词列节点清单用。 */
  async planNodesOf(project: ProjectRecord): Promise<Array<{ id: string }>> {
    const view = await this.viewOf(project);
    return view.nodes.map((node) => ({ id: node.id }));
  }

  /**
   * 回合结束后扫一遍这个 Agent 当 Leader 的项目。
   *
   * 只扫它当 Leader 的：plan.md 是 Leader 全权所有的文档（SPEC §8.5），
   * 别人的回合里它不会变。全扫一遍也不会错，只是白花钱。
   */
  async observeProjectsLedBy(agentId: string): Promise<void> {
    // 用 store 自己的 leaderAgentId 过滤，不是捞一批回来再在 JS 里挑：后者在
    // 项目数超过 limit 时会按 id 截断，而被截掉的那些**静默不再被观察**——
    // 观察者失效无症状，正是本票最想避免的形态。同理这里也分页取全：
    // 一个带 limit 的列表照样会截断，只是门槛高一点（红线 2）。
    const projects = await collectAll((afterId, limit) =>
      this.options.projects.list({
        leaderAgentId: agentId,
        limit,
        ...(afterId === undefined ? {} : { afterId }),
      }),
    );
    for (const project of projects) {
      if (project.planPath === null) continue;
      await this.observe(project);
    }
  }
}

const MARK_LABELS: Record<PlanNodeMark, string> = {
  todo: '[ ] 未开始',
  doing: '[~] 进行中',
  done: '[x] 已完成',
  blocked: '[!] 受阻',
};
const markLabel = (mark: PlanNodeMark): string => MARK_LABELS[mark];

/** DagNodeView 退回 PlanNode：就绪判定只认后者，避免两套图结构 */
const toPlanNode = (node: DagNodeView): PlanNode => ({
  id: node.id,
  mark: node.mark,
  title: node.title,
  dependsOn: node.dependsOn,
  assignedTo: node.assignedTo,
  line: node.line,
});
