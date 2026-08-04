/**
 * Files 区（28 号票三档 3A）：任务目录八项协议投影（directory.ts TASK_DIR_ENTRIES 序）。
 *
 * present 的文件条目与目录一层子行可点 → task-file 全屏预览子模式——刻意超出
 * 原型的不可点形态：「任务目录文件可见」正是本项存在的意义（票面原话）。
 * 目录本体不可点，只显示一层子项计数；未创建条目 muted + 「未创建」。
 *
 * 数据来自 TaskInspector 拉的 GET /api/tasks/:id/files（与 Context 区共用一份）。
 */
import type { ReactNode } from 'react';
import type { SelectedObject } from '../shell/routing.js';
import { useT } from '../i18n/index.js';
import {
  fileRows,
  isCurrentFile,
  type FileRowModel,
  type SelectionLike,
  type TaskFileEntry,
} from './inspector-logic.js';
import styles from './inspector.module.css';

export function FilesSection(props: {
  taskId: string;
  files: readonly TaskFileEntry[] | null;
  filesError: string | null;
  selected: SelectionLike;
  onSelect: (selected: SelectedObject) => void;
}) {
  const t = useT();
  const { taskId, files, filesError, selected, onSelect } = props;

  function rowLabel(row: FileRowModel): ReactNode {
    return (
      <>
        <span
          className={row.present ? styles.fileName : `${styles.fileName} ${styles.fileNameMissing}`}
        >
          {row.name}
        </span>
        {row.descKey !== null ? <span className={styles.fileDesc}>{t(row.descKey)}</span> : null}
      </>
    );
  }

  /** 右列：未创建 → 「未创建」；目录 → 一层子项计数；其余不渲染。 */
  function rowSide(row: FileRowModel): ReactNode {
    if (!row.present) return <span className={styles.fileSide}>{t('inspector.files.missing')}</span>;
    if (row.count !== null) {
      return <span className={styles.fileSide}>{t('inspector.files.count', { count: row.count })}</span>;
    }
    return null;
  }

  function fileRow(row: FileRowModel): ReactNode {
    return (
      <div key={row.name}>
        {row.clickable ? (
          <button
            type="button"
            className={styles.fileRow}
            aria-current={isCurrentFile(selected, row.name) ? 'true' : undefined}
            aria-label={t('inspector.files.open', { name: row.name })}
            onClick={() => onSelect({ kind: 'task-file', id: taskId, path: row.name })}
          >
            <span className={styles.fileMain}>{rowLabel(row)}</span>
            {rowSide(row)}
          </button>
        ) : (
          <div className={styles.fileRow}>
            <span className={styles.fileMain}>{rowLabel(row)}</span>
            {rowSide(row)}
          </div>
        )}
        {row.children.length > 0 ? (
          <div className={styles.fileChildren}>
            {row.children.map((child) => (
              <button
                key={child.path}
                type="button"
                className={styles.fileRow}
                aria-current={isCurrentFile(selected, child.path) ? 'true' : undefined}
                aria-label={t('inspector.files.open', { name: child.path })}
                onClick={() => onSelect({ kind: 'task-file', id: taskId, path: child.path })}
              >
                <span className={styles.fileMain}>
                  <span className={styles.fileName}>{child.name}</span>
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  let body: ReactNode;
  if (filesError !== null) {
    body = <p className={styles.error}>{t('inspector.files.loadError', { message: filesError })}</p>;
  } else if (files === null) {
    body = <p className={styles.loading}>{t('inspector.files.loading')}</p>;
  } else {
    body = <div className={styles.fileList}>{fileRows(files).map(fileRow)}</div>;
  }

  return (
    <section className={styles.section} aria-label={t('inspector.files.title')}>
      <h2 className={styles.sectionTitle}>{t('inspector.files.title')}</h2>
      {body}
    </section>
  );
}
