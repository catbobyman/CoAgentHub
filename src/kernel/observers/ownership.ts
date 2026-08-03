import fs from 'node:fs';
import path from 'node:path';
import { ACTOR_KERNEL, actorForAgent } from '../events/types.js';
import type { EventLog } from '../events/event-log.js';
import type { TaskRecord } from '../tasks/types.js';
import { OBSERVER_NOTIFICATION_TYPES } from './events.js';
import { collectAll } from './paging.js';

/**
 * 任务目录所有权观察者（09 号票；SPEC §8.2）。
 *
 * 规格原话是"所有权执法 = **约定 + 观察者警告**：规则写入平台协议层提示词；
 * 内核 watch 目录，越权写（如 Worker 改 spec.md）发警告事件，**不阻止**"。
 * 不阻止是刻意的：真拦的话就得把 Agent 关进沙箱或代理它的每次文件写，
 * 而三家 CLI 的执行现场根本不在我们手里。所以这里做的是**如实记账**。
 *
 * ## 为什么是回合边界快照对比，不是 fs.watch
 *
 * `fs.watch` 告诉你 spec.md 变了，但不告诉你是谁改的——而这条警告的全部信息量
 * 就在"谁"上面。要从 watch 事件反推作者，只能看变更时刻落在谁的回合窗口里，
 * 那就是回合边界对比本身，绕一圈回到原地还多背一个监视器的生命周期。
 * 完整论证见 `.scratch/v1/design/09-kernel-observers.md` §一。
 */

/** 任务目录里每一项归谁写。**新增骨架条目必须同时在这里登记**，否则它会落进兜底档。 */
export type EntryOwner = 'delegator' | 'assignee' | 'kernel' | 'shared';

const ENTRY_OWNERS: ReadonlyArray<{ entry: string; owner: EntryOwner; why: string }> = [
  { entry: 'spec.md', owner: 'delegator', why: '需求与验收标准是派单方的，改需求要走 request_revision / 重新派单' },
  { entry: 'input', owner: 'delegator', why: '基线输入是派单方给的，动了它验收就失去了对照物' },
  { entry: 'worktree.md', owner: 'kernel', why: '编码现场清单是内核唯一写者的只读投影（07 号票）' },
  { entry: 'plan.md', owner: 'assignee', why: '执行计划是 Worker 的协议义务；别人替它改，它下一轮会以为那是自己写的' },
  { entry: 'progress', owner: 'assignee', why: '过程记录是 Worker 的协议义务，同上' },
  { entry: 'result.md', owner: 'assignee', why: '结果由 Worker 自述；派单方替它改结果，验收就成了自问自答' },
  { entry: 'deliverables', owner: 'shared', why: '' },
  { entry: 'workspace', owner: 'shared', why: '' },
];

/**
 * 相对路径 → 所有者。认不出的条目按 `shared` 处理。
 *
 * **兜底给 shared 而不是给某个所有者**：一个还没登记的新条目被写了，
 * 报成越权是假警报，而假警报会让人开始无视这一族警告。漏报一次的代价小得多。
 */
export function ownerOfEntry(relativePath: string): EntryOwner {
  const head = relativePath.split(/[\\/]/)[0] ?? '';
  return ENTRY_OWNERS.find((rule) => rule.entry === head)?.owner ?? 'shared';
}

/** 一组路径的所有权理由，去重后各自成句。没有理由的条目（shared 档）不出声。 */
function reasonsFor(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const rel of paths) {
    const why = whyOwned(rel);
    if (why !== '') seen.add(`${why}。`);
  }
  return [...seen];
}

export function whyOwned(relativePath: string): string {
  const head = relativePath.split(/[\\/]/)[0] ?? '';
  return ENTRY_OWNERS.find((rule) => rule.entry === head)?.why ?? '';
}

/**
 * 这个 Agent 相对这个任务是什么身份。
 *
 * **`outsider` 目前不可达，这是已知的覆盖边界，不是漏洞。** 观察者只对
 * {@link TaskDirOwnershipObserver.liveTasksOf} 捞出来的任务拍快照，而它只捞
 * "我承接的"与"我派出去的"两类；一个既不承接也不派单的第三方 Agent
 * （三层结构里另一个团队的 Leader、同团队的另一个 Worker）写别人的任务目录，
 * 观察者看不见。
 *
 * 不扩大到"它可达的全部任务"是成本判断：那要在每个回合边界把可达性算一遍，
 * 而第三方乱写别人任务目录既不在协议教的路径上、也没有任何工具引导它去做。
 * 判定函数保留这一档，是为了让规则表本身完整、将来扩大范围时不必重写判据。
 */
