import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ContainerStartupError,
  decideContainerReuse,
  ensurePostgres,
  parseContainerInspection,
} from '../../src/kernel/docker/postgres.js';
import type { DockerRunner, RawDockerResult } from '../../src/kernel/docker/docker-cli.js';
import { CoagentError } from '../../src/shared/errors.js';
import { DEFAULT_PG_HOST_PORT, withPgHostPort, type PostgresConfig } from '../../src/shared/config.js';

/**
 * 22 号票缺陷 2 与缺陷 3 的可测核心，全部不碰真 Docker。
 *
 * 缺陷 2：复用既有容器时不校验端口映射——用户按报错把 hostPort 改了也没用，
 *   报错里还是旧端口。这类"我照做了但它无视我"的失败最消耗信任，
 *   且唯一出路是用户自己懂得去 `docker rm`。
 * 缺陷 3：创建失败留下孤儿容器，正是缺陷 2 的成因。
 */

const BASE: PostgresConfig = {
  containerName: 'coagenthub-test-unit-pg',
  image: 'postgres:17-alpine',
  hostPort: 55432,
  user: 'coagent',
  password: 's3cret',
  database: 'coagenthub',
  storage: 'auto',
  volumeName: 'coagenthub-test-unit-pgdata',
  connectionString: 'postgres://coagent:s3cret@127.0.0.1:55432/coagenthub',
  displayUrl: 'postgres://coagent@127.0.0.1:55432/coagenthub',
};

const CONTAINER_DATA_DIR = '/var/lib/postgresql/data';

interface FakeContainer {
  running: boolean;
  hostIp: string;
  hostPort: number;
  mounts: Array<Record<string, unknown>>;
}

function bindMount(source: string): Array<Record<string, unknown>> {
  return [{ Type: 'bind', Source: source, Destination: CONTAINER_DATA_DIR, RW: true }];
}

function volumeMount(name: string): Array<Record<string, unknown>> {
  return [
    {
      Type: 'volume',
      Name: name,
      Source: `/var/lib/docker/volumes/${name}/_data`,
      Destination: CONTAINER_DATA_DIR,
      RW: true,
    },
  ];
}

interface FakeDockerOptions {
  /** `docker run` 抛这个错（模拟端口绑不上、名字冲突等） */
  runFailure?: { stderr: string; leavesContainer: boolean };
  /** `docker rm` 以非零退出码失败，stderr 是这段（allowFailure 下不抛错，只回退出码） */
  rmFails?: string;
}

function makeDocker(initial: FakeContainer | null, options: FakeDockerOptions = {}) {
  let container = initial === null ? null : { ...initial };
  const calls: string[][] = [];
  const ok = (stdout = ''): RawDockerResult => ({ stdout, stderr: '', exitCode: 0 });

  const run: DockerRunner = async (args) => {
    calls.push(args);
    const [cmd] = args;
    const nameArg = args[args.length - 1]!;

    if (cmd === 'version') return ok('28.0.4\n');
    if (cmd === 'image') return ok('[]');
    if (cmd === 'volume') return ok(nameArg);
    if (cmd === 'logs') return ok('');

    if (cmd === 'inspect') {
      if (container === null) {
        return { stdout: '', stderr: `Error: No such object: ${nameArg}`, exitCode: 1 };
      }
      if (args.includes('{{.State.Running}}')) return ok(`${container.running}\n`);
      return ok(
        JSON.stringify({
          State: { Running: container.running, Status: container.running ? 'running' : 'exited' },
          HostConfig: {
            PortBindings: {
              '5432/tcp': [{ HostIp: container.hostIp, HostPort: String(container.hostPort) }],
            },
          },
          Mounts: container.mounts,
        }),
      );
    }

    if (cmd === 'rm') {
      if (options.rmFails !== undefined) {
        return { stdout: '', stderr: options.rmFails, exitCode: 1 };
      }
      container = null;
      return ok();
    }
    if (cmd === 'start') {
      if (container !== null) container.running = true;
      return ok();
    }
    if (cmd === 'run') {
      const failure = options.runFailure;
      if (failure !== undefined) {
        if (failure.leavesContainer) {
          container = { running: false, hostIp: '127.0.0.1', hostPort: 0, mounts: [] };
        }
        throw new CoagentError('precondition_failed', 'docker 命令执行失败（退出码 125）', {
          details: { reason: 'docker_command_failed', exitCode: 125, stderr: failure.stderr },
        });
      }
      const portArg = args[args.indexOf('-p') + 1]!;
      const [hostIp, hostPort] = portArg.split(':');
      const mountArg = args[args.indexOf('-v') + 1]!;
      const source = mountArg.slice(0, mountArg.lastIndexOf(`:${CONTAINER_DATA_DIR}`));
      container = {
        running: true,
        hostIp: hostIp!,
        hostPort: Number(hostPort),
        mounts: source.includes(path.sep) || source.startsWith('/')
          ? bindMount(source)
          : volumeMount(source),
      };
      return ok('deadbeef\n');
    }
    return ok();
  };

  return {
    run,
    calls,
    get container() {
      return container;
    },
    called: (...prefix: string[]) =>
      calls.some((c) => prefix.every((p, i) => c[i] === p)),
    runArgs: () => calls.find((c) => c[0] === 'run') ?? null,
  };
}

