/**
 * C 形态：Inbox 分屏（18 号票，SPEC §4、§12.2）——事件列表 + 详情 + 动作条，
 * 逐条批处理。
 *
 * 本文件是主脑放的**挂载契约**：MainView 只 import 这里的导出，props 形状
 * 由主脑钉死（InboxView / {api, hub, onSelect}），实现拆在本目录子文件里。
 *
 * 真相源与刷新（16-api-surface.md §1.2 / §2.2）：
 * - 列表来自 `GET /api/inbox`（与 CLI inbox 同源同状态，count 用响应字段）；
 * - WS 订阅（inbox:list，since:null）只当刷新铃：notification.* 事件到达即
 *   重拉列表；处理后的条目靠 notification.item.resolved 驱动的重拉 + 本地
 *   归并标成 resolved **保留在列表里**（可溯），归档视图切 includeResolved；
 * - 不做乐观更新：approve/reject/dismiss 落地与否一律以内核事件为准。
 *
 * 键盘（inbox-logic.keyIntent 判决）：↑/↓ 或 j/k 换条，Home/End 跳两端，
 * A 通过/放行、R 打回/拒绝、D 划掉（转发动作条开表单并聚焦输入框），
 * Esc 收表单回列表。列表容器是 listbox + aria-activedescendant 的单 Tab 位
 * 复合控件，动作在表单里以 Enter 提交（两步确认保留：第一步开表单）。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import { useT, formatNumber, formatTime } from '../i18n/index.js';
import type { SelectedObject } from '../shell/routing.js';
import { errorText } from '../api/error-text.js';
import {
  INBOX_SUBSCRIPTION_ID,
  archiveRows,
  inboxListPath,
  inboxOpenInput,
  inboxRefreshVersion,
  mergePendingRows,
  moveSelection,
  retainSelection,
  severityTone,
  typeMessageKey,
  keyIntentOf,
  type InboxItem,
  type InboxRow,
  type InboxTone,
} from './inbox-logic.js';
import { InboxDetail } from './InboxDetail.js';
import { InboxActionBar, type ActionCommand } from './InboxActionBar.js';
import styles from './inbox.module.css';

export interface InboxMountProps {
  api: ApiClient;
  hub: TimelineHub;
  /** 详情区「跳到对象」一类导航用（点任务/会话锚点进 A 时间流）。 */
  onSelect: (selected: SelectedObject) => void;
}

interface InboxListResponse {
  items: InboxItem[];
  /** 投影总数（16-api-surface.md §6 硬约束 4：不许自己数 items） */
  count: number;
}

const NO_EVENTS: readonly KernelEvent[] = [];

/** 事件风暴下的重拉去抖（毫秒）；首拉不等。 */
const REFRESH_DEBOUNCE_MS = 200;

const SEVERITY_DOT_CLASS: Record<InboxTone, string> = {
  neutral: styles.severityDot ?? '',
  warn: `${styles.severityDot} ${styles.severityWarn}`,
  danger: `${styles.severityDot} ${styles.severityDanger}`,
};

function rowDomId(id: string): string {
  return `inbox-row-${id}`;
}

