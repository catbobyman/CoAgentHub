/**
 * 冒烟 3（主场景）：端到端旁听，全程零刷新。
 *
 * 页面开着 → CLI 建 Agent + 任务（左树无刷新出现）→ 点进任务房间 →
 * CLI 派单 → 假 Worker 干完（时间流出现 Worker 发言 + 「待验收」徽章）→
 * 人在 GUI 里两步通过验收 → 徽章转「已完成」。
 *
 * "无刷新"用页面级标记证明：goto 后往 window 挂一个标记，全流程结束时它
 * 必须还在——任何 reload / 导航都会把它抹掉。测试代码本身也一次 reload
 * 都不调用。
 */
import { test, expect } from '@playwright/test';
import { startGuiEnv, cliJson, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('flow');
});

test.afterAll(async () => {
  await env?.stop();
});

test('CLI 建任务 → 旁听派单执行 → GUI 两步验收，全程无刷新', async ({ page }) => {
  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  // 无刷新标记：reload / 导航都会抹掉它（evaluate 在页面里跑，globalThis 即 window）
  await page.evaluate(() => {
    (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload = true;
  });

  // ---- CLI 侧：建 Worker（--no-start，派单时由内核唤醒）+ 建需人工验收的任务 ----
  const agentCwd = env.mkTempDir('flow-cwd');
  const createdAgent = await env.runCli(['agent', 'create', 'e2e-worker', '--cwd', agentCwd, '--no-start']);
  expect(createdAgent.code, createdAgent.stderr).toBe(0);

  const title = 'E2E 冒烟旁听任务';
  const createdTask = await env.runCli([
    'task',
    'create',
    title,
    '--spec',
    '写一句话到 result.md。验收标准：有产出即可。',
    '--review',
    'human',
    '--json',
  ]);
  expect(createdTask.code, createdTask.stderr).toBe(0);
  const task = cliJson<{ id: string; status: string }>(createdTask);
  expect(task.status).toBe('unassigned');

  // ---- 左树无刷新出现新任务（tail 订阅 → 1.5s 节流刷新列表） ----
  const treeNode = page.getByRole('button', { name: title });
  await expect(treeNode).toBeVisible();

  // ---- 点进任务房间：TaskMetaBar 显示「待指派」 ----
  await treeNode.click();
  // 状态徽章收窄到 TaskMetaBar（aria-label 任务控制）：状态标签统一后检查器
  // 状态区显示同一份文案，全页 getByText 会撞 strict mode 二义
  await expect(page.getByLabel('任务控制').getByText('待指派', { exact: true })).toBeVisible();

  // ---- CLI 派单 → 假 Worker 被唤醒干活：发言与「待验收」相继出现在时间流 ----
  const assigned = await env.runCli(['task', 'assign', `task:${task.id}`, '--agent', 'e2e-worker', '--json']);
  expect(assigned.code, assigned.stderr).toBe(0);

  await expect(page.getByText('[worker] 已读需求，开始干活。')).toBeVisible({ timeout: 60_000 });
  // Worker submit → 需人工验收 → TaskMetaBar 徽章「待验收」+ 时间流验收卡
  await expect(page.getByLabel('任务控制').getByText('待验收', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('button', { name: '通过验收' })).toBeVisible();
  await expect(page.getByRole('button', { name: '打回' })).toBeVisible();

  // ---- 两步验收：第一步展开备注表单，第二步才真正提交 ----
  await page.getByRole('button', { name: '通过验收' }).click();
  const noteInput = page.getByPlaceholder('验收备注（可选）');
  await expect(noteInput).toBeVisible();
  await noteInput.fill('冒烟验收：产出符合预期。');
  await page.getByRole('button', { name: '通过验收' }).click();

  // ---- 内核事件回流：徽章转「已完成」（不做乐观更新，等 WS 刷新） ----
  await expect(page.getByLabel('任务控制').getByText('已完成', { exact: true })).toBeVisible({ timeout: 60_000 });

  // ---- 全程零刷新：标记还在 ----
  const marker = await page.evaluate(
    () => (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload,
  );
  expect(marker, '页面被 reload 过（无刷新标记丢失）').toBe(true);
});
