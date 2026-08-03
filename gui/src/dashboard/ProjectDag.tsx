/**
 * 任务执行图（消费 GET /api/projects/:ref/dag；09 号票的 ProjectDagView）。
 *
 * 展示纪律（票面红线）：异常信息**全部如实展示，不许吞**——
 * - readState ≠ ok 时显示 readError；
 * - drift 节点带醒目标记；
 * - problems（环/坏依赖/重复节点…）逐条列出；
 * - unparsed（有标记却认不出 id 的行）逐条列出；
 * - orphanTasks（计划里已删但任务还活着）必须可见。
 *
 * 实时性：父组件把项目订阅里 isDagRefreshEvent 的计数当 version 传进来，
 * plan.md 重写 → 内核发 observer.plan.parsed → version 变化 → 重拉 /dag。
 */
import type { ApiClient } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import { useT, formatNumber } from '../i18n/index.js';
import { asTaskStatus, taskStatusMessageKey, taskStatusTone } from '../store/task-status.js';
import {
  dagLayers,
  dagMarkMessageKey,
  dagMarkTone,
  type DagNode,
  type DagView,
} from './dashboard-logic.js';
import { useApiGet } from './hooks.js';
import { SectionStatus, ToneBadge } from './bits.js';
import styles from './dashboard.module.css';

function DagNodeCard(props: { node: DagNode; onSelect: (selected: SelectedObject) => void }) {
  const t = useT();
  const { node } = props;
  const status = node.taskStatus !== null ? asTaskStatus(node.taskStatus) : null;
  return (
    <div className={node.drift ? `${styles.dagNode} ${styles.dagNodeDrift}` : styles.dagNode}>
      <div className={styles.dagNodeHead}>
        <span className={styles.dagNodeId}>{node.id}</span>
        <ToneBadge tone={dagMarkTone(node.mark)} label={t(dagMarkMessageKey(node.mark))} />
        {node.taskId !== null ? (
          <button
            type="button"
            className={styles.dagTaskButton}
            onClick={() => props.onSelect({ kind: 'task', id: node.taskId! })}
          >
            {/* 对上账的任务：状态标签走 task-status 唯一映射，认不出原样直显 */}
            {status !== null ? t(taskStatusMessageKey(status)) : (node.taskStatus ?? node.taskId)}
          </button>
        ) : (
          <span className={styles.badge}>{t('dashboard.dag.unassignedNode')}</span>
        )}
      </div>
      {node.title !== '' ? <p className={styles.dagNodeTitle}>{node.title}</p> : null}
      {node.assignedTo !== null ? (
        <p className={styles.dagLine}>{t('dashboard.dag.assignedTo', { name: node.assignedTo })}</p>
      ) : null}
      {node.dependsOn.length > 0 ? (
        <p className={styles.dagLine}>
          {t('dashboard.dag.dependsOn', { deps: node.dependsOn.join(' ') })}
        </p>
      ) : null}
      {node.unreadyDependsOn.length > 0 ? (
        <p className={styles.dagWarn}>
          {t('dashboard.dag.unready', { deps: node.unreadyDependsOn.join(' ') })}
        </p>
      ) : null}
      {node.drift ? <p className={styles.dagWarn}>{t('dashboard.dag.drift')}</p> : null}
    </div>
  );
}

export function ProjectDag(props: {
  api: ApiClient;
  projectRef: string;
  version: number;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const dag = useApiGet<DagView>(
    props.api,
    `/api/projects/${encodeURIComponent(props.projectRef)}/dag`,
    props.version,
  );

  const view = dag.data;
  return (
    <section className={`${styles.section} ${styles.sectionWide}`} aria-label={t('dashboard.project.dag.title')}>
      <h3 className={styles.sectionTitle}>
        {t('dashboard.project.dag.title')}
        {view !== null && view.readState === 'ok' ? (
          <span className={styles.count}>{formatNumber(view.nodes.length)}</span>
        ) : null}
      </h3>
      <SectionStatus
        loading={dag.loading}
        errorMessage={dag.error?.message ?? null}
        empty={false}
        emptyKey="dashboard.empty"
      />
      {view !== null ? (
        <>
          {view.strict ? <p className={styles.note}>{t('dashboard.dag.strictNote')}</p> : null}
          {view.readState === 'no_plan' ? (
            <p className={styles.empty}>{t('dashboard.dag.noPlan')}</p>
          ) : null}
          {view.readState === 'unreadable' ? (
            // readError 如实展示（内核文本原样直显）
            <p className={styles.error}>
              {t('dashboard.dag.unreadable', { error: view.readError ?? '' })}
            </p>
          ) : null}
          {view.readState === 'ok' ? (
            <>
              {view.planPath !== null ? (
                <p className={styles.mono}>{t('dashboard.dag.planPath', { path: view.planPath })}</p>
              ) : null}
              {view.nodes.length === 0 ? (
                <p className={styles.empty}>{t('dashboard.dag.emptyPlan')}</p>
              ) : (
                <div className={styles.dagBoard}>
                  {dagLayers(view.nodes).map((layer, index) => (
                    // 层号即 key：层的身份就是它在拓扑序里的位置
                    <div key={index} className={styles.dagLayer}>
                      {layer.map((node) => (
                        <DagNodeCard key={node.id} node={node} onSelect={props.onSelect} />
                      ))}
                    </div>
                  ))}
                </div>
              )}
              {view.problems.length > 0 ? (
                <div className={styles.dagBlock}>
                  <p className={styles.dagBlockTitle}>
                    {t('dashboard.dag.problems.title', { count: view.problems.length })}
                  </p>
                  <div className={styles.list}>
                    {view.problems.map((problem, index) => (
                      <p key={`${problem.kind}:${problem.nodeId}:${index}`} className={styles.rowWarn}>
                        {/* 内核已给一句话中文说明，原样展示 */}
                        {problem.message}
                      </p>
                    ))}
                  </div>
                </div>
              ) : null}
              {view.unparsed.length > 0 ? (
                <div className={styles.dagBlock}>
                  <p className={styles.dagBlockTitle}>
                    {t('dashboard.dag.unparsed.title', { count: view.unparsed.length })}
                  </p>
                  <div className={styles.list}>
                    {view.unparsed.map((line) => (
                      <p key={line.line} className={styles.rowHint}>
                        {t('dashboard.dag.unparsed.line', { line: line.line, text: line.text })}
                      </p>
                    ))}
                  </div>
                </div>
              ) : null}
              {view.orphanTasks.length > 0 ? (
                <div className={styles.dagBlock}>
                  <p className={styles.dagBlockTitle}>
                    {t('dashboard.dag.orphans.title', { count: view.orphanTasks.length })}
                  </p>
                  <div className={styles.list}>
                    {view.orphanTasks.map((orphan) => {
                      const status = asTaskStatus(orphan.status);
                      return (
                        <button
                          key={orphan.taskId}
                          type="button"
                          className={styles.rowButton}
                          onClick={() => props.onSelect({ kind: 'task', id: orphan.taskId })}
                        >
                          <span className={styles.rowMain}>
                            {t('dashboard.dag.orphans.item', {
                              taskId: orphan.taskId,
                              node: orphan.planNodeId,
                            })}
                          </span>
                          <ToneBadge
                            tone={status !== null ? taskStatusTone(status) : 'neutral'}
                            label={status !== null ? t(taskStatusMessageKey(status)) : orphan.status}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
