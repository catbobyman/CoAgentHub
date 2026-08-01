import type { WorkspaceRepoLookup } from '../teams/types.js';

/**
 * Workspace 级仓库注册表的领域类型（07 号票；设计文档 07 §五结论 1/2）。
 *
 * ```text
 * ~/.coagenthub/repos.yaml     # Workspace 级注册:name → 绝对路径 + 描述
 * ~/.coagenthub/teams/<t>/repos.yaml   # 团队级管辖声明(path 可省,省了按 name 来查这里)
 * ```
 *
 * ## 配置 vs 状态的分界
 *
 * "本机哪个路径是哪个仓库"是**配置**——人手写、可 git 管理、可随模板分发,所以它是
 * 文件资产,与团队域同一份装载纪律(文件是真相、手改即生效、没有缓存这一层)。
 * "哪个任务在哪个仓库开了哪个 worktree"是**状态**,那一份进数据库(worktree 台账),
 * 不在这里。
 *
 * ## 为什么不是"全部团队 repos.yaml 的并集"
 *
 * 并集表达不了"**已注册、但暂无团队管辖**"这个合法中间态(新克隆一个仓库、还没决定
 * 谁管),而这个态对应着 `coagent do` 一句有用的提示。所以注册表独立存在,
 * `governedBy` 为空不是异常,是如实标注。
 */

/** Workspace 注册表里的一条登记。 */
export interface WorkspaceRepoAsset {
  name: string;
  /** 完整绝对路径。注册表存在的全部理由就是 name → 路径,所以这里 path 必填。 */
  path: string;
  description: string | null;
  /**
   * 这个路径此刻存不存在。
   *
   * **注册不失败**(设计 §五结论 4,与 TeamRepoAsset.exists 同一口径):模板拷到新机器时
   * 仓库多半还没克隆,那时报错等于让模板无法先行分发。建 worktree 时才硬失败——
   * 那是第二阶段的事,这里只如实标注。
   */
  exists: boolean;
}

/**
 * 装载好的 Workspace 注册表。同时就是 teams 域要的 {@link WorkspaceRepoLookup}——
 * 团队 repos.yaml 的 name-only 条目拿 name 到这里查路径。
 *
 * 文件不存在 = 空注册表,**不抛错**(与"teams 根不存在 = 没有团队"同款纪律)。
 */
export interface WorkspaceRepoRegistry extends WorkspaceRepoLookup {
  repos: WorkspaceRepoAsset[];
}

/**
 * `repo list` / `repo show` 的一行:注册条目 + 声明管辖它的团队名单。
 */
export interface WorkspaceRepoView extends WorkspaceRepoAsset {
  /**
   * 声明管辖这个仓库的团队名(按名称排序)。判据是**解析后的路径相同**
   * (与同名不同路径检查共用 sameRepoPath 那一份判据):
   * 团队只写 name 的,路径解析自注册表,天然相同;写了 path 且与注册表一致的,相同;
   * 写了 path 且同名不同路径的,装载层已经报错,走不到这里。
   *
   * 空数组 = "已注册、暂无团队管辖"——合法中间态,不是数据缺失。
   */
  governedBy: string[];
}
