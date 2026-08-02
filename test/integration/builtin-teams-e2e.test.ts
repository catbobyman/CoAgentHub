import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { TEST_AUTH } from '../helpers/api-auth.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AgentStore } from '../../src/kernel/agents/store.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { AGENT_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { buildMcpConfig } from '../../src/kernel/mcp/config.js';
import { createApiServer, type ApiServer } from '../../src/kernel/api/server.js';
import { TaskService } from '../../src/kernel/tasks/service.js';
import { ProjectService } from '../../src/kernel/projects/service.js';
import { CollaborationSpaceService } from '../../src/kernel/spaces/service.js';
import { TeamAssetService } from '../../src/kernel/teams/service.js';
import { ensureBuiltinTeams } from '../../src/kernel/teams/builtin.js';
import { loadTeamAsset } from '../../src/kernel/teams/store.js';
import { WorktreeService } from '../../src/kernel/worktrees/service.js';
import { RepoRegistryService } from '../../src/kernel/repos/service.js';
import { loadWorkspaceRepoRegistry } from '../../src/kernel/repos/store.js';
import { resolveDataPaths } from '../../src/shared/paths.js';
import { taskDirLayout } from '../../src/kernel/tasks/directory.js';
import { TASK_EVENT_TYPES } from '../../src/kernel/tasks/events.js';
import type { TaskRecord } from '../../src/kernel/tasks/types.js';
import { ProjectDagObserver } from '../../src/kernel/observers/plan-observer.js';
import { ProjectStore } from '../../src/kernel/projects/store.js';
import { TaskStore } from '../../src/kernel/tasks/store.js';

/**
 * 20 号票阶段二：三套内置模板的三场景端到端验证（票面第 1、2 条）。
 *
 * ## 链路上什么是真的，什么是假的
 *
 * 真的：PGlite 里的真 DB、真 AgentSupervisor（真的拉子进程）、真适配器注册表、
 * 真 MCP 协议往返（假 CLI 用官方 MCP 客户端打进程内 API server 的 /mcp/:token）、
 * 真任务目录、真 git 仓库与 worktree、真状态机、真事件流、**出厂的内置模板本身**
 * （ensureBuiltinTeams 落盘的那三份，不是一个字一个字重写的测试副本）。
 *
 * 假的只有最末端的 CLI 可执行文件（fake-claude-cli / fake-codex-cli），与
 * leader-e2e / mixed-team-e2e 同款理由：真模型会烧订阅额度（SPEC §2 约束 2），
 * 且本机 claude 无头未登录。**没被验证的是"真实模型会不会照着身份提示词这么做"**
 * ——那是门控阶段的事（§六.3 的真 codex 抽验不归本票）。
 *
 * 与 leader-e2e / mixed-team-e2e 的差别：那两个文件走真守护进程（execFile CLI →
 * daemon auto-start）；本文件全部在**进程内**装配（API server listen 端口 0），
 * 不起 daemon——链路相同，省掉的是守护进程那层壳。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLAUDE = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');
const FAKE_CODEX = path.join(ROOT, 'test', 'helpers', 'fake-codex-cli.mjs');

interface E2eEnv {
  testDb: TestDb;
  eventLog: EventLog;
  agentStore: AgentStore;
  supervisor: AgentSupervisor;
  taskService: TaskService;
  teamService: TeamAssetService;
  api: ApiServer;
  baseUrl: string;
  dataRoot: string;
  teamsRoot: string;
  tasksRoot: string;
  worktreesRoot: string;
  agentsRoot: string;
  reposFile: string;
  repoRoot: string;
  scratchDir: string;
  claudeRecordFile: string;
  codexRecordFile: string;
  close(): Promise<void>;
}

interface BehaviorOptions {
  claude: Record<string, unknown>;
  codex?: Record<string, unknown>;
}

async function setupE2e(behavior: BehaviorOptions): Promise<E2eEnv> {
  const testDb = await createTestDb();
  const eventLog = new EventLog(testDb.db);
  const agentStore = new AgentStore(testDb.db);

  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-b20-data-'));
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-b20-repos-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-b20-scratch-'));
  const paths = resolveDataPaths({ env: { COAGENTHUB_HOME: dataRoot } });
  for (const dir of [paths.tasks, paths.teams, paths.worktrees, paths.agents]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // 出厂内置模板落盘——本测试验的就是这三份真模板，不是重写出来的测试副本
  const written = ensureBuiltinTeams(paths.teams);
  assert.deepEqual([...written].sort(), ['coding', 'research', 'writing']);

  const claudeRecordFile = path.join(scratchDir, 'claude-invocations.jsonl');
  const codexRecordFile = path.join(scratchDir, 'codex-invocations.jsonl');

  const registry = createAdapterRegistry({
    scratchDir,
    claudeCode: {
      command: process.execPath,
      commandArgs: [FAKE_CLAUDE],
      env: {
        ...process.env,
        COAGENT_FAKE_BEHAVIOR: JSON.stringify({ recordFile: claudeRecordFile, ...behavior.claude }),
      },
    },
    codex: {
      command: process.execPath,
      commandArgs: [FAKE_CODEX],
      // 与 mixed-team-e2e 同款：Windows 上 codex 无 OS 沙箱，创建必须显式承认
      windowsSandbox: 'bypass',
      env: {
        ...process.env,
        COAGENT_FAKE_CODEX_BEHAVIOR: JSON.stringify({
          recordFile: codexRecordFile,
          ...(behavior.codex ?? {}),
        }),
      },
    },
  });

  let baseUrl: string | null = null;
  const supervisor = new AgentSupervisor({
    db: testDb.db,
    eventLog,
    registry,
    pools: new FakeVendorPoolGate(),
    settings: {
      maxResumeRetries: 0,
      resumeBackoffMs: 1,
      // 07 号票路线 C：worktree 与任务目录经 additionalDirectories 放行（生产的原样复用）
      additionalDirectories: [paths.tasks, paths.worktrees],
    },
    mcpConfigFor: async (agent) => {
      assert.ok(baseUrl !== null, 'API server 尚未 listen 就有 Agent 被拉起');
      return buildMcpConfig(baseUrl, await agentStore.mcpTokenOf(agent.id));
    },
    paths,
  });

  const teamService = new TeamAssetService({
    teamsRoot: paths.teams,
    eventLog,
    agents: supervisor,
    workspaceRepos: () => loadWorkspaceRepoRegistry(paths.reposFile),
  });
  const spaceService = new CollaborationSpaceService({
    db: testDb.db,
    eventLog,
    agents: supervisor,
    teams: teamService,
  });
  const quota = new FakeVendorPoolGate();
  const taskService = new TaskService({
    db: testDb.db,
    eventLog,
    tasksRoot: paths.tasks,
    agents: supervisor,
    spaces: spaceService,
    teams: teamService,
    worktrees: new WorktreeService({ worktreesRoot: paths.worktrees, db: testDb.db }),
    repos: new RepoRegistryService({ reposFile: paths.reposFile, teamsRoot: paths.teams }),
    quota,
    // 09 号票的必填依赖：真观察者。本文件的项目都不是 strict，它只会静静地记账。
    dag: new ProjectDagObserver({
      events: eventLog,
      projects: new ProjectStore(testDb.db),
      tasks: new TaskStore(testDb.db),
    }),
  });
  const projectService = new ProjectService({
    db: testDb.db,
    eventLog,
    agents: supervisor,
    tasks: taskService,
    spaces: spaceService,
  });

  const api = createApiServer({
    auth: TEST_AUTH,
    eventLog,
    version: 'test-builtin-20',
    supervisor,
    taskService,
    projectService,
    spaceService,
    teamService,
    lifecycle: supervisor,
    agentStore,
  });
  const address = await api.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    testDb,
    eventLog,
    agentStore,
    supervisor,
    taskService,
    teamService,
    api,
    baseUrl,
    dataRoot,
    teamsRoot: paths.teams,
    tasksRoot: paths.tasks,
    worktreesRoot: paths.worktrees,
    agentsRoot: paths.agents,
    reposFile: paths.reposFile,
    repoRoot,
    scratchDir,
    claudeRecordFile,
    codexRecordFile,
    async close() {
      await supervisor.stopAll().catch(() => undefined);
      await api.close().catch(() => undefined);
      await testDb.close();
      removeTempDir(dataRoot);
      removeTempDir(repoRoot);
      removeTempDir(scratchDir);
    },
  };
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** 建一个有一个提交的普通仓库，并登记进 Workspace 注册表（repos.yaml）。 */
function initAndRegisterRepo(env: E2eEnv, name: string): string {
  const dir = path.join(env.repoRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-b', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`, 'utf8');
  git(['add', '.'], dir);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'init'], dir);
  fs.writeFileSync(
    env.reposFile,
    ['repos:', `  - name: ${name}`, `    path: ${dir.replace(/\\/g, '/')}`, ''].join('\n'),
    'utf8',
  );
  return dir;
}

