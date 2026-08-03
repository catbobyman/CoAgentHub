/**
 * 挂载契约的 props 形状（主脑钉死，index.tsx 原样再导出）。
 * 单独成文是为了让各子页 import 时不绕经 index.tsx（避免组件间的环状 import）。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';

/** 三件套装配 props：与 MainView 的挂载点一一对应。 */
export interface DashboardMountProps {
  api: ApiClient;
  hub: TimelineHub;
  onSelect: (selected: SelectedObject) => void;
}
