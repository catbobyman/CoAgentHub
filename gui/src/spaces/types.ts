/**
 * 挂载契约的 props 形状（主脑钉死，index.tsx 原样再导出）。
 * 单独成文是为了让各子页 import 时不绕经 index.tsx（避免组件间的环状 import），
 * 与 dashboard/types.ts 同款做法。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';

export interface SpacesMountProps {
  api: ApiClient;
  hub: TimelineHub;
  /** 详情页「进锚定对象的时间流」等导航用（空间的消息流不在本页，SPEC §12.2）。 */
  onSelect: (selected: SelectedObject) => void;
}
