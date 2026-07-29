import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  DEFAULT_DYNAMIC_PORT_START,
  findPortRange,
  isContainerNameConflict,
  isPortBindFailure,
  parseDynamicPortRange,
  parseExcludedPortRanges,
  probeHostPort,
  resolveHostPort,
  type PortRange,
  type SystemPortInfo,
} from '../../src/kernel/docker/host-port.js';
import { CoagentError } from '../../src/shared/errors.js';

/**
 * 22 号票缺陷 1 的可测核心。
 *
 * 真实证据（本机，2026-07-29）：`netsh interface ipv4 show excludedportrange protocol=tcp`
 * 列出 55373-55472 被保留，而 DEFAULT_PG_HOST_PORT = 55432 正在其中，`bind` 直接
 * EACCES。这类区间由 Hyper-V / WSL2 动态保留、每次重启都变，而 Docker Desktop
 * 本身依赖 WSL2——所以这是常态路径，不是罕见环境。
 */

/** 本机真实输出（中文 Windows），刻意原样保留以锁死"解析不依赖语言"。 */
const NETSH_EXCLUDED_ZH = `
协议 tcp 端口排除范围

开始端口    结束端口
----------    --------
     50000       50059     *
     55273       55372
     55373       55472

* - 管理的端口排除。
`;

const NETSH_EXCLUDED_EN = `
Protocol tcp Port Exclusion Ranges

Start Port    End Port
----------    --------
     50000       50059     *
     55373       55472

* - Administered port exclusions.
`;

describe('Windows 端口排除区间解析（缺陷 1）', () => {
  it('中文与英文 netsh 输出解析出同一组区间（解析只认数字，不认标签语言）', () => {
    const zh = parseExcludedPortRanges(NETSH_EXCLUDED_ZH);
    const en = parseExcludedPortRanges(NETSH_EXCLUDED_EN);
    assert.deepEqual(en, [
      { start: 50000, end: 50059 },
      { start: 55373, end: 55472 },
    ]);
    assert.ok(zh.some((r) => r.start === 55373 && r.end === 55472));
    assert.equal(zh.length, 3);
  });

  it('表头与分隔线不会被当成区间', () => {
    // "----------    --------" 这一行没有数字；标题行也没有。
    for (const range of parseExcludedPortRanges(NETSH_EXCLUDED_ZH)) {
      assert.ok(range.start >= 1 && range.end <= 65535 && range.start <= range.end);
    }
  });

  it('认出默认端口 55432 落在保留区间内', () => {
    const ranges = parseExcludedPortRanges(NETSH_EXCLUDED_ZH);
    assert.deepEqual(findPortRange(55432, ranges), { start: 55373, end: 55472 });
    assert.equal(findPortRange(45432, ranges), null);
  });

  it('动态端口范围解析（决定"换到哪里才稳定"）', () => {
    const parsed = parseDynamicPortRange(`
协议 tcp 动态端口范围
---------------------------------
启动端口        : 49152
端口数          : 16384
`);
    assert.deepEqual(parsed, { start: 49152, end: 65535 });
    assert.equal(parseDynamicPortRange('看不懂的输出'), null);
  });
});

describe('端口可用性探测（Node bind 作为判据）', () => {
  it('空闲端口 → 可用', async () => {
    const probe = await probeHostPort(0);
    // 0 是"由系统分配"，永远可用；用它锁住"探测本身不会误报"
    assert.equal(probe.available, true);
    assert.equal(probe.reason, null);
  });

  it('已被别的进程监听的端口 → 判为占用（in-use），而不是笼统的"不可用"', async () => {
    const server = net.createServer();
    const port: number = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
    try {
      const probe = await probeHostPort(port);
      assert.equal(probe.available, false);
      assert.equal(probe.reason, 'in-use', '占用与系统保留要分开：给用户的话与避让策略都不同');
      assert.equal(probe.errorCode, 'EADDRINUSE');
    } finally {
      await new Promise((r) => server.close(() => r(undefined)));
    }
  });
});

/** 造一个"某些端口被系统保留"的假探测器。 */
function fakeProbe(reserved: PortRange[], inUse: number[] = []) {
  return async (port: number) => {
    if (reserved.some((r) => port >= r.start && port <= r.end)) {
      return { available: false, reason: 'reserved' as const, errorCode: 'EACCES' };
    }
    if (inUse.includes(port)) {
      return { available: false, reason: 'in-use' as const, errorCode: 'EADDRINUSE' };
    }
    return { available: true, reason: null, errorCode: null };
  };
}

const system = (ranges: PortRange[]): SystemPortInfo => ({
  excludedRanges: ranges,
  dynamicPortRange: { start: DEFAULT_DYNAMIC_PORT_START, end: 65535 },
});

/**
 * 面向用户的文案必须是中文写的**说明**。
 *
 * 反引号里的东西不算——那是让人照抄的命令与字段名（`netsh …`、`postgres.hostPort`），
 * 本来就该是原文。要挡的是"把 Docker 的英文报错原样糊到用户脸上"。
 */