/** Inbox 选中 → C 分屏。 */
export function InboxView(props: InboxMountProps) {
  const t = useT();
  const { api, hub } = props;

  // ---- WS 刷新铃：只订新事件，notification.* 到达即重拉 --------------------
  useEffect(() => {
    hub.open(inboxOpenInput());
    return () => hub.close(INBOX_SUBSCRIPTION_ID);
  }, [hub]);

  const state = useSyncExternalStore(hub.subscribe, hub.getState);
  const events = state.subscriptions[INBOX_SUBSCRIPTION_ID]?.events ?? NO_EVENTS;
  const version = useMemo(() => inboxRefreshVersion(events), [events]);

  // ---- 列表状态 -----------------------------------------------------------
  const [rows, setRows] = useState<InboxRow[] | null>(null);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [includeResolved, setIncludeResolved] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [actionCommand, setActionCommand] = useState<ActionCommand | null>(null);

  const rowsRef = useRef<InboxRow[] | null>(null);
  rowsRef.current = rows;

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      try {
        if (includeResolved) {
          // 归档：全量 + 待处理两份同源投影，"不在待处理"即 resolved
          const [all, pending] = await Promise.all([
            api.get<InboxListResponse>(inboxListPath(true)),
            api.get<InboxListResponse>(inboxListPath(false)),
          ]);
          if (cancelled) return;
          setRows(archiveRows(all.items, pending.items));
          setPendingCount(pending.count);
          setTotalCount(all.count);
        } else {
          const pending = await api.get<InboxListResponse>(inboxListPath(false));
          if (cancelled) return;
          // 归并：刚处理掉的条目不消失，标 resolved 保留（可溯）
          setRows((previous) => mergePendingRows(previous ?? [], pending.items));
          setPendingCount(pending.count);
          setTotalCount(null);
        }
        setListError(null);
      } catch (loadError: unknown) {
        // 加载失败如实展示；已有的列表保留在屏上不清空
        if (!cancelled) setListError(errorText(loadError));
      }
    }
    const delay = rowsRef.current === null ? 0 : REFRESH_DEBOUNCE_MS;
    const timer = setTimeout(() => void load(), delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, includeResolved, version]);

  // ---- 选中保持与滚动跟随 --------------------------------------------------
  const ids = useMemo(() => (rows ?? []).map((row) => row.item.id), [rows]);

  useEffect(() => {
    setSelectedId((previous) => retainSelection(ids, previous));
  }, [ids]);

  useEffect(() => {
    if (selectedId === null) return;
    document.getElementById(rowDomId(selectedId))?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  // ---- 键盘 ---------------------------------------------------------------
  const listRef = useRef<HTMLDivElement | null>(null);

  function focusList(): void {
    listRef.current?.focus();
  }

  function onListKeyDown(event: ReactKeyboardEvent): void {
    // 判据在 inbox-logic.keyIntentOf：Ctrl/Meta/Alt 组合交还浏览器（Ctrl+R 刷新、
    // Ctrl+A 全选不能被吞），Shift 保留（A/R/D/J/K 的大写靠它）
    const intent = keyIntentOf(event);
    if (intent === null) return;
    event.preventDefault();
    if (intent === 'up' || intent === 'down' || intent === 'home' || intent === 'end') {
      setSelectedId(moveSelection(ids, selectedId, intent));
      return;
    }
    // 动作快捷键 → 转发给动作条（可用性由动作条按 actionSpecOf 判定）
    setActionCommand((previous) => ({ seq: (previous?.seq ?? 0) + 1, action: intent }));
  }

  function toggleArchive(): void {
    setIncludeResolved((previous) => !previous);
    // 换视图 = 换判据，旧归并状态作废，重新从 REST 拉
    setRows(null);
    setListError(null);
  }

  const selectedRow = rows?.find((row) => row.item.id === selectedId) ?? null;

  // ---- 渲染 ---------------------------------------------------------------
  return (
    <div className={styles.split}>
      {/* ---- 区一：事件列表 ---- */}
      <section className={styles.listPane}>
        <header className={styles.listHeader}>
          <h1 className={styles.listTitle}>{t('inbox.title')}</h1>
          {pendingCount !== null ? (
            <span className={styles.countBadge}>
              {t('inbox.pendingCount', { count: formatNumber(pendingCount) })}
            </span>
          ) : null}
          {includeResolved && totalCount !== null ? (
            <span className={styles.countBadge}>
              {t('inbox.totalCount', { count: formatNumber(totalCount) })}
            </span>
          ) : null}
          <button
            type="button"
            className={styles.archiveToggle}
            aria-pressed={includeResolved}
            onClick={toggleArchive}
          >
            {t('inbox.archiveToggle')}
          </button>
          <span className={styles.keyboardHint}>{t('inbox.list.keyboardHint')}</span>
        </header>

        <div
          ref={listRef}
          className={styles.listScroll}
          role="listbox"
          aria-label={t('inbox.list.label')}
          tabIndex={0}
          aria-activedescendant={selectedId !== null ? rowDomId(selectedId) : undefined}
          onKeyDown={onListKeyDown}
        >
          {listError !== null ? (
            <p className={styles.errorLine}>{t('inbox.list.loadError', { message: listError })}</p>
          ) : null}
          {rows === null ? (
            <p className={styles.stateLine}>{t('inbox.list.loading')}</p>
          ) : rows.length === 0 ? (
            <p className={styles.stateLine}>
              {includeResolved ? t('inbox.list.emptyArchive') : t('inbox.list.empty')}
            </p>
          ) : (
            rows.map((row) => {
              const typeKey = typeMessageKey(row.item.type);
              const selected = row.item.id === selectedId;
              return (
                <div
                  key={row.item.id}
                  id={rowDomId(row.item.id)}
                  role="option"
                  aria-selected={selected}
                  className={[
                    styles.row,
                    selected ? styles.rowSelected : '',
                    row.resolved ? styles.rowResolved : '',
                  ]
                    .filter((name) => name !== '')
                    .join(' ')}
                  onClick={() => {
                    setSelectedId(row.item.id);
                    focusList();
                  }}
                >
                  <span
                    className={SEVERITY_DOT_CLASS[severityTone(row.item.severity)]}
                    aria-hidden="true"
                  />
                  <div className={styles.rowBody}>
                    {/* 内核产生的标题按原样展示 */}
                    <div className={styles.rowTitle}>{row.item.title}</div>
                    <div className={styles.rowMeta}>
                      <span className={styles.badge}>
                        {typeKey !== null ? t(typeKey) : row.item.type}
                      </span>
                      {row.resolved ? (
                        <span className={`${styles.badge} ${styles.badgeOk}`}>
                          {t('inbox.list.resolvedTag')}
                        </span>
                      ) : null}
                      <span>{formatTime(new Date(row.item.ts))}</span>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* ---- 区二 + 区三：详情与动作条 ---- */}
      <section className={styles.rightPane}>
        <div className={styles.detailPane} aria-label={t('inbox.detail.label')}>
          {selectedRow === null ? (
            <p className={styles.stateLine}>{t('inbox.detail.pickOne')}</p>
          ) : (
            <InboxDetail
              key={selectedRow.item.id}
              itemId={selectedRow.item.id}
              resolved={selectedRow.resolved}
              api={api}
              version={version}
              onSelect={props.onSelect}
            />
          )}
        </div>
        <div className={styles.actionBar} aria-label={t('inbox.actions.label')}>
          {selectedRow !== null ? (
            <InboxActionBar
              key={selectedRow.item.id}
              item={selectedRow.item}
              resolved={selectedRow.resolved}
              api={api}
              command={actionCommand}
              onFocusList={focusList}
            />
          ) : null}
        </div>
      </section>
    </div>
  );
}
