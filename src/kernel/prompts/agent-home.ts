/**
 * per-Agent 平台家目录里的指令文件（07 号票路线 C，设计文档 §十五 C1 平台层）。
 *
 * 每个 Agent 的 cwd 是平台自管的稳定家目录（`~/.coagenthub/agents/<agentId>/`），
 * 创建时往里写一次各家的项目指令文件：Claude Code 读 `CLAUDE.md`、Codex 读
 * `AGENTS.md`、Kimi 读 `.kimi-code/AGENTS.md`。三家内容同源——它们都只是
 * "按 cwd 收集的项目级参考数据"，落盘位置不同而已。
 *
 * ## 措辞纪律（设计文档 §七，照抄自实测结论）
 *
 * Kimi 把 AGENTS.md 定位为**参考数据**而非特权通道，越权句式会被忽略
 * **[实测·引用：13 §14.1]**——所以这里只写陈述句：你是谁、平台的基本约定、
 * 任务目录与 worktree 在哪。凡是需要执法的东西（工具边界、状态机纪律、
 * "必须 / 禁止"）一律留在平台协议层提示词（protocol.ts），写进这里不会生效，
 * 而"写了没生效且不报错"是本项目的红线。
 */
export interface AgentHomeNotesInput {
  /** Agent 名（便利别名，全局唯一） */
  agentName: string;
  /** 三层协调角色（SPEC §5） */
  role: string;
  /** 家目录自身的绝对路径（= 该 Agent 恒定的 cwd） */
  homeDir: string;
  /** 任务目录根（SPEC §8.2） */
  tasksRoot: string;
  /** worktree 挂载点根（SPEC §8.4） */
  worktreesRoot: string;
}

/**
 * 三家指令文件在家目录里的相对落点。内容同源，按各家加载位置各落一份。
 *
 * 创建时三份全写、不看厂商：Agent 记录里的 vendor 之后改不了（store 白名单），
 * 但"只写当前厂商那一份"省不下任何东西，反而让"这份文件管不管我"多一个要查的条件。
 */
export const AGENT_HOME_NOTE_FILES = [
  'CLAUDE.md',
  'AGENTS.md',
  '.kimi-code/AGENTS.md',
] as const;

/** 渲染家目录指令文件的内容（纯函数；三家共用这一份）。 */
export function renderAgentHomeNotes(input: AgentHomeNotesInput): string {
  return [
    '# CoAgenthub 平台约定',
    '',
    `你是 ${input.agentName}，CoAgenthub 平台上的一个 ${input.role}。` +
      'CoAgenthub 是一个多 CLI Agent 协作平台：任务、消息与状态由平台内核统一管理，' +
      '你通过平台注入的内核工具（MCP）接单、回报与协作。',
    '',
    '## 本目录',
    '',
    `本目录（${input.homeDir}）是平台分配给你的固定工作目录：`,
    '',
    '- 它是你每次会话启动时所在的目录，跨任务、跨休眠唤醒保持不变。',
    '- 它不在任务收尾时被清理或删除。',
    '- 它不是 git 仓库，也不是任何任务的现场；任务的活不在这一层。',
    '',
    '## 任务的现场在哪里',
    '',
    `- 每个任务有一个任务目录，位于任务目录根下：${input.tasksRoot}/<tsk_…>/。` +
      '目录里的 spec.md 是派单方写的需求文档；plan.md、progress/、result.md 是你在该任务里的' +
      '计划、过程记录与结果；deliverables/ 放报告类交付物。',
    `- 编码任务的代码现场是平台为该任务建的 git worktree，位于 ${input.worktreesRoot}/ 下，` +
      '分支形如 coagent/task/<tsk_…>。',
    '- 派单消息会给出本任务相关路径（任务目录、worktree）的绝对形式。',
    '',
    '## 平台纪律在哪',
    '',
    '任务纪律、验收流程、消息规矩与工具边界由平台在每次会话启动时注入的协议层提示词给出，' +
      '不在本文件里。本文件只陈述环境事实。',
    '',
  ].join('\n');
}
