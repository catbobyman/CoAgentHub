import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentSupervisor } from '../../src/kernel/agents/supervisor.js';
import type { AdapterRegistry } from '../../src/kernel/adapters/registry.js';
import type {
  AgentInboundMessage,
  AgentSession,
  CliAdapter,
  SessionExit,
} from '../../src/kernel/adapters/types.js';
import { EventLog } from '../../src/kernel/events/event-log.js';
import { AGENT_EVENT_TYPES } from '../../src/kernel/agents/events.js';
import type { AppendEventInput, KernelEvent } from '../../src/kernel/events/types.js';
import { createTestDb, type TestDb } from '../helpers/db.js';
import { removeTempDir } from '../helpers/tmpdir.js';
import { FakeVendorPoolGate } from '../helpers/quota-gate.js';

class BlockingSession implements AgentSession {
  readonly agentId: string;
  readonly vendor = 'claude-code' as const;
  readonly pid = 4242;
  readonly sessionId = 'blocking-session';
  readonly exited: Promise<SessionExit>;
  readonly sent: Promise<void>;
  readonly messages: string[] = [];
  stopOptions: Array<{ timeoutMs?: number; force?: boolean } | undefined> = [];
  private resolveExit!: (exit: SessionExit) => void;
  private markSent!: () => void;
  private stopped = false;
  private pendingRejects: Array<(error: Error) => void> = [];

  constructor(
    agentId: string,
    private readonly blockSends: boolean,
  ) {
    this.agentId = agentId;
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.sent = new Promise((resolve) => {
      this.markSent = resolve;
    });
  }

  send(message: AgentInboundMessage): Promise<void> {
    this.messages.push(message.text);
    this.markSent();
    if (this.stopped) return Promise.reject(new Error('session already stopped'));
    if (!this.blockSends) return Promise.resolve();
    return new Promise((_resolve, reject) => this.pendingRejects.push(reject));
  }

  stop(options?: { timeoutMs?: number; force?: boolean }): Promise<SessionExit> {
    this.stopOptions.push(options);
    if (!this.stopped) {
      this.stopped = true;
      for (const reject of this.pendingRejects.splice(0)) reject(new Error('force stopped'));
      this.resolveExit({
        code: null,
        signal: 'SIGKILL',
        intentional: true,
        stderrTail: '',
      });
    }
    return this.exited;
  }

  crash(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const reject of this.pendingRejects.splice(0)) reject(new Error('session crashed'));
    this.resolveExit({
      code: 1,
      signal: null,
      intentional: false,
      stderrTail: 'simulated crash',
    });
  }
}

class DelayedMessageEventLog extends EventLog {
  readonly appendEntered: Promise<void>;
  private markAppendEntered!: () => void;
  private releaseAppend!: () => void;
  private readonly appendReleased: Promise<void>;

  constructor(db: TestDb['db']) {
    super(db);
    this.appendEntered = new Promise((resolve) => {
      this.markAppendEntered = resolve;
    });
    this.appendReleased = new Promise((resolve) => {
      this.releaseAppend = resolve;
    });
  }

  release(): void {
    this.releaseAppend();
  }

  override async append(input: AppendEventInput): Promise<KernelEvent> {
    if (
      input.type === AGENT_EVENT_TYPES.messageUser &&
      input.payload?.text === 'stale after emergency cutoff'
    ) {
      this.markAppendEntered();
      await this.appendReleased;
    }
    return super.append(input);
  }
}

class DelayedMessageAndCancellationEventLog extends DelayedMessageEventLog {
  readonly cancellationEntered: Promise<void>;
  private markCancellationEntered!: () => void;
  private releaseCancellationAppend!: () => void;
  private readonly cancellationReleased: Promise<void>;

  constructor(db: TestDb['db']) {
    super(db);
    this.cancellationEntered = new Promise((resolve) => {
      this.markCancellationEntered = resolve;
    });
    this.cancellationReleased = new Promise((resolve) => {
      this.releaseCancellationAppend = resolve;
    });
  }

