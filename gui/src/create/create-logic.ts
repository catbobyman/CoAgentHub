/**
 * 创建面（28 号票一档）的纯规则层：标题推导、payload 构造、可提交性判定。
 *
 * 纯模块：无 DOM、无 React，node:test 直测（test/unit/gui-create-logic.test.ts）。
 * 字段名以 src/kernel/api/schemas.ts 的 startWorkSchema / createProjectSchema 为准，
 * 这里不复刻校验，只保证发出去的形状合法（strictObject 下多一个键就是 400）。
 */
import type { SelectedObject } from '../shell/routing.js';

// ---------------------------------------------------------------------------
// 新建工作：双模式
// ---------------------------------------------------------------------------

export type NewWorkMode = 'manager' | 'direct';

/** 验收方式二选一（裁决 3）：human → requiresHumanAcceptance:true，auto → false。 */
export type AcceptanceMode = 'human' | 'auto';

/** startWorkSchema 的 title 上限（z.string().max(200)）；超发一个字都会被拒。 */
export const TITLE_MAX = 200;

/**
 * 从需求首行推导标题（截 200 字内，裁决 3）。
 *
 * 只取第一个非空行并 trim；**不加省略号**——schema 上限恰是 200，
 * 截到 200 再补一个 '…' 就是 201，内核会拒。空需求返回空串
 * （空串不发 title 字段，由内核自行推导，见 buildWorkPayload）。
 */
export function deriveTitle(request: string): string {
  const firstLine = request
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '');
  if (firstLine === undefined) return '';
  return firstLine.length <= TITLE_MAX ? firstLine : firstLine.slice(0, TITLE_MAX);
}

/** Manager 可用即默认 Manager 模式（裁决 2：不可用时落到直接模式，不藏不装）。 */
export function defaultMode(managerAvailable: boolean): NewWorkMode {
  return managerAvailable ? 'manager' : 'direct';
}

/** 提交草稿：判别联合保证直接模式在编译期就必须带 agent。 */
export type WorkDraft =
  | { mode: 'manager'; request: string }
  | {
      mode: 'direct';
      request: string;
      agentId: string;
      acceptance: AcceptanceMode;
      /** 生效标题（自动推导或手改后的值）；空白不发该字段 */
      title: string;
    };

export type ManagerWorkPayload = { request: string; requireManager: true };
export type DirectWorkPayload = {
  request: string;
  agent: string;
  direct: true;
  requiresHumanAcceptance: boolean;
  title?: string;
};

/**
 * POST /api/work 的请求体（字段名以 startWorkSchema 为准）。
 *
 * - manager 模式只带 `{request, requireManager:true}`——Manager 在状态探测后
 *   消失时内核必须报错，不许静默退化成直派（schema 注释原话）；
 * - 直接模式 `{request, agent, direct:true, requiresHumanAcceptance, title?}`，
 *   title 空白时**不带键**（strictObject 下 title:'' 会被 min(1) 拒掉）。
 */
export function buildWorkPayload(draft: Extract<WorkDraft, { mode: 'manager' }>): ManagerWorkPayload;
export function buildWorkPayload(draft: Extract<WorkDraft, { mode: 'direct' }>): DirectWorkPayload;
export function buildWorkPayload(draft: WorkDraft): ManagerWorkPayload | DirectWorkPayload;
export function buildWorkPayload(draft: WorkDraft): ManagerWorkPayload | DirectWorkPayload {
  if (draft.mode === 'manager') {
    return { request: draft.request, requireManager: true };
  }
  const title = draft.title.trim().slice(0, TITLE_MAX);
  return {
    request: draft.request,
    agent: draft.agentId,
    direct: true,
    requiresHumanAcceptance: draft.acceptance === 'human',
    ...(title !== '' ? { title } : {}),
  };
}

/** 不可提交的唯一理由（判定顺序：先需求，后模式各自的前置）。 */
export type NewWorkBlocker = 'empty_request' | 'manager_unavailable' | 'no_agent';

export interface NewWorkValidationInput {
  mode: NewWorkMode;
  request: string;
  /** 直接模式选中的执行者；未选为 null */
  agentId: string | null;
  /** /api/status 的 manager.present === true 才算可用 */
  managerAvailable: boolean;
}

/** 可提交性判定：返回第一个拦住提交的理由；null = 可提交。 */
export function newWorkValidation(input: NewWorkValidationInput): NewWorkBlocker | null {
  if (input.request.trim() === '') return 'empty_request';
  if (input.mode === 'manager' && !input.managerAvailable) return 'manager_unavailable';
  if (input.mode === 'direct' && input.agentId === null) return 'no_agent';
  return null;
}

/** POST /api/work 响应的最小投影（StartWorkResult：manager 模式下 task 为 null）。 */
export interface StartWorkResponse {
  conversation: { id: string };
  task: { id: string } | null;
}

/**
 * 提交成功后的落点：manager 模式进会话房间；直接模式进任务房间。
 * 直接模式 task 为 null 时返回 null——调用方按错误处理，不硬跳（票面第 5 条）。
 */
export function workSelection(mode: NewWorkMode, response: StartWorkResponse): SelectedObject | null {
  if (mode === 'manager') return { kind: 'conversation', id: response.conversation.id };
  return response.task !== null ? { kind: 'task', id: response.task.id } : null;
}

// ---------------------------------------------------------------------------
// 新建项目（裁决 4：名称 + 目标，activate:true；仓库目录/执行策略是原型虚构，弃）
// ---------------------------------------------------------------------------

/** createProjectSchema 的 name 上限。 */
export const PROJECT_NAME_MAX = 200;

export type ProjectCreatePayload = { name: string; goal?: string; activate: true };

/** POST /api/projects 的请求体：goal 空白不带键（nullish 但没必要发 null）。 */
export function buildProjectPayload(input: { name: string; goal: string }): ProjectCreatePayload {
  const goal = input.goal.trim();
  return {
    name: input.name.trim(),
    ...(goal !== '' ? { goal } : {}),
    activate: true,
  };
}

/** 名称必填且 ≤200（trim 后判定，与发出去的值同源）。 */
export function projectNameValid(name: string): boolean {
  const trimmed = name.trim();
  return trimmed !== '' && trimmed.length <= PROJECT_NAME_MAX;
}
