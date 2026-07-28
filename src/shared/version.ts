import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 从 package.json 读版本号。
 *
 * 不写死常量，避免"改了 package.json 忘了改代码"。dist 与 src 两种运行形态下
 * package.json 都在上溯路径上，逐级往上找即可。
 */
function readVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) {
      try {
        return JSON.parse(fs.readFileSync(candidate, 'utf8')).version ?? '0.0.0';
      } catch {
        return '0.0.0';
      }
    }
    dir = path.dirname(dir);
  }
  return '0.0.0';
}

export const VERSION: string = readVersion();
