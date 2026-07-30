import { randomBytes } from 'node:crypto';
import { CoagentError } from './errors.js';

/**
 * 一等对象的 id 前缀（SPEC §13：目标格式 task:tsk_042 / project:prj_007 / team:frontend）。
 *
 * 后续票新增对象类型时在此登记；前缀必须全局唯一，测试会强制。
 */
export const ID_PREFIX = {
  task: 'tsk',
  project: 'prj',
  agent: 'agt',
  conversation: 'cnv',
  event: 'evt',
  team: 'tem',
  repository: 'rep',
  message: 'msg',
  /**
   * 协作空间（24 号票）。成员关系的一等对象，锚定在会话 / 项目 / 任务上。
   * 引用形态 `space:spc_042`，与 `task:` / `project:` 同款。
   */
  space: 'spc',
} as const;

export type ObjectKind = keyof typeof ID_PREFIX;

/** 可作为 `coagent watch <type:id>` / `coagent say <type:id>` 目标的对象类型。 */
export type TargetType = ObjectKind;

export interface TargetRef {
  type: TargetType;
  id: string;
}

const BASE36_TIME_LEN = 9;
const RANDOM_LEN = 8;

/**
 * 生成带类型前缀的 id。
 *
 * 结构 `<prefix>_<base36 时间戳><base36 随机>`：同类型 id 字典序即时间序，
 * 让"按 id 排序"在任何视图里都等于"按创建时间排序"，不必额外带 created_at。
 * 单调性由进程内计数器保证（同毫秒内多次调用不会回退）。
 */
let lastTimestamp = 0;
let sequence = 0;

export function newId(kind: ObjectKind): string {
  const prefix = ID_PREFIX[kind];
  const now = Date.now();
  if (now === lastTimestamp) {
    sequence += 1;
  } else {
    lastTimestamp = now;
    sequence = 0;
  }
  const time = now.toString(36).padStart(BASE36_TIME_LEN, '0');
  const seq = sequence.toString(36).padStart(3, '0');
  const random = randomBytes(4).toString('hex').slice(0, RANDOM_LEN - 3);
  return `${prefix}_${time}${seq}${random}`;
}

const TARGET_TYPES = new Set(Object.keys(ID_PREFIX));

/**
 * 解析 `type:id` 目标引用。
 *
 * 冒号右侧原样保留：既可以是真 id（tsk_042），也可以是名称别名（frontend）。
 * 别名 → id 的消解是领域服务的事，不在这里猜（SPEC §13：不静默猜测）。
 */
export function parseTargetRef(ref: string): TargetRef {
  const trimmed = ref.trim();
  const sep = trimmed.indexOf(':');
  if (sep <= 0 || sep === trimmed.length - 1) {
    throw new CoagentError(
      'invalid_request',
      `目标引用格式应为 <type>:<id>，例如 task:tsk_042，实得 "${ref}"`,
      { details: { ref } },
    );
  }
  const type = trimmed.slice(0, sep);
  const id = trimmed.slice(sep + 1);
  if (!TARGET_TYPES.has(type)) {
    throw new CoagentError(
      'invalid_request',
      `未知目标类型 "${type}"，可用类型：${[...TARGET_TYPES].join(' / ')}`,
      { details: { ref, type } },
    );
  }
  return { type: type as TargetType, id };
}

export function formatTargetRef(target: TargetRef): string {
  return `${target.type}:${target.id}`;
}
