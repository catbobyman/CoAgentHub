import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { CoagentError, toErrorPayload } from '../../shared/errors.js';
import { MCP_ROUTE_PREFIX } from '../mcp/config.js';

/**
 * 内核 REST / WS 面的本地鉴权（23 号票）。
 *
 * ## 这一层解决什么
 *
 * MCP 与 REST 挂在**同一个 express app、同一个端口**上，而 Agent 的 `--mcp-config`
 * 里就写着这个 baseUrl（见 mcp/config.ts）。在本票之前 `/api/...` 完全无鉴权，
 * 于是 SPEC §10"分权靠没注册工具"在网络层被整个绕过：看不见 `accept_result` 的
 * Worker，`curl -X POST /api/inbox/<id>/approve` 照样能把自己的活验收掉，
 * 而事后在事件流里看起来和人批的一模一样。
 *
 * ## 一个判据，两个执法点
 *
 * REST 中间件与 WS 升级握手都只调 {@link judgeKernelAuth}，**谁都不许就地另写条件**。
 * 这条纪律与 codex 适配器的 `windowsSandboxRefusal` 同源（见那里的说明）：判据写两份
 * 的下场是可预见的——某天有人给 REST 补了一个豁免却忘了 WS，于是前门关着、后门开着，
 * 而且不报任何错。测试用笛卡尔积把"两个面对同一组输入给出同一个判决"钉死。
 *
 * ## 为什么不拆端口
 *
 * Agent 有 shell，扫端口与读配置都不难，端口分不出信任边界；真正的分界是**有没有
 * 那份凭据**。而且拆端口会把 daemon 状态、CLI 连接发现、22 号票的端口避让全部
 * 复杂化一倍（票 23 的论证）。
 */

/** 内核本次运行的凭据。tokenFile 只用于错误文案里的自诊断指引。 */
export interface KernelCredential {
  token: string;
  /**
   * 令牌文件的**真实路径**。
   *
   * 必须由调用方传真实值、不许在文案里写死 `~/.coagenthub/…`：
   * `COAGENTHUB_HOME` 改过之后那句话就是错的，而恰恰"数据根不一致"是
   * 鉴权失败最常见的原因之一（25 号票记过这个毛病）。
   */
  tokenFile: string;
}

export type AuthFailureReason =
  | 'token_missing'
  | 'token_malformed'
  | 'token_mismatch'
  | 'gui_session_mismatch'
  | 'gui_origin_forbidden';

/**
 * GUI 会话 cookie 的名字（16 号票）。
 *
 * 不用 `__Host-` 前缀是权衡过的：该前缀要求 `Secure`，而 Secure cookie 在
 * `http://localhost` 上各浏览器行为不一（内核只监听 127.0.0.1，不上 TLS）。
 * 前缀想防的"子域/别路径覆写"在纯本机场景没有对应威胁。
 */
export const GUI_SESSION_COOKIE = 'coagenthub_gui';

/**
 * 从 kernel token 派生 GUI 会话值（16 号票裁决，`.scratch/v1/design/16-gui-credentials.md`）。
 *
 * 为什么是派生而不是独立随机值 + 存储：无存储、守护重启不掉登录、轮换 kernel token
 * 时自动一并轮换；保密强度与令牌文件等同，不新增残余风险面（同 OS 用户能读浏览器
 * cookie 库 ≈ 能读令牌文件，SPEC §1.3 已记账的同一笔）。
 * 派生方向单向（HMAC）：cookie 泄露不直接等于 kernel token 泄露。
 */
export function deriveGuiSessionToken(kernelToken: string): string {
  return createHmac('sha256', kernelToken).update('coagenthub-gui-session-v1').digest('hex');
}

/** 一次待判定的请求。REST 与 WS 都归一到这几个字段。 */
export interface AuthRequest {
  method: string;
  /** URL 的 path 部分（不含查询串）。 */
  path: string;
  /** Authorization 头原值；没有该头时传 undefined。 */
  authorization: string | undefined;
  /** Cookie 头原值（16 号票 GUI 会话载体）；没有时传 undefined。 */
  cookie?: string | undefined;
  /** Host 头原值；cookie 载体要求它是 localhost 族（防 DNS rebinding）。 */
  host?: string | undefined;
  /** Origin 头原值；cookie 载体要求它缺席或属 localhost 族（防跨站）。 */
  origin?: string | undefined;
}

