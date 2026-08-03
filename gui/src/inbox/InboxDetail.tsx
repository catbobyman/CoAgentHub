/**
 * 区二：条目详情（18 号票）。
 *
 * 数据源是 `GET /api/inbox/:id`（16-api-surface.md §1.2）：条目全字段 +
 * task/result 已由内核代读，GUI 不自己拼第二份。notification.* 事件到达
 * （version 变）即重拉——任务验收通过后这里的状态徽章要跟着内核走，
 * 不做乐观更新。
 *
 * 任务状态标签/色调消费 store/task-status.ts（不另写状态映射）；
 * 内核产生的中文（title/detail/hint/result 摘要）一律按原样展示。
 */
import { useEffect, useState } from 'react';
import { useT, formatDateTime } from '../i18n/index.js';
import type { ApiClient } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import { errorText } from '../api/error-text.js';
import { asTaskStatus, taskStatusMessageKey, taskStatusTone, type TaskStatusTone } from '../store/task-status.js';
import {
  anchorsOf,
  inboxItemPath,
  severityMessageKey,
  severityTone,
  typeMessageKey,
  type InboxItem,
  type InboxTone,
} from './inbox-logic.js';
import styles from './inbox.module.css';

/** 详情响应（只声明用到的字段；线上字段一律小驼峰）。 */
interface InboxItemDetail extends InboxItem {
  task: {
    id: string;
    title: string;
    status: string;
    assigneeAgentId: string | null;
  } | null;
  result: { status: string; summary: string } | null;
}

const SEVERITY_BADGE_CLASS: Record<InboxTone, string> = {
  neutral: '',
  warn: styles.badgeWarn ?? '',
  danger: styles.badgeDanger ?? '',
};

const STATUS_BADGE_CLASS: Record<TaskStatusTone, string> = {
  neutral: '',
  accent: styles.badgeAccent ?? '',
  warn: styles.badgeWarn ?? '',
  ok: styles.badgeOk ?? '',
  danger: styles.badgeDanger ?? '',
};

export function InboxDetail(props: {
  itemId: string;
  resolved: boolean;
  api: ApiClient;
  /** notification.* 刷新版本：任务状态随内核事件重拉 */
  version: number;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const { api, itemId, version } = props;

  const [detail, setDetail] = useState<InboxItemDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<InboxItemDetail>(inboxItemPath(itemId))
      .then((loaded) => {
        if (cancelled) return;
        setDetail(loaded);
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(errorText(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [api, itemId, version]);

  if (error !== null) {
    return <p className={styles.errorLine}>{t('inbox.detail.loadError', { message: error })}</p>;
  }
  if (detail === null || detail.id !== itemId) {
    return <p className={styles.stateLine}>{t('inbox.detail.loading')}</p>;
  }

  const typeKey = typeMessageKey(detail.type);
  const tone = severityTone(detail.severity);
  const taskStatus = detail.task !== null ? asTaskStatus(detail.task.status) : null;
  const anchors = anchorsOf(detail);

  function anchorLabel(anchor: SelectedObject): string {
    switch (anchor.kind) {
      case 'task':
        return t('inbox.jump.task', { id: anchor.id });
      case 'conversation':
        return t('inbox.jump.conversation', { id: anchor.id });
      case 'project':
        return t('inbox.jump.project', { id: anchor.id });
      case 'agent':
        return t('inbox.jump.agent', { id: anchor.id });
      case 'team':
        return t('inbox.jump.team', { name: anchor.name });
      default:
        // anchorsOf 只产上面五种；兜底不该到达，返回空串以免瞎编文案
        return '';
    }
  }

  return (
    <div>
      <h2 className={styles.detailTitle}>
        <span className={`${styles.badge} ${SEVERITY_BADGE_CLASS[tone]}`}>
          {t(severityMessageKey(detail.severity))}
        </span>
        {/* 类型徽章：七类 + 观察者族有中文标签，认不出的类型原样直显 */}
        <span className={styles.badge}>{typeKey !== null ? t(typeKey) : detail.type}</span>
        {props.resolved ? (
          <span className={`${styles.badge} ${styles.badgeOk}`}>{t('inbox.list.resolvedTag')}</span>
        ) : null}
      </h2>
      {/* 内核产生的标题/正文按原样展示 */}
      <p className={styles.detailText}>{detail.title}</p>
      <p className={styles.detailMeta}>
        {formatDateTime(new Date(detail.ts))} · {detail.type} · {detail.id}
      </p>
      {detail.detail !== '' && detail.detail !== detail.title ? (
        <p className={styles.detailText}>{detail.detail}</p>
      ) : null}
      {detail.hint !== null ? (
        <div className={styles.hintBox}>
          <span className={styles.hintLabel}>{t('inbox.detail.hintLabel')}</span>
          {detail.hint}
        </div>
      ) : null}

      {detail.task !== null ? (
        <div className={styles.sectionBox}>
          <h3 className={styles.sectionTitle}>
            {t('inbox.detail.taskTitle')}
            <span
              className={`${styles.badge} ${STATUS_BADGE_CLASS[taskStatusTone(taskStatus ?? 'unassigned')]}`}
            >
              {/* 状态认不出时原样直显（不猜标签） */}
              {taskStatus !== null ? t(taskStatusMessageKey(taskStatus)) : detail.task.status}
            </span>
          </h3>
          <p className={styles.sectionLine}>{detail.task.title}</p>
          <p className={styles.sectionLine}>
            {t('inbox.detail.taskAssignee', {
              name: detail.task.assigneeAgentId ?? t('inbox.detail.taskUnassigned'),
            })}
          </p>
        </div>
      ) : null}

      {detail.result !== null ? (
        <div className={styles.sectionBox}>
          <h3 className={styles.sectionTitle}>{t('inbox.detail.resultTitle')}</h3>
          <p className={styles.sectionLine}>
            {t('inbox.detail.resultStatus', { status: detail.result.status })}
          </p>
          <p className={styles.sectionLine}>{detail.result.summary}</p>
        </div>
      ) : null}

      {anchors.length > 0 ? (
        <div className={styles.anchorRow}>
          <span className={styles.anchorLabel}>{t('inbox.detail.jumpLabel')}</span>
          {anchors.map((anchor) => (
            <button
              key={anchorLabel(anchor)}
              type="button"
              className={styles.anchorButton}
              onClick={() => props.onSelect(anchor)}
            >
              {anchorLabel(anchor)}
            </button>
          ))}
        </div>
      ) : null}

      {Object.keys(detail.payload).length > 0 ? (
        <pre className={styles.pre} aria-label={t('inbox.detail.payloadLabel')}>
          {JSON.stringify(detail.payload, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}
