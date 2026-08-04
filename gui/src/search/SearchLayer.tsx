/**
 * 全局搜索浮层（28 号票三档 3C）。挂载契约与"为什么是浮层不是路由"见 ./index.tsx，
 * 匹配/分组/排序/映射的全部规则在 ./search-logic.ts（node:test 直测），这里只画。
 *
 * ## 形态
 *
 * 非阻塞浮层（原型 SearchLayer 同型）：顶栏下方落一块面板，遮罩点击关、Escape 关、
 * 选中结果即导航并关。打开时焦点进输入框；上下键移动高亮、回车确认（原型没做，
 * 这里补上——搜索框不让人用键盘走完，就等于逼人抬手去摸鼠标）。
 *
 * ## 三件必须如实说的事
 *
 * 1. **窗口天花板**：只搜得到外壳窗口内的 200 条/类，`search.truncated` 常驻脚注。
 *    它是这层能力的属性，不是某次查询的结论，所以不按"是否真的截断了"闪现——
 *    用户没法从结果里看出"还有更早的没搜"，那就得一直写着。
 * 2. **团队是另拉的**：外壳的 sources 里没有团队，浮层首次打开拉一次 `/api/teams`。
 *    正在拉时说 `search.loading`，拉失败原样展示错误（`teams.list.loadError`——
 *    search 片里没有专属键，见收口报告），**其余三类照常可搜**。
 * 3. 结果里的名字全是内核产生的文本，原样展示，不进 i18n 目录。
 */
// React 的 KeyboardEvent 改名引入：裸名会遮蔽 DOM 全局的同名类型，
// 而下面的 document 监听器要的正是后者
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { toErrorShape } from '../api/client.js';
import type { ApiErrorShape } from '../api/contract.js';
import { formatNumber, useT } from '../i18n/index.js';
import {
  SEARCH_WINDOW,
  buildSearchGroups,
  countResults,
  flattenResults,
  moveActive,
  normalizeQuery,
  teamNamesFrom,
  type SearchResult,
  type SearchTeamListResponse,
  type SearchTeamSummary,
} from './search-logic.js';
import type { SearchLayerProps } from './index.js';
import styles from './search.module.css';

/** query 是空 strictObject（team-routes.ts:161）：多拼一个参数就是 400，一个都不拼。 */
const TEAMS_PATH = '/api/teams';

export function SearchLayer(props: SearchLayerProps) {
  const t = useT();
  const { open, onClose, onSelect, api, sources } = props;

  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [teams, setTeams] = useState<readonly SearchTeamSummary[] | null>(null);
  const [teamsError, setTeamsError] = useState<ApiErrorShape | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** 团队只在首次打开拉一次（编制不会在一次会话里频繁变，重开浮层不该再打一发） */
  const requested = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open || requested.current) return;
    requested.current = true;
    void (async () => {
      try {
        const response = await api.get<SearchTeamListResponse>(TEAMS_PATH);
        if (!alive.current) return;
        setTeams(teamNamesFrom(response));
      } catch (error: unknown) {
        if (!alive.current) return;
        // teams 保持 null：团队组不出现，其余三类照常搜；错误另起一行如实说
        setTeamsError(toErrorShape(error));
      }
    })();
  }, [open, api]);

  // Escape 挂 document：焦点被结果按钮拿走后仍要能退出（同 shell/Dialog 的做法）
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    inputRef.current?.focus();
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const groups = useMemo(
    () => buildSearchGroups({ sources, teams, query }),
    [sources, teams, query],
  );
  const flat = useMemo(() => flattenResults(groups), [groups]);
  const total = countResults(groups);
  /** 结果键 → 线性下标（渲染时判高亮，避免逐行 findIndex） */
  const indexByKey = useMemo(() => {
    const map = new Map<string, number>();
    flat.forEach((result, index) => map.set(result.key, index));
    return map;
  }, [flat]);

  // 结果集一变，高亮回到第一条（停在旧下标会让回车跳到一个刚被过滤掉的对象）
  useEffect(() => {
    setActive(0);
  }, [groups]);

  function close(): void {
    // 下次打开是一张白纸（同 ProjectCreateDialog 的收尾纪律）
    setQuery('');
    setActive(0);
    onClose();
  }

  function choose(result: SearchResult): void {
    onSelect(result.select);
    close();
  }

  function onInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((current) => moveActive(current, event.key === 'ArrowDown' ? 1 : -1, total));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const result = flat[active];
      if (result !== undefined) choose(result);
    }
  }

  if (!open) return null;

  const empty = normalizeQuery(query) === '';
  const teamsPending = teams === null && teamsError === null;

  return (
    <div className={styles.layer}>
      <button
        type="button"
        className={styles.backdrop}
        aria-label={t('search.close')}
        onClick={close}
      />
      <section className={styles.panel} role="dialog" aria-label={t('search.title')}>
        <div className={styles.inputRow}>
          <input
            ref={inputRef}
            type="search"
            className={styles.input}
            value={query}
            autoComplete="off"
            aria-label={t('search.title')}
            placeholder={t('search.placeholder')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onInputKeyDown}
          />
          <button type="button" className={styles.closeButton} onClick={close}>
            {t('search.close')}
          </button>
        </div>

        <div className={styles.results}>
          {empty ? <p className={styles.note}>{t('search.hint')}</p> : null}
          {!empty && total === 0 ? <p className={styles.note}>{t('search.empty')}</p> : null}

          {/* 空组不在 groups 里（search-logic 从数据面根除），所以空组标题不可能出现 */}
          {groups.map((group) => (
            <div key={group.kind} className={styles.group}>
              <h3 className={styles.groupTitle}>{t(group.titleKey)}</h3>
              {group.results.map((result) => {
                const highlighted = indexByKey.get(result.key) === active;
                return (
                  <button
                    key={result.key}
                    type="button"
                    className={styles.result}
                    aria-current={highlighted ? 'true' : undefined}
                    onMouseEnter={() => {
                      const index = indexByKey.get(result.key);
                      if (index !== undefined) setActive(index);
                    }}
                    onClick={() => choose(result)}
                  >
                    {/* 对象名是内核产生的文本，原样展示 */}
                    <span className={styles.resultLabel}>{result.label}</span>
                    <span className={styles.resultKind}>{t(result.kindLabelKey)}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        <footer className={styles.footer}>
          {!empty ? (
            <span className={styles.count}>
              {t('search.resultCount', { count: formatNumber(total) })}
            </span>
          ) : null}
          <span className={styles.ceiling}>
            {t('search.truncated', { limit: formatNumber(SEARCH_WINDOW) })}
          </span>
          {teamsPending ? <span className={styles.pending}>{t('search.loading')}</span> : null}
          {teamsError !== null ? (
            <span className={styles.error}>
              {t('search.teamsError', { message: teamsError.message })}
            </span>
          ) : null}
        </footer>
      </section>
    </div>
  );
}
