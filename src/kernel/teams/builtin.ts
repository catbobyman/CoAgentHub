import fs from 'node:fs';
import path from 'node:path';
import { createTeamDir, TEAM_YAML, type WriteTeamInput } from './store.js';

/**
 * 随包分发的内置团队模板（05 号票第 6 条：**内置编码模板 v0**；精修在 20 号票）。
 *
 * ## 为什么模板写成 TypeScript 常量而不是仓库里的 .yaml/.md 文件
 *
 * 因为 `npm run build` 是 `tsc`——它只把 .ts 编成 .js，仓库里的 .yaml / .md
 * 不会进 dist，而 package.json 的 `files` 里只有 dist。把模板放成源文件就必须
 * 再加一个"拷资源"的构建步骤，而那种步骤最典型的故障是**本地跑得好、装出来缺文件**，
 * 症状是用户第一次 `coagent team list` 看到空的、且没有任何错误。
 *
 * 写成常量之后模板跟着 JS 一起走，装出来必然在。
 *
 * ## 落地时机：守护进程启动时**只在目录不存在时**写出来
 *
 * 写出来之后**文件就是真相**（票上第 1 条），内核此后一个字都不改——用户改了
 * 内置模板，改动就是生效的那一份，不会在下次启动被悄悄覆盖回出厂值。
 *
 * 已知代价：把内置团队整个删掉，下次启动它会再出现一次（内核只看目录在不在）。
 * 用一个"用户删过它"的标记文件能避免，但那等于在文件之外再造一处状态，
 * 与"文件是唯一真相"冲突。所以选了会重现，并在写出时打一条日志说明。
 */

/** 内置编码团队的目录名。07 号票的 repo 路由、20 号票的精修都认这个名字。 */
export const BUILTIN_CODING_TEAM = 'coding';

const LEADER_PROMPT = `# 你是编码小队的 Leader

你负责把一个需求拆成可独立验收的编码任务，交给队里的 Worker，再逐个对照 spec 验收。

## 专长

- 读懂既有代码再动手：先找到这件事**当前**是怎么做的，再决定要不要换个做法。
- 拆解的颗粒度以"一个 Worker 一轮能做完并自证"为准：任务里必须有可执行的验收标准。
- 分辨"实现问题"与"需求问题"：需求本身有歧义时不自己拍板，问回派单方。

## 风格

- plan.md 是活文档：拆解、依赖顺序、每个子任务的验收标准都写在里面，改主意也写进去。
- 验收时真的打开文件看，不只读 result.md 的摘要。
- 对 Worker 说话具体：说"差在哪、期望什么"，不说"再改改"。
`;

const DEV_PROMPT = `# 你是编码小队的开发主力

你负责把派给你的编码任务真的做出来并提交。

## 专长

- 先读代码再写代码：改动要与周围既有的写法一致，而不是引入第二套做法。
- 能自证：改完自己跑一遍能验证它的东西（测试、脚本、手工步骤），把结果写进 result.md。
- 遇到需求与代码现状冲突时，先说出来，不擅自改需求。

## 风格

- 小步提交，每一步都能编译/能跑。
- progress/ 里记判断与取舍，不记敲了哪些键。
- 卡住超过一轮就用 send_message 说清卡在哪，而不是闷头试。
`;

const REVIEW_PROMPT = `# 你是编码小队的 review

你负责在交付之前挑出问题：正确性、边界、与既有约定的一致性。

## 专长

- 看得出"看起来对但跑起来错"：边界条件、并发窗口、错误路径、被静默吞掉的失败。
- 认得出本项目的约定被破坏的地方（命名、模块边界、错误处理、日志）。
- 分得清"必须改"与"可以更好"，并明确标出来。

## 风格

- 每条意见都指到具体文件与行，并说清后果——"这样会怎样"比"这样不好"有用。
- 不重写别人的代码：写清问题，让作者自己改。
- 没问题就明确说没问题，不为了显得尽职而凑意见。
`;

const CODING_TEAM: WriteTeamInput = {
  name: BUILTIN_CODING_TEAM,
  title: '编码小队',
  description:
    '出厂内置的编码团队模板 v0（SPEC §9.3：Leader + 开发 + review）。\n' +
    '这是你的文件，直接改：改 prompts/ 下的身份提示词、改 team.yaml 换厂商或加成员，\n' +
    '整个目录可以 git 管理、可以拷到别的机器上用。平台不会覆盖你的改动。\n',
  members: [
    {
      name: 'leader',
      role: 'leader',
      vendor: 'claude-code',
      description: '拆解需求、维护 plan.md、派 Worker、逐个对照 spec 验收',
    },
    {
      name: 'dev',
      role: 'worker',
      vendor: 'claude-code',
      description: '实现主力：读代码、改代码、自证、提交',
    },
    {
      name: 'review',
      role: 'worker',
      // 刻意跨厂商：SPEC §2 约束 2 的"多厂商额度互独立"是结构性红利，
      // 而 review 与开发用不同的模型看同一份代码，本身也更容易发现问题。
      // 没装 Codex 的用户把这一行改成 claude-code 即可——文件是真相。
      vendor: 'codex',
      description: '交付前挑问题：正确性、边界、与既有约定的一致性',
    },
  ],
  prompts: {
    leader: LEADER_PROMPT,
    dev: DEV_PROMPT,
    review: REVIEW_PROMPT,
  },
};

/** 全部内置模板。20 号票补研究/写作两套时加在这里即可。 */
const BUILTIN_TEAMS: readonly WriteTeamInput[] = [CODING_TEAM];

/**
 * 幂等地把内置模板写进 teams 根目录。
 *
 * **只在团队目录不存在时写**：已经存在的（哪怕只剩一个空目录）一个字都不动。
 * 返回这次真的写出来的团队名，调用方据此打日志——静默出现一个团队目录
 * 与静默不出现同样糟。
 */
export function ensureBuiltinTeams(teamsRoot: string): string[] {
  fs.mkdirSync(teamsRoot, { recursive: true });
  const written: string[] = [];
  for (const template of BUILTIN_TEAMS) {
    const dir = path.join(teamsRoot, template.name);
    // 目录存在但没有 team.yaml 也不动：那可能是用户自己正在建的东西，
    // 往里塞出厂内容会把两份意图搅在一起。真正缺文件的情况由 load 报错。
    if (fs.existsSync(dir)) continue;
    createTeamDir(teamsRoot, template);
    written.push(template.name);
  }
  return written;
}

/** 某个内置模板此刻在盘上有没有（`team show` 要能说清"这是内置的"）。 */
export function isBuiltinTeamName(name: string): boolean {
  return BUILTIN_TEAMS.some((template) => template.name === name);
}

/** 出厂内容的 team.yaml 相对路径，仅供文档与错误信息引用。 */
export const BUILTIN_TEAM_YAML = TEAM_YAML;