/** 端口探测桩：给定不可用端口集合。 */
const probeWith = (unavailable: number[]) => async (port: number) =>
  unavailable.includes(port)
    ? { available: false, reason: 'reserved' as const, errorCode: 'EACCES' }
    : { available: true, reason: null, errorCode: null };

/**
 * 忠实于"容器在跑就占着它那个端口"的探测桩。
 *
 * 真实世界就是这样，而这一点会揪出一个顺序错误：先探端口再删旧容器的话，
 * 正在跑的旧容器自己就把端口占着，探测必然失败，于是每次重建都白换一个端口。
 */
const probeAgainstDocker = (docker: { container: FakeContainer | null }) => async (port: number) =>
  docker.container !== null && docker.container.running && docker.container.hostPort === port
    ? { available: false, reason: 'in-use' as const, errorCode: 'EADDRINUSE' }
    : { available: true, reason: null, errorCode: null };

const alwaysFree = probeWith([]);
/** 就绪桩：不碰真 pg。 */
const readyOk = async () => undefined;

let pgdataDir: string;
beforeEach(() => {
  pgdataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-ensure-'));
});
afterEach(() => {
  fs.rmSync(pgdataDir, { recursive: true, force: true });
});

const baseOptions = () => ({
  postgres: BASE,
  pgdataDir,
  probePort: alwaysFree,
  awaitReady: readyOk,
  system: { excludedRanges: [], dynamicPortRange: { start: 49152, end: 65535 } },
  configFile: path.join(pgdataDir, 'config.json'),
});

describe('容器 inspect 解析', () => {
  it('读出运行状态、5432 的宿主绑定、以及数据目录挂载来源', () => {
    const found = parseContainerInspection({
      State: { Running: true },
      HostConfig: {
        PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '45432' }] },
      },
      Mounts: bindMount('C:\\Users\\u\\.coagenthub\\pgdata'),
    });
    assert.equal(found.state, 'running');
    assert.equal(found.hostPort, 45432);
    assert.equal(found.hostIp, '127.0.0.1');
    assert.deepEqual(found.storage?.mode, 'bind');
    assert.equal(found.storage?.source, 'C:\\Users\\u\\.coagenthub\\pgdata');
  });

  it('具名卷挂载取卷名而不是 Docker 内部路径（重建时要按卷名挂回去）', () => {
    const found = parseContainerInspection({
      State: { Running: false },
      HostConfig: { PortBindings: {} },
      Mounts: volumeMount('coagenthub-pgdata'),
    });
    assert.equal(found.state, 'stopped');
    assert.equal(found.hostPort, null, '没有端口映射就如实报 null，不要瞎猜一个');
    assert.equal(found.storage?.mode, 'volume');
    assert.equal(found.storage?.source, 'coagenthub-pgdata');
  });
});

