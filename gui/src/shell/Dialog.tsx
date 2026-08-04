/**
 * 轻量对话框原语（28 号票裁决 5）：backdrop 点击关闭、Esc 关闭、aria-modal。
 *
 * 只服务**新写**的对话框（新建项目、派单）。存量三个（改派/撤单/急停，
 * room/TaskMetaBar.tsx 内联实现）**刻意不迁移**——迁移会把 18 号票在真浏览器里
 * 验证过的键盘行为置于风险之中，而收益是零。第四个同型对话框出现时再议收编。
 *
 * 不做焦点陷阱（focus trap）：v1 单人本地工具，Esc/backdrop 两条退路 + 打开时
 * 聚焦首个可聚焦元素已够；完整陷阱等真实可达性需求出现再补，别提前造轮子。
 */
import { useEffect, useRef, type ReactNode } from 'react';
import styles from './dialog.module.css';

export interface DialogProps {
  open: boolean;
  /** 对话框标题，同时作为 aria-label */
  title: string;
  onClose: () => void;
  children: ReactNode;
}

export function Dialog(props: DialogProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!props.open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') props.onClose();
    };
    document.addEventListener('keydown', onKey);
    // 打开时把焦点交进面板（首个可聚焦元素；没有就落面板本体）
    const panel = panelRef.current;
    if (panel !== null) {
      const focusable = panel.querySelector<HTMLElement>(
        'input, textarea, select, button:not([data-dialog-close])',
      );
      (focusable ?? panel).focus();
    }
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open]);

  if (!props.open) return null;

  return (
    <div className={styles.layer}>
      <button
        type="button"
        className={styles.backdrop}
        data-dialog-close
        aria-label={props.title}
        onClick={props.onClose}
      />
      <div
        ref={panelRef}
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        tabIndex={-1}
      >
        <h2 className={styles.title}>{props.title}</h2>
        {props.children}
      </div>
    </div>
  );
}
