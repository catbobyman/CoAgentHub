/**
 * 挂载契约的 props 形状（主脑钉死，index.tsx 原样再导出）。
 * 单独成文是为了让各子组件 import 时不绕经 index.tsx（避免组件间的环状 import，
 * 与 dashboard/types.ts 同型做法）。
 */
import type { ApiClient } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';

export interface NewWorkPageProps {
  api: ApiClient;
  onSelect: (selected: SelectedObject) => void;
}

export interface ProjectCreateDialogProps {
  api: ApiClient;
  open: boolean;
  onClose: () => void;
  onSelect: (selected: SelectedObject) => void;
}

/**
 * 初始化 Manager 弹窗（3B）。**没有 onSelect**：Manager 不是导航目标，
 * 建完人还留在新建工作页继续写需求。
 */
export interface ManagerInitDialogProps {
  api: ApiClient;
  open: boolean;
  onClose: () => void;
  /**
   * 提交成功后的回调。`created` 即响应的同名字段：false = 幂等命中
   * （Manager 本来就在位，一个字段都没改），两种情况要给不同的话。
   * 调用方据此重拉 /api/status——**不做乐观更新**。
   */
  onDone: (created: boolean) => void;
}