describe('复用既有容器前的端口映射校验（缺陷 2）', () => {
  it('映射与配置一致 → 复用', () => {
    const decision = decideContainerReuse(BASE, {
      state: 'running',
      hostPort: 55432,
      hostIp: '127.0.0.1',
      storage: null,
    });
    assert.equal(decision.action, 'reuse');
  });

  it('映射与配置不一致 → 重建，理由里两个端口都要说出来', () => {
    const decision = decideContainerReuse(withPgHostPort(BASE, 45432), {
      state: 'running',
      hostPort: 55432,
      hostIp: '127.0.0.1',
      storage: null,
    });
    assert.equal(decision.action, 'recreate');
    const reason = decision.action === 'recreate' ? decision.reason : '';
    assert.match(reason, /55432/, '要说容器现在映射的是哪个端口');
    assert.match(reason, /45432/, '要说配置要求的是哪个端口');
  });

  it('容器把数据库端口绑到了非回环地址 → 重建（单机单用户平台不该对局域网可见）', () => {
    const decision = decideContainerReuse(BASE, {
      state: 'running',
      hostPort: 55432,
      hostIp: '0.0.0.0',
      storage: null,
    });
    assert.equal(decision.action, 'recreate');
  });

  it('读不出端口映射时保守复用，但要出声（不静默跳过校验）', () => {
    const decision = decideContainerReuse(BASE, {
      state: 'running',
      hostPort: null,
      hostIp: null,
      storage: null,
    });
    assert.equal(decision.action, 'reuse');
    assert.ok(decision.action === 'reuse' && decision.warning, '跳过校验必须留一句话');
  });
});

