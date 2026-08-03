import type { TaskStatus } from '../tasks/state-machine.js';

/**
 * plan.md 的最小语法解析与 DAG 判定（SPEC §8.5）。
 *
 * 这一层是**纯函数**：给一段文本，返回节点、问题与判定结果。不碰文件系统、
 * 不发事件、不认识项目。理由是解析规则的每一条边界都需要能被便宜地钉死——
 * 解析错了的症状全都很安静：把散文误当节点，项目图上冒出鬼节点；把真节点漏掉，
 * strict 闸门就以为"这单没有对应节点"而放行。观察者只负责决定什么时候调它。
 *
 * ## 语法为什么长这样
 *
 * SPEC §8.5 的主张是"活文档、每轮可整体重写、零摩擦"。所以语法必须寄生在
 * Leader 本来就会写的 Markdown 待办列表上，而不是让它另外维护一份结构化侧车文件
 * ——侧车文件会和散文正文分叉，而分叉之后哪份是真的没人说得清。
 *
 * 语法外的内容一律自由发挥：认不出来就跳过，不报错。
 */

/** 状态标记：`[ ]` `[~]` `[x]` `[!]`。 */
export const PLAN_NODE_MARKS = ['todo', 'doing', 'done', 'blocked'] as const;
export type PlanNodeMark = (typeof PLAN_NODE_MARKS)[number];

const MARK_OF_CHAR: Record<string, PlanNodeMark> = {
  ' ': 'todo',
  '~': 'doing',
  x: 'done',
  X: 'done',
  '!': 'blocked',
};

export interface PlanNode {
  id: string;
  mark: PlanNodeMark;
  /** 节点标题：去掉 id 与关键字段之后剩下的那段话，可空 */
  title: string;
  dependsOn: string[];
  assignedTo: string | null;
  /** 1 起算的行号，供警告事件指回原文 */
  line: number;
}

export type PlanProblemKind =
  | 'duplicate_node'
  | 'unknown_dependency'
  | 'self_dependency'
  /** depends_on 里出现了不像节点 id 的 token（多半是分隔符写法不对） */
  | 'unparsable_dependency'
  /** 一行里写了不止一个 assigned_to；只有第一个作数，其余的在这里留痕 */
  | 'duplicate_assignee'
  | 'cycle';

export interface PlanProblem {
  kind: PlanProblemKind;
  /** 出问题的节点；环依赖时是环上第一个（按字典序） */
  nodeId: string;
  /** 一句话中文说明，可直接进事件 payload 与 GUI */
  message: string;
  /** 环依赖专用：环上的全部成员 */
  cycle?: string[];
}

export interface PlanUnparsedLine {
  line: number;
  text: string;
}

export interface ParsedPlan {
  nodes: PlanNode[];
  problems: PlanProblem[];
  /**
   * 有状态标记、却认不出节点 id 的行。
   *
   * 单列一类而不是塞进 problems：它十有八九是 Leader 随手写的待办（`- [ ] 想想办法`），
   * 属于"语法外自由发挥"，不该产生警告事件去刷屏。但也不能无声吞掉——
   * 人排查"我明明写了这个节点，怎么图上没有"时，第一站就是这张表。
   */
  unparsed: PlanUnparsedLine[];
}

/** 一行里的关键字段。两个都可省，出现顺序不限。 */
const FIELD_PATTERN = /(depends_on|assigned_to)\s*[:：]\s*/gi;
const NODE_LINE_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s*\[([ ~xX!])\]\s*(.*)$/;
const ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * 依赖清单的分隔符。
 *
 * `、` 必须在列里：内核自己的中文文案就是用它连接节点名的（见 plan-observer.ts
 * 里 `known.join('、')` 与 `unready.join('、')`）。Leader 读到"现有节点：a、b、c"
 * 然后照抄这个分隔符，是完全可预期的行为——而漏掉它的后果是整串依赖被判为
 * 不合法 token，strict 闸门当成"没有依赖"放行。
 */