export type ActorRole = 'delegator' | 'assignee' | 'outsider';

export function roleOf(task: TaskRecord, agentId: string): ActorRole {
  if (task.assigneeAgentId === agentId) return 'assignee';
  if (task.delegatedBy === actorForAgent(agentId)) return 'delegator';
  return 'outsider';
}

/**
 * 这个身份能写这个路径吗。
 *
 * `kernel` 档对**所有** Agent 关闭——内核维护的投影被谁改都是越权，
 * 而"派单方可以改内核的东西"这种例外一旦开口子，worktree.md 就会开始漂移。
 */
export function mayWrite(role: ActorRole, owner: EntryOwner): boolean {
  if (owner === 'kernel') return false;
  if (owner === 'shared') return role !== 'outsider';
  return role === owner;
}

export type DirSnapshot = Map<string, string>;

/**
 * 目录快照：相对路径 → "大小:mtime 毫秒"（`stat.mtimeMs`）。
 *
 * 不算内容哈希：任务目录里可能有大交付物，每个回合边界全量哈希一遍太贵。
 * 代价是同大小、同毫秒时间戳的改写会被漏掉——**毫秒是真实的漏检窗口**
 * （Windows 上 NTFS 的 mtime 粒度还更粗），别按纳秒去估它。那需要刻意构造，
 * 而这是顾问式警告，不是安全边界（真要防篡改得靠沙箱，见本文件抬头）。
 */
export function snapshotDir(root: string): DirSnapshot {
  const snapshot: DirSnapshot = new Map();
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // 目录不在/读不了：当空处理，观察者不该让别人的流程失败
    }
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      try {
        const stat = fs.statSync(full);
        snapshot.set(rel, `${stat.size}:${stat.mtimeMs}`);
      } catch {
        /* 竞态删除：跳过 */
      }
    }
  };
  // **只遍历有主的条目。** deliverables/ 与 workspace/ 是 shared，而 role 只可能是
  // delegator/assignee（见 ActorRole 的说明），mayWrite 对它们恒为 true——遍历它们
  // 一次违规也发现不了。而这两棵恰恰是任务目录里最大的：worktree 归档会拷进
  // deliverables/，Worker 在 workspace/ 里 npm install 就是几万个文件。
  // readdirSync/statSync 是同步 I/O，每个回合边界每个任务跑两遍，白花的那部分
  // 直接堵在内核事件循环上。
  for (const rule of ENTRY_OWNERS) {
    if (rule.owner === 'shared') continue;
    const full = path.join(root, rule.entry);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue; // 不存在就不存在——删除由 changedPaths 按"before 有 after 没有"判
    }
    if (stat.isDirectory()) walk(full, rule.entry);
    else snapshot.set(rule.entry, `${stat.size}:${stat.mtimeMs}`);
  }
  return snapshot;
}

/**
 * 两次快照之间被**新建、改写或删除**的相对路径。
 *
 * 删除必须算。删掉派单方的 `input/baseline.csv` 比改它更狠——验收直接失去对照物
 * （见 ENTRY_OWNERS 里那条理由），而它偏偏是唯一一种"改动"在只看 after 的实现里
 * 完全不可见的形态。
 *
 * 唯一排除的是**整个目录消失**：那是内核清理任务现场干的，逐个文件报一遍
 * 会把每次清理变成一串假警报。判据是"before 非空而 after 全空"——一次定点删除
 * 与一次整体清理，在快照上是分得开的。
 */
export function changedPaths(before: DirSnapshot, after: DirSnapshot): string[] {
  if (before.size > 0 && after.size === 0) return [];
  const changed: string[] = [];
  for (const [rel, stamp] of after) {
    if (before.get(rel) !== stamp) changed.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) changed.push(rel);
  }
  return changed.sort();
}

export interface OwnershipViolation {
  taskId: string;
  agentId: string;
  role: ActorRole;
  paths: string[];
  owner: EntryOwner;
}

