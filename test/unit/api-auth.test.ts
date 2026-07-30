import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_EXEMPTIONS,
  findAuthExemption,
  judgeKernelAuth,
  normalizeRequestPath,
  type AuthVerdict,
  type KernelCredential,
} from '../../src/kernel/api/auth.js';

/**
 * 唯一判据的行为表（23 号票）。
 *
 * REST 中间件与 WS 升级握手都只调 judgeKernelAuth，所以把它的判决**逐格钉死**
 * 就等于同时钉死了两个执法点：谁想给某个端点开个后门，都得先改这张表，
 * 而改这张表是 review 时看得见的。手法与 21 号票收尾那次（codex 拒绝创建，
 * 12 组笛卡尔积）相同。
 */

const CREDENTIAL: KernelCredential = {
  token: 'kernel-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  tokenFile: 'D:\\tmp\\coagenthub-test\\kernel-token',
};

/** 一个 Agent 的 mcp token：它在 /mcp 那条路上是身份，在 REST 上一文不值。 */
const AGENT_MCP_TOKEN = 'mcp-token-of-some-worker-BBBBBBBBBBBBBBBBBB';

type Presentation = 'none' | 'correct' | 'wrong' | 'malformed' | 'agent-mcp-token';

const HEADERS: Record<Presentation, string | undefined> = {
  none: undefined,
  correct: `Bearer ${CREDENTIAL.token}`,
  wrong: 'Bearer this-is-not-the-kernel-token-zzzzzzzzzzz',
  malformed: `Basic ${Buffer.from('user:pass').toString('base64')}`,
  'agent-mcp-token': `Bearer ${AGENT_MCP_TOKEN}`,
};

/** 判决压成一个短字符串，方便整表比对时一眼看出哪一格错了。 */
function verdictLabel(verdict: AuthVerdict): string {
  if (verdict.allowed) return verdict.via === 'exempt' ? `exempt:${verdict.exemption}` : 'allowed';
  return `denied:${String(verdict.error?.details?.reason)}`;
}

const PROTECTED_BY_PRESENTATION: Record<Presentation, string> = {
  none: 'denied:token_missing',
  correct: 'allowed',
  wrong: 'denied:token_mismatch',
  malformed: 'denied:token_malformed',
  'agent-mcp-token': 'denied:token_mismatch',
};

const ALWAYS_EXEMPT_MCP: Record<Presentation, string> = {
  none: 'exempt:mcp-per-agent-token',
  correct: 'exempt:mcp-per-agent-token',
  wrong: 'exempt:mcp-per-agent-token',
  malformed: 'exempt:mcp-per-agent-token',
  'agent-mcp-token': 'exempt:mcp-per-agent-token',
};

const ALWAYS_EXEMPT_HEALTH: Record<Presentation, string> = {
  none: 'exempt:health-liveness',
  correct: 'exempt:health-liveness',
  wrong: 'exempt:health-liveness',
  malformed: 'exempt:health-liveness',
  'agent-mcp-token': 'exempt:health-liveness',
};

/**
 * 期望表。
 *
 * 每一行的注释说明"为什么是这一档"——一格判决翻转都必须先说服自己，
 * 而不是顺手把断言改成实测值。
 */
const MATRIX: Array<{
  label: string;
  method: string;
  path: string;
  expected: Record<Presentation, string>;
}> = [
  // 人这一侧的日常动作：一律要凭据
  { label: '任务列表', method: 'GET', path: '/api/tasks', expected: PROTECTED_BY_PRESENTATION },
  {
    // 本票的靶心：Worker 自我放行验收
    label: '收件箱放行',
    method: 'POST',
    path: '/api/inbox/ibx_1/approve',
    expected: PROTECTED_BY_PRESENTATION,
  },
  {
    // /api/status 明确**不**豁免：它报任务、项目、Agent、PG 连接串
    label: '工作台摘要',
    method: 'GET',
    path: '/api/status',
    expected: PROTECTED_BY_PRESENTATION,
  },
  {
    // 停机是最不该对 Agent 开放的动作之一
    label: '优雅停机',
    method: 'POST',
    path: '/api/daemon/stop',
    expected: PROTECTED_BY_PRESENTATION,
  },
  {
    // 未知路径也要先过鉴权：先 404 会把"哪些端点存在"白送出去
    label: '未知端点',
    method: 'GET',
    path: '/api/nope',
    expected: PROTECTED_BY_PRESENTATION,
  },
  {
    // WS 与 REST 同源同端口，一条订阅能看到全库事件流
    label: 'WS 订阅',
    method: 'GET',
    path: '/ws',
    expected: PROTECTED_BY_PRESENTATION,
  },
  // 豁免项：存活探测（GET 与 HEAD 同档——express 用 GET 的处理器回 HEAD）
  { label: '存活探测', method: 'GET', path: '/api/health', expected: ALWAYS_EXEMPT_HEALTH },
  { label: '存活探测（HEAD）', method: 'HEAD', path: '/api/health', expected: ALWAYS_EXEMPT_HEALTH },
  {
    // 豁免只给 GET：POST /api/health 不是探活，别顺手一起放
    label: '存活探测（POST）',
    method: 'POST',
    path: '/api/health',
    expected: PROTECTED_BY_PRESENTATION,
  },
  // 豁免项：Agent 工具面（含 GET/DELETE 的 405，MCP 客户端靠它退回纯 POST）
  { label: 'MCP 调用', method: 'POST', path: `/mcp/${AGENT_MCP_TOKEN}`, expected: ALWAYS_EXEMPT_MCP },
  { label: 'MCP 的 405', method: 'GET', path: `/mcp/${AGENT_MCP_TOKEN}`, expected: ALWAYS_EXEMPT_MCP },
  { label: 'MCP 的 405', method: 'DELETE', path: `/mcp/${AGENT_MCP_TOKEN}`, expected: ALWAYS_EXEMPT_MCP },
];

