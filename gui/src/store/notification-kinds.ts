/**
 * 收件箱条目"是哪一族"的判据，以及 severity 的色调映射（xhigh 评审收口去重）。
 *
 * 收口前 `notification.approval.requested` 这个字符串在 GUI 里被硬判两处
 * （inbox-logic.actionSpecOf 全等比较、dashboard-logic.DECISION_ITEM_TYPES
 * 又抄一份），而内核作者在 task-routes.ts:414-419 的注释里点名警告过这种形态：
 *
 * > 判"什么算审批条目"只有审批服务一个说法（见 ApprovalService.decideByInboxRef），
 * > 在这里照着事件类型字符串再判一次的话，将来加第二种审批就会有一处漏改。
 *
 * 所以这里做两件事：判据收敛成一处，且从**全等**改成**前缀**匹配。真正的分流
 * 判据是内核响应体的 `kind` 字段（approve/reject 端点先问审批服务，返回
 * kind='approval' 才是审批那条路）；本模块只是"要不要给这条画按钮"的前置猜测，
 * 猜宽一点（前缀）的代价是多画一对按钮并由内核如实报错，猜窄了的代价是
 * **一条等着人放行的审批在 GUI 里连按钮都没有**——后者严重得多。
 */

/** 逐操作审批请求的类型前缀（approvals/service.ts:37 的 requested 走这一族）。 */
export const APPROVAL_NOTIFICATION_PREFIX = 'notification.approval.';

/** 任务验收请求：人拍板的另一族（推 submitted → completed / revision）。 */
export const REVIEW_REQUIRED_TYPE = 'notification.task.review_required';

/** 是不是逐操作审批请求（前缀匹配：将来加第二种审批类型不需要改这里）。 */
export function isApprovalNotification(type: string): boolean {
  return type.startsWith(APPROVAL_NOTIFICATION_PREFIX);
}

/** 是不是"要人拍板"的条目（审批 或 验收）——工作台/驾驶舱的 decisions 分流用。 */
export function isDecisionNotification(type: string): boolean {
  return isApprovalNotification(type) || type === REVIEW_REQUIRED_TYPE;
}

/**
 * severity 的语义色调（颜色绑定留在各视图的 css module，同 store/task-status 的约定）。
 * 这是 TaskStatusTone 的子集，可直接喂给驾驶舱的 ToneBadge。
 */
export type SeverityTone = 'neutral' | 'warn' | 'danger';

/**
 * severity → 色调。认不出的值按 neutral（**只是不加色**，不是"猜成提示"）——
 * 文案侧的处理见各视图的 severityMessageKey：认不出返回 null、原样直显。
 */
export function severityTone(severity: string): SeverityTone {
  if (severity === 'error') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'neutral';
}
