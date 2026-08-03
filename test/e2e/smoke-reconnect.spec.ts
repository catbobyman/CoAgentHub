/**
 * 冒烟 4：断线横幅与无重复补收。
 *
 * 房间开着 → daemon stop → 断线横幅出现 → daemon start（钉住原端口）→
 * 横幅消失、时间流仍在且无重复卡片、会话仍有效（cookie 从 kernel token
 * 派生，token 文件不随重启变化）。
 *
 * "无重复"按事件卡计数断言：重连补收（since=deliveredSeq 排他游标 +
 * store 按 seq 去重）不该让任何卡出现第二次。观察对象是一个不指派的
 * 静止任务——重启前后它不该产生任何新事件，卡片数严格相等。
 */
import { test, expect } from '@playwright/test';
import { startGuiEnv, cliJson, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('reconnect');
});

test.afterAll(async () => {
  await env?.stop();
});

test('守护停机出横幅，重启后横幅消失、时间流无重复、会话仍有效', async ({ page }) => {
  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();

  // 一个静止任务：不指派，重启前后事件集不该变化
  const title = 'E2E 断线观察任务';
  const created = await env.runCli([
    'task',
    'create',
    title,
    '--spec',
    '断线冒烟观察用，不指派、不执行。',
    '--json',
  ]);
  expect(created.code, created.stderr).toBe(0);
  cliJson<{ id: string }>(created);

  const treeNode = page.getByRole('button', { name: title });
  await expect(treeNode).toBeVisible();
  await treeNode.click();

  // 房间就位：至少一张事件卡（task.lifecycle.created）
  const cards = page.locator('article');
  await expect(cards.first()).toBeVisible();
  const cardCountBefore = await cards.count();
  // 事件卡 meta 行印着事件类型原文，用它当"同一事件不出现第二次"的锚
  const createdCardCountBefore = await page.getByText('task.lifecycle.created').count();
  expect(createdCardCountBefore).toBeGreaterThan(0);

  // ---- 停守护 → 断线横幅 ----
  const stopped = await env.runCli(['daemon', 'stop', '--quiet']);
  expect(stopped.code, stopped.stderr).toBe(0);
  await expect(page.getByText('连接已断开，正在重连…')).toBeVisible();

  // ---- 重启守护：必须钉住原端口（PORT=0 会换端口，页面 origin 已定） ----
  const started = await env.runCli(['daemon', 'start', '--quiet'], {
    COAGENTHUB_PORT: String(env.port),
  });
  expect(started.code, started.stderr).toBe(0);

  // 重连退避上限 ~10s，加守护就绪时间：给 60s
  await expect(page.getByText('连接已断开，正在重连…')).toBeHidden({ timeout: 60_000 });

  // ---- 时间流仍在且无重复：卡片数严格相等，同一事件不出现第二次 ----
  await expect(cards).toHaveCount(cardCountBefore);
  await expect(page.getByText('task.lifecycle.created')).toHaveCount(createdCardCountBefore);

  // ---- 会话仍有效：不是会话失效页，且 REST 面还打得通（左树还能刷出该任务） ----
  await expect(page.getByText('会话已失效')).toHaveCount(0);
  await expect(page.getByRole('button', { name: title })).toBeVisible();
});
