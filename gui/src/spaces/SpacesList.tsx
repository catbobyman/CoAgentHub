/**
 * 资源库 Spaces 清单页（27 号票验收 1）。
 *
 * 数据面：`GET /api/spaces?kind&status&afterId&order&limit`（24 号票就绪，
 * 一个新端点都没开）。
 *
 * 三条纪律落在这里：
 * - **frozen 如实标注**：状态徽章走 warn 档，不是灰字小注；
 * - **count 不是总数**：响应的 count 就是本页条数（space-routes.ts:57），
 *   所以屏上写"本页 N 个"，装满一页就明说"后面可能还有"；
 * - **keyset 分页**：`afterId` + order=desc，不用 OFFSET（遍历中新建的空间
 *   会把后面的行挤掉，本项目栽过四次）。
 *
 * WS 订阅 `spaces:list` 只当刷新铃：`space.*` 事件到达即从第一页重拉。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useT, formatDateTime, formatNumber } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import { useLiveEvents } from '../dashboard/hooks.js';
import { FilterChips, SectionStatus, ToneBadge, TruncationNotice } from './bits.js';
import { SpaceCreateDialog } from './SpaceCreateDialog.js';
import {
  SPACES_PAGE_LIMIT,
  SPACE_KIND_OPTIONS,
  SPACE_STATUS_OPTIONS,
  appendSpacePage,
  isSpacePageFull,
  nextSpaceCursor,
  spaceKindMessageKey,
  spaceOriginMessageKey,
  spaceOriginTone,
  spaceRefreshVersion,
  spaceStatusMessageKey,
  spaceStatusTone,
  spaceSubjectMessageKey,
  spacesListOpenInput,
  spacesListPath,
  type SpaceKind,
  type SpaceListResponse,
  type SpaceStatus,
  type SpaceView,
} from './spaces-logic.js';
import type { SpacesMountProps } from './types.js';
import styles from './spaces.module.css';

/** 事件突发的合并窗口；首拉不等（同 dashboard/hooks.ts 的尾沿去抖）。 */
const REFRESH_DEBOUNCE_MS = 400;

