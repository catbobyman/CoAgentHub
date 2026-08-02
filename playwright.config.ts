/**
 * Playwright 薄冒烟套（16 号票测试策略层 3）。
 *
 * 定位：只验"真浏览器 + 真守护 + 真 WS"这条别的层验不了的链路——
 * 打开即用、无凭据 401、端到端旁听无刷新、断线重连。规则穷举归 node:test
 * （层 1/2），这里宁少勿多，每条都要稳。
 *
 * 隔离纪律：
 * - 规格命名 *.spec.ts，与根 `npm test` 的 `test/⁎⁎/⁎.test.ts` glob 天然不相交，
 *   node:test 永远不会拾取这里的文件；本套只经 `npm run test:gui:e2e` 跑。
 * - 每个规格文件自带独立环境（临时 COAGENTHUB_HOME + 假 PG + 随机端口守护），
 *   串行单 worker，互不共享状态。
 */
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'test/e2e',
  testMatch: '**/*.spec.ts',
  // 产物（失败 trace 等）放系统临时目录：仓库 .gitignore 没有 test-results/
  // 条目，而它不归本套所有——不往工作区里撒未跟踪产物
  outputDir: path.join(os.tmpdir(), 'coagenthub-e2e-artifacts'),
  // 守护冷启动是几十秒量级（tsx 转译 + 迁移 + 建 ticket），单条给足 120s
  timeout: 120_000,
  // 断言默认 30s：WS 节流刷新（1.5s）+ 假 CLI 回合都在这个量级内；
  // 个别要等守护重启的断言在规格里显式放大
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  globalSetup: './test/e2e/global-setup.ts',
  use: {
    browserName: 'chromium',
    trace: 'retain-on-failure',
  },
});
