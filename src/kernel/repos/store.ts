import fs from 'node:fs';
import { CoagentError } from '../../shared/errors.js';
import { isFullyQualifiedAbsolutePath } from '../teams/paths.js';
import { validateYamlDoc } from '../teams/schema.js';
import { parseYaml } from '../teams/yaml.js';
import { SAFE_SEGMENT } from '../worktrees/service.js';
import { workspaceReposYamlSchema } from './schema.js';
import type { WorkspaceRepoAsset, WorkspaceRepoRegistry } from './types.js';

/**
 * Workspace 级仓库注册表（`~/.coagenthub/repos.yaml`）的装载（07 号票）。
 *
 * 纪律照团队域的装载（teams/store.ts），逐条对应：
 * - 严格 schema、未知键报错——teams/schema.ts 的 validateYamlDoc（判据一份）；
 * - 绝对路径强制——teams/paths.ts 的 isFullyQualifiedAbsolutePath（判据一份）；
 * - name 路径段合法性——worktrees/service.ts 的 SAFE_SEGMENT（判据一份）：
 *   name 最终会拼进 worktree 路径与分支名，中文/空格名在装载期就带行号报错；
 * - 重名报错，带行号；
 * - **文件不存在 = 空注册表，不抛错**（同"teams 根不存在 = 没有团队"）；
 * - 路径不存在不算校验失败，如实标 `exists`（与 TeamRepoAsset 同一口径）；
 * - 每次现读文件，没有缓存这一层——手改即生效。
 */

export function loadWorkspaceRepoRegistry(reposFile: string): WorkspaceRepoRegistry {
  let isFile = false;
  try {
    isFile = fs.lstatSync(reposFile).isFile();
  } catch (error) {
    const code = filesystemErrorCode(error);
    if (code !== 'ENOENT') {
      throw new CoagentError(
        'precondition_failed',
        `${reposFile} 无法检查（${code ?? '未知文件系统错误'}）。`,
        { details: { file: reposFile, filesystemCode: code }, cause: error },
      );
    }
    // ENOENT = 空注册表：一个仓库都还没注册是完全合法的开局
  }
  if (!isFile && fs.existsSync(reposFile)) {
    throw new CoagentError(
      'invalid_request',
      `${reposFile} 存在但不是一个普通文件。Workspace 仓库注册表应该是一个 YAML 文件。`,
      { details: { file: reposFile } },
    );
  }

  const repos: WorkspaceRepoAsset[] = [];
  const index = new Map<string, { path: string; line: number | null }>();
  if (isFile) {
    const lineNumbers = new Map<unknown, number>();
    const raw = parseYaml(fs.readFileSync(reposFile, 'utf8'), { file: reposFile, lines: lineNumbers });
    const doc = validateYamlDoc(workspaceReposYamlSchema, raw, reposFile);
    const rawEntries = (raw as { repos?: unknown[] }).repos ?? [];
    (doc.repos ?? []).forEach((repo, i) => {
      const line = lineNumbers.get(rawEntries[i]) ?? null;
      // name 最终会作为 repoName 拼进 worktree 路径与分支名，装载期就用同一份
      // 判据（worktrees/service.ts 的 SAFE_SEGMENT）拦下，而不是等 delegate 才炸
      if (!SAFE_SEGMENT.test(repo.name)) {
        throw new CoagentError(
          'invalid_request',
          `${reposFile}${line !== null ? ` 第 ${line} 行` : ''}：仓库名 "${repo.name}" 不能用作路径段：` +
            '只允许字母数字开头、由字母数字与 ._- 组成。' +
            '它会拼进 worktree 路径与分支名，放行特殊字符等于给路径逃逸开门。',
          { details: { file: reposFile, line, repo: repo.name } },
        );
      }
      if (index.has(repo.name)) {
        throw new CoagentError(
          'invalid_request',
          `${reposFile}${line !== null ? ` 第 ${line} 行` : ''}：仓库名 "${repo.name}" 重复。` +
            '注册表的全部理由是 name → 路径的唯一答案，重名就没有唯一答案了。',
          { details: { file: reposFile, line, repo: repo.name } },
        );
      }
      if (!isFullyQualifiedAbsolutePath(repo.path)) {
        throw new CoagentError(
          'invalid_request',
          `${reposFile} 里仓库 "${repo.name}" 的 path 不是完整绝对路径（${repo.path}）。` +
            '相对路径没有明确的基准点；Windows 的根相对路径还会继承 daemon 当前驱动器。' +
            '猜错的后果是 worktree 建到别的地方去。请写完整驱动器路径或 UNC 路径。',
          { details: { file: reposFile, repo: repo.name, path: repo.path } },
        );
      }
      index.set(repo.name, { path: repo.path, line });
      repos.push({
        name: repo.name,
        path: repo.path,
        description: repo.description ?? null,
        // 注册不失败,如实标注;建 worktree 时才硬失败(设计 §五结论 4)
        exists: fs.existsSync(repo.path),
      });
    });
  }

  return {
    file: reposFile,
    repos,
    findByName(name: string) {
      return index.get(name) ?? null;
    },
  };
}

function filesystemErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' ? error.code : null;
}
