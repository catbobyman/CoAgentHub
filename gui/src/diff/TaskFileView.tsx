/**
 * TaskFileView：`{kind:'task-file'}` 的主视图（28 号票三档 3A；挂载契约见 ./index.tsx）。
 *
 * 任务目录文本文件的只读预览：GET /api/tasks/:id/files/content?path=。
 * MainView 的 key 含 path——换文件即重挂，本组件内不需要响应 path 变化。
 * 内容是数据不是文案，<pre> 等宽原样展示；错误如实展示内核错误体 message。
 */
import { useEffect, useState } from 'react';
import { useT } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import { taskFileContentPath } from './diff-logic.js';
import type { TaskFileViewProps } from './index.js';
import styles from './diff.module.css';

/** 主脑钉死的内核端点契约（只声明用到的字段）。 */
interface TaskFileContent {
  taskId: string;
  path: string;
  size: number;
  truncated: boolean;
  content: string;
}

export function TaskFileView(props: TaskFileViewProps) {
  const t = useT();
  const { taskId, path, api, onSelect } = props;

  const [loaded, setLoaded] = useState<TaskFileContent | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .get<TaskFileContent>(taskFileContentPath(taskId, path))
      .then((response) => {
        if (cancelled) return;
        setLoaded(response);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [api, taskId, path]);

  return (
    <div className={styles.page}>
      <div className={styles.head}>
        <div className={styles.headLead}>
          <p className={styles.eyebrow}>{t('diff.file.eyebrow')}</p>
          <h2 className={styles.title}>{path}</h2>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.backButton}
            onClick={() => onSelect({ kind: 'task', id: taskId })}
          >
            {t('diff.file.back')}
          </button>
        </div>
      </div>

      {error !== null ? (
        <p className={styles.error}>{t('diff.file.loadError', { message: error })}</p>
      ) : loaded === null ? (
        <p className={styles.loading}>{t('diff.file.loading')}</p>
      ) : loaded.size === 0 ? (
        <p className={styles.empty}>{t('diff.file.empty')}</p>
      ) : (
        <>
          {loaded.truncated ? <p className={styles.notice}>{t('diff.file.truncated')}</p> : null}
          <pre className={styles.fileBody}>{loaded.content}</pre>
        </>
      )}
    </div>
  );
}
