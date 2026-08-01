import { CoagentError } from '../../shared/errors.js';
import { loadAllTeamRepositoryAssets, sameRepoPath } from '../teams/store.js';
import type { BrokenTeamAsset } from '../teams/types.js';
import { loadWorkspaceRepoRegistry } from './store.js';
import type { WorkspaceRepoView } from './types.js';

/**
 * Workspace 仓库注册表的查询服务（07 号票；设计文档 07 §五）。
 *
 * ## 两层模型在这里汇合
 *
 * Workspace 注册表（`~/.coagenthub/repos.yaml`）回答"有哪些仓库、各自在哪"；
 * 团队 repos.yaml 回答"谁管辖"。本服务把两层读出来合成 {@link WorkspaceRepoView}：
 * 注册条目 + 管辖团队名单。汇合时注册表被作为 {@link WorkspaceRepoLookup} 传给团队域
 * 装载器——name-only 条目的解析、"同名不同路径 → 报错不猜"的执法都在那一处完成
 * （判据一份，本服务不抄第二份）。
 *
 * ## 只有查询，没有写入
 *
 * 写入（注册/注销仓库）属于 19 号票的 CLI 面；REST 路由由主代理统一装配。
 * 每次调用都现读文件——文件是真相，手改即生效，这里没有缓存这一层。
 */

export interface RepoServiceOptions {
  /** Workspace 注册表文件（DataPaths.reposFile） */
  reposFile: string;
  /** 团队目录根（DataPaths.teams）——管辖声明在 teams/<t>/repos.yaml */
  teamsRoot: string;
}

export interface RepoListResult {
  repos: WorkspaceRepoView[];
  /**
   * repos.yaml 读不进来的团队，原样报出来而不是跳过（与团队域同款纪律：
   * 跳过的症状是"我明明登记了管辖，repo list 里却没有"）。
   */
  brokenTeams: BrokenTeamAsset[];
}

export class RepoRegistryService {
  constructor(private readonly options: RepoServiceOptions) {}

  /** 全部注册仓库 + 各自的管辖团队。 */
  list(): RepoListResult {
    const registry = loadWorkspaceRepoRegistry(this.options.reposFile);
    const teams = loadAllTeamRepositoryAssets(this.options.teamsRoot, registry);
    return {
      repos: registry.repos.map((repo) => ({
        ...repo,
        governedBy: governedBy(repo.path, teams.teams),
      })),
      brokenTeams: teams.broken,
    };
  }

  /** 一个注册仓库。查不到就 not_found,并把已注册的名单写进错误（空注册表单独说）。 */
  show(name: string): WorkspaceRepoView {
    const { repos } = this.list();
    const found = repos.find((repo) => repo.name === name);
    if (found !== undefined) return found;
    throw new CoagentError(
      'not_found',
      `Workspace 注册表 ${this.options.reposFile} 里没有仓库 "${name}"。` +
        (repos.length > 0
          ? `已注册的仓库：${repos.map((repo) => repo.name).join('、')}。`
          : '注册表当前是空的——在这个文件里加一条 repos: 条目即可注册。') +
        '如果你找的是某个团队私有登记的仓库（只写在团队 repos.yaml 里、没进注册表），请用 team show 查。',
      { details: { file: this.options.reposFile, repo: name, registered: repos.map((r) => r.name) } },
    );
  }
}

/**
 * 哪些团队管辖这个路径的仓库。判据是解析后的路径相同（sameRepoPath——与
 * "同名不同路径"检查同一份判据）：只写 name 的团队条目解析自注册表,天然命中;
 * 同名不同路径的条目在装载阶段已经报错落入 broken,走不到这里。
 */
function governedBy(
  repoPath: string,
  teams: ReadonlyArray<{ name: string; repos: ReadonlyArray<{ path: string }> }>,
): string[] {
  return teams
    .filter((team) => team.repos.some((repo) => sameRepoPath(repo.path, repoPath)))
    .map((team) => team.name)
    .sort((a, b) => a.localeCompare(b));
}
