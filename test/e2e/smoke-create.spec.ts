/**
 * 冒烟（28 号票一档）：创建与写入面，全程零刷新。
 *
 * 覆盖：新建工作页（Manager 不在位的禁用+理由 → 直接模式派活 → 落任务房间）→
 * 会话房间（物化卡跳任务房间 + 「协作空间」入口进空间详情）→ 新建项目弹窗
 * （建完直落项目驾驶舱）→ CLI 造未指派任务 → GUI [派单] → 状态离开待指派。
 *
 * 主脑统一构建后跑。
 *
 * ## 本冒烟刻意不覆盖、由单测兜住的场景（留痕）
 *
 * - **Manager 模式的提交与跳会话**：假环境没有 Manager（这恰是真实首用状态），
 *   本冒烟只断言禁用+理由可见（裁决 8）；payload 构造与落点判定由
 *   `test/unit/gui-create-logic.test.ts` 穷举；
 * - **团队频道的任务锚点 chip**：要造出带 taskId 的频道事件得把团队派活跑起来，
 *   判定已在 `gui-room-nav.test.ts` 穷举（taskAnchorOf / showsTaskAnchors）；
 * - **派单判决表**（9 态 × 6 按钮）：`gui-task-controls.test.ts` 逐格写死。
 *
 * 定位器纪律：短标签一律 `{ exact: true }`（16-test-strategy.md，三票各栽过一次）。
 */
import { test, expect } from '@playwright/test';
import { startGuiEnv, cliJson, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('create');
});

test.afterAll(async () => {
  await env?.stop();
});

