import path from 'node:path';

/**
 * 路径必须不借用 daemon 的 cwd 或当前驱动器才能定位。
 *
 * Node 在 Windows 上会把 `\repo` 与 `/repo` 也判为 absolute，但它们仍会
 * 继承当前驱动器。因此 Windows 只接受完整驱动器路径或 UNC 路径。
 */
export function isFullyQualifiedAbsolutePath(value: string): boolean {
  if (!path.isAbsolute(value)) return false;
  if (process.platform !== 'win32') return true;

  const normalized = value.replace(/\//g, '\\');
  if (normalized.startsWith('\\\\.\\')) return false;
  if (normalized.startsWith('\\\\?\\')) {
    const namespaced = normalized.slice(4);
    return (
      /^[A-Za-z]:\\/.test(namespaced) ||
      /^UNC\\[^\\]+\\[^\\]+(?:\\|$)/i.test(namespaced)
    );
  }
  return /^[A-Za-z]:\\/.test(normalized) || /^\\\\[^\\]+\\[^\\]+(?:\\|$)/.test(normalized);
}

/**
 * 已经 realpath/resolve 的两条本机路径之间的边界判定。
 *
 * 比较故意区分大小写：普通 Windows 卷上 realpath 会先把别名统一成
 * 文件系统实际 casing；启用 per-directory case sensitivity 的卷则必须保留
 * `Repo` / `repo` 两个不同身份。`path.relative` 在 Windows 上会自带忽略大小写，
 * 不能用于这个已验证身份的比较。
 */
export function canonicalPathContains(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const boundary = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(boundary);
}
