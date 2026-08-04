/**
 * 冒烟（27 号票）：协作空间面，全程零刷新。
 *
 * CLI 建 Agent + 建会话空间并把它拉进来 → GUI 资源库 Spaces 清单无刷新可见 →
 * 点进详情看成员清单（**逐行的 addedBy / addedAt**）与锚定对象入口 →
 * 三档可写性实机各验一档：会话空间给写按钮、任务线程一个写按钮都没有 →
 * 在 GUI 里两步确认把成员移出，成员行等 `space.member.removed` 事件刷新后消失。
 *
 * 主脑统一构建后跑（本票只写不跑）。
 *
 * ## 假环境造不出、由单测覆盖的场景（留痕）
 *
 * - **成员窗口截断**：要造出超过一页（100 位）成员才看得到"没列全"提示，
 *   冒烟环境里拉不出这么多 Agent → `test/unit/gui-spaces-logic.test.ts`
 *   的「窗口截断判据」穷举了 nextCursor / SQL 总数两条判据；
 * - **清单页翻页**：同上，需要 >100 个空间；
 * - **三档可写性的 18 格全矩阵**：kind × origin × status 里有若干组合
 *   （如 origin=agent 的会话空间、frozen 的项目空间）在冒烟环境里要靠
 *   Agent 自己建空间/项目暂停才能造出来 → `gui-spaces-writability.test.ts`
 *   逐格写死了期望值；
 * - **可达性的三种不可达理由**（same_member / no_shared_space /
 *   all_shared_spaces_frozen）：判定在内核，GUI 只原样展示，
 *   内核侧由 `test/unit/space-reachability.test.ts` 穷举。
 */
import { test, expect } from '@playwright/test';
import { startGuiEnv, cliJson, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('spaces');
});

test.afterAll(async () => {
  await env?.stop();
});

