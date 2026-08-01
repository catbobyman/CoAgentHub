import fs from 'node:fs';
import path from 'node:path';
import { CoagentError, toCoagentError } from '../../shared/errors.js';
import {
  assertMembersConsistent,
  assertTeamName,
  reposYamlSchema,
  teamYamlSchema,
  validateYamlDoc,
  type TeamYamlDoc,
} from './schema.js';
import type {
  BrokenTeamAsset,
  TeamAsset,
  TeamMemberAsset,
  TeamRepoAsset,
  WorkspaceRepoLookup,
} from './types.js';
import { isFullyQualifiedAbsolutePath } from './paths.js';
import { parseYaml, stringifyYaml } from './yaml.js';

/**
 * 团队目录的读写（05 号票；SPEC §9.1：团队 = 文件目录资产）。
 *
 * ## 文件就是真相，所以这里没有缓存
 *
 * 每次 `load` 都重新读盘、重新校验（票上第 1 条：**手改文件即生效**）。
 * 加一层缓存立刻要回答"什么时候失效"，而答错的症状是：用户改了 team.yaml、
 * 重启 Agent，行为还是旧的，且没有任何报错。三到十个团队、每个几 KB 的规模下
 * 这点 I/O 完全不值得换那个风险。
 *
 * ## 写入侧刻意很窄
 *
 * 只有"建团队目录"、"改成员名单"、"写身份提示词骨架"三件事，而且**都不覆盖已有
 * 内容**（建目录遇到已存在直接报冲突，写提示词骨架遇到已存在就跳过）。
 * 团队目录里可能有用户自己的 git 历史、自己加的文件——内核不该有一个"整份重写"
 * 的入口。
 */

export const TEAM_YAML = 'team.yaml';
export const REPOS_YAML = 'repos.yaml';
export const PROMPTS_DIR = 'prompts';

/** 成员没写 `prompt:` 时的默认身份提示词路径。 */
export const defaultPromptFile = (memberName: string): string =>
  `${PROMPTS_DIR}/${memberName}.md`;

export function teamDirOf(teamsRoot: string, name: string): string {
  return path.join(teamsRoot, assertTeamName(name));
}

/**
 * 列出团队目录名。
 *
 * 只认目录，跳过点开头的（`.git` 就在其中——团队目录本身可 git 管理，
 * 而 teams 根下也可能有人放一个仓库）。**没有 limit**：遍历必须能走完
 * （本项目栽过四次，提交 b432014）。
 */
