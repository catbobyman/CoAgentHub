import net from 'node:net';
import { execFile } from 'node:child_process';
import { CoagentError } from '../../shared/errors.js';
import { configFilePath } from '../../shared/paths.js';

/**
 * PostgreSQL 宿主端口的可用性判定与自动避让（22 号票缺陷 1）。
 *
 * ## 为什么这件事非做不可
 *
 * Windows 会把动态端口区间（默认 49152-65535）里的一段段端口**动态保留**给
 * Hyper-V / WSL2，用 `netsh interface ipv4 show excludedportrange protocol=tcp` 能看到。
 * 这些区间**每次重启都会变**，而 Docker Desktop 本身就跑在 WSL2 上——也就是说
 * "同一条命令昨天成功今天失败"是常态而不是罕见环境。当年的默认端口 55432 正落在
 * 动态端口区间内，实测被保留时 `docker run -p 127.0.0.1:55432:5432` 直接抛出
 * 一句原始英文：`bind: An attempt was made to access a socket in a way forbidden
 * by its access permissions`。
 *
 * **默认端口后来搬到了动态区之外（`DEFAULT_PG_HOST_PORT`，21 号票顺带修·乙），
 * 但本模块一点都没变得可选**：用户自己配的端口、以及被别的程序临时占用的端口，
 * 都还得靠这里避让。文中沿用 55432 作例子只因为它是本机实测有出处的那一对
 * （55432 撞在 55373-55472 里），换成新默认值反而失去证据。
 *
 * ## 判据：Node bind
 *
 * 主判据是"本进程能不能 bind 到 127.0.0.1:<port>"。理由：
 *   - 端口排除区间对普通 bind 与 Docker 的端口代理**同样生效**，实测本机
 *     `net.createServer().listen(55432,'127.0.0.1')` 返回 EACCES，与 Docker 的报错同源；
 *   - 它跨平台、不依赖外部命令，非 Windows 上退化成"只认得出真占用"，正确且无害；
 *   - Windows 上 Node 不会给监听 socket 设 SO_REUSEADDR（设了会允许抢占已占用端口），
 *     所以探测结果不会假阳性。
 *
 * `netsh` 只作**锦上添花**：拿到区间后能把"为什么不可用"讲清楚（是哪一段保留的），
 * 也能一次跳过整段而不是逐个端口试。拿不到就退化到纯 bind 探测，功能不受影响。
 */

export interface PortRange {
  start: number;
  end: number;
}

/**
 * Windows 动态端口区间的默认起点（Vista 起一直是 49152）。
 *
 * 拿不到真实值时的兜底。选它做兜底而不是别的数：动态端口区间是**系统会随机征用**
 * 的地盘，避让的落点必须在它之外才稳定，宁可保守地把边界估得靠下。
 */
export const DEFAULT_DYNAMIC_PORT_START = 49152;

/** 避让时最多试多少个候选端口。 */
const MAX_CANDIDATES = 256;

/** 探测出的端口不可用原因。两者的处置完全不同，所以必须分开。 */
export type PortUnavailableReason =
  /** 被系统保留（Windows 排除区间；类 Unix 上的特权端口也归这里） */
  | 'reserved'
  /** 已被别的进程监听 */
  | 'in-use'
  /** 认不出来的失败，保守地当作不可用 */
  | 'unknown';

export interface PortProbeResult {
  available: boolean;
  reason: PortUnavailableReason | null;
  /** 原始 errno，进日志用 */
  errorCode: string | null;
}

export type HostPortProbe = (port: number) => Promise<PortProbeResult>;

/**
 * 探测 127.0.0.1:<port> 能否被绑定。
 *
 * 绑 127.0.0.1 而不是 0.0.0.0：容器端口就是只绑回环的（见 buildRunArgs），
 * 探测的地址必须与真正要绑的地址一致，否则探到的是另一个问题。
 */
export function probeHostPort(port: number): Promise<PortProbeResult> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (result: PortProbeResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    server.once('error', (error: NodeJS.ErrnoException) => {
      const code = error.code ?? null;
      const reason: PortUnavailableReason =
        code === 'EADDRINUSE' ? 'in-use' : code === 'EACCES' ? 'reserved' : 'unknown';
      finish({ available: false, reason, errorCode: code });
    });

    server.listen(port, '127.0.0.1', () => {
      server.close(() => finish({ available: true, reason: null, errorCode: null }));
    });
  });
}