export interface AuthVerdict {
  allowed: boolean;
  /** 放行依据：Bearer 凭据、GUI 会话 cookie，还是命中了豁免名单 */
  via: 'credential' | 'cookie' | 'exempt' | null;
  /** 命中的豁免条目 id（via='exempt' 时才有），便于测试断言"因为哪一条被放行" */
  exemption?: string;
  /** 拒绝时的结构化错误；状态码由 shared/errors.ts 的登记表给出 */
  error?: CoagentError;
}

/**
 * 免鉴权的端点。
 *
 * **只此一份、逐条给理由。** 不许"顺手全豁免"，也不许在别处再加一个隐式豁免：
 * 每加一条就是在网络层重新开一个洞，而洞开在哪必须是能被 review、能被测试锁死的。
 */
export interface AuthExemption {
  id: string;
  /** 'any' = 不限方法（MCP 那条要连 405 的 GET/DELETE 一起豁免） */
  methods: readonly string[] | 'any';
  match: (normalizedPath: string) => boolean;
  reason: string;
}

export const AUTH_EXEMPTIONS: readonly AuthExemption[] = [
  {
    id: 'mcp-per-agent-token',
    methods: 'any',
    match: (p) => p === MCP_ROUTE_PREFIX || p.startsWith(`${MCP_ROUTE_PREFIX}/`),
    reason:
      'Agent 的工具面自带一套更强的鉴权：token 一 Agent 一份、走路径段、且它同时是**身份**' +
      '（内核据此判断这次调用是谁发的，再按角色决定看得见哪些工具）。' +
      '这里再叠一层 kernel token 只会让 Agent 必须持有人这一侧的凭据——正好反了。' +
      'GET/DELETE 也一并豁免：那两个方法回的是"本端点无会话、只接 POST"的 405，' +
      'MCP 客户端靠它退回纯 POST 模式；换成 401 会让 Agent 的工具面直接不可用。',
  },
  {
    id: 'health-liveness',
    // HEAD 必须与 GET 同档：express 用 GET 的处理器回 HEAD，`curl -I /api/health`
    // 走的就是同一条路由。只豁免 GET 会造出"GET 200 / HEAD 401"这种谁也解释不通的
    // 分叉——探活工具默认用 HEAD 的比比皆是。
    methods: ['GET', 'HEAD'],
    match: (p) => p === '/api/health',
    reason:
      '存活探测必须在"还没有令牌"和"令牌不对"两种状态下都能回答。' +
      'CLI 判断守护进程在不在就靠它（daemon-control.ts 的 probeDaemon：先比 pid 再比 health.pid），' +
      '而首次启动时 CLI 开始轮询的那一刻令牌文件可能还没写完；' +
      '若这里也要鉴权，"内核活着但你的令牌不对"会被误诊成"内核没起来"——' +
      '正好把本票要求的可自诊断错误抹掉。' +
      '它只回 status/version/uptimeSec/pid，其中 pid 与 version 本来就写在 0644 的 daemon.json 里，' +
      '不新增任何暴露面，且**不改变任何状态**。' +
      '注意 /api/status 不在此列：那一条要报任务、项目、Agent、PG 连接串，属于工作台内容。',
  },
  {
    id: 'gui-auth-bootstrap',
    // 只豁免 GET：这是浏览器地址栏/重定向能发出的唯一形态，别的方法不是本端点的用法
    methods: ['GET'],
    match: (p) => p === '/auth',
    reason:
      'GUI 的"第一口凭据"只能坐在 URL 里进浏览器（取 HTML 发不出 Authorization 头），' +
      '所以这条路必须在 kernel token 之外可达。豁免的只是 kernel token 这一道：' +
      '处理器核销**一次性、短时效**的 ticket（持 Bearer 打 /api/gui/tickets 才 mint 得出来）' +
      '才发 httpOnly cookie，不带有效 ticket 一样 401。它不暴露任何数据、不改任何业务状态，' +
      '唯一副作用是给"已经证明持有凭据的人"的浏览器发一张派生会话——' +
      '不是把 GUI 能干的事对 Agent 重新敞开（16 号票，' +
      '裁决与验收见 .scratch/v1/design/16-gui-credentials.md）。',
  },
];

/**
 * 路径归一化：小写、折叠重复斜杠、去掉尾斜杠。
 *
 * 这三条是照着 express 的匹配语义来的——express 默认大小写不敏感且不严格区分尾斜杠，
 * 所以 `/API/health/` 会被路由到 health 处理器。豁免判定若不做同样的归一化，
 * 就会出现"express 认这是 health、豁免名单不认"的错位（结果是 401 一个本该放行的探活），
 * 反过来更糟——某个大小写变体绕过豁免以外的判定。
 *
 * **刻意不解析 `..`**：Node 与 express 都不做路径规范化，`/api/health/../tasks`
 * 在路由层是一个字面上不存在的路径（404），在这里也不等于 `/api/health`（于是要鉴权）。
 * 两边都不认，方向是安全的那一侧。
 *
 * 名字是"请求路径"而不是"API 路径"：WS 的升级握手也用它归一化 `/ws`，
 * 那不是一条 /api 路径。
 */
