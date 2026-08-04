/**
 * 冒烟（28 号票三档 3C）：观察面六项，全程零刷新。
 *
 * 工具调用聚合卡（吃**真工具事件**）→ composer 引用菜单 → 工作台执行中泳道
 * → 全局搜索浮层 → 项目归档只读横幅 → Agent Teams 组织拓扑。
 *
 * ## 聚合卡为什么必须走真链路
 *
 * 3C 的内核改动（工具事件挂 taskId）是聚合卡成立的**唯一**前提：改动之前
 * 任务房间里一条工具事件都收不到（实测真任务 42 条工具事件、时间流里 0 条）。
 * 所以这里不能造假事件——必须让假 CLI 真的调一次 MCP 工具，让内核真的把
 * taskId 挂上去，再看 GUI 折不折得起来。假 worker 的 ack_task / submit_task
 * 都是真 MCP 往返，天然产生 agent.tool.* 事件。
 *
 * ## 本冒烟造不出 / 由单测兜住的场景（留痕）
 *
 * - **孤儿 result**（invoked 落在补收窗口外）：要造它得让补收窗口切在一对
 *   invoked/result 中间，冒烟里不可控；配对与孤儿计数在 `gui-room-tools.test.ts` 穷举；
 * - **三家厂商的工具名语义差异**（claude 真名 / codex 条目类型 / kimi 函数名）与
 *   **kimi 的 isError 恒 false**：假环境只假了 claude 一家，同上归单测；
 * - **搜索的 200 条窗口天花板**：造 200+ 个对象不现实，`gui-search.test.ts` 覆盖；
 * - **拓扑的 Manager 缺失分支**：本冒烟先建 Manager 再看拓扑，缺失态归单测。
 *
 * 定位器纪律：短标签一律 `{ exact: true }`（16-test-strategy.md）。
 */
import { test, expect } from '@playwright/test';
import { startGuiEnv, cliJson, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('observe');
});

test.afterAll(async () => {
  await env?.stop();
});

