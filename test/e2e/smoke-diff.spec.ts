/**
 * 冒烟（28 号票三档 3A）：检查器 Context/Changes/Files 三区 + diff/文件预览
 * 子模式，吃**真 worktree、真 git diff**，全程零刷新。
 *
 * 造真现场的链路（假环境里内核与 git 都是真的）：
 * 临时 git 仓库 → 写进假家目录 repos.yaml → 假 leader 收到【派单】拆一个带
 * repos 的编码子任务（delegate_task 透传，20 号票通路）→ 内核为子任务真建
 * worktree → 测试扮演 Agent 往现场里写变更 → GUI 检查器长出 Changes。
 * 假 worker 配 `mode:'ignore'` 装死：子任务永远在飞，worktree 保持 active，
 * diff 断言零竞态（任务收尾会触发清理，state 离开 active 后 diff 按契约 409）。
 *
 * ## 本冒烟钉下的 git 语义边界（也是产品边界，票面留痕）
 *
 * `git diff <base>` 不含**未跟踪的新文件**——新增文件要在 worktree 里 commit
 * 过才进 Changes 清单（假 worker 的 coding 流程本就如此）；未跟踪文件只影响
 * 干净度（status --porcelain 算它脏）。改动已跟踪文件则未提交即可见。
 *
 * 定位器纪律：短标签一律 `{ exact: true }`（16-test-strategy.md）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { startGuiEnv, type GuiEnv } from './helpers/gui-env.js';

const REPO = 'smoke-diff-repo';
const LEADER = 'e2e-diff-leader';
const WORKER = 'e2e-diff-worker';
const SUB_TITLE = '冒烟编码子任务';
const SUB_SPEC = '只为长出真 worktree，验证检查器三区与 diff 面。';

let env: GuiEnv;
let repoDir: string;

/** 正斜杠化（repos.yaml 的既有测试写法；YAML 子集解析器不吃反斜杠转义）。 */
function slash(p: string): string {
  return p.replace(/\\/g, '/');
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

test.beforeAll(async () => {
  env = await startGuiEnv('diff', {
    behavior: {
      leader: {
        subtasks: [
          { title: SUB_TITLE, spec: SUB_SPEC, assignee: WORKER, repos: [{ name: REPO }] },
        ],
        summary: '冒烟占位，不会走到收尾。',
      },
      worker: { mode: 'ignore' },
    },
  });

  // ---- 真 git 仓库 + Workspace 注册表 -------------------------------------
  repoDir = env.mkTempDir('diff-repo');
  execFileSync('git', ['init', repoDir], { encoding: 'utf8' });
  git(repoDir, ['config', 'user.email', 'e2e@example.invalid']);
  git(repoDir, ['config', 'user.name', 'e2e-smoke']);
  fs.writeFileSync(path.join(repoDir, 'hello.ts'), 'export const hello = 1;\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  // 注册表是文件资产、内核每次现读——守护已起也来得及登记
  fs.writeFileSync(
    path.join(env.dataRoot, 'repos.yaml'),
    ['repos:', `  - name: ${REPO}`, `    path: ${slash(repoDir)}`, ''].join('\n'),
    'utf8',
  );
});

test.afterAll(async () => {
  await env?.stop();
});

test('真 worktree 变更 → 检查器三区 → diff 子模式 → 文件预览，零刷新', async ({ page }) => {
  test.setTimeout(240_000);

  // ---- CLI 侧：leader（收单即拆子任务）+ worker（装死）---------------------
  const leaderCwd = env.mkTempDir('diff-leader-cwd');
  const createdLeader = await env.runCli([
    'agent', 'create', LEADER, '--role', 'leader', '--cwd', leaderCwd, '--json',
  ]);
  expect(createdLeader.code, createdLeader.stderr).toBe(0);
  const createdWorker = await env.runCli([
    'agent', 'create', WORKER, '--cwd', env.mkTempDir('diff-worker-cwd'), '--no-start', '--json',
  ]);
  expect(createdWorker.code, createdWorker.stderr).toBe(0);

  const dispatched = await env.runCli(['do', '把冒烟仓库改一改', '--agent', LEADER, '--json']);
  expect(dispatched.code, dispatched.stderr).toBe(0);

  // ---- 登录 + 无刷新标记 ---------------------------------------------------
  await page.goto(env.loginUrl);
  await expect(page.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  await page.evaluate(() => {
    (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload = true;
  });

  // ---- 等 leader 拆出编码子任务（真进程 + MCP 往返，给足耐心）--------------
  let subTaskId = '';
  await expect
    .poll(
      async () => {
        subTaskId = await page.evaluate(async (title) => {
          const response = await fetch('/api/tasks', { credentials: 'include' });
          const body = (await response.json()) as { tasks: Array<{ id: string; title: string }> };
          return body.tasks.find((task) => task.title === title)?.id ?? '';
        }, SUB_TITLE);
        return subTaskId;
      },
      { timeout: 120_000, intervals: [2_000] },
    )
    .not.toBe('');
  expect(subTaskId).not.toBe('');

  // ---- 从台账端点拿现场路径，扮演 Agent 写变更 -----------------------------
  // 必须 poll：内核建任务的顺序是「任务行 → 任务目录 → worktree」（tasks/service.ts
  // 的 2)/2.5) 两步），任务一出现在列表里时台账可能还没写完，一次性查会撞竞态
  let worktreePath = '';
  await expect
    .poll(
      async () => {
        worktreePath = await page.evaluate(async (taskId) => {
          const response = await fetch(`/api/tasks/${taskId}/worktrees`, {
            credentials: 'include',
          });
          if (!response.ok) return '';
          const body = (await response.json()) as {
            worktrees: Array<{ state: string; worktreePath: string }>;
          };
          return body.worktrees.find((row) => row.state === 'active')?.worktreePath ?? '';
        }, subTaskId);
        return worktreePath;
      },
      { timeout: 60_000, intervals: [1_000] },
    )
    .not.toBe('');
  expect(worktreePath, '子任务应有 active worktree').not.toBe('');

  // 改已跟踪文件（未提交即进 diff）+ 新增文件走 commit（git diff 不含未跟踪）
  fs.writeFileSync(path.join(worktreePath, 'hello.ts'), 'export const hello = 2;\n', 'utf8');
  fs.writeFileSync(path.join(worktreePath, 'added.ts'), 'export const fresh = true;\n', 'utf8');
  git(worktreePath, ['add', 'added.ts']);
  git(worktreePath, ['-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e-smoke', 'commit', '-m', 'agent work']);

  // ---- 进子任务房间（hash 导航是产品面，且不触发整页刷新）-----------------
  await page.evaluate((id) => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = `#/task/${id}`;
  }, subTaskId);
  await expect(page.getByRole('region', { name: '任务控制' })).toBeVisible({ timeout: 30_000 });

  // ---- Context 区：规格在场 ------------------------------------------------
  await expect(page.getByText('上下文', { exact: true })).toBeVisible();
  await expect(page.getByText('任务规格', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('已提供', { exact: true })).toBeVisible();

  // ---- Changes 区：两个变更文件（M 未提交 + A 已提交）----------------------
  const helloChange = page.getByRole('button', { name: '查看 hello.ts 的变更', exact: true });
  await expect(helloChange).toBeVisible({ timeout: 30_000 });
  const addedChange = page.getByRole('button', { name: '查看 added.ts 的变更', exact: true });
  await expect(addedChange).toBeVisible();

  // ---- 点进 diff 子模式：行模型渲染 + 返回 ---------------------------------
  await addedChange.click();
  await expect(page.getByText('+export const fresh = true;', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole('button', { name: '返回时间流', exact: true }).click();
  await expect(page.getByRole('region', { name: '任务控制' })).toBeVisible();

  // 换个文件再进一次：M 文件的增删行都在
  await page.getByRole('button', { name: '查看 hello.ts 的变更', exact: true }).click();
  await expect(page.getByText('-export const hello = 1;', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText('+export const hello = 2;', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '返回时间流', exact: true }).click();

  // ---- Files 区：spec.md 可点 → 文件预览 → 返回 ----------------------------
  await page.getByRole('button', { name: '打开 spec.md', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'spec.md' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(SUB_SPEC.slice(0, 12), { exact: false }).first()).toBeVisible();
  await page.getByRole('button', { name: '返回时间流', exact: true }).click();
  await expect(page.getByRole('region', { name: '任务控制' })).toBeVisible();

  // ---- 全程零刷新 ----------------------------------------------------------
  const marker = await page.evaluate(
    () => (globalThis as unknown as { __e2eNoReload?: boolean }).__e2eNoReload,
  );
  expect(marker, '页面被 reload 过（无刷新标记丢失）').toBe(true);
});
