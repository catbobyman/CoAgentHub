/**
 * 冒烟（17 号票）：B 工作台 + 项目驾驶舱，全程零刷新。
 *
 * 打开 GUI（默认选中 Workspace 根 → 工作台）→ 断言聚合分区渲染 →
 * CLI 建带 plan.md 的项目 → 左树无刷新出现 → 点进驾驶舱 → 断言五标签与
 * 总览要素（当前目标 / 任务执行图节点）→ 外部重写 plan.md 并用
 * `coagent project dag` 触发一次观察（读取即校验 → observer.plan.parsed）→
 * 图上无刷新出现新节点 → 切到「活动」标签断言投影渲染。
 *
 * 主脑统一构建后跑（本票只写不跑）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { startGuiEnv, type GuiEnv } from './helpers/gui-env.js';

let env: GuiEnv;

test.beforeAll(async () => {
  env = await startGuiEnv('dashboard');
});

test.afterAll(async () => {
  await env?.stop();
});

test('工作台聚合 → 项目驾驶舱五标签 → plan.md 重写后执行图实时更新', async ({ page }) => {
  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  // 无刷新标记：reload / 导航都会抹掉它
  await page.evaluate(() => {
    (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload = true;
  });

  // ---- Workspace 根默认选中 → B 工作台的四个聚合分区 ----
  await expect(page.getByText('跨项目状态')).toBeVisible();
  await expect(page.getByText('待审批 / 待验收')).toBeVisible();
  await expect(page.getByRole('heading', { name: '异常' })).toBeVisible();
  await expect(page.getByText('预算（厂商并发池）').first()).toBeVisible();

  // ---- CLI 建带 plan.md 的项目 ----
  const planDir = env.mkTempDir('dash-plan');
  const planPath = path.join(planDir, 'plan.md');
  fs.writeFileSync(
    planPath,
    ['# 计划', '- [ ] `node-a` 起步', '- [ ] `node-b` 收尾 depends_on: node-a', ''].join('\n'),
    'utf8',
  );
  const projectName = '冒烟驾驶舱项目';
  const created = await env.runCli([
    'project',
    'create',
    projectName,
    '--goal',
    '验证驾驶舱要素齐备',
    '--plan',
    planPath,
    '--json',
  ]);
  expect(created.code, created.stderr).toBe(0);

  // ---- 左树无刷新出现新项目（tail 订阅 → 节流刷新）→ 点进驾驶舱 ----
  const treeNode = page.getByRole('button', { name: projectName });
  await expect(treeNode).toBeVisible();
  await treeNode.click();

  // ---- 驾驶舱要素：五标签 + 当前目标 + 任务执行图（DAG 节点上屏） ----
  for (const tab of ['总览', '任务', '团队', '仓库', '活动']) {
    await expect(page.getByRole('tab', { name: tab })).toBeVisible();
  }
  // 限定 main：3B 的项目检查器也会显示同一个目标，不限定范围会撞 strict mode
  const cockpit = page.getByRole('main');
  await expect(cockpit.getByText('当前目标')).toBeVisible();
  await expect(cockpit.getByText('验证驾驶舱要素齐备')).toBeVisible();
  await expect(page.getByText('任务执行图')).toBeVisible();
  // exact：节点 id 徽标的元素文本恰为 id 本身；node-b 的"依赖：node-a"行不受 exact 命中
  await expect(page.getByText('node-a', { exact: true })).toBeVisible();
  await expect(page.getByText('node-b', { exact: true })).toBeVisible();
  await expect(page.getByText('正在工作的 Agents')).toBeVisible();
  await expect(page.getByText('待你处理')).toBeVisible();
  await expect(page.getByText('最近活动')).toBeVisible();

  // ---- plan.md 重写 → 观察触发（读取即校验）→ observer.plan.parsed → 图实时更新 ----
  fs.writeFileSync(
    planPath,
    [
      '# 计划',
      '- [ ] `node-a` 起步',
      '- [ ] `node-b` 收尾 depends_on: node-a',
      '- [ ] `node-c` 新增分支 depends_on: node-a',
      '',
    ].join('\n'),
    'utf8',
  );
  // 外部编辑器改 plan.md 不经 Agent 回合：`project dag` 查询即触发内核重解析并补发事件
  const dag = await env.runCli(['project', 'dag', projectName, '--json']);
  expect(dag.code, dag.stderr).toBe(0);
  // GUI 订阅 observer.plan.parsed 后重拉 /dag：新节点无刷新出现
  await expect(page.getByText('node-c', { exact: true })).toBeVisible({ timeout: 30_000 });

  // ---- 总览的「最近活动」= 全部事件按 project_id 投影：建项目一定落了这条 ----
  await expect(page.getByText('project.lifecycle.created')).toBeVisible();

  // ---- 活动标签 = 团队频道按 project_id 投影（SPEC §12.2）----
  // 收窄后它只收 team.channel.message：本场景没有频道消息，应当是空态而不是
  // 满屏事件流水。这条断言正是收窄前后的分水岭（收窄前这里会有一堆内核事件）
  await page.getByRole('tab', { name: '活动' }).click();
  await expect(page.getByRole('heading', { name: '项目频道' })).toBeVisible();
  await expect(page.getByText('这个项目的团队频道还没有消息')).toBeVisible();
  await expect(page.getByText('project.lifecycle.created')).toBeHidden();

  // ---- 全程零刷新 ----
  const marker = await page.evaluate(
    () => (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload,
  );
  expect(marker, '页面被 reload 过（无刷新标记丢失）').toBe(true);
});
