/**
 * 数据库迁移集。
 *
 * 约定：SQL 内联在 TS 里而不是放 .sql 文件——tsc 不会把 .sql 拷进 dist，
 * 而本项目以 npm 包分发（SPEC §11），少一个打包步骤就少一类"本地能跑、装完就崩"。
 *
 * 规矩：
 * - 已发布的迁移永不修改，只追加新的；version 用 NNN_描述 且严格递增。
 * - 每条迁移在单个事务内执行，要么整条成功要么整条回滚。
 * - SQL 保持 vanilla Postgres，不用扩展——测试要能在 PGlite 上跑。
 */
export interface Migration {
  version: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: '001_event_log',
    sql: `
-- 中心持久事件日志（SPEC §7：单点真相）。
-- 所有消息、状态变更、内核观测都是这张表里的一行；GUI/CLI 订阅同一条流。
CREATE TABLE events (
  -- 单调递增游标。WS 断线补收、per-Agent 消费游标（§7）都以它为准。
  -- id 用于对象身份，seq 用于顺序，两者职责不混。
  seq             BIGSERIAL   PRIMARY KEY,
  id              TEXT        NOT NULL UNIQUE,
  ts              TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- 事件类型，命名空间化：<域>.<对象>.<动作>，如 kernel.daemon.started / task.delegated。
  -- 刻意用 TEXT 而非枚举：后续票新增事件类型不需要迁移。
  type            TEXT        NOT NULL,
  -- 产生者：kernel / human / agent:<agent_id>
  actor           TEXT        NOT NULL DEFAULT 'kernel',

  -- 关联字段（SPEC §7）。消息只存一份，各视图按这些字段过滤投影：
  --   团队页   = team_id 全量频道
  --   项目活动 = project_id 投影
  --   任务线程 = task_id 投影
  --   会话     = conversation_id 投影
  --   Agent 流 = agent_id 投影（coagent watch agent:<id>）
  -- 全部可空：内核自身事件（如守护启动）不属于任何团队。
  --
  -- 注意：列名用下划线是 Postgres 惯例，仅限这一层；JSON/TS 侧一律小驼峰
  -- （teamId / projectId / …）。转换只在 event-log.ts 做一次，详见 events/types.ts。
  team_id         TEXT,
  project_id      TEXT,
  task_id         TEXT,
  conversation_id TEXT,
  agent_id        TEXT,

  payload         JSONB       NOT NULL DEFAULT '{}'::jsonb,

  -- 客户端幂等键（SPEC §10：全员幂等）。同键重复写入返回原事件而非报错。
  idempotency_key TEXT
);

CREATE UNIQUE INDEX events_idempotency_key_uidx
  ON events (idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 每个投影维度一条 (字段, seq) 局部索引：既服务过滤又服务游标推进。
CREATE INDEX events_team_seq_idx         ON events (team_id, seq)         WHERE team_id IS NOT NULL;
CREATE INDEX events_project_seq_idx      ON events (project_id, seq)      WHERE project_id IS NOT NULL;
CREATE INDEX events_task_seq_idx         ON events (task_id, seq)         WHERE task_id IS NOT NULL;
CREATE INDEX events_conversation_seq_idx ON events (conversation_id, seq) WHERE conversation_id IS NOT NULL;
CREATE INDEX events_agent_seq_idx        ON events (agent_id, seq)        WHERE agent_id IS NOT NULL;
CREATE INDEX events_type_seq_idx         ON events (type, seq);
CREATE INDEX events_ts_idx               ON events (ts);
`,
  },
  {
    version: '002_agents',
    sql: `
-- Agent 注册表（SPEC §6：生命周期三态 + 会话存档）。
--
-- 为什么这里破例建表而不是只加事件类型：Agent 有**必须可查询的当前态**
-- （现在是不是活的、会话 id 是哪个、工作目录在哪），内核每次唤醒/续接都要读它，
-- 而从事件流里折叠出当前态既慢又容易与真相分叉。这与任务状态机是同一类破例。
-- 状态**变更**仍然全部产生事件，事件日志依旧是变更历史的单点真相。
CREATE TABLE agents (
  id            TEXT        PRIMARY KEY,
  -- 名称是便利别名（SPEC §13：名称仅作便利别名），唯一以免 say agent:<name> 有歧义
  name          TEXT        NOT NULL UNIQUE,
  -- CLI 厂商：claude-code / codex / kimi。刻意用 TEXT，12/14 号票接入不需要迁移。
  vendor        TEXT        NOT NULL,
  -- manager / leader / worker（SPEC §5 三层）。02 号票只用 worker，04/06 号票铺开。
  role          TEXT        NOT NULL DEFAULT 'worker',

  -- **SPEC §2 约束 4：会话按项目目录作用域，resume 必须回原 cwd。**
  -- 所以工作目录是持久化字段而不是每次现算——它是恢复上下文的必要条件之一。
  cwd           TEXT        NOT NULL,

  -- active / sleeping / disabled（SPEC §6 三态）+ error。
  -- error 是"监督重试耗尽"的终态：无进程且不自动唤醒，须人工处理。
  -- 它在语义上是 Sleeping 的一个需人工介入的变体；10 号票补全三态时可决定是否折叠。
  state         TEXT        NOT NULL DEFAULT 'sleeping',

  -- CLI 侧的会话 id。由内核**先定死再拉进程**（见 adapters/types.ts SessionStart 注释）：
  -- Claude Code 的 system/init 晚于首条消息才发，靠回报取 id 会在早期崩溃时丢掉续接能力。
  session_id    TEXT,
  -- 该会话是否已被 CLI 真正建立过。决定下次是 --resume 还是以此 id 开新会话。
  session_established BOOLEAN NOT NULL DEFAULT false,

  model         TEXT,
  system_prompt TEXT,

  -- 关联字段，与 events 表同名同义，便于把 Agent 的事件投影到团队/项目视图
  team_id       TEXT,
  project_id    TEXT,

  -- 连续 resume 重试次数；回合成功即清零，超过上限则置 error（SPEC §6 监督）
  resume_attempts INTEGER   NOT NULL DEFAULT 0,
  last_error    TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX agents_state_idx  ON agents (state);
CREATE INDEX agents_vendor_idx ON agents (vendor);
`,
  },
  {
    version: '003_tasks_conversations',
    sql: `
-- Conversation：一等线程对象（SPEC §4）。
--
-- 它先于 Task 存在：\`coagent do\` 先建 Conversation，开始执行时才物化 Task
-- （"随便聊两句不自动生成 Project"同理，也不自动生成 Task）。
CREATE TABLE conversations (
  id          TEXT        PRIMARY KEY,
  title       TEXT        NOT NULL,
  -- open / closed
  status      TEXT        NOT NULL DEFAULT 'open',
  -- human / agent:<id>
  created_by  TEXT        NOT NULL DEFAULT 'human',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- SPEC §4 明确要求：Conversation 经**关联表**连接到别的对象，**不用 nullable 外键**。
-- 理由是一段对话可以同时牵涉多个对象（澄清着聊出两个任务、又升格成项目），
-- nullable 外键只能表达"最多挂一个"，一旦要挂第二个就得加列或改表。
CREATE TABLE conversation_links (
  conversation_id TEXT        NOT NULL,
  -- project | task | team | agent（SPEC §4）
  target_type     TEXT        NOT NULL,
  target_id       TEXT        NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, target_type, target_id)
);

CREATE INDEX conversation_links_target_idx ON conversation_links (target_type, target_id);

-- 任务状态机入库（SPEC §8.1：状态入库、内容落盘）。
--
-- 这里破例建表的理由与 agents 表相同：状态必须**可查询且唯一**。
-- 内容（spec / plan / progress / result / deliverables）一概不进库——它们是磁盘文件，
-- Agent 直接读写。这正是根除 AgentTeams meta.json 漂移的那条分界线：
-- 库里只有 Agent **改不动**的东西，文件里只有 Agent **该自己管**的东西。
CREATE TABLE tasks (
  id            TEXT        PRIMARY KEY,
  title         TEXT        NOT NULL,
  -- assigned / in_progress / submitted / completed / revision / blocked
  -- 取值全集与迁移规则在 kernel/tasks/state-machine.ts，刻意不用 CHECK 约束：
  -- 状态机是有出边规则的，CHECK 只能管住取值，管不住迁移，两处各写一半反而误导。
  status        TEXT        NOT NULL,

  -- 任务目录绝对路径（SPEC §8.2）。存绝对路径而不是每次由 id 现算：
  -- 8.4 的 worktree 双联会让部分任务的现场不在默认根下。
  dir           TEXT        NOT NULL,

  -- 派单方：human / agent:<id>（04 号票起会是 Manager/Leader）
  delegated_by  TEXT        NOT NULL,
  assignee_agent_id TEXT,

  team_id       TEXT,
  project_id    TEXT,

  -- SPEC §5：任务可标"需人工验收"，此时关单前必须人放行（进 Inbox）。
  -- 03 号票无 Manager，故默认 true。
  requires_human_acceptance BOOLEAN NOT NULL DEFAULT true,

  -- result.md 解析出来的结构化状态与摘要（SPEC §8.3）。
  -- 是文件内容的**投影**而非真相源：真相永远是 result.md，这里只为可查询。
  result_status  TEXT,
  result_summary TEXT,

  revision_count INTEGER    NOT NULL DEFAULT 0,
  last_note      TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX tasks_status_idx   ON tasks (status);
CREATE INDEX tasks_assignee_idx ON tasks (assignee_agent_id) WHERE assignee_agent_id IS NOT NULL;
CREATE INDEX tasks_project_idx  ON tasks (project_id)        WHERE project_id IS NOT NULL;
CREATE INDEX tasks_team_idx     ON tasks (team_id)           WHERE team_id IS NOT NULL;

-- 内核 MCP 工具面的调用者身份（SPEC §10）。
--
-- MCP server 是一条 HTTP 端点，全体 Agent 共用；内核必须知道"这次调用是谁发的"，
-- 否则 ack_task / submit_task 就没法确认调用方是不是该任务的执行者。
-- token 走 URL 路径段注入到该 Agent 的 --mcp-config 里，一 Agent 一份。
ALTER TABLE agents ADD COLUMN mcp_token TEXT;
UPDATE agents SET mcp_token = md5(id || clock_timestamp()::text || random()::text)
  WHERE mcp_token IS NULL;
ALTER TABLE agents ALTER COLUMN mcp_token SET NOT NULL;
CREATE UNIQUE INDEX agents_mcp_token_uidx ON agents (mcp_token);
`,
  },
  {
    version: '004_manager_and_channels',
    sql: `
-- Conversation 补齐 SPEC §4 点名的两个字段。
--
-- participants：这条线程上有谁（human / agent:<id>）。人机频道就是
-- participants 含 human 与那个 Manager 的会话。**不建关联表**：参与者是会话自身的
-- 属性而不是与另一个一等对象的关系，用 conversation_links 表达会让"谁在这条线程上"
-- 与"这条线程牵出了哪些任务/项目"混成一张表，查询与语义都会失真。
ALTER TABLE conversations ADD COLUMN participants JSONB NOT NULL DEFAULT '[]'::jsonb;

-- agent_session_ids：该会话在各 Agent 的 CLI 侧对应哪个会话存档。
-- 存在的理由是 SPEC §2 约束 4 + §7 的唤醒：把一条人机频道的消息投给休眠的 Manager 时，
-- 内核要 resume 的是"当初聊这条线程的那个会话"，而不是随便一个新会话。
-- v1 一个 Agent 一条常驻会话，因此这里通常只有一项；留成映射是为了 Agent 换会话
-- （被迫重开、或将来一个 Agent 分线程）时不必改表。
ALTER TABLE conversations ADD COLUMN agent_session_ids JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Manager 是 Workspace 单例（SPEC §5）。
--
-- 单例约束放在数据库而不是只在服务层判断：服务层的"先查再建"在并发下必然有窗口，
-- 而两个 Manager 的症状极其难查——人机频道的消息会被投给其中一个，
-- 另一个照样能派单验收，两边各说各话且都"正常工作"。
CREATE UNIQUE INDEX agents_manager_singleton_uidx ON agents ((role)) WHERE role = 'manager';
`,
  },
  {
    version: '005_projects',
    sql: `
-- Project：长寿工作容器（SPEC §4）。
--
-- 破例建表的理由与 agents / tasks 相同：项目状态必须**可查询且唯一**
-- （SPEC §4 明写"状态机入库"、§8.1 明写"状态入库、内容落盘"）。
-- 内容——goal 的长文、plan.md、交付物——一概不进库，它们是磁盘文件。
--
-- **它不是仓库的容器**：SPEC §4 已明确否决"Claude Code 式 repo 为顶级"，
-- 所以这张表里没有 repo 字段。仓库是被引用的资源（07 号票的注册表），
-- 一个项目可以牵多个仓库、一个仓库可以被多个项目牵——那是多对多关系，
-- 不是包含关系。
CREATE TABLE projects (
  id            TEXT        PRIMARY KEY,

  -- 名称是便利别名（SPEC §13：目标格式 project:prj_007，名称仅作便利别名）。
  -- 唯一，理由与 agents.name 相同：\`coagent project show 结算\` 不能有歧义。
  -- 代价是归档后的名字仍然占位——这是有意的，重名的两个"结算重构"在
  -- GUI 左树上无法区分，那比"改个名字"讨厌得多。
  name          TEXT        NOT NULL UNIQUE,

  -- Goal / Scope（SPEC §4）。一句话到一段话，长文请落盘。
  goal          TEXT,

  -- draft / active / paused / completed / archived（SPEC §4）。
  -- 取值全集与迁移规则在 kernel/projects/state-machine.ts，刻意不用 CHECK 约束：
  -- 状态机是有出边规则的，CHECK 只能管住取值、管不住迁移，两处各写一半反而误导。
  status        TEXT        NOT NULL DEFAULT 'draft',

  -- human / agent:<id>
  created_by    TEXT        NOT NULL DEFAULT 'human',

  -- **可空，且刻意不加外键约束**（SPEC §4：Project 与 Leader 解耦）。
  -- "换/删 Leader 项目仍在"是规格的硬要求：加了 ON DELETE 之类的约束之后，
  -- 删一个 Agent 就会连带影响项目行，那正好把解耦破坏掉。
  leader_agent_id TEXT,

  -- 09 号票（plan.md 观察者）的两个挂载点，本票只负责存与读，**不据此拦截任何东西**：
  --   strict     —— SPEC §8.5："项目可标 strict：警告升级为 delegate_task 派单拦截"；
  --   plan_path  —— Leader 那份活文档在哪。为空即"这个项目没有 DAG"，合法（SPEC §4）。
  -- 节点 ↔ task-id 的对账挂载点不在这里，而是 tasks.project_id（已存在）。
  strict        BOOLEAN     NOT NULL DEFAULT false,
  plan_path     TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX projects_status_idx ON projects (status);
CREATE INDEX projects_leader_idx ON projects (leader_agent_id) WHERE leader_agent_id IS NOT NULL;
`,
  },
  {
    version: '006_agent_lifecycle',
    sql: `
-- Agent 生命周期完整版（SPEC §6、§7；10 号票）。

-- **per-Agent 消费游标**（SPEC §7："断线补收：per-Agent 消费游标，重启后补投"）。
--
-- 语义：seq 小于等于它的定向消息，内核确认**已经写进 CLI 的输入通道**了。
-- 大于它的那些是"记了账但没送到"——进程在投递前崩了、一次性形态回合中途没了、
-- 内核自己被杀了。下次拉起进程时按这个游标补投。
--
-- 为什么必须落库而不是留在内存：内核重启后内存归零，而"哪些消息没送到"恰恰是
-- 重启这一刻最要紧的信息。留在内存等于每次重启都静默丢一批派单。
ALTER TABLE agents ADD COLUMN delivered_seq BIGINT NOT NULL DEFAULT 0;

-- 最近一次"有事发生"的时刻：注入消息、回合结束、进程起停都会推进它。
-- idleTimeout 判据（SPEC §6：空闲超 idleTimeout 优雅休眠）就读这一列。
--
-- 落库而不是留在内存的理由同上，外加一条：GUI 要能显示"这个 Agent 闲了多久"，
-- 而那不该是一个重启就丢的数字。
ALTER TABLE agents ADD COLUMN last_active_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX agents_last_active_idx ON agents (last_active_at);
`,
  },
];
