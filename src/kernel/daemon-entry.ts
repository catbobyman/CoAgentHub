/**
 * 守护进程入口。
 *
 * 由 `coagent daemon start` 以 detached 子进程方式拉起，stdout/stderr 已被父进程
 * 重定向到 ~/.coagenthub/logs/daemon.log。不要在这里往 stdout 打结构化数据——
 * 这个进程的输出全是日志。
 */
import { loadConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';
import { toCoagentError } from '../shared/errors.js';
import { startKernel } from './daemon.js';
import { VERSION } from '../shared/version.js';

async function main(): Promise<void> {
  const config = loadConfig();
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

main().catch((error) => {
  const coagentError = toCoagentError(error);
  const logger = createLogger();
  // 前置依赖类错误（Docker 没起）只打中文说明，不打堆栈——CLI 会把它转述给用户
  logger.error(`守护进程启动失败：${coagentError.message}`);
  if (coagentError.code === 'internal') {
    logger.error('内部错误详情', error);
  }
  process.exit(coagentError.exitCode);
});
