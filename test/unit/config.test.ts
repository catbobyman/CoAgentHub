import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  loadConfig,
  resolvePgStorage,
  pgStorageFallbackNotice,
  ensureConfigFile,
  persistPgHostPort,
  withPgHostPort,
  DEFAULT_PORT,
  DEFAULT_PG_HOST_PORT,
  FALLBACK_PG_PASSWORD,
} from '../../src/shared/config.js';
import { DEFAULT_DYNAMIC_PORT_START } from '../../src/kernel/docker/host-port.js';
import { resolveDataPaths } from '../../src/shared/paths.js';

const HOME = path.resolve('/tmp/fakehome');
const base = { home: HOME, env: {} as Record<string, string | undefined>, readFile: () => null };

describe('内核配置', () => {
  it('无配置文件时给出可用默认值，只监听回环地址', () => {
    const cfg = loadConfig(base);
    assert.equal(cfg.host, '127.0.0.1', '单机单用户平台不应默认对外监听');
    assert.equal(cfg.port, DEFAULT_PORT);
    assert.equal(cfg.postgres.database, 'coagenthub');
    assert.equal(cfg.postgres.containerName, 'coagenthub-postgres');
    assert.match(cfg.postgres.image, /^postgres:/);
    assert.equal(cfg.paths.root, path.join(HOME, '.coagenthub'));
  });

  /**
   * 21 号票顺带修·乙：默认 PG 宿主端口必须落在 Windows 动态端口区**之外**。
   *
   * 这条不是在锁一个具体数字，锁的是**选值理由**。旧默认 55432 落在动态端口区
   * （本机实测 49152-65535）里，而那个区间由 Hyper-V / WSL2 动态保留、每次重启都变，
   * Docker Desktop 本身又跑在 WSL2 上——于是真冷启动的第一条命令每次都要靠 22 号票的
   * 避让逻辑救场。这是**结构性**选错了区间，不是运气不好。
   *
   * 有了这条断言，下一个人想把默认端口换成一个"好看的高位数字"时会当场失败。
   */
  it('默认 PG 宿主端口在 Windows 动态端口区之外，且不是 5432（21 号票顺带修·乙）', () => {
    assert.ok(
      DEFAULT_PG_HOST_PORT < DEFAULT_DYNAMIC_PORT_START,
      `默认端口 ${DEFAULT_PG_HOST_PORT} 落在动态端口区（${DEFAULT_DYNAMIC_PORT_START} 起）内，` +
        '系统会在这个区间里随机保留端口且每次重启都变，等于把首次启动的成败交给运气',
    );
    assert.ok(DEFAULT_PG_HOST_PORT >= 1024, '低于 1024 是特权端口，非 root 绑不上');
    assert.notEqual(DEFAULT_PG_HOST_PORT, 5432, '要避开本机可能已有的 PostgreSQL');
    assert.equal(loadConfig(base).postgres.hostPort, DEFAULT_PG_HOST_PORT, '零配置就该拿到这个默认值');
  });

  it('config.json 覆写默认值，未提供的字段回落默认', () => {
    const cfg = loadConfig({
      ...base,
      readFile: () => JSON.stringify({ port: 9000, postgres: { hostPort: 6000 } }),
    });
    assert.equal(cfg.port, 9000);
    assert.equal(cfg.postgres.hostPort, 6000);
    assert.equal(cfg.postgres.user, 'coagent', '未覆写字段应保留默认');
  });

  it('环境变量优先级高于 config.json', () => {
    const cfg = loadConfig({
      ...base,
      env: { COAGENTHUB_PORT: '9999', COAGENTHUB_PG_PORT: '6543' },
      readFile: () => JSON.stringify({ port: 9000, postgres: { hostPort: 6000 } }),
    });
    assert.equal(cfg.port, 9999);
    assert.equal(cfg.postgres.hostPort, 6543);
  });

  it('配置文件是坏 JSON 时报结构化错误，指明文件路径', () => {
    assert.throws(
      () => loadConfig({ ...base, readFile: () => '{ 这不是 json' }),
      (err: any) =>
        err.code === 'invalid_request' && String(err.message).includes('config.json'),
    );
  });

  it('端口非法时报错而非静默取 NaN', () => {
    assert.throws(
      () => loadConfig({ ...base, env: { COAGENTHUB_PORT: 'abc' } }),
      (err: any) => err.code === 'invalid_request',
    );
  });

  it('暴露拼装好的 PG 连接串，密码不出现在日志友好的展示串里', () => {
    const cfg = loadConfig(base);
    assert.match(cfg.postgres.connectionString, /^postgres:\/\/coagent:.*@127\.0\.0\.1:\d+\/coagenthub$/);
    assert.ok(!cfg.postgres.displayUrl.includes(cfg.postgres.password));
  });
});

