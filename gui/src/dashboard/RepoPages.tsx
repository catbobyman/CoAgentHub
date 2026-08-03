/**
 * Repository 资源页（17 号票）：资源库 Repos 清单（详情页入口）+ 只读详情页。
 *
 * 数据面：GET /api/repos / GET /api/repos/:name（只读，07 号票）。
 * 硬约束（api-surface §6 第 6 条）：brokenTeams 不能省略——repos.yaml 读坏的
 * 团队必须能被看见。exists=false 如实标注（注册不失败是设计，见 repo-routes.ts）。
 * 注册表是文件资产、手改即生效且不发事件，故本页无实时订阅，进页现拉。
 */
import type { SelectedObject } from '../shell/routing.js';
import { useT } from '../i18n/index.js';
import type { DashboardMountProps } from './types.js';
import { useApiGet } from './hooks.js';
import { SectionStatus, ToneBadge } from './bits.js';
import styles from './dashboard.module.css';

interface RepoItem {
  name: string;
  path: string;
  description: string | null;
  exists: boolean;
  governedBy: string[];
}

interface BrokenTeamItem {
  name: string;
  dir: string;
  code: string;
  message: string;
}

interface RepoListResponse {
  repos: RepoItem[];
  brokenTeams: BrokenTeamItem[];
  count: number;
}

function ExistsBadge(props: { exists: boolean }) {
  const t = useT();
  return (
    <ToneBadge
      tone={props.exists ? 'ok' : 'warn'}
      label={props.exists ? t('dashboard.repos.exists') : t('dashboard.repos.missing')}
    />
  );
}

function GovernedBy(props: { teams: string[]; onSelect: (selected: SelectedObject) => void }) {
  const t = useT();
  if (props.teams.length === 0) {
    // 空数组 = "已注册、暂无团队管辖"——合法中间态，如实标注而不是留白
    return <span className={styles.rowMeta}>{t('dashboard.repos.ungoverned')}</span>;
  }
  return (
    <>
      <span className={styles.rowMeta}>{t('dashboard.repos.governedBy')}</span>
      {props.teams.map((team) => (
        <button
          key={team}
          type="button"
          className={styles.inlineButton}
          onClick={() => props.onSelect({ kind: 'team', name: team })}
        >
          {team}
        </button>
      ))}
    </>
  );
}

/** brokenTeams 块（清单页与项目「仓库」标签共用）。 */
function BrokenTeams(props: { broken: readonly BrokenTeamItem[] }) {
  const t = useT();
  if (props.broken.length === 0) return null;
  return (
    <div className={styles.dagBlock}>
      <p className={styles.dagBlockTitle}>
        {t('dashboard.repos.brokenTitle', { count: props.broken.length })}
      </p>
      <div className={styles.list}>
        {props.broken.map((item) => (
          <p key={item.name} className={styles.rowDanger}>
            {t('dashboard.repos.brokenItem', {
              name: item.name,
              code: item.code,
              message: item.message,
            })}
          </p>
        ))}
      </div>
    </div>
  );
}

/** 仓库清单本体（ReposLibrary 与项目驾驶舱「仓库」标签共用同一份画法）。 */
export function RepoListView(props: {
  api: DashboardMountProps['api'];
  onSelect: (selected: SelectedObject) => void;
}) {
  const list = useApiGet<RepoListResponse>(props.api, '/api/repos');
  return (
    <>
      <SectionStatus
        loading={list.loading}
        errorMessage={list.error?.message ?? null}
        empty={list.data !== null && list.data.repos.length === 0}
        emptyKey="dashboard.repos.empty"
      />
      {list.data !== null && list.data.repos.length > 0 ? (
        <div className={styles.list}>
          {list.data.repos.map((repo) => (
            <button
              key={repo.name}
              type="button"
              className={styles.rowButton}
              onClick={() => props.onSelect({ kind: 'repo', name: repo.name })}
            >
              <span className={styles.rowMain}>{repo.name}</span>
              <ExistsBadge exists={repo.exists} />
              <GovernedBy teams={repo.governedBy} onSelect={props.onSelect} />
              <span className={`${styles.mono} ${styles.rowDetail}`}>{repo.path}</span>
              {repo.description !== null ? (
                <span className={styles.rowDetail}>{repo.description}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
      {list.data !== null ? <BrokenTeams broken={list.data.brokenTeams} /> : null}
    </>
  );
}

/** 资源库 Repos 清单（Repository 详情页的入口）。 */
export function ReposLibrary(props: DashboardMountProps) {
  const t = useT();
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{t('shell.library.repos')}</h2>
      </header>
      <p className={styles.pageSubtitle}>{t('dashboard.repos.hint')}</p>
      <section className={styles.section} aria-label={t('shell.library.repos')}>
        <RepoListView api={props.api} onSelect={props.onSelect} />
      </section>
    </div>
  );
}

/** Repository 资源详情页（只读，/api/repos/:name）。 */
export function RepoDetail(props: DashboardMountProps & { repoName: string }) {
  const t = useT();
  const detail = useApiGet<RepoItem>(
    props.api,
    `/api/repos/${encodeURIComponent(props.repoName)}`,
  );
  const repo = detail.data;
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{props.repoName}</h2>
        {repo !== null ? <ExistsBadge exists={repo.exists} /> : null}
      </header>
      <section className={styles.section} aria-label={props.repoName}>
        <SectionStatus
          loading={detail.loading}
          errorMessage={detail.error?.message ?? null}
          empty={false}
          emptyKey="dashboard.empty"
        />
        {repo !== null ? (
          <>
            <dl className={styles.detailList}>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.repo.field.path')}</dt>
                <dd className={styles.mono}>{repo.path}</dd>
              </div>
              <div className={styles.detailRow}>
                <dt>{t('dashboard.repo.field.description')}</dt>
                <dd>{repo.description ?? t('dashboard.repo.noDescription')}</dd>
              </div>
            </dl>
            <p className={styles.note}>
              <GovernedBy teams={repo.governedBy} onSelect={props.onSelect} />
            </p>
            <p className={styles.note}>{t('dashboard.repo.readonlyNote')}</p>
          </>
        ) : null}
      </section>
    </div>
  );
}