export function listTeamNames(teamsRoot: string): string[] {
  if (!fs.existsSync(teamsRoot)) return [];
  return fs
    .readdirSync(teamsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * 读一个团队目录。任何一处不合规都抛 CoagentError，**不返回半份资产**。
 *
 * 半份资产是最坏的形态：一个成员的身份提示词读不到时，返回"这个成员没有身份"
 * 会让它带着空身份被实例化出来，行为退化成一个通用 Worker，而人看不出区别。
 */
export function loadTeamAsset(
  teamsRoot: string,
  name: string,
  workspace: WorkspaceRepoLookup | null = null,
): TeamAsset {
  const teamName = assertTeamName(name);
  const dir = path.join(teamsRoot, teamName);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    // 可用的团队要**列在错误里**，不能只说"用 `coagent team list` 看看"：
    // 这条错误的主要读者之一是 Manager（它 spawn_worker 时写错了团队名），
    // 而 Manager 跑不了 CLI 命令、也没有"列团队"的工具。只给它一句它执行不了的
    // 建议，等于让它卡在这儿或者开始瞎猜名字。
    const available = listTeamNames(teamsRoot);
    throw new CoagentError(
      'not_found',
      `找不到团队 "${teamName}"（期望目录 ${dir}）。` +
        (available.length > 0
          ? `当前可用的团队：${available.join('、')}。`
          : '当前一个团队都没有——人可以用 `coagent team create <名字>` 建一个。'),
      { details: { team: teamName, dir, available } },
    );
  }

  const teamYamlPath = path.join(dir, TEAM_YAML);
  if (!fs.existsSync(teamYamlPath)) {
    throw new CoagentError(
      'invalid_request',
      `团队目录 ${dir} 里没有 ${TEAM_YAML}。团队的成员名单就在这个文件里，缺了它这个目录不是一个团队。`,
      { details: { team: teamName, file: teamYamlPath } },
    );
  }

  const doc = validateYamlDoc(
    teamYamlSchema,
    parseYaml(readTextFile(teamYamlPath), { file: teamYamlPath }),
    teamYamlPath,
  );
  if (doc.name !== undefined && doc.name.trim() !== teamName) {
    throw new CoagentError(
      'invalid_request',
      `${teamYamlPath} 里写着 name: ${doc.name}，但它所在的目录叫 ${teamName}。` +
        '两处不一致时平台不猜哪个对——把 name 改成与目录同名，或者干脆删掉这一行（目录名就是团队名）。',
      { details: { file: teamYamlPath, declared: doc.name, dir: teamName } },
    );
  }
  assertMembersConsistent(doc.members, teamYamlPath);

  const members: TeamMemberAsset[] = doc.members.map((member) =>
    loadMember(dir, teamName, member),
  );

  const reposYamlPath = path.join(dir, REPOS_YAML);
  const hasRepos = fs.existsSync(reposYamlPath);
  const repos: TeamRepoAsset[] = hasRepos ? loadRepos(reposYamlPath, workspace) : [];

  return {
    name: teamName,
    dir,
    title: doc.title ?? teamName,
    description: doc.description ?? null,
    members,
    repos,
    files: {
      teamYaml: teamYamlPath,
      reposYaml: hasRepos ? reposYamlPath : null,
      promptsDir: path.join(dir, PROMPTS_DIR),
    },
  };
}

function loadMember(
  dir: string,
  teamName: string,
  member: TeamYamlDoc['members'][number],
): TeamMemberAsset {
  const promptFile = (member.prompt ?? defaultPromptFile(member.name)).replace(/\\/g, '/');
  const absolute = path.resolve(dir, promptFile);
  // 提示词路径来自用户手写的文件，必须挡住 `../` 逃逸：团队目录是可分享资产，
  // 一份带 `prompt: ../../../.ssh/id_rsa` 的模板会把内核变成任意文件读取器。
  const relative = path.relative(dir, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new CoagentError(
      'invalid_request',
      `成员 "${member.name}" 的 prompt 指到了团队目录之外（${promptFile}）。` +
        '身份提示词必须放在团队目录里——团队要能整体拷走才叫可携带资产。',
      { details: { team: teamName, member: member.name, prompt: promptFile } },
    );
  }
  if (!fs.existsSync(absolute)) {
    throw new CoagentError(
      'invalid_request',
      `成员 "${member.name}" 的身份提示词文件不存在：${absolute}。` +
        '身份层是三层提示词的第二层（SPEC §9.2），缺了它这个成员会带着空身份被起出来，' +
        '行为退化成一个通用 Worker 而人看不出区别。请创建这个文件，或在 team.yaml 里改 prompt 指向别处。',
      { details: { team: teamName, member: member.name, file: absolute } },
    );
  }

  return {
    name: member.name,
    role: member.role,
    vendor: member.vendor,
    model: member.model ?? null,
    promptFile,
    identityPrompt: readTextFile(absolute),
    description: member.description ?? null,
    mcpServers: (member.mcpServers ?? []).map((server) => ({
      name: server.name,
      type: 'http' as const,
      url: server.url,
    })),
  };
}

/**
 * 读一份团队 repos.yaml，逐条解析成 TeamRepoAsset。
 *
 * ## path 可选化的三分支（07 号票，设计文档 07 §五结论 3）
 *
 * - 只写 `name` → 去 Workspace 注册表（{@link WorkspaceRepoLookup}）查，查不到报错，
 *   错误里同时指出团队文件与注册表文件——人的下一步动作就在那两个文件里；
 * - 写了 `path` → 就地声明，等价于"这个团队私有地认得这个仓库"，行为与 05 号票一致；
 * - 写了 `path`、注册表里又有**同名不同路径**的条目 → 报错不猜，附两处文件与行号
 *   （与 team.yaml 的 name ≠ 目录名同一条纪律：可携带资产两处不一致，最可能就是
 *   只改了一处）。
 *
 * `workspace` 为 null 表示调用方没有装配注册表：此时含 name-only 条目的文件会直接
 * 报"装配缺口"，而不是静默跳过解析——必填优于可选，缺了要响。
 */
function loadRepos(file: string, workspace: WorkspaceRepoLookup | null): TeamRepoAsset[] {
  const lineNumbers = new Map<unknown, number>();
  const raw = parseYaml(readTextFile(file), { file, lines: lineNumbers });
  const doc = validateYamlDoc(reposYamlSchema, raw, file);
  // zod 校验过后 raw 的形态已定；行号挂在 raw 的对象上（zod 产出的对象是新的）
  const rawEntries = (raw as { repos?: unknown[] }).repos ?? [];
  const lineOf = (index: number): number | null => lineNumbers.get(rawEntries[index]) ?? null;
  const seen = new Set<string>();
  return (doc.repos ?? []).map((repo, index) => {
    if (seen.has(repo.name)) {
      throw new CoagentError('invalid_request', `${file} 里仓库名 "${repo.name}" 重复。`, {
        details: { file, repo: repo.name },
      });
    }
    seen.add(repo.name);

    const registered = workspace?.findByName(repo.name) ?? null;
    let resolvedPath: string;
    if (repo.path !== undefined) {
      if (!isFullyQualifiedAbsolutePath(repo.path)) {
        throw new CoagentError(
          'invalid_request',
          `${file} 里仓库 "${repo.name}" 的 path 不是完整绝对路径（${repo.path}）。` +
            '相对路径没有明确的基准点；Windows 的根相对路径还会继承 daemon 当前驱动器。' +
            '猜错的后果是 worktree 建到别的地方去。请写完整驱动器路径或 UNC 路径。',
          { details: { file, repo: repo.name, path: repo.path } },
        );
      }
      if (registered !== null && !sameRepoPath(registered.path, repo.path)) {
        const teamLine = lineOf(index);
        throw new CoagentError(
          'invalid_request',
          `${file}${teamLine !== null ? ` 第 ${teamLine} 行` : ''}：仓库 "${repo.name}" 的 path 是 ${repo.path}，` +
            `但 Workspace 注册表 ${workspace!.file}${registered.line !== null ? ` 第 ${registered.line} 行` : ''}` +
            ` 注册的同名仓库在 ${registered.path}。两处不一致时平台不猜哪个对——` +
            '团队目录与注册表都是可携带资产，同名不同路径最可能就是只改了一处。' +
            '把两边改成同一个路径，或者给团队这条登记换个名字。',
          {
            details: {
              file,
              line: teamLine,
              repo: repo.name,
              teamPath: repo.path,
              registryFile: workspace!.file,
              registryLine: registered.line,
              registryPath: registered.path,
            },
          },
        );
      }
      resolvedPath = repo.path;
    } else {
      if (workspace === null) {
        throw new CoagentError(
          'invalid_request',
          `${file} 里仓库 "${repo.name}" 只写了 name，要去 Workspace 注册表查路径，` +
            '但本次装载没有提供注册表——这是装配缺口，不是配置错误。' +
            '调用方要么传入注册表（repos 域的 loadWorkspaceRepoRegistry），' +
            '要么这份团队资产就不能含 name-only 条目。',
          { details: { file, repo: repo.name } },
        );
      }
      if (registered === null) {
        const teamLine = lineOf(index);
        throw new CoagentError(
          'invalid_request',
          `${file}${teamLine !== null ? ` 第 ${teamLine} 行` : ''}：仓库 "${repo.name}" 只写了 name，` +
            `要去 Workspace 注册表查路径，但 ${workspace.file} 里没有这个名字的注册。` +
            '请在注册表里补一条同名条目，或在团队这条登记里直接写 path。',
          { details: { file, line: teamLine, repo: repo.name, registryFile: workspace.file } },
        );
      }
      resolvedPath = registered.path;
    }

    return {
      name: repo.name,
      path: resolvedPath,
      description: repo.description ?? null,
      // 路径不存在**不算校验失败**：模板拷到新机器时仓库多半还没克隆。
      // 但要如实标出来，`team show` 会显示它，07 号票建 worktree 时才硬失败。
      exists: fs.existsSync(resolvedPath),
    };
  });
}

/**
 * 两处登记的仓库路径是不是指向同一个仓库。
 *
 * 只做到 `path.resolve` 的词法归一，**不 realpath**：注册时仓库可能尚未克隆
 * （路径不存在不算校验失败），而 realpath 对不存在的路径直接失败。Windows 上
 * 忽略大小写——NTFS 默认大小写不敏感，同一路径两种写法不该被当成"不一致"；
 * 判据只有这一份，loadRepos 的同名不同路径检查与 repos 域的管辖归属共用。
 */
export function sameRepoPath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * 读全部团队。读不进来的**不跳过**，原样报进 `broken`。
 *
 * 跳过的症状是"我明明建了这个团队，list 里没有"，而人无从知道是哪一行写错了。
 */
export function loadAllTeamAssets(
  teamsRoot: string,
  workspace: WorkspaceRepoLookup | null = null,
): {
  teams: TeamAsset[];
  broken: BrokenTeamAsset[];
} {
  const teams: TeamAsset[] = [];
  const broken: BrokenTeamAsset[] = [];
  for (const name of listTeamNames(teamsRoot)) {
    try {
      teams.push(loadTeamAsset(teamsRoot, name, workspace));
    } catch (error) {
      const coagent = toCoagentError(error);
      broken.push({
        name,
        dir: path.join(teamsRoot, name),
        code: coagent.code,
        message: coagent.message,
      });
    }
  }
  return { teams, broken };
}

/**
 * 只读各团队的仓库注册表。它故意不经 {@link loadTeamAsset}：成员名单或
 * 身份提示词读坏，不代表同目录下的 repos.yaml 就不再声明管辖边界。
 */
export function loadAllTeamRepositoryAssets(
  teamsRoot: string,
  workspace: WorkspaceRepoLookup | null = null,
): {
  teams: Array<{ name: string; repos: TeamRepoAsset[] }>;
  broken: BrokenTeamAsset[];
} {
  const teams: Array<{ name: string; repos: TeamRepoAsset[] }> = [];
  const broken: BrokenTeamAsset[] = [];
  for (const name of listTeamNames(teamsRoot)) {
    const dir = path.join(teamsRoot, name);
    const file = path.join(dir, REPOS_YAML);
    try {
      fs.lstatSync(file);
    } catch (error) {
      if (filesystemErrorCode(error) === 'ENOENT') {
        teams.push({ name, repos: [] });
        continue;
      }
      const code = filesystemErrorCode(error);
      broken.push({
        name,
        dir,
        code: 'precondition_failed',
        message: `${file} 无法检查（${code ?? '未知文件系统错误'}）。`,
      });
      continue;
    }
    try {
      teams.push({ name: assertTeamName(name), repos: loadRepos(file, workspace) });
    } catch (error) {
      const coagent =
        error instanceof CoagentError
          ? error
          : new CoagentError(
              'precondition_failed',
              `${file} 无法读取（${filesystemErrorCode(error) ?? '未知文件系统错误'}）。`,
              { cause: error },
            );
      broken.push({ name, dir, code: coagent.code, message: coagent.message });
    }
  }
  return { teams, broken };
}

function filesystemErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' ? error.code : null;
}