function assertChineseProse(text: string, what: string): void {
  const prose = text.replace(/`[^`]*`/g, '');
  assert.ok(/[一-龥]/.test(prose), `${what}应当是中文`);
  assert.ok(
    !/[A-Za-z]{4,}\s+[A-Za-z]{4,}\s+[A-Za-z]{4,}/.test(prose),
    `${what}里混进了整句英文：${prose}`,
  );
}

describe('端口自动避让（缺陷 1 的修复）', () => {
  it('端口可用时原样返回，不改动任何东西', async () => {
    const result = await resolveHostPort(55432, {
      probe: fakeProbe([]),
      system: system([]),
    });
    assert.equal(result.port, 55432);
    assert.equal(result.changed, false);
    // 判别联合：没换端口时压根没有 notice 字段可读，也就没法出现
    // `resolution.notice ?? ''` 那种"用空串顶掉一句本该有的话"的兜底
    assert.ok(!('notice' in result), '没换端口就不该有"我给你换了"的噪声');
  });

  it('落在系统保留区间时换到**动态端口区间之外**——否则下次重启又要换一次', async () => {
    const reserved = [{ start: 55373, end: 55472 }];
    const result = await resolveHostPort(55432, {
      probe: fakeProbe(reserved),
      system: system(reserved),
    });

    assert.ok(result.changed);
    assert.equal(result.reason, 'reserved');
    assert.ok(
      result.port < DEFAULT_DYNAMIC_PORT_START,
      `保留区间是系统在动态端口区间里随机圈的，换到 ${result.port} 仍在区间内的话，` +
        '下次重启大概率再被圈一次，连接串与用户的 psql 习惯每次都要重学',
    );
    assert.equal(result.port, 45432, '保留末四位便于辨认这仍是"那个 PostgreSQL 端口"');
  });

  it('避让说明要讲清：原端口、新端口、为什么（SPEC §13 不静默猜测）', async () => {
    const reserved = [{ start: 55373, end: 55472 }];
    const result = await resolveHostPort(55432, {
      probe: fakeProbe(reserved),
      system: system(reserved),
    });
    assert.ok(result.changed);
    const notice = result.notice;
    assert.match(notice, /55432/, '要说原端口');
    assert.match(notice, new RegExp(String(result.port)), '要说换到了哪个端口');
    assert.match(notice, /55373-55472/, '要说清是哪一段被系统保留了');
    assert.match(notice, /WSL2|Hyper-V/, '要说清这是谁保留的，否则用户无从判断会不会再犯');
    assertChineseProse(notice, '避让说明');
  });

  it('端口只是被别的程序占用时就近让位，不必搬出动态端口区间', async () => {
    const result = await resolveHostPort(45432, {
      probe: fakeProbe([], [45432]),
      system: system([]),
    });
    assert.ok(result.changed);
    assert.equal(result.reason, 'in-use');
    assert.equal(result.port, 45433, '占用是暂时的，隔壁端口就行');
    assert.match(result.notice, /占用/);
  });

  it('候选端口也在保留区间里时继续往下找，直到找到真正可用的', async () => {
    const reserved = [
      { start: 55373, end: 55472 },
      { start: 45400, end: 45500 },
      { start: 35400, end: 35500 },
    ];
    const result = await resolveHostPort(55432, {
      probe: fakeProbe(reserved),
      system: system(reserved),
    });
    assert.equal(result.changed, true);
    assert.equal(result.port, 25432, '45432 与 35432 都被保留，应继续退到 25432');
  });

  it('一个都找不到时报中文结构化错误，指明改哪个文件的哪个字段', async () => {
    await assert.rejects(
      () =>
        resolveHostPort(55432, {
          probe: async () => ({ available: false, reason: 'reserved' as const, errorCode: 'EACCES' }),
          system: system([]),
          configFile: 'C:\\Users\\u\\.coagenthub\\config.json',
        }),
      (error: CoagentError) => {
        assert.equal(error.code, 'precondition_failed');
        assert.match(error.message, /config\.json/);
        assert.match(error.message, /postgres\.hostPort/);
        assertChineseProse(error.message, '无法避让时的错误');
        return true;
      },
    );
  });

  it('配置端口不在动态区间内时，被保留就往上就近找（下面的候选都是特权端口）', async () => {
    const reserved = [{ start: 5432, end: 5439 }];
    const result = await resolveHostPort(5432, {
      probe: fakeProbe(reserved),
      system: system(reserved),
    });
    assert.equal(result.port, 5440);
  });
});

describe('Docker 端口绑定失败的识别（避让之后仍然可能撞上）', () => {
  it('认出 Windows 保留端口的原始英文错误', () => {
    assert.equal(
      isPortBindFailure(
        'docker: Error response from daemon: Ports are not available: exposing port TCP ' +
          '127.0.0.1:55432 -> 0.0.0.0:0: listen tcp 127.0.0.1:55432: bind: An attempt was made to ' +
          'access a socket in a way forbidden by its access permissions.',
      ),
      true,
    );
  });

  it('认出端口已被占用的两种说法', () => {
    assert.equal(isPortBindFailure('Bind for 127.0.0.1:55432 failed: port is already allocated'), true);
    assert.equal(isPortBindFailure('listen tcp 127.0.0.1:55432: bind: address already in use'), true);
  });

  it('不把无关错误误判成端口问题', () => {
    assert.equal(isPortBindFailure('no such image: postgres:17-alpine'), false);
    assert.equal(isPortBindFailure(''), false);
  });

  it('认出"容器名已被占用"——这类失败绝不能触发我们的自动清理', () => {
    assert.equal(
      isContainerNameConflict(
        'docker: Error response from daemon: Conflict. The container name "/coagenthub-postgres" ' +
          'is already in use by container "abc123".',
      ),
      true,
    );
    assert.equal(isContainerNameConflict('port is already allocated'), false);
  });
});