export interface OwnershipObserverOptions {
  events: EventLog;
  tasks: {
    list(filter: {
      assigneeAgentId?: string;
      delegatedBy?: string;
      statuses?: readonly TaskRecord['status'][];
      limit?: number;
      /** keyset 游标：观察者一律分页取全，不拿 limit 当"全部"（见 paging.ts） */
      afterId?: string;
    }): Promise<TaskRecord[]>;
    /**
     * 按 id 取任务。回合结束时必须按**回合开始那批 id** 逐个取，不能重新 list——
     * 见 {@link TaskDirOwnershipObserver.onTurnEnd} 的说明。
     */
    findById(id: string): Promise<TaskRecord | null>;
  };
}

/** 还在办的任务才值得快照——已收尾的任务目录不该再被谁写。 */
const LIVE_STATUSES = ['assigned', 'in_progress', 'submitted', 'revision', 'blocked', 'paused'] as const;

export class TaskDirOwnershipObserver {
  /**
   * 当前开着的回合：agentId → 这一回合的基线。
   *
   * `contended` 是**归因放弃标记**：见 {@link onTurnStart} 的说明。
   */
  private readonly opened = new Map<
    string,
    { snapshots: Map<string, DirSnapshot>; contended: Set<string> }
  >();

  constructor(private readonly options: OwnershipObserverOptions) {}

  private async liveTasksOf(agentId: string): Promise<TaskRecord[]> {
    // 两边都**分页取全**：拿一页当"全部"的话，活任务超过一页的 Agent 会有一批
    // 任务目录整轮不拍快照、不做越权比对，而且没有任何日志或事件——症状与
    // "观察者失效"完全一致（红线 2，见 paging.ts）。
    const [assigned, delegated] = await Promise.all([
      collectAll((afterId, limit) =>
        this.options.tasks.list({
          assigneeAgentId: agentId,
          statuses: LIVE_STATUSES,
          limit,
          ...(afterId === undefined ? {} : { afterId }),
        }),
      ),
      // 也要看它派出去的活：Leader 替 Worker 改 plan.md 正是 SPEC §8.2 点名的越权形态，
      // 而那些任务的 assignee 不是它。
      collectAll((afterId, limit) =>
        this.options.tasks.list({
          delegatedBy: actorForAgent(agentId),
          statuses: LIVE_STATUSES,
          limit,
          ...(afterId === undefined ? {} : { afterId }),
        }),
      ),
    ]);
    const byId = new Map<string, TaskRecord>();
    for (const task of [...assigned, ...delegated]) byId.set(task.id, task);
    return [...byId.values()];
  }

  /**
   * 回合开始：给这个 Agent 够得着的任务目录各拍一张快照。
   *
   * ## 重叠回合必须放弃归因
   *
   * 回合是**并发**的（`maxConcurrentTurns` 默认每厂商 2，三家厂商），所以
   * Leader 的回合窗口与它 Worker 的回合窗口天天重叠。而快照对比只知道
   * "这段时间里这个文件变了"，不知道是谁变的——两个 Agent 都够得着同一个
   * 任务目录时，把改动记在谁头上都是猜。
   *
   * 猜错的方向特别糟：Worker 老老实实写自己的 `result.md`（协议义务），
   * 恰好落在 Leader 的回合窗口里，于是人收到一条"Leader 越权改了承接方的文件"。
   * 这是**正常路径上的假警报**，而假警报会让人整族地无视这些提醒——
   * 本文件抬头警告的正是这件事。
   *
   * 所以：一旦发现某个任务目录同时被两个开着的回合覆盖，双方都把它标进
   * `contended`，这一轮谁都不为它发警告。**宁可漏报，不可误报**——与
   * {@link ownerOfEntry} 兜底给 shared 是同一条取舍。
   */
  async onTurnStart(agentId: string): Promise<void> {
    const snapshots = new Map<string, DirSnapshot>();
    const contended = new Set<string>();
    for (const task of await this.liveTasksOf(agentId)) {
      snapshots.set(task.id, snapshotDir(task.dir));
      for (const [otherId, other] of this.opened) {
        if (otherId === agentId || !other.snapshots.has(task.id)) continue;
        contended.add(task.id);
        other.contended.add(task.id);
      }
    }
    this.opened.set(agentId, { snapshots, contended });
  }

