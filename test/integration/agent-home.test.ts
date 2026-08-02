import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { AGENT_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { resolveDataPaths, type DataPaths } from '../../src/shared/paths.js';
import { AGENT_HOME_NOTE_FILES } from '../../src/kernel/prompts/agent-home.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

/**
 * per-Agent 平台家目录（07 号票路线 C，设计 §三 / §十五 C1 平台层）。
 *
 * 钉的是监督者这一侧的真行为：省略 cwd → 家目录建在 paths.agents 下、三件套落盘、
 * 内容陈述性、多 Agent 互不相同；显式 cwd 的老行为（硬检查、不写文件）不变。
 * 全部用 autoStart: false——要验的是"建记录时落什么盘"，不是拉进程，
 * 假 CLI 只用来满足适配器注册表的存在性。
 */

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let testDb: TestDb;
let eventLog: EventLog;
let home: string;
let scratchDir: string;
let explicitCwd: string;
let paths: DataPaths;

function makeSupervisor(options: { withPaths?: boolean } = {}): AgentSupervisor {
  const registry = createAdapterRegistry({
    scratchDir,
    claudeCode: {
      command: process.execPath,
      commandArgs: [FAKE_CLI],
      env: { ...process.env },
    },
  });
  return new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry,
    settings: { maxResumeRetries: 0, resumeBackoffMs: 20 },
    ...(options.withPaths === false ? {} : { paths }),
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  eventLog = new EventLog(testDb.db);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-agenthome-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-agenthome-scratch-'));
  explicitCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-agenthome-explicit-'));
  paths = resolveDataPaths({ home });
});

afterEach(async () => {
  await testDb?.close();
  removeTempDir(home);
  removeTempDir(scratchDir);
  removeTempDir(explicitCwd);
});

describe('per-Agent 平台家目录（07 号票路线 C）', () => {
  it('省略 cwd：家目录建在 <agents>/<agentId>/ 下，三件套落盘且内容陈述性', async () => {
    const supervisor = makeSupervisor();
    const agent = await supervisor.create({
      name: 'w1',
      vendor: 'claude-code',
      autoStart: false,
    });

    assert.equal(agent.cwd, path.join(paths.agents, agent.id), 'cwd 必须是 per-Agent 家目录');
    assert.ok(fs.existsSync(agent.cwd), '家目录要在创建时建好');

    const files = AGENT_HOME_NOTE_FILES.map((relative) => path.join(agent.cwd, relative));
    for (const file of files) {
      assert.ok(fs.existsSync(file), `缺指令文件 ${file}`);
    }
    const contents = files.map((file) => fs.readFileSync(file, 'utf8'));
    // 三家同源：内容逐字相同，只是落盘位置不同
    assert.ok(contents.every((text) => text === contents[0]), '三家指令文件内容必须同源');
    // 陈述性：是事实（身份、路径），不是执法句式
    assert.match(contents[0]!, /w1/);
    assert.ok(contents[0]!.includes(paths.tasks), '要陈述任务目录根');
    assert.ok(contents[0]!.includes(paths.worktrees), '要陈述 worktree 根');
    for (const forbidden of ['必须', '禁止', '务必', '不得']) {
      assert.ok(!contents[0]!.includes(forbidden), `不该出现越权句式「${forbidden}」`);
    }
  });

  it('多 Worker：家目录互不相同（设计 §三红利 1：修掉多 Worker 共用 cwd 的隐患）', async () => {
    const supervisor = makeSupervisor();
    const a = await supervisor.create({ name: 'wa', vendor: 'claude-code', autoStart: false });
    const b = await supervisor.create({ name: 'wb', vendor: 'claude-code', autoStart: false });

    assert.notEqual(a.cwd, b.cwd);
    assert.ok(a.cwd.startsWith(paths.agents + path.sep));
    assert.ok(b.cwd.startsWith(paths.agents + path.sep));
  });

  it('显式 cwd 的老行为不变：不建家目录、不写指令文件、不存在的目录照样报错', async () => {
    const supervisor = makeSupervisor();
    const agent = await supervisor.create({
      name: 'explicit',
      vendor: 'claude-code',
      cwd: explicitCwd,
      autoStart: false,
    });
    assert.equal(agent.cwd, explicitCwd);
    for (const relative of AGENT_HOME_NOTE_FILES) {
      assert.ok(
        !fs.existsSync(path.join(explicitCwd, relative)),
        '显式 cwd 不是平台自管家目录，往里写文件是越界',
      );
    }

    await assert.rejects(
      () =>
        supervisor.create({
          name: 'ghost',
          vendor: 'claude-code',
          cwd: path.join(explicitCwd, '并不存在'),
          autoStart: false,
        }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'precondition_failed');
        assert.match((error as Error).message, /工作目录不存在/);
        return true;
      },
    );
  });

  it('未装配 paths 时省略 cwd：抛 internal，而不是静默落到某个默认目录', async () => {
    const supervisor = makeSupervisor({ withPaths: false });
    await assert.rejects(
      () => supervisor.create({ name: 'w1', vendor: 'claude-code', autoStart: false }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'internal');
        assert.match((error as Error).message, /paths/);
        return true;
      },
    );
    // 显式 cwd 不受这个缺失影响（Manager、既有测试的装配形态）
    const agent = await supervisor.create({
      name: 'w2',
      vendor: 'claude-code',
      cwd: explicitCwd,
      autoStart: false,
    });
    assert.equal(agent.cwd, explicitCwd);
  });

  it('probe 失败（CLI 不可用）时拒绝创建，且不留下孤儿家目录', async () => {
    // 指向一个不存在的可执行文件：probe 必败；默认 autoStart，probe 会真跑
    const registry = createAdapterRegistry({
      scratchDir,
      claudeCode: { command: path.join(scratchDir, 'no-such-dir', 'no-such-cli') },
    });
    const supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 0, resumeBackoffMs: 20 },
      paths,
    });

    await assert.rejects(
      () => supervisor.create({ name: 'w1', vendor: 'claude-code' }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'precondition_failed');
        return true;
      },
    );
    // 建家目录挪在 probe 之后：这条拒绝路径不该在 agents 根下留下任何家目录
    assert.ok(
      !fs.existsSync(paths.agents) || fs.readdirSync(paths.agents).length === 0,
      'probe 失败不得留下孤儿家目录',
    );
    assert.deepEqual(
      await eventLog.query({ types: [AGENT_EVENT_TYPES.created] }),
      [],
      'probe 失败不得落 created 事件',
    );
  });

  it('家目录路径进 created 事件（cwd 是审计字段，两处必须同源）', async () => {
    const supervisor = makeSupervisor();
    const agent = await supervisor.create({ name: 'w1', vendor: 'claude-code', autoStart: false });
    const events = await eventLog.query({ types: [AGENT_EVENT_TYPES.created] });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.payload.cwd, agent.cwd);
  });
});
