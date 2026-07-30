import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { CoagentError } from './errors.js';
import type { DataPaths } from './paths.js';

/**
 * 内核 REST/WS 面的本地凭据（23 号票）。
 *
 * ## 它挡的是谁
 *
 * 不是网络上的外人（那由"只监听 127.0.0.1"挡住，SPEC §1.2），而是**这台机器上
 * 平台自己拉起来的 Agent 进程**。Agent 的 `--mcp-config` 里就写着内核的完整地址
 * （见 mcp/config.ts），它有 shell，`curl` 一下就能打 `/api/...`——而 SPEC §10 的
 * 三层分权是"看不见某个工具"式的分权，在网络层等于没有。加了这份凭据之后，
 * CLI/GUI 持有它、Agent 不持有，"顺手就能干"变成"必须主动去翻文件才能干"。
 *
 * ## 为什么没有环境变量覆写
 *
 * 这是刻意的缺失，不是漏了。Agent 子进程继承的是**守护进程的 process.env**
 * （见 adapters/spawn.ts），任何走环境变量的凭据都会被原封不动地发给每一个
 * Agent——那正是本票要防的事。凭据只有文件这一个载体。
 *
 * ## 与 per-Agent mcp token 的关系
 *
 * 两者互不相干、永不互换：`/mcp/<token>` 那条路继续用 Agent 各自的 mcp token
 * 自证身份（那是**身份**，不只是密码），本文件这一份是**人这一侧**的凭据。
 * 所以 kernel token 轮换（内核重装、文件丢失）不会影响任何在跑的 Agent。
 */

/** 令牌字节数。32 字节 = 256 bit，base64url 后 43 个字符。 */
export const KERNEL_TOKEN_BYTES = 32;

/** POSIX 上的目标权限：仅所有者可读写。 */
export const KERNEL_TOKEN_FILE_MODE = 0o600;

/**
 * 令牌的合法形态。
 *
 * 校验它的理由不是洁癖：文件被写坏一半（断电、被别的工具截断）时，
 * 剩下的半截同样"是个字符串"。不校验就会让内核拿着半截令牌上线，
 * 而 CLI 读到同一半截——两边一致，于是谁都不报错，直到某天两边不一致为止。
 * 认不出的内容一律当作"没有令牌"，重新生成。
 */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;

export function generateKernelToken(): string {
  return randomBytes(KERNEL_TOKEN_BYTES).toString('base64url');
}

export function looksLikeKernelToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/**
 * 文件权限收敛的结果。
 *
 * `hardened` 是**验证过的结论，不是尝试过的动作**——这一条是本票最容易出的错：
 * Windows 上 `fs.chmod` 会成功返回，但 NTFS 上它只映射到"只读"属性，ACL 一动不动。
 * 那正是本项目明令禁止的"设了没生效且不报错"。所以这里一律在动作之后**回读验证**，
 * 验不过就 hardened=false 并把实测情况写进 detail，由调用方如实报给用户。
 */
export interface FilePermissionReport {
  hardened: boolean;
  mechanism: 'posix-mode' | 'windows-acl' | 'none';
  /** 中文说明。hardened=false 时必须说清"实测是什么样"与"缺了什么"。 */
  detail: string;
}

/**
 * 从 `icacls <file>` 的输出里取出 ACE 的主体名列表。
 *
 * 纯函数、可单测。输出形态（首行带文件路径，其余行缩进续写）：
 *
 * ```text
 * D:\x\kernel-token NT AUTHORITY\SYSTEM:(I)(F)
 *                   BUILTIN\Administrators:(I)(F)
 *                   HOST\user:(I)(F)
 * 已成功处理 1 个文件; 处理 0 个文件时失败
 * ```
 *
 * 只认 `主体:(权限)` 这个形状，因此**不依赖 icacls 的语言**——末尾那句汇总行
 * 在中文/英文系统上写法不同，但它不含 `:(`，天然被滤掉。主体名本身可能含空格
 * （`NT AUTHORITY\SYSTEM`）与反斜杠，所以不能按空白切分。
 */