describe('Codex 厂商配置（票 012）', () => {
  it('生命周期与监控的五个阈值都有默认值，且环境变量能覆写（票 010）', () => {
    // 五个 knob 都是"设了必须生效"的：idleTimeoutMs 设了不生效 = Agent 永不休眠，
    // taskAckTimeoutMs 设了不生效 = 人以为五分钟内不会被打扰，实际会。
    const defaults = loadConfig(base).agents;
    assert.equal(defaults.idleTimeoutMs, 30 * 60_000);
    assert.equal(defaults.monitorIntervalMs, 30_000);
    assert.equal(defaults.taskAckTimeoutMs, 5 * 60_000);
    assert.equal(defaults.taskStallTimeoutMs, 15 * 60_000);
    assert.equal(defaults.maxNudges, 2);

    const overridden = loadConfig({
      ...base,
      env: {
        COAGENTHUB_AGENT_IDLE_TIMEOUT_MS: '60000',
        COAGENTHUB_TASK_MAX_NUDGES: '0',
      },
      readFile: () =>
        JSON.stringify({
          agents: { monitorIntervalMs: 5000, taskAckTimeoutMs: 1000, taskStallTimeoutMs: 2000 },
        }),
    }).agents;
    assert.equal(overridden.idleTimeoutMs, 60_000);
    assert.equal(overridden.monitorIntervalMs, 5000);
    assert.equal(overridden.taskAckTimeoutMs, 1000);
    assert.equal(overridden.taskStallTimeoutMs, 2000);
    assert.equal(overridden.maxNudges, 0, '0 是合法值：一次都不催，直接转人');
  });

  it('阈值写成负数或非整数时当场报错，不静默取默认值', () => {
    assert.throws(
      () => loadConfig({ ...base, env: { COAGENTHUB_AGENT_IDLE_TIMEOUT_MS: '-1' } }),
      /idleTimeoutMs/,
    );
  });

  it('防循环三段式的两个上限有默认值，且明显满足 无进展 > 因果链 TTL（21 号票）', () => {
    const defaults = loadConfig(base).agents;
    assert.equal(defaults.maxChainDepth, 6);
    assert.equal(defaults.maxNoProgressMessages, 20);
    assert.ok(defaults.maxNoProgressMessages > defaults.maxChainDepth);
  });

  it('两个上限能被环境变量与配置文件覆写', () => {
    const overridden = loadConfig({
      ...base,
      env: { COAGENTHUB_MESSAGE_MAX_CHAIN_DEPTH: '4' },
      readFile: () => JSON.stringify({ agents: { maxNoProgressMessages: 10 } }),
    }).agents;
    assert.equal(overridden.maxChainDepth, 4);
    assert.equal(overridden.maxNoProgressMessages, 10);
  });

  it('maxNoProgressMessages 不大于 maxChainDepth 时启动即报错——否则 TTL 永远走不到', () => {
    assert.throws(
      () =>
        loadConfig({
          ...base,
          env: {
            COAGENTHUB_MESSAGE_MAX_CHAIN_DEPTH: '10',
            COAGENTHUB_MESSAGE_MAX_NO_PROGRESS: '10',
          },
        }),
      /maxNoProgressMessages.*必须大于.*maxChainDepth/,
    );
  });

  it('零配置也能用：命令名与两个取舍项都有默认值', () => {
    const codex = loadConfig(base).agents.vendors.codex;
    assert.equal(codex.command, 'codex');
    assert.deepEqual(codex.commandArgs, []);
    assert.equal(codex.model, null);
    assert.equal(
      codex.windowsSandbox,
      'refuse-create',
      '21 号票顺带修·甲：默认拒绝创建，而不是默认悄悄降级成无沙箱',
    );
    assert.equal(codex.ignoreUserConfig, false);
  });

  it('windowsSandbox 三档都收，报错文案要把三档都列出来', () => {
    for (const value of ['refuse-create', 'bypass', 'as-requested'] as const) {
      const cfg = loadConfig({ ...base, env: { COAGENTHUB_CODEX_WINDOWS_SANDBOX: value } });
      assert.equal(cfg.agents.vendors.codex.windowsSandbox, value);
    }
    assert.throws(
      () => loadConfig({ ...base, env: { COAGENTHUB_CODEX_WINDOWS_SANDBOX: 'refuse' } }),
      (err: any) => {
        // 只列一两档的报错会把人推向另一档而不是他真正想要的那一档
        for (const value of ['refuse-create', 'bypass', 'as-requested']) {
          assert.match(String(err.message), new RegExp(value));
        }
        return err.code === 'invalid_request';
      },
    );
  });

  it('config.json 与环境变量都能覆写，环境变量优先', () => {
    const cfg = loadConfig({
      ...base,
      env: { COAGENTHUB_CODEX_COMMAND: 'D:/bin/codex.cmd' },
      readFile: () =>
        JSON.stringify({
          agents: {
            vendors: {
              codex: { command: 'codex', model: 'gpt-5.6-sol', windowsSandbox: 'as-requested', ignoreUserConfig: true },
            },
          },
        }),
    });
    assert.equal(cfg.agents.vendors.codex.command, 'D:/bin/codex.cmd');
    assert.equal(cfg.agents.vendors.codex.model, 'gpt-5.6-sol');
    assert.equal(cfg.agents.vendors.codex.windowsSandbox, 'as-requested');
    assert.equal(cfg.agents.vendors.codex.ignoreUserConfig, true);
  });

  it('windowsSandbox 取值非法时报错，不静默取默认', () => {
    assert.throws(
      () => loadConfig({ ...base, env: { COAGENTHUB_CODEX_WINDOWS_SANDBOX: 'yolo' } }),
      (err: any) => err.code === 'invalid_request' && /windowsSandbox/.test(String(err.message)),
    );
  });

  /**
   * 这一项管着"用户自己的全部 MCP server 要不要进 Worker 的工具面"。
   * 写了 `=1` 却静默变成 false 的话，想收紧工具面的人会以为自己收紧了，
   * 而实际上 Worker 还拿着浏览器自动化那一套在跑。
   */
  it('ignoreUserConfig 接受常见布尔写法，看不懂的一律报错而不是当成 false', () => {
    for (const [raw, expected] of [
      ['1', true],
      ['true', true],
      ['yes', true],
      ['0', false],
      ['false', false],
    ] as const) {
      const cfg = loadConfig({ ...base, env: { COAGENTHUB_CODEX_IGNORE_USER_CONFIG: raw } });
      assert.equal(cfg.agents.vendors.codex.ignoreUserConfig, expected, `"${raw}" 解析错了`);
    }
    assert.throws(
      () => loadConfig({ ...base, env: { COAGENTHUB_CODEX_IGNORE_USER_CONFIG: '开' } }),
      (err: any) => err.code === 'invalid_request' && /ignoreUserConfig/.test(String(err.message)),
    );
  });

  it('commandArgs 必须是 JSON 数组，写错了当场报错并给出正确写法', () => {
    const cfg = loadConfig({
      ...base,
      env: { COAGENTHUB_CODEX_COMMAND_ARGS: '["--foo","--bar"]' },
    });
    assert.deepEqual(cfg.agents.vendors.codex.commandArgs, ['--foo', '--bar']);
    assert.throws(
      () => loadConfig({ ...base, env: { COAGENTHUB_CODEX_COMMAND_ARGS: '--foo --bar' } }),
      (err: any) => err.code === 'invalid_request' && /JSON 字符串数组/.test(String(err.message)),
    );
  });
});

