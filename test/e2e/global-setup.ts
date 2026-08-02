/**
 * 全局前置：确保 GUI 静态产物存在。
 *
 * 冒烟套打的是守护进程真实伺服的 dist/gui（与用户拿到的完全同一份），
 * 不起 Vite dev server——dev server 的中间层（HMR、代理）不在产品链路上。
 * 产物缺失时现场构建一次；已存在则不重建（并行开发时 gui/ 目录归别的
 * 实现者所有，冒烟套不主动碰它的构建）。
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');

export default function globalSetup(): void {
  const indexHtml = path.join(ROOT, 'dist', 'gui', 'index.html');
  if (fs.existsSync(indexHtml)) return;
  execSync('npm --prefix gui run build', { cwd: ROOT, stdio: 'inherit' });
}
