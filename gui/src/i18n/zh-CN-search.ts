/**
 * 全局搜索浮层文案分片（28 号票三档 3C）。键一律带 `search.` 前缀。
 *
 * 搜索是**标题级子串过滤**（3B 前定的裁决）：吃外壳已有的三份清单
 * （projects / tasks / conversations，各 200 条窗口）+ 团队清单，在前端做
 * `includes` 匹配。内核没有任何检索端点，且 `/api/projects` 与
 * `/api/conversations` 连游标都没有——所以**窗口外的东西搜不到，必须说出来**。
 */
export const zhSearch = {
  'search.open': '搜索',
  'search.title': '搜索',
  'search.placeholder': '搜索项目、任务、会话或团队…',
  'search.close': '关闭搜索',
  'search.empty': '没有匹配的对象',
  'search.hint': '输入关键词开始搜索',
  'search.loading': '正在加载可搜索的对象…',
  // 天花板要如实说：外壳按 200 条窗口拉清单，窗口外的搜不到
  'search.truncated': '只搜得到最近 {limit} 个对象；更早的请去对应资源页翻。',
  // 团队是另拉的一路：它挂了不该拖垮其余三类，所以单独说而不是整层报错
  'search.teamsError': '团队清单没加载出来（{message}），项目 / 任务 / 会话仍可搜。',
  'search.group.projects': '项目',
  'search.group.tasks': '任务',
  'search.group.conversations': '会话',
  'search.group.teams': '团队',
  'search.resultCount': '{count} 个结果',
} as const;
