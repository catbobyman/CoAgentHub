/**
 * 创建面（28 号票一档）的挂载入口。**组件名与 props 由主脑钉死**（types.ts），
 * 本文件只做再导出——17/18/27 同型做法。
 *
 * - NewWorkPage：新建工作整页（路由伪对象 `{kind:'new-work'}`）。
 *   双模式（Manager 规划 / 直接指定 Agent）走 `POST /api/work`：
 *   Manager 模式 `{request, requireManager:true}` → 成功后 onSelect 进
 *   `{kind:'conversation', id: res.conversation.id}`；
 *   直接模式 `{request, agent, direct:true, requiresHumanAcceptance, title?}` →
 *   onSelect 进 `{kind:'task', id: res.task.id}`（task 为 null 按错误处理，不硬跳）。
 *   Manager 未创建（/api/status 的 manager.present !== true）时 Manager 模式
 *   禁用并给理由文案（裁决 2：不藏不装）。**3B 起理由旁边有「初始化 Manager」
 *   按钮**（一档写的"不做一键初始化"到期解除）：弹窗预填 GET /api/manager 404
 *   时 details.defaults 的 name/vendor/cwd，人确认后 `POST /api/manager`。
 *   刻意不做一键盲建——Manager 是 Workspace 单例，vendor/cwd 定了就改不了
 *   （端点幂等：再调传不同值不生效也不报错），换它们等于换会话作用域。
 * - ProjectCreateDialog：新建项目弹窗（shell/Dialog 原语承载）。
 *   `POST /api/projects {name, goal?, activate:true}` → 成功后 onSelect 进
 *   `{kind:'project', id}` 并 onClose。原型的「仓库目录」「执行策略」两字段
 *   是虚构的，弃（裁决 4）。
 *
 * 纯规则（标题推导 / payload 构造 / 可提交性判定）在 create-logic.ts，
 * node:test 直测见 test/unit/gui-create-logic.test.ts。
 */
export type {
  NewWorkPageProps,
  ProjectCreateDialogProps,
  ManagerInitDialogProps,
} from './types.js';
export { NewWorkPage } from './NewWorkPage.js';
export { ProjectCreateDialog } from './ProjectCreateDialog.js';
export { ManagerInitDialog } from './ManagerInitDialog.js';