export function parseIcaclsPrincipals(output: string, filePath: string): string[] {
  const principals: string[] = [];
  for (const raw of output.split(/\r?\n/)) {
    // 首行以文件路径开头（icacls 原样回显传入的路径），剥掉它再解析
    const line = raw.toLowerCase().startsWith(filePath.toLowerCase())
      ? raw.slice(filePath.length)
      : raw;
    const match = /^\s*(\S.*?):\(/.exec(line);
    if (match?.[1] !== undefined) principals.push(match[1].trim());
  }
  return principals;
}

/** ACE 主体是不是当前用户（`HOST\user` / `DOMAIN\user` / 裸 `user` 都算）。 */
function isCurrentUser(principal: string, username: string): boolean {
  const tail = principal.slice(principal.lastIndexOf('\\') + 1);
  return tail.toLowerCase() === username.toLowerCase();
}

/** 跑一次 icacls，输出按 latin1 解码。 */
function runIcacls(args: string[]): { ok: boolean; output: string; failure: string } {
  // encoding 用 latin1 而不是 utf8：icacls 按控制台代码页输出（本机是 GBK），
  // 按 utf8 解会得到替换字符，而 latin1 逐字节映射、ASCII 部分永不失真——
  // 我们要比对的主体名尾段（用户名）恰恰是 ASCII。
  const result = spawnSync('icacls', args, { windowsHide: true, encoding: 'latin1' });
  if (result.error !== undefined) {
    return { ok: false, output: '', failure: `无法执行 icacls：${result.error.message}` };
  }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status !== 0) {
    return { ok: false, output, failure: `icacls 退出码 ${result.status}：${output.trim()}` };
  }
  return { ok: true, output, failure: '' };
}

/**
 * 把文件权限收敛到"只有当前用户能读写"。
 *
 * - POSIX：`chmod 0600` 后回读 st_mode 验证。
 * - Windows：`icacls /inheritance:r /grant:r "<user>:(F)"` —— 先断掉继承（用户目录
 *   下继承来的 ACE 实测包含别的组，本机 `%TEMP%` 上就有一个带 (M) 的第三方组），
 *   再只给当前用户完全控制。给 (F) 而不是 (R,W)：0600 的语义是"所有者说了算"，
 *   删除/改权限也在其中，而令牌轮换要能覆写与删除这个文件。
 *   动作之后一律回读 `icacls <file>` 验证**只剩一条 ACE 且是当前用户**。
 *
 * 收敛不成不抛错——那会让"权限没收住"升级成"内核起不来"，代价与收益不匹配。
 * 但它必须**如实回报**，由调用方打进启动日志与 /api/status（严禁假装做到）。
 */