describe('ensurePostgres：容器复用与重建（缺陷 2）', () => {
  it('在跑且端口一致 → 原样复用，不删不建', async () => {
    const docker = makeDocker({
      running: true,
      hostIp: '127.0.0.1',
      hostPort: 55432,
      mounts: bindMount(pgdataDir),
    });
    const result = await ensurePostgres({ ...baseOptions(), run: docker.run });

    assert.equal(result.created, false);
    assert.equal(result.recreateReason, null);
    assert.ok(!docker.called('rm'), '幂等复用绝不能删容器');
    assert.ok(!docker.called('run'), '幂等复用绝不能重建容器');
  });

  it('用户改了 hostPort 而容器还绑着旧端口 → 删掉重建到新端口，并说清为什么', async () => {
    const docker = makeDocker({
      running: true,
      hostIp: '127.0.0.1',
      hostPort: 55432,
      mounts: bindMount(pgdataDir),
    });
    const logs: string[] = [];
    const pg = withPgHostPort(BASE, 45432);

    const result = await ensurePostgres({
      ...baseOptions(),
      postgres: pg,
      run: docker.run,
      log: (m) => logs.push(m),
    });

    assert.ok(docker.called('rm', '-f', pg.containerName), '不一致的容器必须先删掉');
    assert.equal(result.created, true);
    assert.notEqual(result.recreateReason, null, '重建的理由要带回给调用方');
    assert.equal(docker.container?.hostPort, 45432, '新容器要绑用户要的那个端口');
    assert.equal(result.postgres.hostPort, 45432);

    const said = logs.join('\n');
    assert.match(said, /55432/);
    assert.match(said, /45432/);
    assert.match(said, /重建|重新创建/, '删容器这么重的动作必须明说');
  });

  it('重建时沿用容器原来的存储，不把数据换个地方（回退到具名卷的容器尤其怕这个）', async () => {
    const docker = makeDocker({
      running: true,
      hostIp: '127.0.0.1',
      hostPort: 55432,
      mounts: volumeMount('coagenthub-test-unit-pgdata'),
    });

    const result = await ensurePostgres({
      ...baseOptions(),
      postgres: withPgHostPort(BASE, 45432),
      run: docker.run,
    });

    assert.equal(result.storage.mode, 'volume', '原来在具名卷里的数据不能被换到空的 bind 目录去');
    assert.equal(result.storage.source, 'coagenthub-test-unit-pgdata');
    const mountArg = docker.runArgs()?.[docker.runArgs()!.indexOf('-v') + 1];
    assert.equal(mountArg, `coagenthub-test-unit-pgdata:${CONTAINER_DATA_DIR}`);
  });

  it('重建时先删旧容器再探端口——否则跑着的旧容器自己占着端口，每次重建都白换一个', async () => {
    // 现场：容器端口对得上，但绑在 0.0.0.0 上（对局域网可见），必须重建回 127.0.0.1。
    // 端口不该因此发生任何变化。
    const docker = makeDocker({
      running: true,
      hostIp: '0.0.0.0',
      hostPort: 55432,
      mounts: bindMount(pgdataDir),
    });

    const result = await ensurePostgres({
      ...baseOptions(),
      probePort: probeAgainstDocker(docker),
      run: docker.run,
    });

    assert.equal(result.created, true);
    assert.equal(result.hostPortChange, null, '这次重建与端口可用性无关，端口不该被换掉');
    assert.equal(result.postgres.hostPort, 55432);
    assert.equal(docker.container?.hostPort, 55432);
    assert.equal(docker.container?.hostIp, '127.0.0.1', '重建的目的就是把它绑回回环地址');

    const order = docker.calls.map((c) => c[0]);
    assert.ok(order.indexOf('rm') < order.indexOf('run'), '删必须在建之前');
  });

  it('停着且端口一致 → docker start，不重建', async () => {
    const docker = makeDocker({
      running: false,
      hostIp: '127.0.0.1',
      hostPort: 55432,
      mounts: bindMount(pgdataDir),
    });
    const result = await ensurePostgres({ ...baseOptions(), run: docker.run });

    assert.ok(docker.called('start', BASE.containerName));
    assert.equal(result.created, false);
    assert.ok(!docker.called('run'));
  });

  it('停着但它的端口已被别人占走 → 换端口重建，而不是 docker start 撞一次墙', async () => {
    const docker = makeDocker({
      running: false,
      hostIp: '127.0.0.1',
      hostPort: 55432,
      mounts: bindMount(pgdataDir),
    });
    const logs: string[] = [];
    const result = await ensurePostgres({
      ...baseOptions(),
      probePort: probeWith([55432]),
      run: docker.run,
      log: (m) => logs.push(m),
    });

    assert.ok(!docker.called('start'), '端口已经没了，start 必然失败，不该白撞');
    assert.equal(result.created, true);
    assert.notEqual(result.postgres.hostPort, 55432);
    assert.match(logs.join('\n'), /55432/);
  });
});