  /**
   * 丢掉这个 Agent 的基线，不做对比。
   *
   * 用在看门狗回收卡死回合的路径上：那一回合没有可信的结束时刻，硬对比等于
   * 把回收之后别人写的东西也算到它头上。不清的话，这份基线会一直留到它下次
   * 起回合——而一个再也不起回合的 Agent 就是一处永久驻留。
   */
  forget(agentId: string): void {
    this.opened.delete(agentId);
  }

  /**
   * 回合结束：对比快照，越权写发一条进收件箱的通知。
   *
   * 返回违规清单供测试与调用方检查；正常路径上没人读它。
   */
  async onTurnEnd(agentId: string): Promise<OwnershipViolation[]> {
    const before = this.opened.get(agentId);
    this.opened.delete(agentId);
    if (before === undefined) return []; // 没拍过开始快照就不猜，宁可漏报

    const violations: OwnershipViolation[] = [];
    // **按回合开始那批 id 逐个取，不重新 list。** 重新 list 的话，回合中途落定的
    // 任务（派单方自己在这一回合里 accept_result / cancel_task）就跌出
    // LIVE_STATUSES，于是它在同一回合里改 result.md 的动作不会被比对——
    // 而"派单方替 Worker 改结果"恰恰是 ENTRY_OWNERS 点名要防的那一条。
    for (const taskId of before.snapshots.keys()) {
      if (before.contended.has(taskId)) continue; // 重叠回合：归因不了，见 onTurnStart
      const task = await this.options.tasks.findById(taskId);
      if (task === null) continue; // 任务被硬删了（回滚路径），没有可归因的对象
      const baseline = before.snapshots.get(taskId)!;
      const role = roleOf(task, agentId);
      const offending = new Map<EntryOwner, string[]>();
      for (const rel of changedPaths(baseline, snapshotDir(task.dir))) {
        const owner = ownerOfEntry(rel);
        if (mayWrite(role, owner)) continue;
        offending.set(owner, [...(offending.get(owner) ?? []), rel]);
      }
      for (const [owner, paths] of offending) {
        violations.push({ taskId: task.id, agentId, role, paths, owner });
        await this.options.events.append({
          type: OBSERVER_NOTIFICATION_TYPES.ownershipViolation,
          // actor 是内核：这条是内核的观测记录，不是那个 Agent 发的话。
          // 写成 agent:<id> 的话，时间流里读起来像"它自己承认了"。
          actor: ACTOR_KERNEL,
          taskId: task.id,
          agentId,
          ...(task.projectId !== null ? { projectId: task.projectId } : {}),
          ...(task.teamId !== null ? { teamId: task.teamId } : {}),
          payload: {
            severity: 'warn',
            title: `越权写任务目录：${agentId} 改了${ownerLabel(owner)}的文件`,
            message:
              `任务 ${task.id}（${task.title}）里，${roleLabel(role)} ${agentId} ` +
              `在这一回合改了${ownerLabel(owner)}所有的 ${paths.join('、')}。` +
              // **每条路径的理由都要说全。** 一条事件合并了同一所有者下的多个路径，
              // 只讲第一条理由的话，`plan.md、progress/、result.md` 一起被改时，
              // 人只看到"执行计划是 Worker 的协议义务"，而最重的那条
              //（"派单方替它改结果，验收就成了自问自答"）压根不出现——据此会
              // 低估这次越权的性质。理由按路径去重，同族路径不重复刷屏。
              reasonsFor(paths).join(''),
            hint: '写入没有被阻止（SPEC §8.2：约定 + 观察者警告）。要么让它改回去，要么接受这次改动——看过就可以 `coagent inbox dismiss` 划掉。',
            agentId,
            role,
            owner,
            paths,
          },
        });
      }
    }
    return violations;
  }
}

const OWNER_LABELS: Record<EntryOwner, string> = {
  delegator: '派单方',
  assignee: '承接方',
  kernel: '内核',
  shared: '共享区',
};
const ownerLabel = (owner: EntryOwner): string => OWNER_LABELS[owner];

const ROLE_LABELS: Record<ActorRole, string> = {
  delegator: '派单方',
  assignee: '承接方',
  outsider: '无关方',
};
const roleLabel = (role: ActorRole): string => ROLE_LABELS[role];