const DEPENDS_SEPARATOR = /[,，、;；/\s]+/;

interface SplitLine {
  /** 去掉全部关键字段之后剩下的正文 */
  rest: string;
  dependsOn: string[];
  /** 出现在 depends_on 里、但不是合法节点 id 的 token。留痕用，绝不静默丢弃 */
  droppedDependsOn: string[];
  assignedTo: string | null;
  /** 同一行里第二次及以后写的 assigned_to。留痕用，理由同上 */
  droppedAssignedTo: string[];
}

/**
 * 把一行拆成"正文 + 关键字段"。
 *
 * 关键在于**字段值的终点是下一个关键字**，不是行尾：`assigned_to: worker-x depends_on: c`
 * 里的 assignee 只能是 `worker-x`。按行尾切的话，assignee 会变成
 * `worker-x depends_on: c`，而这个错误不会有任何报错——只会有一个永远匹配不上
 * 任何 Agent 的 assigned_to，表现为"对账莫名其妙对不上"。
 */
function splitFields(body: string): SplitLine {
  const marks: Array<{ key: string; start: number; valueStart: number }> = [];
  FIELD_PATTERN.lastIndex = 0;
  for (let m = FIELD_PATTERN.exec(body); m !== null; m = FIELD_PATTERN.exec(body)) {
    marks.push({ key: m[1]!.toLowerCase(), start: m.index, valueStart: m.index + m[0]!.length });
  }
  if (marks.length === 0)
    return {
      rest: body,
      dependsOn: [],
      droppedDependsOn: [],
      assignedTo: null,
      droppedAssignedTo: [],
    };

  const dependsOn: string[] = [];
  const droppedDependsOn: string[] = [];
  let assignedTo: string | null = null;
  const droppedAssignedTo: string[] = [];
  marks.forEach((mark, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.start : body.length;
    const raw = body.slice(mark.valueStart, end).trim();
    if (mark.key === 'depends_on') {
      // **追加而不是覆盖**：一行里写了两次 depends_on 时，覆盖会让前一串安静消失，
      // 而"依赖少了几个"正好让 strict 闸门放行本该拦下的单。
      for (const token of raw.split(DEPENDS_SEPARATOR)) {
        const cleaned = token.replace(/^`|`$/g, '').trim();
        if (cleaned === '') continue;
        // 认不出的 token **必须留痕**。丢掉它的后果是 dependsOn 变短甚至变空，
        // 于是 unreadyDependencies 返回 []，strict 闸门当成"依赖全就绪"放行——
        // 一道用户显式打开的闸门被一个分隔符写法悄悄关掉。
        if (ID_PATTERN.test(cleaned)) dependsOn.push(cleaned);
        else droppedDependsOn.push(cleaned);
      }
    } else if (raw !== '') {
      // 取第一个 token：assigned_to 是单个执行者，写了两个名字也只认第一个，
      // 而不是拼成一个谁也匹配不上的长串。
      const candidate = raw.split(DEPENDS_SEPARATOR)[0]!.replace(/^`|`$/g, '') || null;
      // **一行里写了两次 assigned_to：认先出现的那个，后来的留痕。** 与
      // duplicate_node「认先出现的那个」同一条取舍。原来是后者覆盖前者且不留痕，
      // 于是复制粘贴出来的 `assigned_to: dev-a … assigned_to: dev-b` 会让 dev-a
      // 无声消失——人对账时看到节点归 dev-b，与自己写下的第一个名字对不上，
      // 而 plan.md 原文里两个名字明明都在。
      if (assignedTo === null) assignedTo = candidate;
      else if (candidate !== null) droppedAssignedTo.push(candidate);
    }
  });
  return {
    rest: body.slice(0, marks[0]!.start),
    dependsOn,
    droppedDependsOn,
    assignedTo,
    droppedAssignedTo,
  };
}

