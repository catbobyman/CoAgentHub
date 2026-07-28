/**
 * 守护进程入口。
 *
 * 由 `coagent daemon start` 以 detached 子进程方式拉起，stdout/stderr 已被父进程
 * 重定向到 ~/.coagenthub/logs/daemon.log。不要在这里往 stdout 打结构化数据——
 * 这个进程的输出全是日志。
 */
import fs from 'node:fs';
import { bootstrapConfig, loadConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';
import { toCoagentError } from '../shared/errors.js';
import { startKernel } from './daemon.js';
import { VERSION } from '../shared/version.js';

async function main(): Promise<void> {
  // 必须用 bootstrapConfig：口令要先落盘再拿去建容器，否则容器会被兜底口令初始化，
  // 之后就再也连不上了（见 shared/config.ts 的注释）。
  const config = bootstrapConfig();
  const logger = createLogger({ level: config.logLevel });

  logger.info(`CoAgenthub 守护进程启动中（版本 ${VERSION}，pid ${process.pid}）`);

  const kernel = await startKernel({
    config,
    version: VERSION,
    logger,
    externalPostgresUrl: process.env.COAGENTHUB_PG_URL,
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`收到 ${signal}，开始优雅停机`);
    kernel
      .stop()
      .then(() => process.exit(0))
      .catch((error) => {
        logger.error('停机过程出错', error);
        process.exit(1);
      });
  };

  // Windows 上 Node 会把控制台事件映射成 SIGINT/SIGBREAK；
  // 真正的强杀走 daemon stop 的 HTTP 优雅停机路径，这里是兜底。
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
    process.on(signal, () => shutdown(signal));
  }

  process.on('uncaughtException', (error) => {
    logger.error('未捕获异常', error);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('未处理的 Promise 拒绝', reason);
  });
}

/**
 * 把启动失败原因结构化地交接给 CLI。
 *
 * 为什么不让 CLI 去解析日志：错误文案可以是多行的（比如拉镜像失败要列几条处置
 * 建议），按行 grep 日志只会截到第一行，用户看到半句话。写一个小 JSON 文件
 * 既保住完整文案，也保住 code —— CLI 据此给出稳定退出码，不必靠猜。
 */
function writeStartupError(error: ReturnType<typeof toCoagentError>): void {
  try {
    const paths = loadConfig().paths;
    fs.mkdirSync(paths.root, { recursive: true });
    fs.writeFileSync(
      paths.daemonStartErrorFile,
      JSON.stringify(
        {
          code: error.code,
          message: error.message,
          details: error.details ?? null,
          pid: process.pid,
          ts: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
    );
  } catch {
    // 交接文件写不出来也不能盖掉真正的启动错误；CLI 会回落到读日志
  }
}

main().catch((error) => {
  const coagentError = toCoagentError(error);
  const logger = createLogger();
  // 前置依赖类错误（Docker 没起）只打中文说明，不打堆栈——CLI 会把它转述给用户
  logger.error(`守护进程启动失败：${coagentError.message}`);
  if (coagentError.code === 'internal') {
    logger.error('内部错误详情', error);
  }
  writeStartupError(coagentError);
  process.exit(coagentError.exitCode);
});