/** 编码模板的 repos.yaml 改成 name-only 引用（用户按 07 号票登记管辖仓库的那一步）。 */
function writeTeamReposNameOnly(env: E2eEnv, team: string, repoName: string): void {
  fs.writeFileSync(
    path.join(env.teamsRoot, team, 'repos.yaml'),
    ['repos:', `  - name: ${repoName}`, ''].join('\n'),
    'utf8',
  );
}

interface LedgerRow {
  task_id: string;
  repo_name: string;
  worktree_path: string;
  branch: string;
  base_commit: string;
  state: string;
  cleanup_policy: string;
}

async function ledger(env: E2eEnv, taskId: string): Promise<LedgerRow[]> {
  const { rows } = await env.testDb.db.query<LedgerRow>(
    `SELECT task_id, repo_name, worktree_path, branch, base_commit, state, cleanup_policy
     FROM task_worktrees WHERE task_id = $1 ORDER BY repo_name`,
    [taskId],
  );
  return rows;
}

/** 等一个条件成立；超时就带着任务清单死给看。 */
async function until<T>(env: E2eEnv, label: string, timeoutMs: number, probe: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() >= deadline) {
      const tasks = await env.taskService.list();
      const summary = tasks.map((t) => `${t.id} ${t.title} [${t.status}]`).join('\n');
      throw new Error(
        `等待「${label}」超时${last ? `（最后一次错误：${String(last)}）` : ''}\n任务清单：\n${summary}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

async function taskByTitle(env: E2eEnv, title: string): Promise<TaskRecord | null> {
  const tasks = await env.taskService.list();
  return tasks.find((t) => t.title === title) ?? null;
}

/** 人派整块活给团队 Leader，返回团队总任务。 */
async function delegateTopTask(
  env: E2eEnv,
  lead: { agent: { id: string } },
  teamId: string,
  title: string,
  spec: string,
): Promise<TaskRecord> {
  return env.taskService.delegate({
    title,
    spec,
    assignee: lead.agent.id,
    delegatedBy: 'human',
    teamId,
  });
}

/** 假 CLI 的调起记录（jsonl）。 */
function invocations(recordFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// 编码模板（coding）：lead 拆单 → dev 在 worktree 干活提交 → 独立评审 → 验收
// ---------------------------------------------------------------------------

const CODING_TOP_TITLE = '给 core 仓库加限流中间件';
const CODING_DEV_TITLE = '实现限流中间件';
const CODING_REVIEW_TITLE = '评审限流中间件这次改动';

/** 编码链共用的假 CLI 行为：lead 拆一个编码子任务，dev 在 worktree 里真提交。 */
function codingBehavior(reviewFollowUp: Record<string, unknown>): BehaviorOptions {
  return {
    claude: {
      leader: {
        subtasks: [
          {
            title: CODING_DEV_TITLE,
            spec:
              '在 core 仓库实现令牌桶限流中间件。验收标准：改动提交到任务分支，' +
              'result.md 填「代码落点」段。',
            assignee: 'coding-dev',
            repos: [{ name: 'core' }],
          },
        ],
        followUpAfterAccept: reviewFollowUp,
        summary: '限流中间件已实现并通过独立评审。',
      },
      worker: {
        mode: 'complete',
        coding: { file: 'src/rate-limiter.ts', content: 'export function rateLimit() { return true; }\n' },
        summary: '限流中间件已实现并提交到任务分支。',
      },
    },
    codex: {
      worker: { mode: 'complete', coding: true, reviewFromSpec: true, summary: '评审完成，证据见 review.md。' },
    },
  };
}

/**
 * §六.2 两个候选各跑一遍全链。这个函数既是编码模板 e2e（票面第 1 条），
 * 也是"评审怎么看开发的改动"的实测装置（候选由 followUp 配置与 specTemplate 决定）。
 */
async function runCodingChain(
  env: E2eEnv,
  expectations: {
    reviewerBaseIsDevBranch: boolean;
  },
): Promise<void> {
  const repo = initAndRegisterRepo(env, 'core');
  writeTeamReposNameOnly(env, 'coding', 'core');

  // name-only 条目真的经 Workspace 注册表解析出了路径（可携带资产的关键一步）
  const asset = loadTeamAsset(env.teamsRoot, 'coding', loadWorkspaceRepoRegistry(env.reposFile));
  assert.equal(asset.repos.length, 1);
  assert.equal(asset.repos[0]!.name, 'core');
  assert.ok(
    asset.repos[0]!.path.replace(/\\/g, '/').endsWith(repo.replace(/\\/g, '/')),
    `name-only 条目该解析出注册表里的路径，实得 ${asset.repos[0]!.path}`,
  );

  // 按出厂模板实例化三个成员（reviewer 在出厂模板里是 codex——跨厂商评审）
  const lead = await env.teamService.instantiate({ team: 'coding', member: 'lead' });
  const dev = await env.teamService.instantiate({ team: 'coding', member: 'dev' });
  const reviewer = await env.teamService.instantiate({ team: 'coding', member: 'reviewer' });
  assert.equal(reviewer.agent.vendor, 'codex', '出厂模板的评审成员是 codex');

  const top = await delegateTopTask(
    env,
    lead,
    'coding',
    CODING_TOP_TITLE,
    '给 core 仓库的订单服务加限流。验收标准：中间件实现并提交、经独立评审。',
  );

  // worktree 活着的窗口是"建出来 → 验收关单清理"，假 CLI 跑得快，靠轮询任务状态
  // 再去现場一定错过——所以从派单这一刻起挂一个 25ms 的目击哨兵，把"worktree
  // 真的在盘上存在过、里面有仓库内容"钉成直接证据；台账/事件/投影是 durable 证据。
  const witness = { sawWorktreeDir: false, sawRepoContent: false };
  const watcher = setInterval(() => {
    try {
      for (const taskDir of fs.readdirSync(env.worktreesRoot)) {
        witness.sawWorktreeDir = true;
        if (fs.existsSync(path.join(env.worktreesRoot, taskDir, 'core', 'README.md'))) {
          witness.sawRepoContent = true;
        }
      }
    } catch {
      /* 根目录暂时不在也正常 */
    }
  }, 25);
  try {
    return await runCodingChainBody(env, expectations, { top, lead, dev, reviewer, repo, witness });
  } finally {
    clearInterval(watcher);
  }
}

/** runCodingChain 的主体（提出来好给 worktree 目击哨兵套 try/finally）。 */
async function runCodingChainBody(
  env: E2eEnv,
  expectations: { reviewerBaseIsDevBranch: boolean },
  ctx: {
    top: TaskRecord;
    lead: { agent: { id: string } };
    dev: { agent: { id: string } };
    reviewer: { agent: { id: string } };
    repo: string;
    witness: { sawWorktreeDir: boolean; sawRepoContent: boolean };
  },
): Promise<void> {
  const { top, lead, dev, reviewer, repo, witness } = ctx;

  // ---- dev 子任务：worktree 真建出来、分支真指着 main 的 base ----
  const devTask = await until(env, 'lead 拆出编码子任务', 90_000, () => taskByTitle(env, CODING_DEV_TITLE));
  assert.equal(devTask.delegatedBy, `agent:${lead.agent.id}`);
  assert.equal(devTask.assigneeAgentId, dev.agent.id);
  assert.equal(devTask.teamId, 'coding');

  const devWtPath = path.join(env.worktreesRoot, devTask.id, 'core');
  const mainCommit = git(['rev-parse', 'main'], repo);
  // 任务记录先于 worktree 台账落库（同一次 delegate 的补偿链），台账行要轮询等
  const devRow = await until(env, 'dev 台账落行', 30_000, async () => (await ledger(env, devTask.id))[0] ?? null);
  assert.equal(devRow.base_commit, mainCommit);
  assert.equal(devRow.branch, `coagent/task/${devTask.id}`);

  // worktree.md 双联投影（durable：任务目录不随 worktree 清理）：内核所有、五要素齐全
  const devProjection = fs.readFileSync(taskDirLayout(devTask.dir).worktree, 'utf8');
  assert.match(devProjection, /内核所有/);
  assert.ok(devProjection.includes('core'));
  assert.ok(devProjection.includes(devWtPath));
  assert.ok(devProjection.includes(`coagent/task/${devTask.id}`));
  assert.ok(devProjection.includes(mainCommit));

  // ---- dev 干完：任务分支上真有它的提交 ----
  await until(env, 'dev 提交并被 lead 验收', 120_000, async () =>
    (await env.taskService.get(devTask.id)).status === 'completed' ? true : null,
  );
  const devBranch = `coagent/task/${devTask.id}`;
  // base 断言一律用断言前现读的实时头：捕获早了会随"分支后来又动了"漂移
  const devHead = git(['rev-parse', `refs/heads/${devBranch}`], repo);
  assert.notEqual(devHead, mainCommit, '任务分支上应有开发的新提交');
  assert.match(git(['log', '--format=%s', `${mainCommit}..${devBranch}`], repo), /feat: src\/rate-limiter\.ts/);
  assert.equal(
    git(['show', `${devBranch}:src/rate-limiter.ts`], repo),
    'export function rateLimit() { return true; }',
  );

  // ---- accept 后清理：worktree 撤掉、分支保留（它是交付物，裁决点 9）----
  // 清理在 accept 内部、状态翻转之后 await，看到 completed 不等于清理已完——等事件
  const cleanedEvent = await until(env, 'dev 关单触发 worktree 清理', 30_000, async () =>
    (await env.eventLog.query({ taskId: devTask.id, types: [TASK_EVENT_TYPES.worktreeCleaned] }))[0] ?? null,
  );
  assert.ok(!fs.existsSync(devWtPath), 'dev 验收关单后 worktree 应已清理');
  const [devRowAfter] = await ledger(env, devTask.id);
  assert.equal(devRowAfter!.state, 'removed');
  assert.equal(cleanedEvent.payload.trigger, 'accept');
  assert.equal(cleanedEvent.payload.removed, true);

  // worktree 真建出来过：目击哨兵（直接证据）+ worktree.created 事件（durable 证据）
  assert.equal(witness.sawWorktreeDir, true, 'worktree 目录应真的在盘上存在过（目击哨兵没抓到）');
  assert.equal(witness.sawRepoContent, true, 'worktree 里应真的有仓库内容（README.md）');
  const [createdEvent] = await env.eventLog.query({
    taskId: devTask.id,
    types: [TASK_EVENT_TYPES.worktreeCreated],
  });
  assert.ok(createdEvent, '应有 worktree.created 事件');
  const createdPayload = createdEvent.payload as { worktrees: Array<Record<string, unknown>> };
  assert.equal(createdPayload.worktrees[0]!.worktreePath, devWtPath);
  assert.equal(createdPayload.worktrees[0]!.baseCommit, mainCommit);

  // ---- 评审子任务：现场怎么拿到开发的改动，是 §六.2 的两个候选 ----
  const reviewTask = await until(env, 'lead 追派评审子任务', 60_000, () =>
    taskByTitle(env, CODING_REVIEW_TITLE),
  );
  assert.equal(reviewTask.assigneeAgentId, reviewer.agent.id);
  const reviewRow = await until(
    env,
    '评审台账落行',
    30_000,
    async () => (await ledger(env, reviewTask.id))[0] ?? null,
  );
  if (expectations.reviewerBaseIsDevBranch) {
    // 候选 (b)：评审 worktree 直接以开发分支为 base——台账里 base 就是开发的头。
    // 断言前现读分支实时头，不拿上面捕获的旧值（依赖"dev 验收后分支不再动"，
    // 但真动了要失败在"和现在不一样"，而不是失败在和旧捕获不一样）
    const devHeadNow = git(['rev-parse', `refs/heads/${devBranch}`], repo);
    assert.equal(reviewRow.base_commit, devHeadNow, '评审现场的 base 应是开发分支的头');
  } else {
    // 候选 (a)：评审 worktree 在默认 base（main）上，改动靠 spec 点名分支名去 diff
    assert.equal(reviewRow.base_commit, mainCommit, '评审现场的 base 应是 main');
  }

  await until(env, '评审提交并被 lead 验收', 120_000, async () =>
    (await env.taskService.get(reviewTask.id)).status === 'completed' ? true : null,
  );

  // 评审真的看到了开发的改动：review.md 里的 diff 证据点名了 dev 写的那份文件
  const reviewMd = fs.readFileSync(
    path.join(taskDirLayout(reviewTask.dir).deliverables, 'review.md'),
    'utf8',
  );
  assert.ok(reviewMd.includes('src/rate-limiter.ts'), `review.md 应含 dev 改动的证据：\n${reviewMd}`);

  // 评审关单后它自己的现场也清掉（同样先等清理事件再看盘）
  await until(env, '评审关单触发 worktree 清理', 30_000, async () =>
    (await env.eventLog.query({ taskId: reviewTask.id, types: [TASK_EVENT_TYPES.worktreeCleaned] }))[0] ?? null,
  );
  const [reviewRowAfter] = await ledger(env, reviewTask.id);
  assert.equal(reviewRowAfter!.state, 'removed');
  assert.ok(!fs.existsSync(reviewRow.worktree_path));

  // ---- lead 交总产出，人总验收关单 ----
  await until(env, 'lead 交回团队总产出', 60_000, async () =>
    (await env.taskService.get(top.id)).status === 'submitted' ? true : null,
  );
  await env.taskService.accept({ taskId: top.id, actor: 'human' });
  assert.equal((await env.taskService.get(top.id)).status, 'completed');

  // ---- 身份层真的从模板文件注进去了（按角色各认各的提示词）----
  const claudeCalls = invocations(env.claudeRecordFile);
  const prompts = claudeCalls.map((c) => String(c.appendSystemPrompt ?? ''));
  assert.ok(
    prompts.some((p) => p.includes('你是这支编码团队的组长')),
    'lead 的身份层应来自 prompts/lead.md',
  );
  assert.ok(
    prompts.some((p) => p.includes('你是这支编码团队的开发工程师')),
    'dev 的身份层应来自 prompts/dev.md',
  );
  const codexCalls = invocations(env.codexRecordFile);
  assert.ok(
    codexCalls.some((c) => String(c.prompt ?? '').includes('你是这支编码团队的评审员')),
    'reviewer 的身份层应来自 prompts/reviewer.md（codex 拼进首个回合）',
  );
}

describe('编码模板 e2e：lead 拆单 → dev 在 worktree 干活提交 → 独立评审 → 验收（票面第 1 条）', () => {
  let env!: E2eEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('§六.2 候选 (b)：评审任务的 worktree 以开发分支为 base，全链跑通', async () => {
    env = await setupE2e(
      codingBehavior({
        title: CODING_REVIEW_TITLE,
        assignee: 'coding-reviewer',
        specTemplate:
          '评审 core 仓库 {devBranch} 分支上的改动（开发任务刚验收过的产出）。' +
          '你的 worktree 以该分支为 base——你看到的就是改完之后的代码；' +
          '开发基线 commit：{devBase}，本次改动 = git diff {devBase}...HEAD。' +
          '验收标准：deliverables/review.md 含 diff 证据与评审结论。',
        repoName: 'core',
        reposBaseOnDevBranch: true,
      }),
    );
    await runCodingChain(env, { reviewerBaseIsDevBranch: true });
  });

  it('§六.2 候选 (a)：评审任务的 worktree 在默认 base 上、spec 点名开发分支名去 diff，也能跑通', async () => {
    env = await setupE2e(
      codingBehavior({
        title: CODING_REVIEW_TITLE,
        assignee: 'coding-reviewer',
        specTemplate:
          '评审 core 仓库 {devBranch} 分支上的改动（开发任务刚验收过的产出）。' +
          '本次改动 = git diff HEAD...{devBranch}（在你的 worktree 里跑，分支就在本地）。' +
          '验收标准：deliverables/review.md 含 diff 证据与评审结论。',
        repoName: 'core',
        reposDefault: true,
      }),
    );
    await runCodingChain(env, { reviewerBaseIsDevBranch: false });
  });
});

// ---------------------------------------------------------------------------
// 研究模板（research）：拆研究问题 → 检索 → 综合 → 验收（进 workspace/，不建 worktree）
// ---------------------------------------------------------------------------

describe('研究模板 e2e：非编码任务不建 worktree，产物落任务目录（票面第 1、2 条）', () => {
  let env!: E2eEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('拆研究问题 → 检索 → 综合 → 验收，全程零 worktree', async () => {
    env = await setupE2e({
      claude: {
        leader: {
          subtasks: [
            {
              title: '检索：限流算法的主流方案',
              spec:
                '查清限流算法的主流方案（令牌桶/漏桶/计数器），每个方案附来源链接与适用条件。' +
                '验收标准：来源清单可复查，检索报告进 deliverables/。',
              assignee: 'research-searcher',
            },
          ],
          followUpAfterAccept: {
            title: '综合：限流算法选型结论',
            assignee: 'research-synthesizer',
            specTemplate:
              '把检索材料综合成选型结论。验收标准：每条结论标证据强度（确证/多源一致/单源/推测），' +
              '综合报告进 deliverables/。',
          },
          summary: '检索与综合均已验收，选型结论已交付。',
        },
        worker: { mode: 'complete', summary: '假研究成员已按需求完成，产出在 deliverables/。' },
      },
    });

    const lead = await env.teamService.instantiate({ team: 'research', member: 'lead' });
    const searcher = await env.teamService.instantiate({ team: 'research', member: 'searcher' });
    const synthesizer = await env.teamService.instantiate({ team: 'research', member: 'synthesizer' });

    const top = await delegateTopTask(
      env,
      lead,
      'research',
      '调研限流算法选型',
      '调研限流算法的主流方案并给出选型结论。验收标准：来源可复查，结论标证据强度。',
    );

    const searchTask = await until(env, 'lead 拆出检索子任务', 90_000, () =>
      taskByTitle(env, '检索：限流算法的主流方案'),
    );
    assert.equal(searchTask.assigneeAgentId, searcher.agent.id);

    await until(env, '检索完成并被验收', 120_000, async () =>
      (await env.taskService.get(searchTask.id)).status === 'completed' ? true : null,
    );

    const synthTask = await until(env, 'lead 追派综合子任务', 60_000, () =>
      taskByTitle(env, '综合：限流算法选型结论'),
    );
    assert.equal(synthTask.assigneeAgentId, synthesizer.agent.id);
    await until(env, '综合完成并被验收', 120_000, async () =>
      (await env.taskService.get(synthTask.id)).status === 'completed' ? true : null,
    );

    // 非编码任务零 worktree：根目录空的、没有 created/cleaned 事件、投影写明没有编码现场
    assert.deepEqual(fs.readdirSync(env.worktreesRoot), [], '研究链不该建任何 worktree');
    for (const type of [TASK_EVENT_TYPES.worktreeCreated, TASK_EVENT_TYPES.worktreeCleaned]) {
      assert.deepEqual(await env.eventLog.query({ types: [type] }), [], `不该有 ${type} 事件`);
    }
    assert.match(
      fs.readFileSync(taskDirLayout(searchTask.dir).worktree, 'utf8'),
      /没有编码现场/,
    );

    // 产物落各任务目录：deliverables/ 下有产出，工作区是任务目录的 workspace/
    for (const task of [searchTask, synthTask]) {
      const layout = taskDirLayout(task.dir);
      assert.ok(
        fs.existsSync(path.join(layout.deliverables, 'report.md')),
        `${task.title} 的 deliverables/ 下应有产出`,
      );
      assert.ok(fs.existsSync(layout.workspace), '非编码任务的工作区是任务目录的 workspace/');
      assert.ok(layout.workspace.startsWith(task.dir), 'workspace/ 在任务目录之内');
    }

    await until(env, 'lead 交回团队总产出', 60_000, async () =>
      (await env.taskService.get(top.id)).status === 'submitted' ? true : null,
    );
    await env.taskService.accept({ taskId: top.id, actor: 'human' });
    assert.equal((await env.taskService.get(top.id)).status, 'completed');

    // 身份层：检索员与综合员各认各的提示词
    const prompts = invocations(env.claudeRecordFile).map((c) => String(c.appendSystemPrompt ?? ''));
    assert.ok(prompts.some((p) => p.includes('你是这支研究团队的检索员')));
    assert.ok(prompts.some((p) => p.includes('你是这支研究团队的综合员')));
  });
});

// ---------------------------------------------------------------------------
// 写作模板（writing）：约定 → 草稿 → 编辑 → 验收（drafter→editor 分离）
// ---------------------------------------------------------------------------

describe('写作模板 e2e：drafter→editor 分离，全程零 worktree（票面第 1 条）', () => {
  let env!: E2eEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('草稿 → 独立编辑评审 → 验收', async () => {
    env = await setupE2e({
      claude: {
        leader: {
          subtasks: [
            {
              title: '草稿：平台简介一篇',
              spec:
                '按约定写平台简介一篇：受众是第一次接触平台的工程师，口吻正式、第三人称，' +
                '不超过 1500 字。验收标准：成稿进 deliverables/，结构与约定逐节对照。',
              assignee: 'writing-drafter',
            },
          ],
          followUpAfterAccept: {
            title: '编辑评审：平台简介草稿',
            assignee: 'writing-editor',
            specTemplate:
              '对约定评审平台简介草稿：事实性/逻辑连贯/结构/冗余，不评个人风格。' +
              '验收标准：问题单进 deliverables/，每条给位置与建议改法。',
          },
          summary: '草稿与编辑评审均已验收。',
        },
        worker: { mode: 'complete' },
      },
    });

    const lead = await env.teamService.instantiate({ team: 'writing', member: 'lead' });
    const drafter = await env.teamService.instantiate({ team: 'writing', member: 'drafter' });
    const editor = await env.teamService.instantiate({ team: 'writing', member: 'editor' });

    const top = await delegateTopTask(
      env,
      lead,
      'writing',
      '写一篇平台简介',
      '写一篇平台简介：受众、口吻、结构约定随子任务下发，草稿经独立编辑评审。',
    );

    const draftTask = await until(env, 'lead 拆出草稿子任务', 90_000, () =>
      taskByTitle(env, '草稿：平台简介一篇'),
    );
    assert.equal(draftTask.assigneeAgentId, drafter.agent.id);
    await until(env, '草稿完成并被验收', 120_000, async () =>
      (await env.taskService.get(draftTask.id)).status === 'completed' ? true : null,
    );

    const editTask = await until(env, 'lead 追派编辑评审子任务', 60_000, () =>
      taskByTitle(env, '编辑评审：平台简介草稿'),
    );
    assert.equal(editTask.assigneeAgentId, editor.agent.id);
    await until(env, '编辑评审完成并被验收', 120_000, async () =>
      (await env.taskService.get(editTask.id)).status === 'completed' ? true : null,
    );

    assert.deepEqual(fs.readdirSync(env.worktreesRoot), [], '写作链不该建任何 worktree');
    for (const task of [draftTask, editTask]) {
      assert.ok(
        fs.existsSync(path.join(taskDirLayout(task.dir).deliverables, 'report.md')),
        `${task.title} 的 deliverables/ 下应有产出`,
      );
    }

    await until(env, 'lead 交回团队总产出', 60_000, async () =>
      (await env.taskService.get(top.id)).status === 'submitted' ? true : null,
    );
    await env.taskService.accept({ taskId: top.id, actor: 'human' });
    assert.equal((await env.taskService.get(top.id)).status, 'completed');

    const prompts = invocations(env.claudeRecordFile).map((c) => String(c.appendSystemPrompt ?? ''));
    assert.ok(prompts.some((p) => p.includes('你是这支写作团队的撰稿人')));
    assert.ok(prompts.some((p) => p.includes('你是这支写作团队的编辑')));
  });
});

// ---------------------------------------------------------------------------
// 可选成员 ui：取消注释 → 实例化 → 能接活（设计素材 §六.1 的注释行方案第一次真跑）
// ---------------------------------------------------------------------------

describe('编码模板可选成员 ui：取消注释即启用，实例化后能接活', () => {
  let env!: E2eEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('team.yaml 取消注释 → instantiate ui → 派单干活提交', async () => {
    env = await setupE2e({
      claude: { worker: { mode: 'complete', summary: '界面骨架已按设计系统实现。' } },
    });

    const teamYamlPath = path.join(env.teamsRoot, 'coding', 'team.yaml');
    const before = fs.readFileSync(teamYamlPath, 'utf8');

    // 出厂状态：ui 不在成员名单里，实例化当场拒
    await assert.rejects(env.teamService.instantiate({ team: 'coding', member: 'ui' }), /ui/);

    // 用户动作：把四行开头的 "# " 去掉（footer 注释教的就是这个动作）
    const uncommented = before
      .replace('#   - name: ui', '  - name: ui')
      .replace('#     role: worker', '    role: worker')
      .replace('#     vendor: claude-code', '    vendor: claude-code')
      .replace('#     description: 界面工程师', '    description: 界面工程师');
    assert.notEqual(uncommented, before, '取消注释应真的改了 team.yaml');
    fs.writeFileSync(teamYamlPath, uncommented, 'utf8');

    const ui = await env.teamService.instantiate({ team: 'coding', member: 'ui' });
    assert.equal(ui.agent.name, 'coding-ui');
    assert.equal(ui.agent.role, 'worker');

    const task = await env.taskService.delegate({
      title: '给设置页加一个主题切换开关',
      spec: '在设置页加主题切换开关。验收标准：复用既有设计令牌，有焦点态。',
      assignee: ui.agent.id,
      delegatedBy: 'human',
      teamId: 'coding',
    });
    await until(env, 'ui 接单干活提交', 120_000, async () =>
      (await env.taskService.get(task.id)).status === 'submitted' ? true : null,
    );
    await env.taskService.accept({ taskId: task.id, actor: 'human' });
    assert.equal((await env.taskService.get(task.id)).status, 'completed');

    const prompts = invocations(env.claudeRecordFile).map((c) => String(c.appendSystemPrompt ?? ''));
    assert.ok(
      prompts.some((p) => p.includes('你是这支编码团队的界面工程师')),
      'ui 的身份层应来自 prompts/ui.md',
    );
  });
});

// ---------------------------------------------------------------------------
// Skills 沿用各 CLI 原生目录（票面第 3 条）：平台不自建 skills 机制，
// 成员家目录就是放技能的地方——这里用断言把这句话钉住。
// ---------------------------------------------------------------------------

describe('Skills 沿用原生目录（票面第 3 条）', () => {
  let env!: E2eEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('家目录可写、平台只写三份指令文件、不干预技能目录', async () => {
    env = await setupE2e({ claude: { worker: { mode: 'ignore' } } });

    const dev = await env.teamService.instantiate({ team: 'coding', member: 'dev' });
    const home = dev.agent.cwd;
    assert.ok(home.startsWith(env.agentsRoot), '家目录在 agents 根下（07 号票路线 C）');
    assert.ok(fs.existsSync(home));

    // 平台创建时写的东西就这三份指令文件（陈述环境事实，不是技能机制）
    for (const note of ['CLAUDE.md', 'AGENTS.md', path.join('.kimi-code', 'AGENTS.md')]) {
      assert.ok(fs.existsSync(path.join(home, note)), `家目录应有 ${note}`);
    }
    const topLevel = fs.readdirSync(home).sort();
    assert.deepEqual(topLevel, ['.kimi-code', 'AGENTS.md', 'CLAUDE.md'].sort(),
      '平台在家目录里没有别的资产——没有任何 skills 注册表/目录');

    // 技能往原生位置放：家目录可写，平台不干预（Claude Code 的项目技能目录就是
    // <cwd>/.claude/skills/；放进去了就是 CLI 自己会发现的东西，平台不认识也不需要认识）
    const skillDir = path.join(home, '.claude', 'skills', 'demo-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# demo\n', 'utf8');
    assert.ok(fs.existsSync(path.join(skillDir, 'SKILL.md')));

    // 再派一单活（进程被真拉起、回合真跑完）之后，技能文件原样还在——平台不碰。
    // worker mode 'ignore'：不接单不提交，但回合本身是真的跑完的。
    await env.taskService.delegate({
      title: '随便一件事',
      spec: '触发一次进程拉起即可。',
      assignee: dev.agent.id,
      delegatedBy: 'human',
      teamId: 'coding',
    });
    await until(env, 'dev 进程拉起跑过一个回合', 60_000, async () => {
      const turns = await env.eventLog.query({
        agentId: dev.agent.id,
        types: [AGENT_EVENT_TYPES.turnEnded],
      });
      return turns.length > 0 ? true : null;
    });
    assert.ok(fs.existsSync(path.join(skillDir, 'SKILL.md')), '平台不干预技能目录');
  });
});
