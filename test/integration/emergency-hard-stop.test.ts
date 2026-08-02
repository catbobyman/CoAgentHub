import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import { createAdapterRegistry } from '../../src/kernel/adapters/registry.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const FAKE_CLI = path.join(ROOT, 'test', 'helpers', 'fake-claude-cli.mjs');

let testDb: TestDb;
let supervisor: AgentSupervisor;
let workDir: string;
let scratchDir: string;

beforeEach(async () => {
  testDb = await createTestDb();
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-emergency-cwd-'));
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-emergency-scratch-'));
  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog: new EventLog(testDb.db),
    registry: createAdapterRegistry({
      scratchDir,
      claudeCode: {
        command: process.execPath,
        commandArgs: [FAKE_CLI],
        env: {
          ...process.env,
          COAGENT_FAKE_BEHAVIOR: JSON.stringify({
            ignoreStdinEnd: true,
            ignoreSigterm: true,
          }),
        },
      },
    }),
    settings: { maxResumeRetries: 0, resumeBackoffMs: 1 },
  });
});

afterEach(async () => {
  await supervisor?.stopAll().catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
  removeTempDir(scratchDir);
});

describe('AgentSupervisor emergency hard stop', () => {
  it('skips graceful shutdown and kills a resistant process immediately', async (context) => {
    const agent = await supervisor.create({
      name: 'resistant-worker',
      vendor: 'claude-code',
      cwd: workDir,
    });
    const pid = supervisor.processIdOf(agent.id);
    assert.ok(pid !== null);

    const startedAt = Date.now();
    let stopped;
    try {
      [stopped] = await supervisor.emergencyStopMany([agent.id], {
        actor: 'human:test',
        reason: 'unsafe command detected',
      });
    } catch (error) {
      if (
        process.platform === 'win32' &&
        /taskkill 退出码 1/.test(error instanceof Error ? error.message : String(error))
      ) {
        assert.throws(() => process.kill(pid, 0), 'direct child fallback must still stop the root');
        context.skip('the managed test sandbox denies taskkill /T; verify this case outside sandbox');
        return;
      }
      throw error;
    }

    assert.equal(stopped?.state, 'sleeping');
    assert.ok(Date.now() - startedAt < 3_000, 'must not wait for the 10s graceful timeout');
    assert.equal(supervisor.processIdOf(agent.id), null);
    assert.throws(() => process.kill(pid, 0), 'must return only after the process tree exits');
  });
});