/**
 * 从正文里取节点 id：反引号包起来的第一个 token，或**紧跟状态标记**的裸标识符。
 *
 * 两条收紧都是被真实反例逼出来的：
 *
 * 1. **裸 id 只认开头那个**，不是"行内任意位置的第一个 ASCII 词"。后者会把
 *    `- [ ] 修复 bug 3 个` 认成节点 `bug`、把 `- [ ] 想想 API 怎么切` 认成 `API`
 *    ——本仓库的中文行文里到处是这种夹带的英文词。更糟的是**顶替**：一行散文
 *    造出的鬼节点 `impl-core` 会让真正那行 `` `impl-core` … depends_on: api-design ``
 *    被当成重复节点丢掉，于是 strict 闸门拿着一个 dependsOn 为空的鬼节点放行。
 * 2. **反引号里的内容不合法就认输**，不再回退去扫裸标识符。回退会在
 *    `` - [ ] `bad id!` 做这件事 `` 里从自己的标题中间抠出一个叫 `id` 的鬼节点。
 *    人明明写了反引号，就是打算给 id——写错了该进 unparsed 让人看见。
 */
function extractId(rest: string): { id: string | null; title: string } {
  const quoted = /`([^`]+)`/.exec(rest);
  if (quoted !== null) {
    const candidate = quoted[1]!.trim();
    if (!ID_PATTERN.test(candidate)) return { id: null, title: rest.trim() };
    const title = (rest.slice(0, quoted.index) + rest.slice(quoted.index + quoted[0]!.length)).trim();
    return { id: candidate, title };
  }
  const head = rest.trimStart();
  // 字符集必须与 {@link ID_PATTERN} 同步（**点号也在里面**）：不同步的话，
  // `- [ ] api.v2 …` 抽不出 id 整行落进 unparsed，节点在图上不存在，strict 项目
  // 派这一单会被判"plan.md 里没有节点 api.v2"——而同一个 id 写进反引号又合法。
  // 同一个名字两种写法两种命运，且错误提示不会提到点号。
  // 末位仍收紧成字母数字下划线：句末的 `.` / `-` 不该被吞进 id。
  const bare = /^([A-Za-z0-9_][A-Za-z0-9_.-]*[A-Za-z0-9_]|[A-Za-z0-9_])(?=\s|$)/.exec(head);
  if (bare !== null) {
    const candidate = bare[1]!;
    return { id: candidate, title: head.slice(candidate.length).trim() };
  }
  return { id: null, title: rest.trim() };
}

export function parsePlan(text: string): ParsedPlan {
  const nodes: PlanNode[] = [];
  const problems: PlanProblem[] = [];
  const unparsed: PlanUnparsedLine[] = [];
  const seen = new Map<string, PlanNode>();

  text.split(/\r?\n/).forEach((raw, index) => {
    const matched = NODE_LINE_PATTERN.exec(raw);
    if (matched === null) return; // 没有状态标记：这就是"语法外自由发挥"，跳过
    const line = index + 1;
    const mark = MARK_OF_CHAR[matched[1]!]!;
    const { rest, dependsOn, droppedDependsOn, assignedTo, droppedAssignedTo } = splitFields(
      matched[2] ?? '',
    );
    const { id, title } = extractId(rest);
    if (id === null) {
      unparsed.push({ line, text: raw.trim() });
      return;
    }
    const node: PlanNode = { id, mark, title, dependsOn, assignedTo, line };
    const previous = seen.get(id);
    if (previous !== undefined) {
      problems.push({
        kind: 'duplicate_node',
        nodeId: id,
        message: `节点 id "${id}" 重复（第 ${previous.line} 行与第 ${line} 行）；对账只认先出现的那个`,
      });
      return; // 后来者不覆盖先到者：覆盖的话，改动会静默地只对最后一处生效
    }
    seen.set(id, node);
    nodes.push(node);
    for (const dropped of droppedAssignedTo) {
      // 不发事件，只进视图的 problems——与 duplicate_node 同款：纯书写问题，
      // 看一眼 plan.md 就明白，堆进时间流只会把真警告淹掉。
      problems.push({
        kind: 'duplicate_assignee',
        nodeId: id,
        message:
          `节点 "${id}" 在第 ${line} 行写了不止一个 assigned_to；` +
          `只有先出现的 "${assignedTo}" 作数，"${dropped}" 没有生效。`,
      });
    }
    for (const dropped of droppedDependsOn) {
      problems.push({
        kind: 'unparsable_dependency',
        nodeId: id,
        message:
          `节点 "${id}" 的 depends_on 里有一段认不出来的内容："${dropped}"（第 ${line} 行）。` +
          '依赖项要写成节点 id，用逗号、顿号或空格分隔。',
      });
    }
  });

  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (dep === node.id) {
        problems.push({
          kind: 'self_dependency',
          nodeId: node.id,
          message: `节点 "${node.id}" 依赖自己（第 ${node.line} 行），它永远不会就绪`,
        });
      } else if (!seen.has(dep)) {
        problems.push({
          kind: 'unknown_dependency',
          nodeId: node.id,
          message: `节点 "${node.id}" 依赖的 "${dep}" 在计划里不存在（第 ${node.line} 行）`,
        });
      }
    }
  }

  // 兜底：detectCycles 现在是**显式栈**实现（见它自己的说明），深链不再爆栈，
  // 所以这条 try/catch 平时不该被触发。留着它是因为环检测一旦真的抛点什么
  // （将来改坏、OOM 一类），异常会一路窜到 delegate_task，表现成一个不是
  // CoagentError 的裸崩溃。抛了就当成"这份计划我看不了"处理，如实进 problems。
  let cycles: string[][];
  try {
    cycles = detectCycles(nodes);
  } catch (error) {
    return {
      nodes,
      problems: [
        ...problems,
        {
          kind: 'cycle',
          nodeId: nodes[0]?.id ?? '-',
          message:
            `内核算不动这份计划的环检测（${error instanceof Error ? error.message : String(error)}）。` +
            '这份计划的环依赖检查这一轮跳过了。',
        },
      ],
      unparsed,
    };
  }

  for (const cycle of cycles) {
    problems.push({
      kind: 'cycle',
      nodeId: cycle[0]!,
      // **不写成 `a → b → c → a`**：cycle 是强连通分量的成员按字典序排的，
      // 不是一条真实路径。两个共享节点的二元环合成一个分量时，那条箭头链里
      // 会有压根不存在的边，而人会照着它去找一条找不到的依赖。
      message:
        `环依赖：${cycle.join('、')} 这些节点互相缠住了（依赖成环），谁也等不到就绪。` +
        '顺着它们的 depends_on 挑一条砍掉。',
      cycle,
    });
  }

  return { nodes, problems, unparsed };
}

/**
 * 找出全部环（Tarjan 强连通分量）。
 *
 * **找全部而不是找到第一个就返回**：只报一个环的话，人修完它再跑一次又撞一个，
 * 三个环要来回三趟——而每一趟中间 Leader 可能已经重写过 plan.md 了。
 *
 * 自依赖不在这里报：它由 {@link parsePlan} 单列成 `self_dependency`。
 * 混进"环"里的话，一个手滑打成的 `depends_on: 自己` 会被描述成图论问题，
 * 读的人要顺着环的说明找半天才发现只是打错一个词。
 */
export function detectCycles(nodes: readonly PlanNode[]): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const cycles: string[][] = [];
  let counter = 0;

  // 显式栈，不用递归。递归版在约 6000 层依赖链上会抛 RangeError，而那个异常会
  // 一路窜出 parsePlan → observe → delegate_task，表现成一个不是 CoagentError
  // 的裸崩溃（REST 面 500）。深链本身是合法计划，不该让派单挂掉。
  const frames: Array<{ id: string; deps: string[]; at: number }> = [];

  for (const root of nodes) {
    if (index.has(root.id)) continue;
    index.set(root.id, counter);
    low.set(root.id, counter);
    counter += 1;
    stack.push(root.id);
    onStack.add(root.id);
    frames.push({ id: root.id, deps: byId.get(root.id)?.dependsOn ?? [], at: 0 });

    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      if (frame.at < frame.deps.length) {
        const dep = frame.deps[frame.at]!;
        frame.at += 1;
        // 自环跳过：它由 parsePlan 单列成 self_dependency。混进"环"里的话，
        // 一个手滑打成的 `depends_on: 自己` 会被描述成图论问题。
        if (dep === frame.id || !byId.has(dep)) continue;
        if (!index.has(dep)) {
          index.set(dep, counter);
          low.set(dep, counter);
          counter += 1;
          stack.push(dep);
          onStack.add(dep);
          frames.push({ id: dep, deps: byId.get(dep)?.dependsOn ?? [], at: 0 });
        } else if (onStack.has(dep)) {
          low.set(frame.id, Math.min(low.get(frame.id)!, index.get(dep)!));
        }
        continue;
      }
      // 这一层的边走完了：出栈，并把 low 回传给父层（递归版里那句
      // `low[id] = min(low[id], low[dep])` 就是在这里做的）。
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent !== undefined) {
        low.set(parent.id, Math.min(low.get(parent.id)!, low.get(frame.id)!));
      }
      if (low.get(frame.id) !== index.get(frame.id)) continue;
      const component: string[] = [];
      for (;;) {
        const popped = stack.pop()!;
        onStack.delete(popped);
        component.push(popped);
        if (popped === frame.id) break;
      }
      // 字典序：环的成员集合是确定的，但遍历顺序不是。不排的话，同一份 plan.md
      // 解析两次可能产生两条内容相同、写法不同的警告事件。
      if (component.length > 1) cycles.push(component.sort());
    }
  }
  return cycles.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

/**
 * 这个节点还有哪些依赖没就绪。节点不存在时返回 null。
 *
 * `null`（不知道有没有这个节点）与 `[]`（有，且全就绪）必须分得开：strict 闸门
 * 对前者要报"计划里没有这个节点"，对后者要放行。合成一个空数组的话，
 * Leader 把 nodeId 打错一个字母就会被当成"依赖全就绪"直接放行——闸门失灵无症状。
 *
 * **只有标记为 done 的依赖算就绪**，指向不存在节点的依赖一律算未就绪：
 * 未知按"不知道"处理，绝不按"就绪"处理。
 */
export function unreadyDependencies(
  nodes: readonly PlanNode[],
  nodeId: string,
): string[] | null {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const node = byId.get(nodeId);
  if (node === undefined) return null;
  return node.dependsOn.filter((dep) => byId.get(dep)?.mark !== 'done');
}

/**
 * 节点标记与任务状态相符吗（顾问式警告之二）。
 *
 * 一个状态允许多种写法的地方都是**语义上真的说得通**的：派完单还没开工，
 * 记成 `[ ]` 或 `[~]` 都对；人按下暂停，读作"阻塞"或"还在进行中"也都对。
 * 收紧成一一对应的话，Leader 每种合理写法都会收到一条漂移警告，
 * 三条之后它就不看警告了——顾问式警告一旦有噪音就等于没有。
 *
 * 收紧的只有一处：**`[x]` 只配 completed**。提交了没验收不算完成，
 * 取消了更不算——那是活没干，只是不干了。
 */
const ACCEPTABLE_MARKS: Record<TaskStatus, readonly PlanNodeMark[]> = {
  unassigned: ['todo'],
  assigned: ['todo', 'doing'],
  in_progress: ['doing'],
  submitted: ['doing'],
  revision: ['doing'],
  blocked: ['blocked'],
  paused: ['blocked', 'doing'],
  completed: ['done'],
  cancelled: ['todo', 'blocked'],
};

export function markMatchesTaskStatus(mark: PlanNodeMark, status: TaskStatus): boolean {
  return ACCEPTABLE_MARKS[status].includes(mark);
}

export function acceptableMarksFor(status: TaskStatus): readonly PlanNodeMark[] {
  return ACCEPTABLE_MARKS[status];
}
