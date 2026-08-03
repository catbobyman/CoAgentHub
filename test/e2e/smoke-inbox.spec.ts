/**
 * 冒烟 4（18 号票）：Inbox C 分屏批处理。
 *
 * 进 Inbox → 三区可见（列表/详情/动作条）→ CLI 制造两条待验收待办
 * （WS 驱动，无刷新出现在列表）→ 点选条目看详情 → 两步通过验收第一条
 * （处理后条目**不消失**，标「已处理」保留可溯）→ 键盘换条（↑）+
 * 快捷键 R 打回第二条 → 归档视图两条均可回溯。
 *
 * 假环境（helpers/gui-env.ts 的 COAGENT_FAKE_BEHAVIOR 固定为 worker 完成档）
 * 只造得出任务验收类通知；审批/告警/观察者混类批量的逐条清空由
 * test/unit/gui-inbox-merge.test.ts 的判决表覆盖（见 18 号票交付报告）。
 */
import { test, expect } from '@playwright/test';
import { startGuiEnv, cliJson, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('inbox');
});

test.afterAll(async () => {
  await env?.stop();
});

test('Inbox C 分屏：列表可见 → 详情 → 通过验收 + 键盘打回，处理后标已处理可溯', async ({ page }) => {
  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();

  // ---- 先进 Inbox：三区骨架就位（空态也齐备） ----
  await page.getByRole('button', { name: '收件箱', exact: true }).click();
  const listbox = page.getByRole('listbox', { name: '收件箱列表' });
  await expect(listbox).toBeVisible();
  await expect(page.getByLabel('条目详情')).toBeVisible();
  await expect(page.getByLabel('动作条')).toBeVisible();

  // ---- CLI 侧：两个 Worker + 两个需人工验收的任务（批量场景的最小实机形态） ----
  const titleA = 'E2E 收件箱验收任务甲';
  const titleB = 'E2E 收件箱验收任务乙';
  const created: string[] = [];
  for (const [index, title] of [titleA, titleB].entries()) {
    const agentName = `e2e-inbox-worker-${index}`;
    const cwd = env.mkTempDir(`inbox-cwd-${index}`);
    const agent = await env.runCli(['agent', 'create', agentName, '--cwd', cwd, '--no-start']);
    expect(agent.code, agent.stderr).toBe(0);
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
    const task = cliJson<{ id: string }>(createdTask);
    created.push(task.id);
    const assigned = await env.runCli(['task', 'assign', `task:${task.id}`, '--agent', agentName, '--json']);
    expect(assigned.code, assigned.stderr).toBe(0);
  }

  // ---- 两条待验收待办经 WS 刷新铃无刷新出现（乙后提交，排在列表更前） ----
  const rowA = page.getByRole('option', { name: titleA });
  const rowB = page.getByRole('option', { name: titleB });
  await expect(rowA).toBeVisible({ timeout: 60_000 });
  await expect(rowB).toBeVisible({ timeout: 60_000 });

  // ---- 选甲看详情：类型徽章 + 关联任务区（task/result 由内核代读） ----
  await rowA.click();
  await expect(rowA).toHaveAttribute('aria-selected', 'true');
  const detail = page.getByLabel('条目详情');
  await expect(detail.getByText('任务待验收', { exact: true })).toBeVisible();
  await expect(detail.getByText('关联任务')).toBeVisible();
  // 内核通知标题原样展示（`待验收：<任务标题>`；裸任务标题会同时命中关联任务区，故带前缀锁定）
  await expect(detail.getByText(`待验收：${titleA}`, { exact: true })).toBeVisible();

  // ---- 两步通过验收：第一步展开备注表单，第二步才提交 ----
  await page.getByRole('button', { name: '通过验收' }).click();
  const noteInput = page.getByPlaceholder('验收备注（可选）');
  await expect(noteInput).toBeVisible();
  await noteInput.fill('冒烟验收：产出符合预期。');
  await page.getByRole('button', { name: '通过验收' }).click();

  // ---- 不做乐观更新：等 WS 的 item.resolved 驱动重拉。
  //      处理后条目**不消失**，标「已处理」保留可溯 ----
  await expect(rowA.getByText('已处理')).toBeVisible({ timeout: 60_000 });
  await expect(rowA).toBeVisible();

  // ---- 键盘逐条处理：↑ 换到乙（乙 seq 更大排在甲上面），R 打回，Enter 提交 ----
  await listbox.focus();
  await page.keyboard.press('ArrowUp');
  await expect(rowB).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('r');
  const reasonInput = page.getByPlaceholder('打回理由（必填）');
  await expect(reasonInput).toBeVisible();
  await reasonInput.fill('细节不够，回炉重做。');
  await reasonInput.press('Enter');
  // 打回后任务转 revision，假 Worker 会返工重提并催生**新的**待验收条目
  // （同标题第二行）——断言一律用「已处理」过滤锁定原条目，避免二义
  const resolvedRowB = page.getByRole('option', { name: titleB }).filter({ hasText: '已处理' });
  await expect(resolvedRowB).toBeVisible({ timeout: 60_000 });

  // ---- 归档视图（includeResolved）：两条原始记录均在，可溯 ----
  await page.getByRole('button', { name: '显示已处理' }).click();
  await expect(
    page.getByRole('option', { name: titleA }).filter({ hasText: '已处理' }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(
    page.getByRole('option', { name: titleB }).filter({ hasText: '已处理' }),
  ).toBeVisible({ timeout: 60_000 });
  expect(created).toHaveLength(2);
});