describe('judgeKernelAuth：判决表（笛卡尔积）', () => {
  for (const row of MATRIX) {
    for (const presentation of Object.keys(HEADERS) as Presentation[]) {
      it(`${row.method} ${row.path}（${row.label}）+ ${presentation} → ${row.expected[presentation]}`, () => {
        const verdict = judgeKernelAuth(
          { method: row.method, path: row.path, authorization: HEADERS[presentation] },
          CREDENTIAL,
        );
        assert.equal(verdictLabel(verdict), row.expected[presentation]);
      });
    }
  }

  it('表覆盖了每一条豁免项（新加豁免必须同时加一行断言）', () => {
    const covered = new Set<string>();
    for (const row of MATRIX) {
      const hit = findAuthExemption(row.method, row.path);
      if (hit !== null) covered.add(hit.id);
    }
    assert.deepEqual(
      [...covered].sort(),
      AUTH_EXEMPTIONS.map((e) => e.id).sort(),
      '豁免名单里有条目没被判决表覆盖：加洞必须同时加锁',
    );
  });
});

describe('豁免名单本身', () => {
  it('每条都写了理由（不许"顺手全豁免"）', () => {
    for (const exemption of AUTH_EXEMPTIONS) {
      assert.ok(exemption.id.length > 0);
      assert.ok(
        exemption.reason.length > 40,
        `${exemption.id} 的理由太短，说不清为什么这个洞可以开`,
      );
    }
  });

  it('存活探测的 GET 与 HEAD 必须同档（curl -I 走的是同一条路由）', () => {
    assert.equal(findAuthExemption('HEAD', '/api/health')?.id, 'health-liveness');
    assert.equal(findAuthExemption('GET', '/api/health')?.id, 'health-liveness');
    // 但别扩到别的方法：POST/PUT/DELETE 不是探活
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      assert.equal(findAuthExemption(method, '/api/health'), null, method);
    }
  });

  it('只有两条：MCP 工具面与存活探测', () => {
    // 这条断言的用途是"加洞要有人签字"：加豁免会让它红，改它的人必须在提交里
    // 解释新洞的理由，而不是让第三条豁免混在一堆改动里进来。
    assert.deepEqual(AUTH_EXEMPTIONS.map((e) => e.id), ['mcp-per-agent-token', 'health-liveness']);
  });
});

describe('路径归一化：与 express 的匹配语义对齐', () => {
  it('尾斜杠、重复斜杠、大小写都归一', () => {
    assert.equal(normalizeRequestPath('/api/health/'), '/api/health');
    assert.equal(normalizeRequestPath('//api//health'), '/api/health');
    assert.equal(normalizeRequestPath('/API/Health'), '/api/health');
    assert.equal(normalizeRequestPath('/'), '/');
    assert.equal(normalizeRequestPath(''), '');
  });

  it('查询串不参与判定', () => {
    assert.equal(normalizeRequestPath('/ws?since=0'), '/ws');
  });

  it('express 会路由到 health 的写法，这里同样认作豁免（否则探活被误 401）', () => {
    for (const variant of ['/api/health/', '//api/health', '/API/HEALTH', '/api/health?x=1']) {
      const verdict = judgeKernelAuth(
        { method: 'GET', path: variant, authorization: undefined },
        CREDENTIAL,
      );
      assert.equal(verdictLabel(verdict), 'exempt:health-liveness', variant);
    }
  });

  it('拿豁免路径当前缀去够别的端点：一律要凭据', () => {
    // Node 与 express 都不做路径规范化，这些写法在路由层本来就命中不了任何处理器；
    // 这里再确认一遍它们也命中不了豁免——两边都不认，方向是安全的那一侧。
    for (const trick of [
      '/api/health/../tasks',
      '/api/health/../../api/inbox/ibx_1/approve',
      '/api/healthy',
      '/api/health.json',
      '/mcpx/abc',
      '/api/%68ealth',
      '/x/api/health',
    ]) {
      const verdict = judgeKernelAuth(
        { method: 'GET', path: trick, authorization: undefined },
        CREDENTIAL,
      );
      assert.equal(verdictLabel(verdict), 'denied:token_missing', trick);
    }
  });

  it('/mcp 前缀只认整段，不认同名前缀', () => {
    assert.notEqual(findAuthExemption('POST', '/mcpfoo/abc'), AUTH_EXEMPTIONS[0]);
    assert.equal(findAuthExemption('POST', '/mcpfoo/abc'), null);
    assert.equal(findAuthExemption('POST', '/mcp/abc')?.id, 'mcp-per-agent-token');
    assert.equal(findAuthExemption('POST', '/mcp')?.id, 'mcp-per-agent-token');
  });
});

