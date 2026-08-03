/**
 * B 形态：工作台 / 项目驾驶舱 / Agent·Repo 资源页（17 号票，SPEC §12.2）。
 *
 * 本文件是主脑放的**挂载契约**：MainView 只 import 这里的导出，props 形状
 * 由主脑钉死。实现拆在本目录的子文件里：
 * - WorkspaceDashboard.tsx —— B 工作台（跨项目状态 / 异常 / 预算 / 待审批）
 * - ProjectDashboard.tsx —— B 执行驾驶舱（五标签 总览｜任务｜团队｜仓库｜活动）
 * - ProjectDag.tsx —— 任务执行图（GET /api/projects/:ref/dag）
 * - AgentPages.tsx / RepoPages.tsx —— 资源库清单与详情页
 * - dashboard-logic.ts —— 全部纯规则（node:test 直测）
 * 对外导出的组件名与 props 与契约原文一致，未改。
 */
export type { DashboardMountProps } from './types.js';
export { WorkspaceDashboard } from './WorkspaceDashboard.js';
export { ProjectDashboard } from './ProjectDashboard.js';
export { AgentsLibrary, AgentDetail } from './AgentPages.js';
export { ReposLibrary, RepoDetail } from './RepoPages.js';