export function SpacesLibrary(props: SpacesMountProps) {
  const t = useT();
  const { api } = props;

  const events = useLiveEvents(props.hub, spacesListOpenInput());
  const version = useMemo(() => spaceRefreshVersion(events), [events]);

  const [kind, setKind] = useState<SpaceKind | null>(null);
  const [status, setStatus] = useState<SpaceStatus | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [spaces, setSpaces] = useState<SpaceView[] | null>(null);
  /** 最近一页的条数——判断"这一页装满没有"用它，不能用累计条数 */
  const [lastPageCount, setLastPageCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exhausted, setExhausted] = useState(false);

  // 首页加载 / 筛选变更 / 事件刷新：一律从第一页重来。
  // 已翻过的页不保留是有意的——保留就要与新到的行做一次合并，而合并规则会
  // 在"刚被别人冻结的空间还该不该留在 status=active 的结果里"上立刻含糊。
  useEffect(() => {
    let cancelled = false;
    const run = async (): Promise<void> => {
      try {
        const response = await api.get<SpaceListResponse>(
          spacesListPath({ kind, status, limit: SPACES_PAGE_LIMIT }),
        );
        if (cancelled) return;
        setSpaces(response.spaces);
        setLastPageCount(response.spaces.length);
        setExhausted(!isSpacePageFull(response.spaces.length, SPACES_PAGE_LIMIT));
        setError(null);
      } catch (loadError: unknown) {
        // 重拉失败不清空旧快照：错误与列表并排展示
        if (!cancelled) setError(errorText(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    setLoading(true);
    const timer = setTimeout(() => void run(), version === 0 ? 0 : REFRESH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, kind, status, version]);

  const loadMore = useCallback(async (): Promise<void> => {
    const cursor = nextSpaceCursor(spaces ?? []);
    if (cursor === null) return;
    setLoadingMore(true);
    try {
      const response = await api.get<SpaceListResponse>(
        spacesListPath({ kind, status, afterId: cursor, limit: SPACES_PAGE_LIMIT }),
      );
      setSpaces((previous) => appendSpacePage(previous ?? [], response.spaces));
      setLastPageCount(response.spaces.length);
      setExhausted(!isSpacePageFull(response.spaces.length, SPACES_PAGE_LIMIT));
      setError(null);
    } catch (loadError: unknown) {
      setError(errorText(loadError));
    } finally {
      setLoadingMore(false);
    }
  }, [api, kind, status, spaces]);

  const rows = spaces ?? [];

  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{t('shell.library.spaces')}</h2>
        {spaces !== null ? (
          <span className={styles.count}>
            {t('spaces.list.windowCount', { count: formatNumber(rows.length) })}
          </span>
        ) : null}
        <button type="button" className={styles.headerAction} onClick={() => setCreateOpen(true)}>
          {t('spaces.create.button')}
        </button>
      </header>
      {/* 建完直接进新空间的详情页；清单由 space.* 事件驱动重拉，这里不做乐观更新 */}
      <SpaceCreateDialog
        api={api}
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onSelect={props.onSelect}
      />
      <p className={styles.pageSubtitle}>{t('spaces.list.hint')}</p>

      <section className={styles.section} aria-label={t('shell.library.spaces')}>
        <div className={styles.filterBar}>
          <FilterChips
            label={t('spaces.filter.kind')}
            options={SPACE_KIND_OPTIONS}
            optionLabel={(option) => t(spaceKindMessageKey(option))}
            value={kind}
            onChange={setKind}
          />
          <span className={styles.filterSpacer} />
          <FilterChips
            label={t('spaces.filter.status')}
            options={SPACE_STATUS_OPTIONS}
            optionLabel={(option) => t(spaceStatusMessageKey(option))}
            value={status}
            onChange={setStatus}
          />
        </div>

        <SectionStatus
          loading={loading && spaces === null}
          errorMessage={error}
          loadingKey="spaces.list.loading"
          errorKey="spaces.list.loadError"
          empty={spaces !== null && rows.length === 0}
          emptyKey="spaces.list.empty"
        />

        {rows.length > 0 ? (
          <div className={styles.list}>
            {rows.map((space) => (
              <button
                key={space.id}
                type="button"
                className={styles.rowButton}
                onClick={() => props.onSelect({ kind: 'space', id: space.id })}
              >
                {/* 空间标题是人/内核写的文本，原样展示 */}
                <span className={styles.rowMain}>{space.title}</span>
                <ToneBadge tone="neutral" label={t(spaceKindMessageKey(space.kind))} />
                <ToneBadge
                  tone={spaceOriginTone(space.origin)}
                  label={t(spaceOriginMessageKey(space.origin))}
                />
                <ToneBadge
                  tone={spaceStatusTone(space.status)}
                  label={t(spaceStatusMessageKey(space.status))}
                />
                <span className={styles.rowTime}>{formatDateTime(new Date(space.createdAt))}</span>
                <span className={`${styles.mono} ${styles.rowMeta}`}>
                  {t('spaces.list.subjectOf', {
                    subject: `${t(spaceSubjectMessageKey(space.subjectType))} ${space.subjectId}`,
                  })}
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {/* 「没列全」如实说：count 是本页条数，不是总数 */}
        {spaces !== null && !exhausted ? (
          <TruncationNotice>
            {t('spaces.list.mayHaveMore', { limit: formatNumber(SPACES_PAGE_LIMIT) })}
          </TruncationNotice>
        ) : null}

        {spaces !== null && rows.length > 0 ? (
          <div className={styles.actionRow}>
            {exhausted ? (
              <span className={styles.note}>{t('spaces.list.noMore')}</span>
            ) : (
              <button
                type="button"
                className={styles.button}
                disabled={loadingMore || lastPageCount === 0}
                onClick={() => void loadMore()}
              >
                {loadingMore ? t('spaces.list.loadingMore') : t('spaces.list.loadMore')}
              </button>
            )}
          </div>
        ) : null}
      </section>
    </div>
  );
}
