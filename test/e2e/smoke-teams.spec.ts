/**
 * 冒烟（28 号票三档 3B）：团队两级页与写入面，全程零刷新。
 *
 * GUI 建团队（两名成员）→ 详情页看编制 → 加成员 → 实例化成真 Agent →
 * 移出成员（两步确认）→ 打开频道 → 建空间 → Manager 初始化（真建 Manager）。
 *
 * 团队目录落在临时 COAGENTHUB_HOME 下，实例化建的是**登记但不拉起**的 Agent
 * （不勾 autoStart，与 smoke-lifecycle 同款：不烧进程，判据仍走真内核）。
 *
 * ## 本冒烟造不出 / 刻意不覆盖、由单测兜住的场景（留痕）
 *
 * - **建团队的七类前置校验**（团队名正则拒中文与 Windows 设备名、空成员回落、
 *   成员名重复、双 leader、cwd 非绝对路径…）：这些是**提交前**就被拦下的，
 *   走不到内核，逐条判据在 `gui-team-actions.test.ts` 穷举；本冒烟只走成功路径；
 * - **内核的「目录已建 + 400」死局**：要造出它得故意绕过前置校验，那正是
 *   校验存在的理由——不为了演示缺陷而在冒烟里制造脏数据；
 * - **Manager 幂等命中（created:false）**：假环境每套是全新家目录，Manager 恒
 *   不存在，第二次调用的分支由 `gui-create-logic.test.ts` 的 payload 判决兜；
 * - **建空间的 memberRef 三形态**：`gui-spaces-logic.test.ts` 逐形态回环校验。
 *
 * 定位器纪律：短标签一律 `{ exact: true }`（16-test-strategy.md）。
 */
import { test, expect } from '@playwright/test';
import { startGuiEnv, type GuiEnv } from './helpers/gui-env.js';

const TEAM = 'e2e-smoke-team';
const MEMBER_A = 'lead1';
const MEMBER_B = 'dev1';
const MEMBER_C = 'dev2';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('teams');
});

test.afterAll(async () => {
  await env?.stop();
});