/**
 * 解析 `netsh interface ipv4 show excludedportrange protocol=tcp` 的输出。
 *
 * **刻意只认数字，不认标签**：这条命令的输出是本地化的（本机是中文"开始端口/结束端口"，
 * 英文系统是 "Start Port/End Port"），按标签匹配等于在中文 Windows 上静默失效——
 * 而中文 Windows 恰恰是本项目的首要平台。
 */
export function parseExcludedPortRanges(text: string): PortRange[] {
  const ranges: PortRange[] = [];
  for (const line of text.split(/\r?\n/)) {
    // 形如 "     55373       55472      " 或 "     50000       50059     *"
    const match = /^\s*(\d{1,5})\s+(\d{1,5})\s*\*?\s*$/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    if (start < 1 || end > 65535 || start > end) continue;
    ranges.push({ start, end });
  }
  return ranges;
}

/**
 * 解析 `netsh int ipv4 show dynamicport tcp` 的输出（起始端口 + 端口数）。
 * 同样只认 "标签：数字" 里的数字，不认标签本身。
 */
export function parseDynamicPortRange(text: string): PortRange | null {
  const numbers = [...text.matchAll(/[:：]\s*(\d{1,5})\s*$/gm)].map((m) => Number(m[1]));
  if (numbers.length < 2) return null;
  const [start, count] = numbers as [number, number];
  if (start < 1 || count < 1 || start + count - 1 > 65535) return null;
  return { start, end: start + count - 1 };
}

/** 端口落在哪个区间里，不在任何区间里则 null。 */
export function findPortRange(port: number, ranges: readonly PortRange[]): PortRange | null {
  return ranges.find((r) => port >= r.start && port <= r.end) ?? null;
}

export interface SystemPortInfo {
  /** 系统保留、普通进程绑不上的区间 */
  excludedRanges: PortRange[];
  /** 系统会随机征用的动态端口区间；拿不到就是 null */
  dynamicPortRange: PortRange | null;
}

const EMPTY_SYSTEM_PORT_INFO: SystemPortInfo = { excludedRanges: [], dynamicPortRange: null };

/** netsh 读不到时假定的动态端口区间。 */
const ASSUMED_DYNAMIC_PORT_RANGE: PortRange = { start: DEFAULT_DYNAMIC_PORT_START, end: 65535 };