test('CLI 建空间加成员 → GUI 清单可见 → 详情看成员与 addedBy → 三档可写性 → 移出成员', async ({
  page,
}) => {
  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  // 无刷新标记：reload / 导航都会抹掉它
  await page.evaluate(() => {
    (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload = true;
  });

  // ---- CLI 侧：建 Agent，再建一个会话空间把它拉进来（人的编排面）----
  const agentCwd = env.mkTempDir('spaces-cwd');
  const agentName = 'e2e-space-agent';
  const createdAgent = await env.runCli([
    'agent',
    'create',
    agentName,
    '--cwd',
    agentCwd,
    '--no-start',
  ]);
  expect(createdAgent.code, createdAgent.stderr).toBe(0);

  const spaceTitle = '冒烟协作空间';
  const createdSpace = await env.runCli([
    'space',
    'create',
    spaceTitle,
    '--agent',
    agentName,
    '--json',
  ]);
  expect(createdSpace.code, createdSpace.stderr).toBe(0);
  const detail = cliJson<{
    space: { id: string; kind: string; origin: string; status: string; subjectId: string };
    members: Array<{ type: string; id: string; addedBy: string }>;
    memberCount: number;
  }>(createdSpace);
  expect(detail.space.kind).toBe('conversation');
  expect(detail.space.origin).toBe('human');
  // 创建者恒为成员：人 + 刚拉进来的 Agent
  expect(detail.memberCount).toBe(2);

  // ---- 另建一个任务：内核会自动为它开一条 task_thread 空间（derived 成员）----
  const taskTitle = '冒烟任务线程';
  const createdTask = await env.runCli([
    'task',
    'create',
    taskTitle,
    '--spec',
    '只为验证任务线程空间在 GUI 里是只读的。',
    '--json',
  ]);
  expect(createdTask.code, createdTask.stderr).toBe(0);
  cliJson<{ id: string }>(createdTask);

  // ---- 左树资源库 Spaces 入口 → 清单页 ----
  await page.getByRole('button', { name: 'Spaces', exact: true }).click();
  // exact：顶栏面包屑「资源库 · spaces…」也含 Spaces 字样，子串匹配会撞上它
  await expect(page.getByRole('heading', { name: 'Spaces', exact: true })).toBeVisible();

  // 清单区域按 aria-label 收窄：空间标题同时会出现在左树（人机频道也是会话），
  // 不收窄会撞 strict mode 二义
  const list = page.getByLabel('Spaces');
  const spaceRow = list.getByRole('button', { name: new RegExp(spaceTitle) });
  await expect(spaceRow).toBeVisible({ timeout: 30_000 });
  // kind / origin / status 三个徽章都要可辨，frozen 与否如实标注
  await expect(spaceRow).toContainText('会话空间');
  await expect(spaceRow).toContainText('人建的');
  await expect(spaceRow).toContainText('进行中');
  // count 是本页条数，不是总数——文案必须这么说
  await expect(page.getByText(/本页 \d+ 个/)).toBeVisible();

  // 任务线程空间也在清单里（任务线程也必须是一个空间，24 号票第 4 条）
  await expect(list.getByRole('button', { name: new RegExp(taskTitle) })).toBeVisible({
    timeout: 30_000,
  });

  // ---- 进会话空间详情：字段齐备 + 成员逐行显示 addedBy / addedAt ----
  await spaceRow.click();
  await expect(page.getByRole('heading', { name: spaceTitle })).toBeVisible();
  // 限定 main：3B 给顶栏补了 space/agent/repo 的标题（此前落空的既有账），
  // 顶栏与详情页会同时出现这个 id
  await expect(page.getByRole('main').getByText(detail.space.id, { exact: true })).toBeVisible();
  await expect(page.getByText('创建者', { exact: true })).toBeVisible();
  // exact：字段名同时出现在下方「空间自己没有消息流…点上面的锚定对象进时间流」说明里
  await expect(page.getByText('锚定对象', { exact: true })).toBeVisible();

  const members = page.getByLabel('成员');
  await expect(members).toContainText('共 2 位');
  // 成员引用与 CLI 同形，可直接粘贴
  await expect(members.getByText(`agent:${detail.members.find((m) => m.type === 'agent')!.id}`)).toBeVisible();
  await expect(members.getByText('human', { exact: true })).toBeVisible();
  // SPEC 点名的审计：每个成员是谁加进来的 + 什么时候加的
  await expect(members.getByText('human 加进来的').first()).toBeVisible();
  await expect(members.getByText(/加入于 /).first()).toBeVisible();

  // ---- 空间自己没有消息流：只给「进锚定对象时间流」的入口（SPEC §12.2）----
  await expect(page.getByText('空间自己没有消息流')).toBeVisible();
  await expect(page.getByRole('button', { name: '进会话时间流' })).toBeVisible();

  // ---- 三档可写性 · 第一档：会话空间可增删成员 + 冻结/解冻 ----
  await expect(page.getByRole('button', { name: '加成员' })).toBeVisible();
  await expect(page.getByRole('button', { name: '冻结空间' })).toBeVisible();
  await expect(page.getByRole('button', { name: '移出' }).first()).toBeVisible();

  // 候选来自内核（Agent / 团队清单），可达性判词也由内核给，GUI 不自算
  await page.getByRole('button', { name: '加成员' }).click();
  await expect(page.getByText('把成员拉进这个空间')).toBeVisible();
  await expect(page.getByText('人无边界')).toBeVisible();
  await page.getByRole('button', { name: '取消' }).click();

  // ---- 在 GUI 里两步确认移出成员；不做乐观更新，等 space.member.removed 刷新 ----
  await page.getByRole('button', { name: '移出' }).first().click();
  const confirm = page.getByRole('button', { name: /确认移出/ });
  await expect(confirm).toBeVisible();
  await confirm.click();
  // 成员数由内核事件驱动重拉后落到 1 位（人自己还在）
  await expect(members).toContainText('共 1 位', { timeout: 30_000 });

  // ---- 三档可写性 · 第二档：任务线程成员只读，一个写按钮都没有 ----
  await page.getByRole('button', { name: 'Spaces', exact: true }).click();
  await page.getByLabel('Spaces').getByRole('button', { name: new RegExp(taskTitle) }).click();
  await expect(page.getByRole('heading', { name: taskTitle })).toBeVisible();
  await expect(page.getByText('任务线程的成员由内核在派单时一次写定')).toBeVisible();
  await expect(page.getByRole('button', { name: '加成员' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '移出' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '冻结空间' })).toHaveCount(0);
  // 只读也要能进它的时间流（任务线程锚定在任务上）
  await expect(page.getByRole('button', { name: '进任务时间流' })).toBeVisible();

  // ---- 全程零刷新 ----
  const marker = await page.evaluate(
    () => (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload,
  );
  expect(marker, '页面被 reload 过（无刷新标记丢失）').toBe(true);
});
