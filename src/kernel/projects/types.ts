import type { TaskRecord } from '../tasks/types.js';
import type { ProjectStatus } from './state-machine.js';

/**
 * 项目域的对外类型（SPEC §4）。
 *
 * 字段名一律小驼峰（线上 JSON 与 TS 侧的统一写法），下划线只出现在 PG 列名上；
 * 转换只在 projects/store.ts 做一次，与 event-log.ts / tasks/store.ts 同款纪律。
 */
export interface ProjectRecord {
  id: string;
  /** 便利别名，唯一（SPEC §13） */
  name: string;
  /** Goal / Scope（SPEC §4）；可空 */
  goal: string | null;
  status: ProjectStatus;
  /** human / agent:<id> */
  createdBy: string;
  /** 可空：无 Leader 的项目合法，换/删 Leader 项目仍在（SPEC §4） */
  leaderAgentId: string | null;
  /** strict 标记（SPEC §8.5）：09 号票起，依赖未就绪的派单会被真的拦下 */
  strict: boolean;
  /** 09 号票的 DAG 挂载点：Leader 那份 plan.md 在哪。null = 无 DAG，合法 */
  planPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListProjectsFilter {
  status?: ProjectStatus;
  leaderAgentId?: string;
  limit?: number;
  /**
   * keyset 游标：只取 id 排在它后面的（列表恒按 id 降序，所以是"更小的 id"）。
   *
   * 给需要**遍历全部**项目的调用方用（观察者一族，见 observers/paging.ts）：
   * 拿带 limit 的一页当"全部"会静默截断，而截掉的那些从此不再被观察。
   */
  afterId?: string;
}

/**
 * 项目服务需要用到的 Agent 查询（只读）。
 *
 * 用途只有一个：指定 Leader 时先确认这个 Agent 真的存在。不做成直接依赖
 * AgentStore 是为了让测试能塞一个假的进来，也为了让"项目域能对 Agent 做什么"
 * 一眼可见——它只能查，不能建、不能改、更不能把 Agent 删掉。
 */
export interface ProjectAgentLookup {
  get(idOrName: string): Promise<{ id: string; name: string }>;
}

/**
 * 项目服务需要用到的任务侧能力（升格链条的第二步）。
 *
 * 由 {@link TaskService} 结构性满足。**刻意做成窄接口而不是直接引用 TaskService**：
 * 项目域能对任务做的事就只有这三件——查、列、改归属，它没有任何办法碰任务状态机。
 * 任务状态的唯一迁移入口仍然只有 TaskService 那几个方法（SPEC §8.1）。
 */
export interface ProjectTaskPort {
  get(taskId: string): Promise<TaskRecord>;
  list(filter: { projectId?: string; limit?: number }): Promise<TaskRecord[]>;
  /**
   * 项目下**尚未收尾**的任务数（既不是 completed 也不是 cancelled）。
   *
   * 单独一个计数方法而不是 `list().filter().length`：list 必然带 limit，
   * 于是任务多到超过 limit 之后，"还剩几个没完"就会静静地停在某个数上不动，
   * 而这个数正是 close_project 的闸门——闸门失灵不会有任何症状，
   * 只会有一个明明还在跑活的项目被标成"已完成"。
   */
  countOpenTasks(projectId: string): Promise<number>;
  /**
   * 项目下按状态的任务计数（驾驶舱的那排数字，SPEC §12.2）。
   *
   * 与 {@link countOpenTasks} 同理走 SQL 聚合：`detail()` 返回的任务清单是
   * 展示用的、必然带 limit，拿它的长度分组计数会让大项目的驾驶舱报出
   * 停止增长的数字，而且没有任何症状提示它不准。
   */
  countByStatusForProject(projectId: string): Promise<Record<string, number>>;
  /** 把一个既有任务挂进项目；不迁移任务状态，只改归属 */
  assignProject(input: {
    taskId: string;
    projectId: string;
    actor: string;
  }): Promise<TaskRecord>;
}
