/**
 * 冒烟 1/2：打开即用 + 无凭据 401。
 *
 * 这是"人第一次接触产品"的那条路：`coagent gui` 印出的 URL 在真浏览器里
 * 302 进外壳、cookie 常驻、登录 URL 一次性；反面是没有凭据的进程对整个
 * HTTP 面（含静态外壳与 SPA 路由）一律 401 JSON——静态文件不是豁免区。
 */
import { test, expect, request } from '@playwright/test';
import { startGuiEnv, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('shell');
});

test.afterAll(async () => {
  await env?.stop();
});

test('打开即用：登录 URL 302 进外壳，cookie 常驻，同一 URL 二次核销 401', async ({ page }) => {
  // 登录 URL → 302 → 外壳（redirect 由浏览器自动跟随）
  await page.goto(env.loginUrl);
  expect(new URL(page.url()).origin).toBe(env.baseUrl);

  // 外壳可见：左树分区（收件箱是树节点按钮；独立工作/资源库是分区标题）
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  await expect(page.getByText('独立工作')).toBeVisible();
  await expect(page.getByText('资源库')).toBeVisible();
  // Kernel 状态行（KernelFooter：'Kernel <status>'）
  await expect(page.getByText(/^Kernel /).first()).toBeVisible();

  // cookie 已在 context：直接 goto 根路径仍进外壳，不是会话失效页
  await page.goto(`${env.baseUrl}/`);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  await expect(page.getByText('会话已失效')).toHaveCount(0);

  // 一次性：同一登录 URL 用全新无 cookie 的 context 再核销 → 401
  const anonymous = await request.newContext();
  const again = await anonymous.get(env.loginUrl, { maxRedirects: 0 });
  expect(again.status()).toBe(401);
  await anonymous.dispose();
});

test('无凭据 401：/、/api/tasks、任意 SPA 路由全是 401 JSON（error.code=unauthorized）', async () => {
  const anonymous = await request.newContext();
  for (const route of ['/', '/api/tasks', '/tasks/tsk_nonexistent']) {
    const response = await anonymous.get(`${env.baseUrl}${route}`, { maxRedirects: 0 });
    expect(response.status(), route).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code, route).toBe('unauthorized');
  }
  await anonymous.dispose();
});
