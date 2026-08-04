/**
 * 团队资源页的挂载契约（28 号票三档 3B）。主脑持有：导出名与 props 形状是
 * MainView 的接线依据，实现方拥有目录其余部分但不得改本文件签名。
 *
 * 形态照 27 号票的 spaces/：清单页 → 详情页两级，详情页承载写动作。
 *
 * - TeamsLibrary：`{kind:'library', section:'teams'}` 的主视图。GET /api/teams
 *   （无分页、无过滤——内核的 query 是空 strictObject），broken 团队必须如实
 *   展示（16-api-surface.md §6 硬约束第 6 条，此前内联实现已守，改造不得丢）。
 *   页头带「新建团队」按钮，弹窗挂在页内（照 AgentCreateDialog 的形态，
 *   触发点在本页而非左树，不必占用 Shell 的弹窗槽位）。
 * - TeamDetail：`{kind:'team-detail', name}` 的主视图。GET /api/teams/:name
 *   （带 identityPrompt 全文），承载团队管理三件事：加成员 / 删成员 / 实例化，
 *   外加「打开频道」跳 `{kind:'team'}` 时间流。
 *
 * ## 这个页面**不能**做的事（内核边界，实现方不得绕）
 *
 * 内核显式拒绝 PATCH/PUT /api/teams/:name（team-routes.ts:302-311）：团队是
 * 文件资产，标题/厂商/模型/身份提示词/管辖仓库只能改文件。页面要如实指路
 * （显示 dir 与 files 路径），不得造出第二个权威。同理没有删团队端点——
 * 建团队表单必须把「建了收不回」说在前面。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';

export interface TeamsMountProps {
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}

export interface TeamDetailProps extends TeamsMountProps {
  /** 团队名即标识（文件资产，无 id） */
  teamName: string;
}

export { TeamsLibrary } from './TeamsList.js';
export { TeamDetail } from './TeamDetailPage.js';
