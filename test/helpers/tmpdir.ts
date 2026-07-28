import fs from 'node:fs';

/**
 * 删临时目录，容忍 Windows 的 EBUSY。
 *
 * 子进程的当前工作目录在 Windows 上是被句柄占着的，而"进程已退出"与"内核释放了
 * 那个句柄"之间有毫秒级的延迟。直接 rmSync 会偶发 EBUSY，把清理失败伪装成用例失败——
 * 排查起来还特别费劲，因为它只在跑得快的机器上偶尔出现。
 *
 * Node 的 rmSync 本身就带重试，这里只是把参数统一起来，免得每处各写一套。
 */
export function removeTempDir(dir: string | undefined): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch (error) {
    // 重试都用完还删不掉，就随它去：那是系统临时目录，操作系统会回收。
    // 把清理失败当成用例失败只会制造假红灯——被验的行为已经验完了。
    process.stderr.write(
      `（清理提示）临时目录 ${dir} 暂时删不掉，留给系统回收：${(error as Error).message}\n`,
    );
  }
}
