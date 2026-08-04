/**
 * 全局搜索浮层的挂载契约（28 号票三档 3C）。主脑持有：导出名与 props 是
 * Shell 的接线依据，实现方拥有目录其余部分但不得改本文件签名。
 *
 * ## 为什么是浮层而不是路由
 *
 * 搜索是**瞬时动作**不是对象：`SelectedObject` 的语义是"主视图此刻在看什么"，
 * 而搜索层是盖在它上面的一次性交互，关掉就没了。原型的 SearchLayer 同型
 * （非阻塞浮层、Escape 关、点结果即导航并关闭）。搜索结果也不值得分享地址。
 * 因此不新增 routing kind，照 ProjectCreateDialog 的做法由 Shell 承载状态。
 *
 * ## 数据面：标题级子串过滤，天花板要说出来
 *
 * 吃外壳已有的三份清单（projects / tasks / conversations，各 200 条窗口，
 * useShellData.ts 的 LIST_LIMIT）+ 自拉一次 `/api/teams`（外壳不拉团队）。
 * 内核**没有任何检索端点**，且 `/api/projects` 与 `/api/conversations` 连
 * keyset 游标都不暴露——窗口外的对象搜不到，这是硬天花板，必须在 UI 上写明
 * （`search.truncated`），不许假装搜的是全量。
 */
import type { ApiClient } from '../api/contract.js';
import type { SelectedObject } from '../shell/routing.js';
import type { TreeSources } from '../shell/tree.js';

export interface SearchLayerProps {
  open: boolean;
  onClose: () => void;
  /** 外壳已拉好的三份清单（不重复请求；窗口大小即搜索天花板） */
  sources: TreeSources;
  /** 团队清单要自己拉：外壳的 sources 里没有团队 */
  api: ApiClient;
  /** 选中结果即导航并关闭（与左树、卡片导航同一条通道） */
  onSelect: (selected: SelectedObject) => void;
}

export { SearchLayer } from './SearchLayer.js';
