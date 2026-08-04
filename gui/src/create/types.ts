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