export function hardenToOwnerOnly(filePath: string): FilePermissionReport {
  if (process.platform === 'win32') {
    const username = os.userInfo().username;
    const grant = runIcacls([filePath, '/inheritance:r', '/grant:r', `${username}:(F)`]);
    const verify = runIcacls([filePath]);
    if (!verify.ok) {
      return {
        hardened: false,
        mechanism: 'none',
        detail:
          `无法核实令牌文件 ${filePath} 的 ACL（${verify.failure || grant.failure}）。` +
          `该文件可能仍继承着目录的宽松权限，请手动确认只有你自己能读它。`,
      };
    }
    const principals = parseIcaclsPrincipals(verify.output, filePath);
    const onlyOwner = principals.length === 1 && isCurrentUser(principals[0]!, username);
    if (onlyOwner) {
      // 展示用的名字取自 os.userInfo() 而不是 ACE 原文：ACE 按控制台代码页编码
      // （本机是 GBK），而我们为了比对按 latin1 逐字节解——原样打进日志就是
      // "XUBOHANµÄPC\18092" 这种乱码。比对用 latin1、展示用 Node 给的名字。
      return {
        hardened: true,
        mechanism: 'windows-acl',
        detail: `已断开继承并只授予当前用户（${username}）完全控制`,
      };
    }
    return {
      hardened: false,
      mechanism: 'none',
      detail:
        `令牌文件 ${filePath} 的 ACL 收敛未生效，实测仍有这些主体可访问：` +
        `${principals.join('、') || '(icacls 输出无法解析)'}` +
        `（主体名的非 ASCII 部分可能因控制台代码页显示为乱码，` +
        `用 \`icacls "${filePath}"\` 看原样输出）。` +
        (grant.ok ? '' : `收敛命令本身失败：${grant.failure}。`),
    };
  }

  // chmod 与回读**一起**放在 try 里：回读也会抛（文件刚被删、EIO、网络盘），
  // 而漏在外面的那一次 statSync 会一路冒到 startKernel，把"权限没收住"
  // 升级成"内核起不来"——正是本函数开头那句承诺不做的事。
  let mode: number;
  try {
    fs.chmodSync(filePath, KERNEL_TOKEN_FILE_MODE);
    mode = fs.statSync(filePath).mode & 0o777;
  } catch (error) {
    return {
      hardened: false,
      mechanism: 'none',
      detail: `收敛文件权限失败：${(error as Error).message}`,
    };
  }
  if (mode === KERNEL_TOKEN_FILE_MODE) {
    return { hardened: true, mechanism: 'posix-mode', detail: '文件权限 0600（仅当前用户可读写）' };
  }
  return {
    hardened: false,
    mechanism: 'none',
    detail:
      `chmod 0600 之后实测权限仍是 0${mode.toString(8)}` +
      `（文件系统可能不支持 POSIX 权限位，例如挂在 exFAT/网络盘上的家目录）。`,
  };
}

export interface EnsuredKernelToken {
  token: string;
  /** 令牌文件的真实路径。错误文案一律用这一份，不要写死 ~/.coagenthub。 */
  file: string;
  /** 本次是否新生成（首启、内核重装、文件丢失或被写坏都会是 true） */
  created: boolean;
  permission: FilePermissionReport;
}

/** 读令牌文件；不存在 / 空 / 形态不对都返回 null。 */
function readTokenFile(filePath: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const token = raw.trim();
  return looksLikeKernelToken(token) ? token : null;
}

/**
 * 保证令牌存在，返回它。**幂等**：已有就原样沿用，不轮换。
 *
 * 不每次启动都换的理由：换了不会影响任何在跑的 Agent（它们用 mcp token），
 * 但会让"用户开着的另一个终端里正在跑的 `coagent watch`"当场掉线并报鉴权失败。
 * 令牌只在真的没有时才生成——这也正是"内核重装 / 文件丢失能自愈"那条验收。
 *
 * 权限收敛**每次启动都做一遍**：文件可能是从备份里恢复的、或被用户拷来拷去过，
 * 那种文件带着的是源位置的权限。
 */