test('工具聚合卡 → 引用菜单 → 执行中泳道 → 搜索 → 归档横幅 → 组织拓扑，零刷新', async ({
  page,
}) => {
  test.setTimeout(240_000);

  // ---- CLI 侧：一个真干活的 worker（会走真 MCP：ack_task / submit_task）----
  const agentName = 'e2e-observe-worker';
  const created = await env.runCli([
    'agent',
    'create',
    agentName,
    '--cwd',
    env.mkTempDir('observe-cwd'),
    '--no-start',
    '--json',
  ]);
  expect(created.code, created.stderr).toBe(0);

  const dispatched = await env.runCli([
    'do',
    '冒烟观察面：随便干一点活就行。',
    '--agent',
    agentName,
    '--json',
  ]);
  expect(dispatched.code, dispatched.stderr).toBe(0);
  const work = cliJson<{ task: { id: string } | null }>(dispatched);
  const taskId = work.task?.id ?? '';
  expect(taskId, 'do 应该直接物化出任务').not.toBe('');

  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  await page.evaluate(() => {
    (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload = true;
  });

  // ---- ① 工具调用聚合卡：等真工具事件带着 taskId 进任务流 ------------------
  // 假 worker 的 ack_task 是真 MCP 调用 → agent.tool.invoked/result，
  // 内核 3C 起给它们挂 taskId，所以任务房间收得到
  await expect
    .poll(
      async () =>
        page.evaluate(async (id) => {
          const response = await fetch(`/api/tasks/${id}/events?limit=500`, {
            credentials: 'include',
          });
          if (!response.ok) return 0;
          const body = (await response.json()) as { events: Array<{ type: string }> };
          return body.events.filter((event) => event.type.startsWith('agent.tool.')).length;
        }, taskId),
      { timeout: 120_000, intervals: [2_000] },
    )
    .toBeGreaterThan(0);

  await page.evaluate((id) => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = `#/task/${id}`;
  }, taskId);
  await expect(page.getByRole('region', { name: '任务控制' })).toBeVisible({ timeout: 30_000 });

  // 折叠态：一张卡说"执行了 N 次工具调用"，而不是 N 张 JSON 卡
  const toolCard = page.getByText(/执行了 \d+ 次工具调用/).first();
  await expect(toolCard).toBeVisible({ timeout: 30_000 });
  // 展开 → 记录列表出现；再收起
  await page.getByRole('button', { name: '展开工具记录', exact: true }).first().click();
  await expect(page.getByRole('list', { name: '工具调用记录' }).first()).toBeVisible();
  await page.getByRole('button', { name: '收起工具记录', exact: true }).first().click();
  await expect(page.getByRole('list', { name: '工具调用记录' })).toHaveCount(0);

  // ---- ② composer 引用菜单（任务房间：文件/变更/事件三档）-----------------
  await page.getByRole('button', { name: '引用', exact: true }).click();
  // 档位按钮的可及名是「标签 + 小字说明」拼起来的，故用前缀正则而非 exact
  const fileKind = page.getByRole('menuitem', { name: /^引用文件/ });
  await expect(fileKind).toBeVisible();
  await fileKind.click();
  // 任务目录八项协议里的 spec.md 一定在（3A 端点）
  const specOption = page.getByRole('menuitem', { name: 'spec.md', exact: true });
  await expect(specOption).toBeVisible({ timeout: 30_000 });
  await specOption.click();
  // token 落进输入框正文（不是请求字段——内核 body 是 strictObject）
  await expect(page.getByLabel('发言', { exact: true })).toHaveValue(/\[文件: spec\.md\]/);

  // ---- ③ 工作台「执行中」泳道 ----------------------------------------------
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#/';
  });
  // 顶栏副标题里也有「工作台」三字（"多 Agent 协作工作台"），一律限定 main + exact
  const workspace = page.getByRole('main');
  await expect(workspace.getByRole('heading', { name: '工作台', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // 泳道标题带计数（"正在执行N 个任务"），认它 section 的 aria-label 更稳
  await expect(workspace.getByRole('region', { name: '正在执行' })).toBeVisible();

  // ---- ④ 全局搜索浮层（顶栏入口 → 输入 → 命中 → 导航）--------------------
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  const searchBox = page.getByRole('dialog', { name: '搜索' });
  await expect(searchBox).toBeVisible();
  await searchBox.getByRole('searchbox').fill('冒烟观察面');
  const hit = searchBox.getByRole('button', { name: /冒烟观察面/ }).first();
  await expect(hit).toBeVisible({ timeout: 10_000 });
  await hit.click();
  // 点结果即导航并关闭
  await expect(searchBox).toHaveCount(0);
  await expect(page.getByRole('region', { name: '任务控制' })).toBeVisible({ timeout: 30_000 });

  // ---- ⑤ 归档只读横幅 + ⑥ 组织拓扑（同一个项目上验）-----------------------
  const projectName = '冒烟观察项目';
  // `project create --json` 直接吐 ProjectView，不套 project 键
  const project = await env.runCli(['project', 'create', projectName, '--activate', '--json']);
  expect(project.code, project.stderr).toBe(0);
  const projectId = cliJson<{ id: string }>(project).id;

  await page.evaluate((id) => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = `#/project/${id}`;
  }, projectId);
  await expect(page.getByRole('heading', { name: projectName })).toBeVisible({ timeout: 30_000 });

  // 组织拓扑：团队标签页（Manager 未建 → 如实说未创建，是正常分支不是错误）
  await page.getByRole('tab', { name: '团队' }).click();
  await expect(page.getByText('组织拓扑', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Manager 是 Workspace 单例/)).toBeVisible();

  // 归档 → 只读横幅（archived 是终态：零出边 + 不能派新活）
  await page.getByRole('button', { name: '归档', exact: true }).click();
  const archiveDialog = page.getByRole('dialog', { name: '归档项目' });
  await expect(archiveDialog).toBeVisible();
  await archiveDialog.getByRole('button', { name: '确认', exact: true }).click();
  await expect(page.getByText(/这个项目已归档/)).toBeVisible({ timeout: 30_000 });

  // ---- 全程零刷新 ----------------------------------------------------------
  const marker = await page.evaluate(
    () => (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload,
  );
  expect(marker, '页面被 reload 过（无刷新标记丢失）').toBe(true);
});
