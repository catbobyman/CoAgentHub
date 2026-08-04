/**
 * 创建面（28 号票一档）的纯规则层：标题推导、payload 构造、可提交性判定。
 *
 * 纯模块：无 DOM、无 React，node:test 直测（test/unit/gui-create-logic.test.ts）。
 * 字段名以 src/kernel/api/schemas.ts 的 startWorkSchema / createProjectSchema 为准，
 * 这里不复刻校验，只保证发出去的形状合法（strictObject 下多一个键就是 400）。
 */
import { VENDOR_IDS, type VendorId } from '../../../src/kernel/adapters/types.js';
import type { SelectedObject } from '../shell/routing.js';

export { VENDOR_IDS };
export type { VendorId };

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

// ---------------------------------------------------------------------------
// 初始化 Manager（28 号票三档 3B；POST /api/manager，ensureManagerSchema）
// ---------------------------------------------------------------------------

/** ensureManagerSchema 的 name 上限（z.string().min(1).max(100)）。 */
export const MANAGER_NAME_MAX = 100;

/** ensureManagerSchema 的 cwd 上限（z.string().min(1).max(4096)）。 */
export const MANAGER_CWD_MAX = 4096;

/** 厂商默认取 VENDOR_IDS 首位（claude-code——SPEC §5 唯一支持审批回调的 CLI）。 */
export const DEFAULT_MANAGER_VENDOR: VendorId = VENDOR_IDS[0];

/**
 * 工作目录是不是一条**完整**绝对路径。
 *
 * 内核的 schema 用的是 `path.isAbsolute`，而它在 Windows 上把 `\foo` 判成绝对
 * （那其实是"当前盘符的根下"——盘符仍取决于进程状态）。守护进程换个工作盘启动，
 * 同一个 `\foo` 就指向另一块磁盘，而 Manager 的 cwd 定下就改不了。所以 GUI 这里
 * **比内核更严一层**，只认三种写法：
 *
 * - Windows 盘符：`C:\dir` / `c:/dir`（`C:dir` 是盘符相对路径，拒）；
 * - UNC：`\\server\share…`（只给主机名不给共享名的 `\\server`，拒）；
 * - POSIX 绝对路径：`/home/me`（守护进程可能跑在 Linux/macOS，不能只认盘符）。
 *
 * 严一层只会拦下"内核也未必如你所愿"的写法，不会拦下任何一条真正的绝对路径。
 */
export function isAbsoluteWorkdir(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > MANAGER_CWD_MAX) return false;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (/^\\\\[^\\/]+[\\/]+[^\\/]+/.test(trimmed)) return true;
  return trimmed.startsWith('/');
}

/** 表单的三个预填值（GET /api/manager 的 details.defaults：ManagerDefaults）。 */
export interface ManagerFormDefaults {
  name: string;
  vendor: VendorId;
  cwd: string;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

/**
 * 从 `GET /api/manager` 的错误体 details 里取预填值。
 *
 * Manager 不在位时这条端点返 **404**，并把 `defaults`（agents/manager.ts:26-32 的
 * ManagerDefaults）塞在 `details` 里——404 在这里是**预期路径**，不是故障：它正是
 * 表单预填的唯一来源。
 *
 * 兜底逐层：details 缺失 / defaults 不是对象 / 字段不是字符串 / vendor 不在
 * VENDOR_IDS 里，各自退回到本地默认值。**不猜**：认不出的 vendor 宁可落回
 * claude-code，也不把一个内核不认的字符串塞进下拉框。
 */
export function managerDefaultsOf(details: Record<string, unknown> | undefined): ManagerFormDefaults {
  const raw = details?.['defaults'];
  const defaults = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const vendor = defaults['vendor'];
  return {
    name: stringOr(defaults['name'], ''),
    vendor: (VENDOR_IDS as readonly string[]).includes(vendor as string)
      ? (vendor as VendorId)
      : DEFAULT_MANAGER_VENDOR,
    cwd: stringOr(defaults['cwd'], ''),
  };
}

export interface ManagerInitDraft {
  /** 表单原文；空白 = 不发该键，内核用 DEFAULT_MANAGER_NAME */
  name: string;
  vendor: VendorId;
  /** 必填的完整绝对路径（{@link isAbsoluteWorkdir}） */
  cwd: string;
  /** checkbox；勾选 = schema 默认 autoStart:true，不勾发 autoStart:false */
  autoStart: boolean;
}

export type ManagerInitPayload = {
  name?: string;
  vendor: VendorId;
  cwd?: string;
  autoStart?: false;
};

/**
 * POST /api/manager 的请求体（ensureManagerSchema，全部字段可选）。
 *
 * - name / cwd 空白**不带键**（strictObject 收 optional，但 `''` 会被 min(1) 拒）；
 * - vendor 恒带：它是下拉框里的一次显式选择，而"没选就跟内核默认"会让屏上显示的
 *   厂商与实际建出来的可能不是同一个——Manager 的 vendor 定了改不了，这一处含糊
 *   的代价是换会话作用域；
 * - autoStart 勾选时不带键（与 schema 默认 true 同义），不勾才发 `autoStart:false`；
 * - model / systemPrompt 不暴露（CLI 已覆盖，同 buildAgentPayload 的裁剪精神）。
 */
export function buildManagerPayload(draft: ManagerInitDraft): ManagerInitPayload {
  const name = draft.name.trim().slice(0, MANAGER_NAME_MAX);
  const cwd = draft.cwd.trim().slice(0, MANAGER_CWD_MAX);
  return {
    ...(name === '' ? {} : { name }),
    vendor: draft.vendor,
    ...(cwd === '' ? {} : { cwd }),
    ...(draft.autoStart ? {} : { autoStart: false as const }),
  };
}

/** 可提交性：cwd 必须是完整绝对路径；名称留空合法（内核有默认名）。 */
export function managerInitSubmittable(draft: { cwd: string }): boolean {
  return isAbsoluteWorkdir(draft.cwd);
}

/**
 * POST /api/manager 的响应投影。
 *
 * `created:false` = 幂等命中（**200**，已存在则原样返回既有记录，一个字段都没改）；
 * `created:true` = 真的新建了（201）。两者要给不同的话，否则"我明明改了 vendor"
 * 会被一句"创建成功"坐实成误解。
 */
export interface ManagerEnsureResponse {
  id: string;
  created: boolean;
}