// ---------------------------------------------------------------------------
// 写入侧
// ---------------------------------------------------------------------------

export interface WriteTeamInput {
  name: string;
  title: string;
  description: string | null;
  members: TeamYamlDoc['members'];
  repos?: Array<{ name: string; path: string; description?: string | null }>;
  /** 成员名 → 身份提示词正文。已存在的文件**不覆盖** */
  prompts?: Record<string, string>;
}

/** 建团队目录骨架。目录已存在直接报冲突——绝不覆盖任何现有内容。 */
export function createTeamDir(teamsRoot: string, input: WriteTeamInput): string {
  const name = assertTeamName(input.name);
  const dir = path.join(teamsRoot, name);
  if (fs.existsSync(dir)) {
    throw new CoagentError(
      'conflict',
      `团队 "${name}" 已经存在（${dir}）。团队目录里可能有你自己的内容，平台不覆盖它——` +
        '要改成员名单请用 `coagent team add|remove`，要另起一个请换个名字。',
      { details: { team: name, dir } },
    );
  }
  fs.mkdirSync(path.join(dir, PROMPTS_DIR), { recursive: true });
  writeTeamYaml(dir, input);
  if (input.repos !== undefined) writeReposYaml(dir, input.repos);
  for (const [member, text] of Object.entries(input.prompts ?? {})) {
    writePromptIfAbsent(dir, defaultPromptFile(member), text);
  }
  return dir;
}