export function normalizeRequestPath(path: string): string {
  const noQuery = path.split('?')[0] ?? '';
  const collapsed = noQuery.replace(/\/{2,}/g, '/').toLowerCase();
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/** 命中哪一条豁免；都不中返回 null。 */
export function findAuthExemption(method: string, path: string): AuthExemption | null {
  const normalizedPath = normalizeRequestPath(path);
  const normalizedMethod = method.toUpperCase();
  for (const exemption of AUTH_EXEMPTIONS) {
    const methodOk =
      exemption.methods === 'any' || exemption.methods.includes(normalizedMethod);
    if (methodOk && exemption.match(normalizedPath)) return exemption;
  }
  return null;
}

/** 取出 Bearer 令牌。返回 null = 没带；返回 scheme = 带了但不是 Bearer。 */
function readBearer(
  header: string | undefined,
): { kind: 'absent' } | { kind: 'malformed'; scheme: string } | { kind: 'bearer'; token: string } {
  const raw = header?.trim() ?? '';
  if (raw === '') return { kind: 'absent' };
  const match = /^Bearer[ \t]+(\S+)$/i.exec(raw);
  if (match?.[1] !== undefined) return { kind: 'bearer', token: match[1] };
  // 只回显方案名，绝不回显整个头——那里面可能就是一个（写错了格式的）真令牌
  return { kind: 'malformed', scheme: (raw.split(/[ \t]/)[0] ?? '').slice(0, 32) };
}

/** 定长比较。本地令牌被计时攻击的现实风险极低，但等长比较是白拿的。 */
function tokensEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function failure(reason: AuthFailureReason, message: string, tokenFile: string): AuthVerdict {
  return {
    allowed: false,
    via: null,
    error: new CoagentError('unauthorized', message, { details: { reason, tokenFile } }),
  };
}

/** 从 Cookie 头里取出 GUI 会话值。头缺席或没有这条 cookie 都返回 null。 */
function readGuiSessionCookie(header: string | undefined): string | null {
  if (header === undefined || header === '') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== GUI_SESSION_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    return value === '' ? null : value;
  }
  return null;
}

/** 主机名是否属于本机族。输入是纯主机名（已剥端口）。 */
function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

/** Host 头（可能带端口，IPv6 带方括号）是否属于本机族。 */
function isLocalHostHeader(host: string | undefined): boolean {
  if (host === undefined || host === '') return false;
  const trimmed = host.trim();
  // IPv6 形态 [::1]:7317 —— 端口在右括号之后
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return false;
    return isLocalHostname(trimmed.slice(0, end + 1));
  }
  const colon = trimmed.indexOf(':');
  return isLocalHostname(colon === -1 ? trimmed : trimmed.slice(0, colon));
}

/** Origin 头是否属于本机族。缺席算通过（同源 GET 常不带 Origin）；'null' 与解析失败算拒。 */
function isLocalOriginHeader(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    return isLocalHostname(new URL(origin).hostname);
  } catch {
    return false; // 含字面量 'null'（跨站重定向链、沙箱 iframe）——来路不明，拒
  }
}

/**
 * 唯一判据：这次请求能不能进内核。
 *
 * REST 中间件与 WS 升级握手都只调它。错误文案区分三种情况，且每一种都指出**真实的**
 * 令牌文件路径——本票验收明确要求"能自诊断"：分不清"没带令牌"（CLI 旧版本 /
 * 别的客户端直连）与"令牌不对"（换了数据根 / 内核重装）的话，用户只会看到一个
 * 401 然后去猜。
 */