describe('首次启动生成配置文件', () => {
  const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-cfg-'));

  it('config.json 不存在时生成之，PG 口令是随机的而非固定兜底值', () => {
    const root = mkTmp();
    const paths = resolveDataPaths({ home: root, env: { COAGENTHUB_HOME: root } });
    fs.mkdirSync(paths.root, { recursive: true });

    ensureConfigFile(paths);

    const written = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
    assert.equal(typeof written.postgres.password, 'string');
    assert.ok(written.postgres.password.length >= 24, '口令长度应足够');
    assert.notEqual(written.postgres.password, FALLBACK_PG_PASSWORD);

    const cfg = loadConfig({ home: root, env: { COAGENTHUB_HOME: root } });
    assert.equal(cfg.postgres.password, written.postgres.password);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('幂等：已存在的配置文件不被覆盖（口令一旦生成就必须稳定，否则连不上已有容器）', () => {
    const root = mkTmp();
    const paths = resolveDataPaths({ home: root, env: { COAGENTHUB_HOME: root } });
    fs.mkdirSync(paths.root, { recursive: true });

    ensureConfigFile(paths);
    const first = fs.readFileSync(paths.configFile, 'utf8');
    ensureConfigFile(paths);
    assert.equal(fs.readFileSync(paths.configFile, 'utf8'), first);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('端口避让后的配置写回（22 号票缺陷 1）', () => {
  const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-port-'));

  it('换端口时连接串与展示串一起改，不会留下指向旧端口的半旧配置', () => {
    const pg = loadConfig(base).postgres;
    const moved = withPgHostPort(pg, 45432);

    assert.equal(moved.hostPort, 45432);
    assert.match(moved.connectionString, /:45432\//);
    assert.match(moved.displayUrl, /:45432\//);
    assert.equal(moved.password, pg.password, '只动端口，别的一个字段都不许变');
    assert.ok(!moved.displayUrl.includes(moved.password), '展示串仍不得含口令');
    assert.equal(pg.hostPort, loadConfig(base).postgres.hostPort, '原对象不被就地改写');
  });

  it('写回 config.json 只改 postgres.hostPort，其余字段（尤其口令）原样保留', () => {
    const root = mkTmp();
    const paths = resolveDataPaths({ home: root, env: { COAGENTHUB_HOME: root } });
    fs.mkdirSync(paths.root, { recursive: true });
    ensureConfigFile(paths);
    const before = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));

    persistPgHostPort(paths, 45432);

    const after = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
    assert.equal(after.postgres.hostPort, 45432);
    assert.equal(after.postgres.password, before.postgres.password, '口令被改掉 = 连不上已有容器');
    assert.deepEqual({ ...after, postgres: null }, { ...before, postgres: null });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('写回之后再 loadConfig 拿到的就是新端口——"下次启动稳定复现同一端口"的凭据', () => {
    const root = mkTmp();
    const paths = resolveDataPaths({ home: root, env: { COAGENTHUB_HOME: root } });
    fs.mkdirSync(paths.root, { recursive: true });
    ensureConfigFile(paths);

    persistPgHostPort(paths, 45432);

    const cfg = loadConfig({ home: root, env: { COAGENTHUB_HOME: root } });
    assert.equal(cfg.postgres.hostPort, 45432);
    assert.match(cfg.postgres.connectionString, /:45432\//);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('配置文件不存在时写回也能成立（先建后写，不静默丢掉这次避让结果）', () => {
    const root = mkTmp();
    const paths = resolveDataPaths({ home: root, env: { COAGENTHUB_HOME: root } });
    fs.mkdirSync(paths.root, { recursive: true });

    persistPgHostPort(paths, 45432);

    assert.equal(JSON.parse(fs.readFileSync(paths.configFile, 'utf8')).postgres.hostPort, 45432);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('PG 数据卷策略 (SPEC §11: 数据卷 ~/.coagenthub/pgdata)', () => {
  it('非 Windows 平台 auto → bind，落在 ~/.coagenthub/pgdata', () => {
    const s = resolvePgStorage('auto', { pgdata: '/home/u/.coagenthub/pgdata', volumeName: 'v' });
    assert.equal(s.mode, 'bind');
    assert.equal(s.source, '/home/u/.coagenthub/pgdata');
  });

  it('Windows 平台 auto 同样落 ~/.coagenthub/pgdata（首要平台不该偏离 SPEC）', () => {
    const s = resolvePgStorage('auto', {
      pgdata: 'C:\\Users\\u\\.coagenthub\\pgdata',
      volumeName: 'v',
    });
    assert.equal(s.mode, 'bind', 'SPEC §11 与 01 票都要求数据卷落在 ~/.coagenthub/pgdata');
    assert.equal(s.source, 'C:\\Users\\u\\.coagenthub\\pgdata');
  });

  it('可显式强制 bind 或 volume，覆盖平台自动判断', () => {
    assert.equal(resolvePgStorage('bind', { pgdata: 'C:\\x', volumeName: 'v' }).mode, 'bind');
    assert.equal(resolvePgStorage('volume', { pgdata: '/x', volumeName: 'v' }).mode, 'volume');
  });

  it('回退到具名卷时的说明要讲清数据去了哪、怎么找回来', () => {
    const notice = pgStorageFallbackNotice('C:\\Users\\u\\.coagenthub\\pgdata', 'coagenthub-pgdata');
    assert.match(notice, /coagenthub-pgdata/);
    assert.match(notice, /docker volume inspect/, '要给用户一条能定位数据的命令');
    assert.match(notice, /权限/);
  });
});
