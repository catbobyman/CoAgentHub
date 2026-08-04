/**
 * 协作空间面（27 号票，SPEC §12.2 独立一行 + §4）：Spaces 清单页与空间详情页。
 *
 * 本文件是主脑放的**挂载契约**：MainView 只 import 这里的导出，props 形状
 * 由主脑钉死。27 号票实现 agent 拥有 gui/src/spaces/ 整个目录，可以把实现
 * 拆成任意子文件，但对外导出必须保持本文件的组件名与 props 不变；
 * 改契约先报主脑（同 api/contract.ts 的规矩）。
 *
 * 实现拆分（组件名与 props 与契约原文一致，未改）：
 * - SpacesList.tsx —— 资源库 Spaces 清单（筛选 + keyset 分页 + frozen 标注）
 * - SpaceCreateDialog.tsx —— 新建空间弹窗（3B；清单页页头挂载，也可被别处复用）
 * - SpaceDetailPage.tsx —— 空间详情（锚定对象入口 + 成员清单含 addedBy/addedAt）
 * - MemberAdmin.tsx —— 三档可写性下的写动作（增删成员 / 冻结解冻 / 可达性判词）
 * - space-write.ts —— 写请求的执行 seam（DELETE 的窄通道，见该文件头注释）
 * - spaces-logic.ts —— 全部纯规则（node:test 直测），组件只画不算
 * - bits.tsx / spaces.module.css —— 展示件与令牌化样式
 */
export type { SpacesMountProps, SpaceCreateDialogProps } from './types.js';
export { SpacesLibrary } from './SpacesList.js';
export { SpaceDetail } from './SpaceDetailPage.js';
export { SpaceCreateDialog } from './SpaceCreateDialog.js';