  releaseCancellation(): void {
    this.releaseCancellationAppend();
  }

  override async append(input: AppendEventInput): Promise<KernelEvent> {
    if (input.type === AGENT_EVENT_TYPES.messageCancelled) {
      this.markCancellationEntered();
      await this.cancellationReleased;
    }
    return super.append(input);
  }
}

class DelayedMessageBatchEventLog extends EventLog {
  readonly batchEntered: Promise<void>;
  private enteredCount = 0;
  private markBatchEntered!: () => void;
  private releaseBatch!: () => void;
  private readonly batchReleased: Promise<void>;

  constructor(
    db: TestDb['db'],
    private readonly expectedCount: number,
  ) {
    super(db);
    this.batchEntered = new Promise((resolve) => {
      this.markBatchEntered = resolve;
    });
    this.batchReleased = new Promise((resolve) => {
      this.releaseBatch = resolve;
    });
  }

  release(): void {
    this.releaseBatch();
  }

  override async append(input: AppendEventInput): Promise<KernelEvent> {
    if (
      input.type === AGENT_EVENT_TYPES.messageUser &&
      String(input.payload?.text ?? '').startsWith('cancelled batch ')
    ) {
      this.enteredCount += 1;
      if (this.enteredCount === this.expectedCount) this.markBatchEntered();
      await this.batchReleased;
    }
    return super.append(input);
  }
}

let testDb: TestDb;
let supervisor: AgentSupervisor;
let restartedSupervisor: AgentSupervisor | undefined;
let workDir: string;
let session: BlockingSession;
let starts: number;
let blockSends: boolean;
let eventLog: EventLog;
let registry: AdapterRegistry;

beforeEach(async () => {
  testDb = await createTestDb();
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-emergency-preempt-'));
  starts = 0;
  blockSends = true;
  eventLog = new EventLog(testDb.db);
  const adapter: CliAdapter = {
    vendor: 'claude-code',
    capabilities: {
      processModel: 'resident',
      resume: 'session-id',
      sessionScopedToCwd: true,
      perOperationApproval: true,
      interrupt: true,
      sandbox: 'os-level',
      rateLimitSignal: 'events',
      mcpInjection: 'config-file',
      subagentAttribution: true,
      additionalDirectories: 'flag',
    },
    probe: async () => ({ available: true, version: 'test', reason: null }),
    start: async (spec) => {
      starts += 1;
      session = new BlockingSession(spec.agentId, blockSends);
      return session;
    },
  };
  registry = {
    get: () => adapter,
    vendors: () => ['claude-code'],
  };
  supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
    db: testDb.db,
    eventLog,
    registry,
    settings: { maxResumeRetries: 1, resumeBackoffMs: 250 },
  });
});

afterEach(async () => {
  await restartedSupervisor?.stopAll().catch(() => undefined);
  await supervisor?.stopAll().catch(() => undefined);
  await session?.stop({ force: true }).catch(() => undefined);
  await testDb?.close();
  removeTempDir(workDir);
});