describe('ensurePostgres：端口自动避让（缺陷 1 接线）', () => {
  it('配置端口被系统保留 → 换端口、写回配置、把原因说清楚', async () => {
    const docker = makeDocker(null);
    const logs: string[] = [];
    const persisted: number[] = [];

    const result = await ensurePostgres({
      ...baseOptions(),
      probePort: probeWith([55432]),
      system: {
        excludedRanges: [{ start: 55373, end: 55472 }],
        dynamicPortRange: { start: 49152, end: 65535 },
      },
      persistHostPort: (port) => void persisted.push(port),
      run: docker.run,
      log: (m) => logs.push(m),
    });

    assert.equal(result.postgres.hostPort, 45432);
    assert.match(result.postgres.connectionString, /:45432\//, '连接串必须跟着端口一起改');
    assert.deepEqual(persisted, [45432], '要写回配置，否则下次启动又换一个端口');
    assert.equal(result.hostPortChange?.from, 55432);
    assert.equal(result.hostPortChange?.to, 45432);
    assert.equal(result.hostPortChange?.persisted, true);
    assert.equal(docker.container?.hostPort, 45432);

    const said = logs.join('\n');
    assert.match(said, /55432/);
    assert.match(said, /45432/);
    assert.match(said, /55373-55472/, '要说清是哪一段被保留了');
  });

  it('端口没问题时一句避让的话都不说', async () => {
    const docker = makeDocker(null);
    const logs: string[] = [];
    const result = await ensurePostgres({ ...baseOptions(), run: docker.run, log: (m) => logs.push(m) });

    assert.equal(result.hostPortChange, null);
    assert.equal(result.postgres.hostPort, 55432);
    assert.ok(!/自动改用/.test(logs.join('\n')));
  });

  it('没有写回钩子时如实说明本次只是临时生效，原因用调用方给的那句（不自己猜）', async () => {
    const docker = makeDocker(null);
    const logs: string[] = [];
    const result = await ensurePostgres({
      ...baseOptions(),
      probePort: probeWith([55432]),
      persistSkipNotice: '端口由环境变量 COAGENTHUB_PG_PORT 钉死',
      run: docker.run,
      log: (m) => logs.push(m),
    });
    assert.equal(result.hostPortChange?.persisted, false);
    assert.match(logs.join('\n'), /临时生效/);
    assert.match(logs.join('\n'), /COAGENTHUB_PG_PORT/);
  });

  it('不给原因就不编一个：只说"没有写回途径"，不假称端口来自环境变量', async () => {
    const docker = makeDocker(null);
    const logs: string[] = [];
    await ensurePostgres({
      ...baseOptions(),
      probePort: probeWith([55432]),
      run: docker.run,
      log: (m) => logs.push(m),
    });
    assert.ok(
      !/COAGENTHUB_PG_PORT/.test(logs.join('\n')),
      'ensurePostgres 无从知道端口从哪来，猜一个说出来就是对用户撒谎',
    );
  });

  /**
   * 回归：端口被环境变量钉死（因而避让结果不写回配置）时，每次启动都会重建容器。
   *
   * 链条是：配置端口 P 不可用 → 避让到 X 建容器 → 不写回 → 下次启动配置仍是 P，
   * 而容器在 X 上 → 判为"端口不一致" → 删掉重建。启动一次一个样，
   * 正是这张票要根除的症状，只是换了个形态。
   */
  it('配置端口仍不可用、而容器上的端口可用时，采纳容器的端口而不是每次都重建', async () => {
    const docker = makeDocker({
      running: true,
      hostIp: '127.0.0.1',
      hostPort: 45432,
      mounts: bindMount(pgdataDir),
    });
    const logs: string[] = [];

    // 配置（来自环境变量）仍写着不可用的 55432
    const result = await ensurePostgres({
      ...baseOptions(),
      probePort: probeWith([55432]),
      run: docker.run,
      log: (m) => logs.push(m),
    });

    assert.equal(result.created, false, '不该重建：容器上的 45432 本来就是上次避让的结果');
    assert.ok(!docker.called('rm'), '不该删容器');
    assert.equal(result.postgres.hostPort, 45432);
    assert.match(result.postgres.connectionString, /:45432\//);
    assert.equal(result.hostPortChange?.to, 45432);

    const said = logs.join('\n');
    assert.match(said, /55432/, '要说配置里那个端口为什么用不了');
    assert.match(said, /45432/, '要说这次实际用的是哪个');
  });
});

/**
 * 21 号票顺带修·乙：让**真实默认端口**这条路径至少被走过一次。
 *
 * 22 号票的默认端口 bug 躲过了 562 项测试，根因不在测试少，而在测试助手的隔离契约：
 * `cli-env.ts` 强制数据根落临时目录、走 Docker 的用例又一律用 `COAGENTHUB_PG_PORT`
 * 钉一个系统分配的端口，于是**没有任何测试拿真的 `DEFAULT_PG_HOST_PORT` 走过一遍**。
 * 隔离契约本身成了盲区。
 *
 * 这一节把那条路径补上：端口用**导入的常量**而不是抄一个字面量（抄了就会和默认值
 * 各走各的，下次改默认值这里照样绿），容器名仍按测试纪律带 coagenthub-test- 前缀，
 * 且全程不碰真 Docker。
 */
describe('ensurePostgres：真实默认端口走一遍（22 号票的方法盲区）', () => {
  const withDefaultPort = () => ({
    ...baseOptions(),
    postgres: withPgHostPort(BASE, DEFAULT_PG_HOST_PORT),
  });

  it('默认端口在动态端口区之外，冷启动第一条命令不该触发任何避让', async () => {
    const docker = makeDocker(null);
    const logs: string[] = [];
    const persisted: number[] = [];

    const result = await ensurePostgres({
      ...withDefaultPort(),
      // 本机实测的两段保留区间（都在动态端口区内）。默认端口若还落在里面，
      // 这条用例就会看到一次避让 —— 那正是改端口前的症状。
      probePort: probeWith([55432, 55400]),
      system: {
        excludedRanges: [
          { start: 55273, end: 55372 },
          { start: 55373, end: 55472 },
        ],
        dynamicPortRange: { start: 49152, end: 65535 },
      },
      persistHostPort: (port) => void persisted.push(port),
      run: docker.run,
      log: (m) => logs.push(m),
    });

    assert.equal(result.hostPortChange, null, '默认端口就该一次就成，不该靠避让救场');
    assert.equal(result.postgres.hostPort, DEFAULT_PG_HOST_PORT);
    assert.equal(docker.container?.hostPort, DEFAULT_PG_HOST_PORT);
    assert.deepEqual(persisted, [], '没换端口就没有什么要写回的');
    assert.ok(!/自动改用/.test(logs.join('\n')));
  });

  it('新默认端口也被占用时，避让逻辑照旧生效并写回配置（22 号票的能力没被削弱）', async () => {
    const docker = makeDocker(null);
    const persisted: number[] = [];
    const logs: string[] = [];

    const result = await ensurePostgres({
      ...withDefaultPort(),
      probePort: probeWith([DEFAULT_PG_HOST_PORT]),
      persistHostPort: (port) => void persisted.push(port),
      run: docker.run,
      log: (m) => logs.push(m),
    });

    assert.notEqual(result.postgres.hostPort, DEFAULT_PG_HOST_PORT);
    assert.ok(
      result.postgres.hostPort < 49152,
      `避让落点 ${result.postgres.hostPort} 也得在动态端口区之外，否则只是把问题往后挪一次重启`,
    );
    assert.match(
      result.postgres.connectionString,
      new RegExp(`:${result.postgres.hostPort}/`),
      '连接串必须跟着端口一起改',
    );
    assert.deepEqual(persisted, [result.postgres.hostPort], '要写回，否则下次启动又换一个');
    assert.equal(docker.container?.hostPort, result.postgres.hostPort);
    assert.match(logs.join('\n'), new RegExp(String(DEFAULT_PG_HOST_PORT)), '要说清原端口是哪个');
  });
});

describe('ensurePostgres：创建失败即清理，不留孤儿（缺陷 3）', () => {
  it('docker run 失败并留下半截容器 → rm -f 掉，不给下次启动留一个"看着存在"的坑', async () => {
    const docker = makeDocker(null, {
      runFailure: {
        stderr:
          'docker: Error response from daemon: Ports are not available: exposing port TCP ' +
          '127.0.0.1:55432 -> 0.0.0.0:0: listen tcp 127.0.0.1:55432: bind: An attempt was made to ' +
          'access a socket in a way forbidden by its access permissions.',
        leavesContainer: true,
      },
    });

    await assert.rejects(() => ensurePostgres({ ...baseOptions(), run: docker.run }));

    assert.ok(docker.called('rm', '-f', BASE.containerName), '失败的创建必须自己收拾干净');
    assert.equal(docker.container, null, '不能留下同名孤儿容器');
  });

  it('端口绑不上的原始英文错误被翻成能照做的中文，并指明改哪个文件的哪个字段', async () => {
    const docker = makeDocker(null, {
      runFailure: {
        stderr:
          'listen tcp 127.0.0.1:55432: bind: An attempt was made to access a socket in a way ' +
          'forbidden by its access permissions.',
        leavesContainer: true,
      },
    });

    await assert.rejects(
      () => ensurePostgres({ ...baseOptions(), run: docker.run }),
      (error: CoagentError) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /端口/);
        assert.match(error.message, /config\.json/);
        assert.match(error.message, /postgres\.hostPort/);
        assert.ok(
          !error.message.includes('forbidden by its access permissions'),
          '原始英文只该进 details，不该糊到用户脸上',
        );
        return true;
      },
    );
  });

  it('容器名冲突导致的失败**不**触发清理——那个同名容器不是我们建的', async () => {
    const docker = makeDocker(null, {
      runFailure: {
        stderr:
          'docker: Error response from daemon: Conflict. The container name ' +
          '"/coagenthub-test-unit-pg" is already in use by container "abc123".',
        leavesContainer: false,
      },
    });

    await assert.rejects(() => ensurePostgres({ ...baseOptions(), run: docker.run }));
    assert.ok(!docker.called('rm'), '别人的容器绝不能被我们删掉');
  });

  /**
   * 回归：`docker rm -f` 失败时若放它过去，接下来的 `docker run` 会撞容器名冲突，
   * 而名字冲突恰好是唯一不做清理的分支——用户拿到一句原始英文，外加一个仍然挡路的
   * 旧容器。删不掉必须当场停下并说清怎么手工处理。
   */
  it('删旧容器失败时当场停下并给出手工处理办法，不带着一个删不掉的容器往下走', async () => {
    const docker = makeDocker(
      { running: true, hostIp: '127.0.0.1', hostPort: 55432, mounts: bindMount(pgdataDir) },
      { rmFails: 'Error response from daemon: cannot remove container: device or resource busy' },
    );

    await assert.rejects(
      () =>
        ensurePostgres({
          ...baseOptions(),
          postgres: withPgHostPort(BASE, 45432),
          run: docker.run,
        }),
      (error: CoagentError) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /docker rm -f coagenthub-test-unit-pg/, '要给一条能照抄的命令');
        assert.match(error.message, /数据/, '要安抚：数据不在容器里');
        return true;
      },
    );
    assert.ok(!docker.called('run'), '删不掉就绝不能往下建，那只会撞名字冲突');
  });

  /**
   * bind 挂载踩到 initdb 的 0700 权限限制时，回退到具名卷重建一次。
   *
   * 这条分支此前自己做 `rm -f`，现在清理已经收进 createContainer，它只管重建。
   * 锁死两件事：清理确实发生过（且只发生该发生的次数），以及第二次是按具名卷挂的。
   */
  it('initdb 权限失败 → 清理掉失败的容器后回退到具名卷重建，并说明数据去了哪', async () => {
    const docker = makeDocker(null);
    const logs: string[] = [];
    let attempt = 0;

    const result = await ensurePostgres({
      ...baseOptions(),
      run: docker.run,
      log: (m) => logs.push(m),
      awaitReady: async () => {
        attempt++;
        if (attempt > 1) return;
        throw new ContainerStartupError(
          BASE.containerName,
          'initdb: error: could not change permissions of directory "/var/lib/postgresql/data": ' +
            'data directory has group or world access',
          '容器启动后异常退出',
        );
      },
    });

    assert.equal(result.created, true);
    assert.equal(result.storage.mode, 'volume', '回退的落点是具名卷');
    assert.equal(result.storage.source, BASE.volumeName);
    assert.equal(
      docker.calls.filter((c) => c[0] === 'rm').length,
      1,
      '失败的那一个要被清掉，且只清一次——回退分支不该再自己补一刀',
    );
    assert.equal(docker.calls.filter((c) => c[0] === 'run').length, 2);
    assert.match(logs.join('\n'), /权限/, '换地方存数据必须说清为什么');
    assert.match(logs.join('\n'), new RegExp(BASE.volumeName), '要说清数据现在在哪');
  });

  it('容器起来了但迟迟不可用 → 同样清理干净后再抛错', async () => {
    const docker = makeDocker(null);
    await assert.rejects(() =>
      ensurePostgres({
        ...baseOptions(),
        run: docker.run,
        awaitReady: async () => {
          throw new CoagentError('precondition_failed', '容器启动后异常退出');
        },
      }),
    );
    assert.ok(docker.called('rm', '-f', BASE.containerName));
    assert.equal(docker.container, null);
  });
});