describe('拒绝文案：必须能自诊断', () => {
  const deny = (authorization: string | undefined): AuthVerdict =>
    judgeKernelAuth({ method: 'GET', path: '/api/tasks', authorization }, CREDENTIAL);

  it('三种拒绝都是 401 unauthorized，且带上令牌文件的真实路径', () => {
    for (const header of [undefined, HEADERS.wrong, HEADERS.malformed]) {
      const verdict = deny(header);
      assert.equal(verdict.error?.code, 'unauthorized');
      assert.equal(verdict.error?.httpStatus, 401);
      assert.ok(
        verdict.error!.message.includes(CREDENTIAL.tokenFile),
        `文案里要有令牌文件路径，实得：${verdict.error!.message}`,
      );
      assert.equal(verdict.error?.details?.tokenFile, CREDENTIAL.tokenFile);
      assert.ok(
        !verdict.error!.message.includes('~/.coagenthub'),
        '路径要用传进来的真实值，写死 ~/.coagenthub 在改过 COAGENTHUB_HOME 后就是假话',
      );
    }
  });

  it('"没带令牌"指向客户端版本/直连脚本，不提数据根', () => {
    const message = deny(undefined).error!.message;
    assert.equal(deny(undefined).error?.details?.reason, 'token_missing');
    assert.match(message, /没有带本地凭据/);
    assert.match(message, /curl|脚本|版本/);
    // 这一档要顺带告诉打过来的 Agent："你的 MCP 凭据在这儿不作数"，
    // 否则它会反复重试同一个 curl
    assert.match(message, /MCP/);
  });

  it('"令牌不对"指向数据根与令牌轮换，并说明在跑的 Agent 不受影响', () => {
    const verdict = deny(HEADERS.wrong);
    assert.equal(verdict.error?.details?.reason, 'token_mismatch');
    assert.match(verdict.error!.message, /COAGENTHUB_HOME/);
    assert.match(verdict.error!.message, /daemon restart/);
    assert.match(verdict.error!.message, /不受影响/);
  });

  it('两档文案确实不同（分不清就等于让人去猜）', () => {
    assert.notEqual(deny(undefined).error!.message, deny(HEADERS.wrong).error!.message);
  });

  it('Authorization 头写错方案时只回显方案名，绝不回显整个头', () => {
    const verdict = deny('Bearerkernel-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    assert.equal(verdict.error?.details?.reason, 'token_malformed');
    assert.ok(
      !verdict.error!.message.includes(CREDENTIAL.token),
      '回显整个头会把（写错格式的）真令牌抄进日志',
    );
  });

  it('大小写不同的 Bearer 与多余空白照样认（HTTP 方案名不区分大小写）', () => {
    for (const header of [
      `bearer ${CREDENTIAL.token}`,
      `BEARER ${CREDENTIAL.token}`,
      `  Bearer   ${CREDENTIAL.token}  `,
      `Bearer\t${CREDENTIAL.token}`,
    ]) {
      assert.equal(verdictLabel(deny(header)), 'allowed', header);
    }
  });

  it('令牌前后被塞了别的东西不算通过（不做任何"包含即通过"的宽松匹配）', () => {
    for (const header of [
      `Bearer ${CREDENTIAL.token}x`,
      `Bearer x${CREDENTIAL.token}`,
      `Bearer ${CREDENTIAL.token} extra`,
      `Bearer ${CREDENTIAL.token.slice(0, -1)}`,
    ]) {
      assert.notEqual(verdictLabel(deny(header)), 'allowed', header);
    }
  });
});
