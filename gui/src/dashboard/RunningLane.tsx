/**
 * 工作台「执行中」泳道（28 号票三档 3C）。
 *
 * 数据面上有三个必须说清楚的事实：
 *
 * 1. `GET /api/tasks` 的 `status` **只收单值**（listTasksQuerySchema:369；领域层有
 *    statuses 复数但 REST 没暴露），所以 in_progress + assigned 是**两次请求前端合并**
 *    （mergeRunningTasks 去重并按最近活动排序）。
 * 2. 内核**没有** startedAt/ackedAt：唯一准确的"进入执行时刻"只在事件里，每行一次
 *    额外请求就是 N+1。所以这里显示的是「最近活动」（updatedAt = 最近一次状态迁移
 *    或附注写入的时刻），**不说「已运行时长」**——那是猜的。
 * 3. TaskRecord 只有 assigneeAgentId，执行者名字与厂商必须 join `/api/agents`
 *    （join 不到显示 id 兜底，见 resolveAssignee）。
 *
 * 不做进度条：内核没有进度语义，原型上那根百分比是硬编码的（票面裁决）。
 * 装满一页就如实说（dashboard.running.truncated），照 WorkspaceDashboard 的既有纪律。
 */
import { useT, formatDateTime, formatNumber } from '../i18n/index.js';
import type { SelectedObject } from '../shell/routing.js';
import {
  RUNNING_TASK_STATUSES,
  agentIndex,
  firstErrorMessage,
  mergeRunningTasks,
  resolveAssignee,
  runningTasksPath,
} from './dashboard-logic.js';
import { useApiGet } from './hooks.js';
import { SectionStatus, TaskStatusBadge } from './bits.js';
import type { DashboardMountProps } from './types.js';
import styles from './dashboard.module.css';

/** 每个状态各取一页。两态合并后最多 2×RUNNING_LIMIT 行——顶到就如实说没列全。 */
const RUNNING_LIMIT = 50;

/** GET /api/tasks 的元素是裸 TaskRecord（只声明用到的字段）。 */
interface RunningTask {
  id: string;
  title: string;
  status: string;
  assigneeAgentId: string | null;
  updatedAt: string;
}

interface TaskListResponse {
  tasks: RunningTask[];
  /** /api/tasks 没有 count，只有 keyset 游标：非空 = 还有下一页 */
  nextCursor: string | null;
}

interface AgentBriefRow {
  id: string;
  name: string;
  vendor: string;
}

export function RunningLane(props: {
  api: DashboardMountProps['api'];
  /** 任务域事件的刷新版本 */
  tasksVersion: number;
  /** Agent 生命周期事件的刷新版本（join 用的名册） */
  agentsVersion: number;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const { api } = props;

  // 定长元组保证这里恰好覆盖全部执行中状态：加进第三态时下面两行编译不过
  const inProgress = useApiGet<TaskListResponse>(
    api,
    runningTasksPath(RUNNING_TASK_STATUSES[0], RUNNING_LIMIT),
    props.tasksVersion,
  );
  const assigned = useApiGet<TaskListResponse>(
    api,
    runningTasksPath(RUNNING_TASK_STATUSES[1], RUNNING_LIMIT),
    props.tasksVersion,
  );
  // 名册取全量（listAgentsQuerySchema 没有 limit，一次拿全）；拉失败时索引为空，
  // 每行落到 id 兜底，同时下面的错误行会把这次失败说出来
  const agents = useApiGet<{ agents: AgentBriefRow[] }>(api, '/api/agents', props.agentsVersion);

  // 两态**都**到齐才敢排：只到一态就渲染，人会看到清单在眼前跳一次序
  const tasks =
    inProgress.data !== null && assigned.data !== null
      ? mergeRunningTasks(inProgress.data.tasks, assigned.data.tasks)
      : null;
  const index = agentIndex<AgentBriefRow>(agents.data?.agents ?? []);

  const errorMessage = firstErrorMessage([
    inProgress.error?.message,
    assigned.error?.message,
    agents.error?.message,
  ]);
  const truncated =
    (inProgress.data !== null && inProgress.data.nextCursor !== null) ||
    (assigned.data !== null && assigned.data.nextCursor !== null);

  return (
    <section
      className={`${styles.section} ${styles.sectionWide}`}
      aria-label={t('dashboard.running.title')}
    >
      <h3 className={styles.sectionTitle}>
        {t('dashboard.running.title')}
        {tasks !== null ? (
          <span className={styles.count}>
            {t('dashboard.running.count', { count: formatNumber(tasks.length) })}
          </span>
        ) : null}
      </h3>
      <SectionStatus
        loading={inProgress.loading || assigned.loading}
        errorMessage={errorMessage}
        empty={tasks !== null && tasks.length === 0}
        emptyKey="dashboard.running.empty"
      />
      {tasks !== null && tasks.length > 0 ? (
        <div className={styles.list}>
          {tasks.map((task) => {
            const assignee = resolveAssignee(index, task.assigneeAgentId);
            return (
              <div key={task.id} className={styles.row}>
                <span className={styles.rowMain}>{task.title}</span>
                <TaskStatusBadge status={task.status} />
                <span className={styles.rowMeta}>
                  {assignee !== null ? assignee.name : t('dashboard.running.unassigned')}
                </span>
                {assignee !== null && assignee.vendor !== null ? (
                  <span className={styles.rowMeta}>{assignee.vendor}</span>
                ) : null}
                <span className={styles.rowTime}>
                  {t('dashboard.running.lastActive', {
                    time: formatDateTime(new Date(task.updatedAt)),
                  })}
                </span>
                <button
                  type="button"
                  className={styles.inlineButton}
                  onClick={() => props.onSelect({ kind: 'task', id: task.id })}
                >
                  {t('dashboard.running.listen')}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
      {truncated ? (
        <p className={styles.note}>
          {t('dashboard.running.truncated', { limit: formatNumber(RUNNING_LIMIT) })}
        </p>
      ) : null}
    </section>
  );
}