function runNetsh(args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'netsh',
      args,
      // latin1：中文 Windows 的 netsh 走 GBK 输出，按 UTF-8 解会出替换字符；
      // 我们只关心其中的 ASCII 数字，latin1 保证字节到字符一一对应不会串位。
      { timeout: 10_000, windowsHide: true, encoding: 'latin1', maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

/**
 * 读取本机的端口保留信息。**纯锦上添花**：任何一步失败都退化成空信息，
 * 避让逻辑照样靠 bind 探测工作，只是话说得不那么具体、扫描慢一点。
 */
export async function readSystemPortInfo(
  options: { platform?: NodeJS.Platform } = {},
): Promise<SystemPortInfo> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return EMPTY_SYSTEM_PORT_INFO;

  const [excluded, dynamic] = await Promise.all([
    runNetsh(['interface', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp']),
    runNetsh(['interface', 'ipv4', 'show', 'dynamicport', 'tcp']),
  ]);

  return {
    excludedRanges: excluded === null ? [] : parseExcludedPortRanges(excluded),
    // Windows 上就算 netsh 读不出来也要给一个假定值：动态端口区间的边界决定了避让
    // 往哪个方向找，没有它就只能就近挪一格，而那正是"每次重启换一个端口"的老路。
    dynamicPortRange:
      dynamic === null
        ? ASSUMED_DYNAMIC_PORT_RANGE
        : (parseDynamicPortRange(dynamic) ?? ASSUMED_DYNAMIC_PORT_RANGE),
  };
}

/**
 * 生成候选端口。
 *
 * 策略取决于**为什么**原端口用不了，这是本模块最要紧的一个判断：
 *
 * - `reserved`（系统保留）：保留区间是系统在**动态端口区间**里随机圈的，且每次重启
 *   都会重新圈。就近挪一格（55432 → 55473）看着能跑，但下次重启大概率又被圈进去，
 *   于是每次启动换一个端口——连接串、日志、用户敲惯的 psql 命令全部作废。所以要
 *   **搬出动态端口区间**：按万位递减（55432 → 45432 → 35432 → …），既落在系统不会
 *   随机征用的地盘，又保留末四位让人一眼认出"还是那个 PostgreSQL 端口"。
 *   （45432 也正是用户手工排障时自己选的那个数，说明这个直觉是共通的。）
 *
 * - `in-use`（被别的程序占了）：这是暂时状态，隔壁端口就行，就近往上找。
 */
function* candidatePorts(
  preferred: number,
  reason: PortUnavailableReason,
  dynamicStart: number,
): Generator<number> {
  const seen = new Set<number>([preferred]);
  const emit = function* (port: number): Generator<number> {
    if (port < 1024 || port > 65535 || seen.has(port)) return;
    seen.add(port);
    yield port;
  };

  if (reason === 'reserved' && preferred >= dynamicStart) {
    for (let port = preferred - 10_000; port >= 1024; port -= 10_000) yield* emit(port);
    // 万位递减都不成时，从动态区间下沿往下逐个找——仍然保证在系统地盘之外
    for (let port = dynamicStart - 1; port >= 1024; port--) yield* emit(port);
  }

  for (let port = preferred + 1; port <= 65535; port++) yield* emit(port);
}

export interface ResolveHostPortOptions {
  probe?: HostPortProbe;
  /** 本机端口保留信息；不给则现读（Windows 上会调 netsh） */
  system?: SystemPortInfo;
  /** 用于"改哪个文件"的提示文案 */
  configFile?: string;
  maxCandidates?: number;
}

/**
 * 避让结果。
 *
 * 做成判别联合而不是"一堆可空字段"：没换端口时 reason / notice / excludedRange
 * 本来就无从谈起，留成 null 只会逼调用方写 `resolution.notice ?? ''` 这种兜底，
 * 而"用空串顶掉一句本该有的话"正是上一轮代码审查专门清掉的形状。
 */
export type HostPortResolution =
  | { changed: false; port: number; requested: number }
  | {
      changed: true;
      /** 最终要用的端口 */
      port: number;
      /** 原始配置端口 */
      requested: number;
      reason: PortUnavailableReason;
      /** 命中的系统保留区间；netsh 读不到时为 null */
      excludedRange: PortRange | null;
      /** 面向用户的中文说明 */
      notice: string;
    };

/** 端口为什么用不了，一个短语。整句说明与容器复用那边的文案共用它。 */
export function portUnavailableSummary(reason: PortUnavailableReason): string {
  if (reason === 'reserved') return '被系统保留';
  if (reason === 'in-use') return '被本机其他程序占用';
  return '无法绑定';
}

/**
 * Windows 上"我该怎么自己挑一个端口"的排障建议。
 *
 * 抽成常量是因为它有两个出口：避让彻底失败时（本文件），以及避让成功了但
 * `docker run` 仍然绑不上时（docker/postgres.ts）。抄两份的话，迟早只有一处
 * 会跟着系统行为的变化更新。
 */
export const WINDOWS_PORT_TROUBLESHOOTING =
  '`netsh interface ipv4 show excludedportrange protocol=tcp` 能列出当前被系统保留的端口区间——' +
  '这些区间由 Hyper-V / WSL2 动态保留、每次重启都会变，' +
  `挑一个落在这些区间之外、且小于系统动态端口区间起点（默认 ${DEFAULT_DYNAMIC_PORT_START}）的端口最稳妥。`;

function describeReason(
  requested: number,
  reason: PortUnavailableReason,
  range: PortRange | null,
): string {
  if (reason === 'reserved') {
    return (
      `宿主端口 ${requested} 被系统保留` +
      (range === null ? '' : `（落在端口排除区间 ${range.start}-${range.end} 内）`) +
      '。Windows 会把动态端口区间里的一段段端口动态保留给 Hyper-V / WSL2，' +
      '这些区间每次重启都会变，而 Docker Desktop 正是跑在 WSL2 上'
    );
  }
  return `宿主端口 ${requested} ${portUnavailableSummary(reason)}`;
}

/**
 * 决定 PostgreSQL 容器要映射到哪个宿主端口。
 *
 * 端口可用就原样返回（`changed: false`，无任何噪声）；不可用就自动避让，并把
 * "换到了哪、为什么换"如实说出来——SPEC §13 的"必须显示路由到哪与原因，不静默猜测"
 * 同样适用于这里：静默换端口的后果是用户拿着旧端口连不上，且没有任何线索。
 */
export async function resolveHostPort(
  requested: number,
  options: ResolveHostPortOptions = {},
): Promise<HostPortResolution> {
  const probe = options.probe ?? probeHostPort;
  const maxCandidates = options.maxCandidates ?? MAX_CANDIDATES;

  // 端口没问题时就走人，**不读系统信息**：那要 spawn 两次 netsh，而绝大多数启动
  // 根本用不上它——它只在真要避让时用来把话说具体、并一次跳过整段保留区间。
  const first = await probe(requested);
  if (first.available) return { changed: false, port: requested, requested };

  const system = options.system ?? (await readSystemPortInfo());
  const dynamicStart = system.dynamicPortRange?.start ?? DEFAULT_DYNAMIC_PORT_START;
  const reason = first.reason ?? 'unknown';
  const excludedRange = findPortRange(requested, system.excludedRanges);

  // 只数**真探测过**的候选。把"已知落在保留区间、直接跳过"的也计进预算的话，
  // 撞上一段上百个端口的保留区间就会在还没试过任何一个真候选时先耗尽额度。
  let probed = 0;
  for (const candidate of candidatePorts(requested, reason, dynamicStart)) {
    if (probed >= maxCandidates) break;
    // 已知的保留区间直接跳过，省掉一堆注定失败的 bind
    if (findPortRange(candidate, system.excludedRanges) !== null) continue;
    probed++;
    const result = await probe(candidate);
    if (!result.available) continue;

    const stable =
      reason === 'reserved' && requested >= dynamicStart && candidate < dynamicStart
        ? `——它在系统动态端口区间（${dynamicStart} 起）之外，不会再被系统随机征用`
        : '';
    return {
      changed: true,
      port: candidate,
      requested,
      reason,
      excludedRange,
      notice: `${describeReason(requested, reason, excludedRange)}，已自动改用 ${candidate}${stable}。`,
    };
  }

  throw new CoagentError(
    'precondition_failed',
    `${describeReason(requested, reason, excludedRange)}，且在 ${probed} 个候选端口里也没找到可用的替代端口。\n` +
      `请手工挑一个空闲端口，写进 ${options.configFile ?? configFilePath()} 的 ` +
      '`postgres.hostPort` 字段后重试。\n' +
      `排查提示：${WINDOWS_PORT_TROUBLESHOOTING}`,
    { details: { requested, reason, excludedRange, probed } },
  );
}

/**
 * Docker 的原始报错是不是"端口绑不上"。
 *
 * 避让之后仍可能撞上：探测与真正 `docker run` 之间存在时间差，而且 Docker 的端口代理
 * 与本进程 bind 并非同一条代码路径。认出来是为了把这句英文翻成能照做的中文，
 * 而不是把 `An attempt was made to access a socket in a way forbidden by its
 * access permissions` 原样糊到用户脸上。
 */
export function isPortBindFailure(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('forbidden by its access permissions') ||
    lower.includes('port is already allocated') ||
    lower.includes('address already in use') ||
    lower.includes('ports are not available') ||
    (lower.includes('bind') && lower.includes('permission denied'))
  );
}

/**
 * Docker 的原始报错是不是"容器名已被占用"。
 *
 * 单独认出来只有一个用途，但那个用途很要紧：创建失败后的自动清理**绝不能**在这种
 * 失败上执行——那个同名容器不是我们刚建的，删掉它等于删别人的东西。
 */
export function isContainerNameConflict(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes('is already in use by container') || lower.includes('conflict. the container name');
}