export function judgeKernelAuth(
  request: AuthRequest,
  credential: KernelCredential,
): AuthVerdict {
  const exemption = findAuthExemption(request.method, request.path);
  if (exemption !== null) return { allowed: true, via: 'exempt', exemption: exemption.id };

  const presented = readBearer(request.authorization);
  const { tokenFile } = credential;

  // GUI 会话 cookie 载体（16 号票）：只在 Authorization 头**缺席**时参与判定。
  // Bearer 在场时坏令牌不许靠好 cookie 兜底——否则"带错令牌的脚本恰好在有 cookie
  // 的环境里跑通了"，症状离根因极远。cookie 载体额外执法 Host/Origin 属本机族
  // （防 DNS rebinding 与跨站页面），Bearer 载体不受此限：curl 的信任来自令牌本身。
  if (presented.kind === 'absent') {
    const sessionCookie = readGuiSessionCookie(request.cookie);
    if (sessionCookie !== null) {
      if (!isLocalHostHeader(request.host) || !isLocalOriginHeader(request.origin)) {
        return failure(
          'gui_origin_forbidden',
          `内核拒绝了这次调用：请求带着 GUI 会话 cookie，但来源不是本机浏览器` +
            `（Host="${(request.host ?? '').slice(0, 64)}"，` +
            `Origin="${(request.origin ?? '（缺席）').slice(0, 64)}"）。` +
            `GUI 只服务 localhost——这是对 DNS rebinding 与跨站页面的执法，不是配置问题。`,
          tokenFile,
        );
      }
      if (!tokensEqual(sessionCookie, deriveGuiSessionToken(credential.token))) {
        return failure(
          'gui_session_mismatch',
          `内核拒绝了这次调用：浏览器带的 GUI 会话已失效。常见原因：` +
            `内核重装或令牌轮换过（GUI 会话随之一并作废）、或 cookie 已过期。` +
            `重跑一次 \`coagent gui\` 重新打开即可。`,
          tokenFile,
        );
      }
      return { allowed: true, via: 'cookie' };
    }
    return failure(
      'token_missing',
      `内核拒绝了这次调用：请求没有带本地凭据（Authorization: Bearer <令牌>）。\n` +
        `\`coagent\` 会自动读取令牌文件并带上它，所以看到这条通常意味着：\n` +
        `  · 你在用 curl / 脚本 / 别的客户端直连内核 —— 令牌在 ${tokenFile}；\n` +
        `  · 或 CLI 与内核版本不匹配（旧版 CLI 还不带令牌）—— 两边一起升级。\n` +
        `Agent 的 MCP 凭据在这里不作数：那是 /mcp/<token> 那条路的身份，` +
        `平台的分权（SPEC §10）就落在这条边界上。`,
      tokenFile,
    );
  }

  if (presented.kind === 'malformed') {
    return failure(
      'token_malformed',
      `内核拒绝了这次调用：Authorization 头在，但不是 Bearer 形态（认到的方案是 ` +
        `"${presented.scheme}"）。本地凭据必须写成 \`Authorization: Bearer <令牌>\`，` +
        `令牌在 ${tokenFile}。`,
      tokenFile,
    );
  }

  if (!tokensEqual(presented.token, credential.token)) {
    return failure(
      'token_mismatch',
      `内核拒绝了这次调用：带的本地凭据与内核当前用的那一份不一致。常见原因：\n` +
        `  · 数据根不一致 —— 内核这次用的令牌文件是 ${tokenFile}，` +
        `确认客户端与守护进程看到的 COAGENTHUB_HOME 是同一个；\n` +
        `  · 内核重装或令牌文件被重建过，而客户端拿的是旧的 —— CLI 每次都重读文件，` +
        `重跑一次命令即可；仍失败就 \`coagent daemon restart\`，` +
        `让内核与文件重新对齐（在跑的 Agent 用各自的 MCP 凭据，不受影响）。`,
      tokenFile,
    );
  }

  return { allowed: true, via: 'credential' };
}

/**
 * REST 面的执法点。
 *
 * 挂在中间件链的**最前面**（连 express.json 之前）：一个没有凭据的调用不该有机会
 * 让内核先去解析它那 8MB 的请求体，而且 body 解析失败会把 400 顶到 401 前面，
 * 让"没带令牌"变成"你的 JSON 有问题"。
 */
export function kernelAuthMiddleware(credential: KernelCredential): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const verdict = judgeKernelAuth(
      {
        method: req.method,
        path: req.path,
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
        host: req.headers.host,
        origin: req.headers.origin,
      },
      credential,
    );
    if (verdict.allowed) {
      next();
      return;
    }
    const error = verdict.error!;
    // 标准做法：401 要带 WWW-Authenticate 说明用什么方案。写死 Bearer 而不是 Basic ——
    // 后者会让浏览器弹一个用户名/口令框，而这里没有账号体系（SPEC §1.2）。
    res.setHeader('WWW-Authenticate', 'Bearer realm="coagenthub"');
    res.status(error.httpStatus).json(toErrorPayload(error));
  };
}