test('GUI 建团队 → 加成员 → 实例化 → 移出 → 开频道 → 建空间 → 初始化 Manager', async ({
  page,
}) => {
  test.setTimeout(180_000);

  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  await page.evaluate(() => {
    (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload = true;
  });

  // ---- 建团队（资源库 Teams 页；两名成员：一 leader 一 worker）------------
  await page.getByRole('button', { name: 'Teams', exact: true }).click();
  await page.getByRole('button', { name: '新建团队', exact: true }).click();
  const createDialog = page.getByRole('dialog', { name: '新建团队' });
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel('团队名', { exact: true }).fill(TEAM);

  // 第一行成员：改成 leader
  const memberNames = createDialog.getByLabel('成员位名', { exact: true });
  await memberNames.first().fill(MEMBER_A);
  await createDialog.getByLabel('角色', { exact: true }).first().selectOption('leader');
  // 加第二行
  await createDialog.getByRole('button', { name: '加一名成员', exact: true }).click();
  await memberNames.nth(1).fill(MEMBER_B);

  await createDialog.getByRole('button', { name: '创建', exact: true }).click();

  // 落团队详情页：编制两行都在。
  // 顶栏 contextTitle 也含团队名，所以断言一律限定在 main 内（3B 钉键给
  // Shell 补的 team-detail 标题分支正是这么生效的，两个 heading 会同时匹配）
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: TEAM, exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(main.getByText(MEMBER_A, { exact: true })).toBeVisible();
  await expect(main.getByText(MEMBER_B, { exact: true })).toBeVisible();

  // ---- 加成员（第三名）----------------------------------------------------
  await page.getByRole('button', { name: '加成员', exact: true }).click();
  const addDialog = page.getByRole('dialog', { name: '加一名成员' });
  await expect(addDialog).toBeVisible();
  await addDialog.getByLabel('成员位名', { exact: true }).fill(MEMBER_C);
  await addDialog.getByRole('button', { name: '加入', exact: true }).click();
  // 不做乐观更新：等 team 事件把详情刷出第三行
  await expect(main.getByText(MEMBER_C, { exact: true })).toBeVisible({ timeout: 30_000 });

  // ---- 实例化（不勾 autoStart：只登记不拉起进程）--------------------------
  // 编制按内核返回序渲染（建团队时的两名 + 后加的第三名），dev1 是第 2 行。
  // 弹窗标题带成员名，点没点对行由它验证，不靠脆弱的 DOM 层级过滤
  await main.getByRole('button', { name: '实例化', exact: true }).nth(1).click();
  const instDialog = page.getByRole('dialog', { name: new RegExp(MEMBER_B) });
  await expect(instDialog).toBeVisible();
  await instDialog.getByLabel('工作目录', { exact: true }).fill(env.mkTempDir('team-inst-cwd'));
  await instDialog.getByLabel('创建后立即拉起进程', { exact: true }).uncheck();
  await instDialog.getByRole('button', { name: '创建 Agent', exact: true }).click();
  // 成功行出现（内核回的 Agent 名进文案）
  await expect(page.getByRole('button', { name: '查看这个 Agent', exact: true })).toBeVisible({
    timeout: 30_000,
  });

  // ---- 移出成员（两步确认；移的是第三名 dev2，留下两名仍满足"至少一名"）--
  await main.getByRole('button', { name: '移出编制', exact: true }).nth(2).click();
  await main.getByRole('button', { name: '确认移出', exact: true }).click();
  // 内核回的保留提示词文件路径出现 = 这一步真到了内核
  await expect(main.getByText(/保留的提示词文件/)).toBeVisible({ timeout: 30_000 });

  // ---- 打开频道（详情页 → 团队频道时间流）---------------------------------
  await main.getByRole('button', { name: '打开频道', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '发言', exact: true })).toBeVisible({
    timeout: 30_000,
  });

  // ---- 建空间（资源库 Spaces 页）------------------------------------------
  await page.getByRole('button', { name: 'Spaces', exact: true }).click();
  await page.getByRole('button', { name: '新建空间', exact: true }).click();
  const spaceDialog = page.getByRole('dialog', { name: '新建协作空间' });
  await expect(spaceDialog).toBeVisible();
  await spaceDialog.getByLabel('空间名称', { exact: true }).fill('冒烟协作空间');
  await spaceDialog.getByRole('button', { name: '创建并进入', exact: true }).click();
  // 落空间详情页：成员区在（人类创建者恒被内核加进去；同 smoke-create 的定位）
  await expect(page.getByLabel('成员', { exact: true })).toBeVisible({ timeout: 30_000 });

  // ---- 初始化 Manager（新建工作页；假环境本无 Manager，这是真实首用状态）--
  await page.getByRole('button', { name: '新建工作', exact: true }).click();
  await expect(page.getByRole('heading', { name: '你想完成什么？' })).toBeVisible();
  const managerMode = page.getByRole('button', { name: '先由 Manager 规划' });
  await expect(managerMode).toBeDisabled();

  await page.getByRole('button', { name: '初始化 Manager', exact: true }).click();
  const mgrDialog = page.getByRole('dialog', { name: '初始化 Manager' });
  await expect(mgrDialog).toBeVisible();
  await mgrDialog.getByLabel('工作目录', { exact: true }).fill(env.mkTempDir('manager-cwd'));
  await mgrDialog.getByLabel('创建后立即拉起进程', { exact: true }).uncheck();
  await mgrDialog.getByRole('button', { name: '创建 Manager', exact: true }).click();
  // 不做乐观更新：等 /api/status 重拉把 Manager 模式解禁（useApiGet 有 400ms 尾沿去抖）
  await expect(managerMode).toBeEnabled({ timeout: 30_000 });

  // ---- 全程零刷新 ----------------------------------------------------------
  const marker = await page.evaluate(
    () => (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload,
  );
  expect(marker, '页面被 reload 过（无刷新标记丢失）').toBe(true);
});