describe('AgentSupervisor emergency preemption fence', () => {
  it('preempts a blocked send and prevents already queued sends from waking the agent again', async () => {
    const agent = await supervisor.create({
      name: 'blocked-worker',
      vendor: 'claude-code',
      cwd: workDir,
    });
    const firstSend = supervisor.send(agent.id, { text: 'first' });
    await session.sent;
    const secondSend = supervisor.send(agent.id, { text: 'queued before emergency' });

    const stop = supervisor.emergencyStopMany([agent.id], {
      actor: 'human:test',
      reason: 'preempt blocked delivery',
    });
    const outcome = await Promise.race([
      stop.then((value) => ({ kind: 'stopped' as const, value })),
      new Promise<{ kind: 'timeout' }>((resolve) =>
        setTimeout(() => resolve({ kind: 'timeout' }), 750),
      ),
    ]);
    if (outcome.kind === 'timeout') {
      await session.stop({ force: true });
      await Promise.allSettled([firstSend, secondSend, stop]);
      assert.fail('emergency stop waited behind the blocked per-agent FIFO lock');
    }

    await assert.rejects(firstSend);
    await assert.rejects(secondSend, (error: any) => error?.code === 'conflict');
    assert.equal(outcome.value[0]?.state, 'sleeping');
    assert.equal(supervisor.processIdOf(agent.id), null);
    assert.equal(starts, 1, 'a send queued before emergency must not restart the session');
    assert.equal(session.stopOptions.some((options) => options?.force === true), true);
  });

  it('invalidates an already scheduled crash retry before emergency stop returns', async () => {
    const agent = await supervisor.create({
      name: 'retrying-worker',
      vendor: 'claude-code',
      cwd: workDir,
    });
    session.crash();

    const deadline = Date.now() + 1_000;
    while ((await supervisor.get(agent.id)).resumeAttempts !== 1) {
      assert.ok(Date.now() < deadline, 'crash retry did not enter its backoff window');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const [stopped] = await supervisor.emergencyStopMany([agent.id], {
      actor: 'human:test',
      reason: 'cancel pending retry',
    });
    assert.equal(stopped?.state, 'sleeping');

    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(starts, 1, 'the retry scheduled before emergency stop must stay cancelled');
    assert.equal((await supervisor.get(agent.id)).state, 'sleeping');
    assert.equal(supervisor.processIdOf(agent.id), null);
  });

  it('stops a crash retry that was already starting when emergency arrived', async () => {
    let retrySession!: BlockingSession;
    let firstSession!: BlockingSession;
    let localStarts = 0;
    let markRetryStart!: () => void;
    let releaseRetryStart!: () => void;
    const retryStartEntered = new Promise<void>((resolve) => {
      markRetryStart = resolve;
    });
    const retryStartReleased = new Promise<void>((resolve) => {
      releaseRetryStart = resolve;
    });
    const adapter: CliAdapter = {
      vendor: 'claude-code',
      capabilities: registry.get('claude-code').capabilities,
      probe: async () => ({ available: true, version: 'test', reason: null }),
      start: async (spec) => {
        localStarts += 1;
        const next = new BlockingSession(spec.agentId, false);
        if (localStarts === 1) {
          firstSession = next;
          return next;
        }
        retrySession = next;
        markRetryStart();
        await retryStartReleased;
        return next;
      },
    };
    const localSupervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog: new EventLog(testDb.db),
      registry: { get: () => adapter, vendors: () => ['claude-code'] },
      settings: { maxResumeRetries: 1, resumeBackoffMs: 1 },
    });

    try {
      const agent = await localSupervisor.create({
        name: 'starting-retry-worker',
        vendor: 'claude-code',
        cwd: workDir,
      });
      firstSession.crash();
      await retryStartEntered;

      await localSupervisor.emergencyStopMany([agent.id], {
        actor: 'human:test',
        reason: 'retry start raced with emergency',
      });
      releaseRetryStart();

      const deadline = Date.now() + 1_000;
      while (
        retrySession.stopOptions.length === 0 &&
        (await localSupervisor.get(agent.id)).state !== 'active'
      ) {
        assert.ok(Date.now() < deadline, 'retry start did not finish after release');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      assert.equal((await localSupervisor.get(agent.id)).state, 'sleeping');
      assert.equal(localSupervisor.processIdOf(agent.id), null);
      assert.equal(
        retrySession.stopOptions.some((options) => options?.force === true),
        true,
      );
    } finally {
      releaseRetryStart();
      await localSupervisor.stopAll().catch(() => undefined);
    }
  });

  it('does not redeliver messages cancelled by emergency stop after daemon restart', async () => {
    const agent = await supervisor.create({
      name: 'persistent-cancel-worker',
      vendor: 'claude-code',
      cwd: workDir,
    });
    const firstSend = supervisor.send(agent.id, { text: 'in flight before emergency' });
    await session.sent;
    const queuedSend = supervisor.send(agent.id, { text: 'queued before emergency' });

    const deadline = Date.now() + 1_000;
    while (
      (
        await eventLog.query({
          agentId: agent.id,
          types: [AGENT_EVENT_TYPES.messageUser],
          limit: 10,
        })
      ).length < 2
    ) {
      assert.ok(Date.now() < deadline, 'queued message was not persisted before emergency');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await supervisor.emergencyStopMany([agent.id], {
      actor: 'human:test',
      reason: 'cancel queued work',
    });
    await Promise.allSettled([firstSend, queuedSend]);

    blockSends = false;
    restartedSupervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog: new EventLog(testDb.db),
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 250 },
    });
    await restartedSupervisor.wake(agent.id);

    assert.deepEqual(
      session.messages,
      [],
      'messages rejected because of emergency stop must remain cancelled after restart',
    );
  });

  it('persists cancellation for a stale send that appends after the emergency cutoff', async () => {
    const delayedLog = new DelayedMessageEventLog(testDb.db);
    eventLog = delayedLog;
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 250 },
    });
    const agent = await supervisor.create({
      name: 'late-append-worker',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });

    const staleSend = supervisor.send(agent.id, { text: 'stale after emergency cutoff' });
    await delayedLog.appendEntered;
    await supervisor.emergencyStopMany([agent.id], {
      actor: 'human:test',
      reason: 'establish cutoff before stale append',
    });
    delayedLog.release();
    await assert.rejects(staleSend, (error: any) => error?.details?.emergency === true);

    blockSends = false;
    restartedSupervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog: new EventLog(testDb.db),
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 250 },
    });
    await restartedSupervisor.send(agent.id, { text: 'valid after emergency' });

    assert.deepEqual(
      session.messages,
      ['valid after emergency'],
      'the cancellation marker must skip only the stale message, not a later valid send',
    );
  });

  it('holds the agent lock until a stale message cancellation is durable', async () => {
    const delayedLog = new DelayedMessageAndCancellationEventLog(testDb.db);
    eventLog = delayedLog;
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 250 },
    });
    const agent = await supervisor.create({
      name: 'atomic-cancel-worker',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });

    const staleSend = supervisor.send(agent.id, { text: 'stale after emergency cutoff' });
    await delayedLog.appendEntered;
    await supervisor.emergencyStopMany([agent.id], {
      actor: 'human:test',
      reason: 'cancel before a concurrent wake',
    });
    delayedLog.release();
    await delayedLog.cancellationEntered;

    blockSends = false;
    const wake = supervisor.wake(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(starts, 0, 'wake must wait behind the durable cancellation write');

    delayedLog.releaseCancellation();
    await assert.rejects(staleSend, (error: any) => error?.details?.emergency === true);
    await wake;
    assert.deepEqual(session.messages, []);
  });

  it('paginates past more than one packet of cancelled messages', async () => {
    const cancelledCount = 51;
    const delayedLog = new DelayedMessageBatchEventLog(testDb.db, cancelledCount);
    eventLog = delayedLog;
    supervisor = new AgentSupervisor({
    pools: new FakeVendorPoolGate(),
      db: testDb.db,
      eventLog,
      registry,
      settings: { maxResumeRetries: 1, resumeBackoffMs: 250 },
    });
    const agent = await supervisor.create({
      name: 'cancelled-page-worker',
      vendor: 'claude-code',
      cwd: workDir,
      autoStart: false,
    });

    const cancelledSends = Array.from({ length: cancelledCount }, (_, index) =>
      supervisor.send(agent.id, { text: `cancelled batch ${index + 1}` }),
    );
    await delayedLog.batchEntered;
    await supervisor.emergencyStopMany([agent.id], {
      actor: 'human:test',
      reason: 'cancel more than one injection packet',
    });
    delayedLog.release();
    const cancelledResults = await Promise.allSettled(cancelledSends);
    assert.equal(
      cancelledResults.every((result) => result.status === 'rejected'),
      true,
    );

    blockSends = false;
    await supervisor.send(agent.id, { text: 'valid after cancelled page' });
    assert.deepEqual(session.messages, ['valid after cancelled page']);
  });
});
