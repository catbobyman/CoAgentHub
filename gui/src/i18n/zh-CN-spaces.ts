/**
 * 协作空间侧文案分片（27 号票：Spaces 清单页与空间详情页）。
 *
 * 分片的唯一理由是并行开发的文件所有权（同 zh-CN-shell.ts 头注释）。
 * 键一律带 `spaces.` 前缀；其他分片不得写入 spaces.* 键。
 *
 * 边界提醒：内核产生的中文（空间 title、错误 message）按原样展示，不进本目录。
 */
export const zhSpaces = {} as const;