test('新建工作直派 → 物化卡与空间入口 → 新建项目 → 派单未指派任务', async ({ page }) => {
  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  // 无刷新标记：reload / 整页导航都会抹掉它
  await page.evaluate(() => {
    (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload = true;
  });

  // ---- CLI 侧：一个执行者（--no-start，派活时被唤醒）----
  const agentName = 'e2e-create-worker';
  const createdAgent = await env.runCli([
    'agent',
    'create',
    agentName,
    '--cwd',
    env.mkTempDir('create-cwd'),
    '--no-start',
    '--json',
  ]);
  expect(createdAgent.code, createdAgent.stderr).toBe(0);
  const agent = cliJson<{ id: string }>(createdAgent);

  // ---- 新建工作页：Manager 不在位 → 模式禁用 + 出口可见（一档裁决 2 / 3B 裁决 3）----
  // 3B 之前这里断言的是「先在终端运行 coagent manager init」那句文案；初始化按钮
  // 进 GUI 后那句已改口，验收点随之变成「禁用理由 + 一个能就地解决它的入口」
  await page.getByRole('button', { name: '新建工作', exact: true }).click();
  await expect(page.getByRole('heading', { name: '你想完成什么？' })).toBeVisible();
  const managerMode = page.getByRole('button', { name: '先由 Manager 规划' });
  await expect(managerMode).toBeDisabled();
  await expect(page.getByText(/还没有 Manager/)).toBeVisible();
  await expect(page.getByRole('button', { name: '初始化 Manager', exact: true })).toBeVisible();

  // ---- 直接模式派活：填需求 → 选执行者 → 提交 → 直落任务房间 ----
  const requestTitle = '冒烟创建链路任务';
  await page.getByLabel('描述新工作', { exact: true }).fill(`${requestTitle}\n验证 GUI 直接派活闭环。`);
  await page
    .getByRole('listbox', { name: '执行者', exact: true })
    .getByRole('option', { name: new RegExp(agentName) })
    .click();
  // 标题自动取自需求首行（可手改；此处不改，验证预填本身）
  await expect(page.getByLabel('标题', { exact: true })).toHaveValue(requestTitle);
  await page.getByRole('button', { name: '开始工作', exact: true }).click();
  // 落任务房间：常驻任务控制条 + 顶栏标题
  await expect(page.getByRole('region', { name: '任务控制' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('heading', { name: new RegExp(requestTitle) })).toBeVisible();

  // ---- 会话房间：物化卡跳任务房间 + 「协作空间」入口 ----
  // 左树上任务与会话同名不可分辨（28 号票已入册的既有账），冒烟走 hash 路由进会话——
  // hash 导航本身就是产品面（Shell 的 hashchange 监听），且不触发整页刷新
  const conversationId = await page.evaluate(async () => {
    const response = await fetch('/api/conversations?limit=5', { credentials: 'include' });
    const body = (await response.json()) as { conversations: Array<{ id: string }> };
    return body.conversations[0]?.id ?? '';
  });
  expect(conversationId).not.toBe('');
  await page.evaluate((id) => {
    // 根 tsconfig 无 DOM lib：浏览器全局经 globalThis 断言取用（与无刷新标记同一做法）
    (globalThis as unknown as { location: { hash: string } }).location.hash =
      `#/conversation/${id}`;
  }, conversationId);
  // 物化卡：进任务房间（SPEC §5 的关键时刻，28 号票裁决 6）
  await expect(page.getByRole('button', { name: '协作空间', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '进任务房间', exact: true }).click();
  await expect(page.getByRole('region', { name: '任务控制' })).toBeVisible();

  // 回会话 → 协作空间详情（ref 走 conversation:<id>，内核解析锚定对象）
  await page.evaluate((id) => {
    // 根 tsconfig 无 DOM lib：浏览器全局经 globalThis 断言取用（与无刷新标记同一做法）
    (globalThis as unknown as { location: { hash: string } }).location.hash =
      `#/conversation/${id}`;
  }, conversationId);
  await page.getByRole('button', { name: '协作空间', exact: true }).click();
  await expect(page.getByLabel('成员')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('锚定对象', { exact: true })).toBeVisible();

  // ---- 新建项目弹窗：名称+目标 → 直落项目驾驶舱 ----
  await page.getByRole('button', { name: '新建项目', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建项目' });
  await expect(dialog).toBeVisible();
  const projectName = '冒烟创建项目';
  await dialog.getByLabel('项目名称', { exact: true }).fill(projectName);
  await dialog.getByLabel('目标（可选）', { exact: true }).fill('验证 GUI 建项目闭环。');
  await dialog.getByRole('button', { name: '创建并进入', exact: true }).click();
  await expect(page.getByRole('heading', { name: projectName })).toBeVisible({ timeout: 30_000 });

  // ---- 派单：CLI 造未指派任务 → GUI 选人派出 → 状态离开待指派 ----
  const taskTitle = '冒烟待派单任务';
  const createdTask = await env.runCli([
    'task',
    'create',
    taskTitle,
    '--spec',
    '只为验证 GUI 的派单入口。',
    '--json',
  ]);
  expect(createdTask.code, createdTask.stderr).toBe(0);
  const standalone = page.getByRole('navigation', { name: '独立工作' });
  await standalone.getByRole('button', { name: taskTitle, exact: true }).click({ timeout: 30_000 });
  const metabar = page.getByRole('region', { name: '任务控制' });
  await expect(metabar).toContainText('待指派');
  await metabar.getByRole('button', { name: '派单', exact: true }).click();
  const assignDialog = page.getByRole('dialog', { name: '派单' });
  await expect(assignDialog).toBeVisible();
  await assignDialog.locator('select').selectOption(agent.id);
  await assignDialog.getByRole('button', { name: '确认', exact: true }).click();
  // 不做乐观更新：等 task.status.changed 把状态带离待指派
  await expect(metabar).not.toContainText('待指派', { timeout: 30_000 });

  // ---- 全程零刷新 ----
  const marker = await page.evaluate(
    () => (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload,
  );
  expect(marker, '页面被 reload 过（无刷新标记丢失）').toBe(true);
});
