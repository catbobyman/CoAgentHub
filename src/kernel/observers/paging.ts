/**
 * 分页取全一张列表。
 *
 * 存在的唯一理由是任务书 §三红线 2：**禁止用带 limit 的列表做遍历或计数**。
 * store 的 `list()` 一律有默认 limit 与硬上限（200 / 1000），拿它当"全部"用，
 * 超出的那些就静默不见了——而观察者这一族的症状恰恰是无声的：漏掉的任务目录
 * 整轮不拍快照、不做越权比对，项目图上节点显示"未派单"而实际早已派出。
 * 截断不会有任何日志或事件，与"观察者失效"完全分不开。
 *
 * 用 keyset 游标而不是 offset：offset 分页在遍历途中有新行插入时会重复或跳过。
 */
export const PAGE_SIZE = 200;

export async function collectAll<T extends { id: string }>(
  page: (afterId: string | undefined, limit: number) => Promise<T[]>,
): Promise<T[]> {
  const all: T[] = [];
  let afterId: string | undefined;
  for (;;) {
    const batch = await page(afterId, PAGE_SIZE);
    all.push(...batch);
    if (batch.length < PAGE_SIZE) return all;
    const last = batch[batch.length - 1]!.id;
    // 游标没往前走 = 这个实现根本没认 afterId。宁可返回已有的这些，
    // 也不能在这里转成一个吃满 CPU 的死循环（假 port、将来改坏的 store）。
    if (last === afterId) return all;
    afterId = last;
  }
}