/** 覆写 team.yaml（成员名单是内核维护的那一份）。 */
export function writeTeamYaml(dir: string, input: WriteTeamInput): void {
  const doc: Record<string, unknown> = {
    name: input.name,
    title: input.title,
    ...(input.description !== null ? { description: input.description } : {}),
    members: input.members.map((member) => ({
      name: member.name,
      role: member.role,
      vendor: member.vendor,
      ...(member.model !== undefined && member.model !== null ? { model: member.model } : {}),
      ...(member.prompt !== undefined ? { prompt: member.prompt } : {}),
      ...(member.description !== undefined && member.description !== null
        ? { description: member.description }
        : {}),
      ...(member.mcpServers !== undefined && member.mcpServers.length > 0
        ? { mcpServers: member.mcpServers }
        : {}),
    })),
  };
  fs.writeFileSync(path.join(dir, TEAM_YAML), stringifyYaml(doc), 'utf8');
}

export function writeReposYaml(
  dir: string,
  repos: ReadonlyArray<{ name: string; path: string; description?: string | null }>,
): void {
  const doc = {
    repos: repos.map((repo) => ({
      name: repo.name,
      path: repo.path,
      ...(repo.description !== undefined && repo.description !== null
        ? { description: repo.description }
        : {}),
    })),
  };
  fs.writeFileSync(path.join(dir, REPOS_YAML), stringifyYaml(doc), 'utf8');
}

/** 写身份提示词骨架。**已存在就一个字都不动**——那是模板作者的内容。 */
export function writePromptIfAbsent(dir: string, promptFile: string, text: string): boolean {
  const absolute = path.resolve(dir, promptFile);
  if (fs.existsSync(absolute)) return false;
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text, 'utf8');
  return true;
}

/** 读文本文件并去掉 BOM——Windows 上记事本存出来的文件带 BOM。 */
function readTextFile(file: string): string {
  const text = fs.readFileSync(file, 'utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
