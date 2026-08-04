/**
 * 冒烟（28 号票二档）：Agent 与项目的生命周期写入面，全程零刷新。
 *
 * GUI 建 Agent（不拉起进程）→ 详情页动作条 停用（带理由）→ 启用 →
 * GUI 建项目 → 驾驶舱动作条 暂停 → 恢复 → 归档（两步确认 + note）。
 *
 * 主脑统一构建后跑。
 *
 * ## 本冒烟造不出、由单测兜住的场景（留痕）
 *
 * - **额度池解冻**：frozen 池要真把厂商额度烧到冻结才出现，假环境造不出——
 *   `gui-project-actions.test.ts` 覆盖判定与 payload，按钮仅在 frozen 行渲染；
 * - **启用矩阵全格**（4 态 × 4 动作）与**项目判决表**（5 状态 × 5 按钮）：
 *   `gui-agent-actions.test.ts` / `gui-project-actions.test.ts` 逐格写死；
 * - **complete 的 force 语义**：需要造出"有未了结任务的项目"再强行收工，
 *   payload 判决归单测，本冒烟走 archive 这条终态路径。
 *
 * 定位器纪律：短标签一律 `{ exact: true }`（16-test-strategy.md）。
 */
import { test, expect } from '@playwright/test';
import { startGuiEnv, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('lifecycle');
});

test.afterAll(async () => {
  await env?.stop();
});

test('GUI 建 Agent → 停用/启用 → GUI 建项目 → 暂停/恢复/归档带 note', async ({ page }) => {
  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  await page.evaluate(() => {
    (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload = true;
  });

  // ---- 新建 Agent（资源库 Agents 页；不拉起进程，纯登记）----
  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await page.getByRole('button', { name: '新建 Agent', exact: true }).click();
  const createDialog = page.getByRole('dialog', { name: '新建 Agent' });
  await expect(createDialog).toBeVisible();
  const agentName = 'e2e-lc-agent';
  await createDialog.getByLabel('名称', { exact: true }).fill(agentName);
  // 厂商/角色留默认（claude-code / worker）；cwd 留空走平台家目录（推荐形态）
  await createDialog.getByLabel('创建后立即拉起进程', { exact: true }).uncheck();
  await createDialog.getByRole('button', { name: '创建', exact: true }).click();

  // 落进 Agent 详情页：动作条在
  const actions = page.getByRole('group', { name: 'Agent 操作' });
  await expect(actions).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('heading', { name: new RegExp(agentName) })).toBeVisible();

  // ---- 停用（带理由，两步确认）→ 启用按钮亮起（仅 disabled 态可启用）----
  const enableButton = actions.getByRole('button', { name: '启用', exact: true });
  await expect(enableButton).toBeDisabled();
  await actions.getByRole('button', { name: '停用', exact: true }).click();
  const disableDialog = page.getByRole('dialog', { name: '停用 Agent' });
  await expect(disableDialog).toBeVisible();
  await disableDialog
    .getByLabel('停用原因（可选，会进事件日志）', { exact: true })
    .fill('冒烟：验证停用理由入事件日志。');
  await disableDialog.getByRole('button', { name: '确认', exact: true }).click();
  // 不做乐观更新：等 agent.lifecycle 事件把详情刷成 disabled，启用按钮随判据亮起
  await expect(enableButton).toBeEnabled({ timeout: 30_000 });

  // ---- 启用（直发，默认落休眠不烧额度）→ 启用按钮随判据再次熄灭 ----
  await enableButton.click();
  await expect(enableButton).toBeDisabled({ timeout: 30_000 });

  // ---- 新建项目（GUI 弹窗，activate:true 直落 active）----
  await page.getByRole('button', { name: '新建项目', exact: true }).click();
  const projectDialog = page.getByRole('dialog', { name: '新建项目' });
  await projectDialog.getByLabel('项目名称', { exact: true }).fill('生命周期项目');
  await projectDialog.getByRole('button', { name: '创建并进入', exact: true }).click();
  const projectActions = page.getByLabel('项目操作');
  await expect(projectActions).toBeVisible({ timeout: 30_000 });

  // ---- 暂停 → 恢复（互斥槽位：paused 才显示「恢复」，是状态迁移的行为信号）----
  await projectActions.getByRole('button', { name: '暂停', exact: true }).click();
  const resumeButton = projectActions.getByRole('button', { name: '恢复', exact: true });
  await expect(resumeButton).toBeVisible({ timeout: 30_000 });
  await resumeButton.click();
  await expect(projectActions.getByRole('button', { name: '暂停', exact: true })).toBeVisible({
    timeout: 30_000,
  });

  // ---- 归档（两步确认 + note 进事件与活动流）----
  await projectActions.getByRole('button', { name: '归档', exact: true }).click();
  const archiveDialog = page.getByRole('dialog', { name: '归档项目' });
  await expect(archiveDialog).toBeVisible();
  await archiveDialog
    .getByLabel('说明（可选，会进事件与项目活动流）', { exact: true })
    .fill('冒烟：验证归档 note。');
  await archiveDialog.getByRole('button', { name: '确认', exact: true }).click();
  // 终态：主视图状态徽章转已归档（scope 进 main，左树「已归档」分区标题同词）
  await expect(page.getByRole('main').getByText('已归档', { exact: true })).toBeVisible({
    timeout: 30_000,
  });

  // ---- 全程零刷新 ----
  const marker = await page.evaluate(
    () => (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload,
  );
  expect(marker, '页面被 reload 过（无刷新标记丢失）').toBe(true);
});
