/**
 * 任务房间（A 时间流）的挂载入口。
 *
 * 本文件当前是**主脑放的编译存根**：让外壳实现者可以先把主视图槽位接上。
 * 房间实现者（room agent）会整体重写本文件与本目录——除它以外谁都别动。
 */
import type { RoomMountProps } from '../api/contract.js';

export function TimelineRoom(_props: RoomMountProps) {
  return null;
}