export function ensureKernelToken(paths: DataPaths): EnsuredKernelToken {
  const file = paths.kernelTokenFile;
  fs.mkdirSync(paths.root, { recursive: true });

  const existing = readTokenFile(file);
  if (existing !== null) {
    return { token: existing, file, created: false, permission: hardenToOwnerOnly(file) };
  }

  const token = generateKernelToken();
  // 先建**空**文件、收权限、最后才写内容。Windows 上没有"以指定 ACL 原子创建文件"
  // 的手段（fs 的 mode 参数在 NTFS 上只映射到只读属性），若一上来就把令牌写进去，
  // 就存在一个"秘密已落盘、ACL 还是继承来的那份宽松权限"的窗口。
  // wx 同时兼作并发首启的互斥：拿到 EEXIST 的一方去读赢家写的那份。
  try {
    fs.writeFileSync(file, '', { mode: KERNEL_TOKEN_FILE_MODE, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new CoagentError('internal', `无法创建内核令牌文件 ${file}`, {
        details: { tokenFile: file },
        cause: error,
      });
    }
    const winner = readTokenFile(file);
    if (winner !== null) {
      return { token: winner, file, created: false, permission: hardenToOwnerOnly(file) };
    }
    // 文件在但没有可用内容（上一次写到一半，或并发的赢家还没写完）：由本次接管。
  }

  const permission = hardenToOwnerOnly(file);
  fs.writeFileSync(file, `${token}\n`, { mode: KERNEL_TOKEN_FILE_MODE });
  // 写完**回读一次，以盘上那份为准**。这是并发首启那条窄路的收口：wx 只挡住了
  // "两个都去建"，挡不住"两个都撞上一个内容不可用的残文件、于是都接管"。
  // 不回读的话，输的那一方会拿着一个盘上没有的令牌上线——内核与 CLI 从此对不上，
  // 症状是永远的 401 且毫无线索。回读之后 "文件是唯一真相" 对两边同时成立
  // （CLI 本来就每次重读文件）。
  const onDisk = readTokenFile(file);
  return { token: onDisk ?? token, file, created: true, permission };
}

/**
 * 客户端侧读取令牌（CLI / 将来的 GUI 后端）。
 *
 * 读不到不返回 null 而是抛一个**能自诊断**的错误：调用到这里时守护进程已经确认
 * 在跑（见 cli/index.ts 的 connectToKernel），所以"文件不在"不是正常状态，
 * 而是一个具体故障——多半是数据根被改过（COAGENTHUB_HOME）或文件被手动删了。
 */
export function readKernelTokenOrThrow(paths: DataPaths): string {
  const token = readTokenFile(paths.kernelTokenFile);
  if (token !== null) return token;
  // 码是 precondition_failed 而不是 unauthorized：按 shared/errors.ts 里 22 号票
  // 定的分界，**要人去环境里动手的**（文件不在、目录不对）归 precondition_failed；
  // unauthorized 说的是"内核认了你的凭据但不认账"。分对了退出码才有意义——
  // 脚本看到 7 知道是环境没就绪（跑一次 daemon restart 就好），看到 2 会以为是自己命令写错了。
  throw new CoagentError(
    'precondition_failed',
    `读不到内核本地凭据：${paths.kernelTokenFile}\n` +
      `这个文件由守护进程在启动时生成，CLI 靠它访问内核 REST 面。可能的原因：\n` +
      `  · 它被删了或被写坏了 —— 执行 \`coagent daemon restart\` 让内核重新生成（在跑的 Agent 不受影响）；\n` +
      `  · 数据根与守护进程不一致 —— 本次用的是 ${paths.root}，` +
      `检查环境变量 COAGENTHUB_HOME 在两边是否相同。`,
    { details: { tokenFile: paths.kernelTokenFile, dataRoot: paths.root } },
  );
}

/** 只读一下、不抛错的版本；给"没有令牌也要能继续"的路径用（如强杀兜底的停机）。 */
export function readKernelTokenOrNull(paths: DataPaths): string | null {
  return readTokenFile(paths.kernelTokenFile);
}

/**
 * 把令牌拼成请求头。**客户端这一侧唯一的拼装点。**
 *
 * 与服务端 `judgeKernelAuth` 是同一条纪律的两半：那边只有一个判据，这边只有一个
 * 拼装点。三处客户端（REST 客户端、WS 订阅、停机请求）各写一遍 `Bearer ${token}`
 * 的代价不是难看，而是 SPEC §1.3 已经写明将来 GUI 要换载体（cookie / 一次性 ticket）
 * ——换的时候必须一处全改，漏一处的症状是"某条路径悄悄还在用旧载体"。
 */
export function kernelAuthHeader(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}
