import fs from 'node:fs';
import { resolveDataPaths } from '../../src/shared/paths.js';
import type { KernelCredential } from '../../src/kernel/api/auth.js';

/**
 * 测试用的内核本地凭据（23 号票）。
 *
 * REST/WS 面的 `auth` 是**必填**的（见 ApiServerOptions.auth：做成可选就等于给
 * "某次装配忘了传 → 整个面静默敞开"留门）。于是所有起 API 的测试都得给一份，
 * 统一从这里取——别在各文件里各造一个，那样"打 REST 要带凭据"这条纪律
 * 会退化成每个文件自己的约定。
 *
 * 令牌值刻意长得像真的（base64url、43 字符）：形态不同的假令牌会让
 * "长度不等直接判否"的比较路径在测试里永远走不到。
 */
export const TEST_KERNEL_TOKEN = 'coagenthub-test-kernel-token-AAAAAAAAAAAAAA';

/**
 * 假的令牌文件路径。
 *
 * 出现在鉴权失败文案里，因此它同时钉住"文案用的是**传进来的真实路径**、
 * 不是写死的 ~/.coagenthub"这条要求（25 号票记过这个毛病）。
 */
export const TEST_TOKEN_FILE = '/tmp/coagenthub-test/kernel-token';

export const TEST_AUTH: KernelCredential = {
  token: TEST_KERNEL_TOKEN,
  tokenFile: TEST_TOKEN_FILE,
};

/** 带上本地凭据的请求头。 */
export const AUTH_HEADER = { authorization: `Bearer ${TEST_KERNEL_TOKEN}` } as const;

/**
 * 带凭据的 fetch。
 *
 * 签名与 fetch 一致，测试里把 `fetch(` 换成 `authFetch(` 即可。
 * 调用方自己给的 headers 优先级更高——鉴权相关的负例测试要能覆盖掉这个头。
 */
export function authFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, headers: { ...AUTH_HEADER, ...(init.headers ?? {}) } });
}

/** 带凭据的 WebSocket 连接选项（`ws` 库支持自定义头）。 */
export const AUTH_WS_OPTIONS = { headers: { ...AUTH_HEADER } } as const;

/**
 * 读一个**真守护进程**在测试数据根里生成的令牌。
 *
 * 给起真进程的端到端用例用（它们的令牌是内核自己随机生成的，测试无从预知）。
 * 路径经 resolveDataPaths 取，不在测试里另拼一遍文件名——路径真相源只有一处
 * （见 shared/paths.ts）。
 */
export function readDaemonToken(dataRoot: string): string {
  const paths = resolveDataPaths({ env: { COAGENTHUB_HOME: dataRoot } });
  return fs.readFileSync(paths.kernelTokenFile, 'utf8').trim();
}

/** 打真守护进程的 REST，自动带上它自己那份令牌。 */
export function daemonFetch(
  dataRoot: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${readDaemonToken(dataRoot)}`,
      ...(init.headers ?? {}),
    },
  });
}
