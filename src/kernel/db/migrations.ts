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
  -- unassigned / assigned / in_progress / submitted / completed / revision / blocked / paused / cancelled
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
  {
    version: '007_collaboration_spaces',
    sql: `
-- 协作空间：成员关系成为一等对象（24 号票；SPEC §4 对象模型、§5 协调模型）。
--
-- ## 为什么要建这两张表
--
-- 本票之前，"谁能看见谁、谁能跟谁通信"有三套互不一致的推导规则：
--   conversations.participants（显式列表）
--   tasks.delegated_by + tasks.assignee_agent_id（两列推导）
--   agents.project_id（反查）
-- 三套并存的必然结果是可达性判定写成三段特判，而成员关系没有单一权威时，
-- 规则就会在不同地方长出不同答案且**不报错**——只是某天某条消息没送到。
-- 这与调研过的 AgentTeams 那个"文档说 Worker 只认 Leader、代码在 peerMentions
-- 默认开启时会加同队 Worker"的分叉是同一类病。
--
-- ## 破例建表的理由与 agents / tasks / projects 相同
--
-- 成员关系必须**可查询且唯一**：每条 Agent 间消息都要问一次"这两位共处空间吗"，
-- 从事件流里折叠出当前成员既慢又容易与真相分叉。
-- 成员**变更**仍然全部产生事件（space.member.added / removed），事件日志依旧是
-- 变更历史的单点真相。
--
-- ## 空间没有自己的消息流，所以 events 表一列都不用加
--
-- 每个空间锚定一个既有一等对象（subject_type/subject_id：会话 / 项目 / 任务），
-- 线程就是 subject 的线程。events 的 conversation_id / project_id / task_id 已经
-- 够用，"消息只存一份、各视图按字段过滤投影"（SPEC §7）照旧成立。
CREATE TABLE collaboration_spaces (
  id            TEXT        PRIMARY KEY,

  -- 给人看的名字。**不唯一**：两个"后端小队"在语义上完全合法（一个人建的、
  -- 一个 Manager 建的），而 projects.name 那种唯一约束在这里只会挡住正常用法——
  -- 空间的稳定标识是 id，引用形态还可以是 subject（conversation:cnv_…）。
  title         TEXT        NOT NULL,

  -- conversation | project | task_thread。取值全集与规则在
  -- kernel/spaces/state-machine.ts，刻意不用 CHECK 约束：与任务/项目状态机同款理由，
  -- CHECK 只能管住取值、管不住迁移与分权，两处各写一半反而误导。
  kind          TEXT        NOT NULL,

  -- kernel | human | agent。**审计字段**：人加的与 Agent 加的在事后排查时意义
  -- 完全不同（票上第 11 条验收标准）。它同时参与分权：Agent 只能改自己建的空间与
  -- 项目空间，改不了人机频道与人建的空间（见 memberEditPolicy）。
  origin        TEXT        NOT NULL DEFAULT 'human',

  -- active | frozen。**没有删除**：事件日志是永久的，"当时谁看得见"也该可追溯。
  -- 冻结后不可投递、历史可读。
  status        TEXT        NOT NULL DEFAULT 'active',

  -- human / agent:<id>
  created_by    TEXT        NOT NULL DEFAULT 'human',

  -- 锚定的一等对象：conversation | project | task。
  -- 刻意**不加外键约束**：与 projects.leader_agent_id 同款理由——加了 ON DELETE
  -- 之类的约束之后，删一个对象会连带把空间行也带走，而空间恰恰是要留下来当历史的。
  subject_type  TEXT        NOT NULL,
  subject_id    TEXT        NOT NULL,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 一个 subject 只有一个空间。放在数据库而不是服务层"先查再建"：后者在并发下
-- 必然有窗口，而两个空间挂同一个任务的症状极难查——消息按其中一个投递，
-- 另一个的成员安静地什么都收不到。
CREATE UNIQUE INDEX collaboration_spaces_subject_uidx
  ON collaboration_spaces (subject_type, subject_id);
CREATE INDEX collaboration_spaces_status_idx ON collaboration_spaces (status);
CREATE INDEX collaboration_spaces_kind_idx   ON collaboration_spaces (kind);

-- 权威成员表。**人与 Agent 两套编排入口写的是这同一张表**，内核由它向下同步到
-- 底层 room / allowlist / 运行时会话（用户定案第 7 条）。反向入口不存在。
CREATE TABLE collaboration_space_members (
  space_id     TEXT        NOT NULL REFERENCES collaboration_spaces (id) ON DELETE CASCADE,

  -- human | agent | team。**结构一次建对，不许二次改表**（24 号票上明写）。
  -- team 档由 05 号票接活，member_id 存的是 ~/.coagenthub/teams/ 下的目录名——
  -- 团队是可携带的文件资产（SPEC §9.1），没有生成 id，所以这一列不加外键。
  member_type  TEXT        NOT NULL,
  -- agent id / team id / 'human'（单机单用户，人只有一个）
  member_id    TEXT        NOT NULL,

  -- 谁把它加进来的：human / agent:<id> / kernel。票上第 11 条验收标准的另一半
  -- （前一半是 collaboration_spaces.origin）。人加的与 Agent 加的在事后排查时
  -- 意义完全不同，所以这条事实必须落在行上，而不是只留在事件里——
  -- 事件要靠时间倒查，而"这个人现在是谁拉进来的"是一个当前态问题。
  added_by     TEXT        NOT NULL DEFAULT 'human',
  added_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (space_id, member_type, member_id)
);

-- 反向查："这个成员在哪些空间里"。可达性判定（两个成员的共处空间）走它自连接。
CREATE INDEX collaboration_space_members_member_idx
  ON collaboration_space_members (member_type, member_id, space_id);

-- ---------------------------------------------------------------------------
-- 既有数据回填。
--
-- 用户基数为零，但开发机上存在旧库。不回填的后果是"老对象没有空间"，
-- 于是可达性对新老数据静默给出不同答案——正是本票要根除的那类失败。
--
-- 新 id 复用 subject id 的后缀（cnv_XXXX → spc_XXXX）：既唯一，又保持
-- "同类型 id 字典序即时间序"（见 shared/ids.ts）。
-- ---------------------------------------------------------------------------

INSERT INTO collaboration_spaces
  (id, title, kind, origin, status, created_by, subject_type, subject_id)
SELECT 'spc_' || substr(c.id, 5), c.title, 'conversation', 'kernel',
       CASE WHEN c.status = 'closed' THEN 'frozen' ELSE 'active' END,
       c.created_by, 'conversation', c.id
  FROM conversations c;

INSERT INTO collaboration_spaces
  (id, title, kind, origin, status, created_by, subject_type, subject_id)
SELECT 'spc_' || substr(p.id, 5), p.name, 'project', 'kernel',
       CASE WHEN p.status IN ('draft', 'active') THEN 'active' ELSE 'frozen' END,
       p.created_by, 'project', p.id
  FROM projects p;

INSERT INTO collaboration_spaces
  (id, title, kind, origin, status, created_by, subject_type, subject_id)
SELECT 'spc_' || substr(t.id, 5), t.title, 'task_thread', 'kernel',
       CASE WHEN t.status IN ('completed', 'cancelled') THEN 'frozen' ELSE 'active' END,
       t.delegated_by, 'task', t.id
  FROM tasks t;

-- 会话成员由 participants 反解。actor 形态 → (member_type, member_id)：
-- 'agent:<id>' → agent；'team:<id>' → team；其余（human / human:<设备>）→ human。
-- 'kernel' 被排除：内核是同步的执行者，不是参与者。
INSERT INTO collaboration_space_members (space_id, member_type, member_id, added_by)
SELECT s.id,
       CASE
         WHEN a.actor LIKE 'agent:%' THEN 'agent'
         WHEN a.actor LIKE 'team:%'  THEN 'team'
         ELSE 'human'
       END,
       CASE
         WHEN a.actor LIKE 'agent:%' THEN substr(a.actor, 7)
         WHEN a.actor LIKE 'team:%'  THEN substr(a.actor, 6)
         ELSE 'human'
       END,
       'kernel'
  FROM collaboration_spaces s
  JOIN conversations c ON c.id = s.subject_id AND s.subject_type = 'conversation'
  CROSS JOIN LATERAL jsonb_array_elements_text(c.participants) AS a(actor)
 WHERE a.actor <> 'kernel'
ON CONFLICT DO NOTHING;

-- 任务线程成员 = 派单方 + 承接方（票上第 4 条）。此后由内核**写进成员表**，
-- 不再查询时现算。
INSERT INTO collaboration_space_members (space_id, member_type, member_id, added_by)
SELECT s.id,
       CASE WHEN t.delegated_by LIKE 'agent:%' THEN 'agent' ELSE 'human' END,
       CASE WHEN t.delegated_by LIKE 'agent:%' THEN substr(t.delegated_by, 7) ELSE 'human' END,
       'kernel'
  FROM collaboration_spaces s
  JOIN tasks t ON t.id = s.subject_id AND s.subject_type = 'task'
 WHERE t.delegated_by <> 'kernel'
ON CONFLICT DO NOTHING;

INSERT INTO collaboration_space_members (space_id, member_type, member_id, added_by)
SELECT s.id, 'agent', t.assignee_agent_id, 'kernel'
  FROM collaboration_spaces s
  JOIN tasks t ON t.id = s.subject_id AND s.subject_type = 'task'
 WHERE t.assignee_agent_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- 项目空间成员 = 建它的人/Agent + Leader + **当时已归属该项目的 Agent**。
-- 注意这是一次**显式的一次性迁移**，不是"查询时按 project_id 反查"——后者正是
-- 本票要根除的第三套推导规则。此后成员一律显式增删。
INSERT INTO collaboration_space_members (space_id, member_type, member_id, added_by)
SELECT s.id,
       CASE WHEN p.created_by LIKE 'agent:%' THEN 'agent' ELSE 'human' END,
       CASE WHEN p.created_by LIKE 'agent:%' THEN substr(p.created_by, 7) ELSE 'human' END,
       'kernel'
  FROM collaboration_spaces s
  JOIN projects p ON p.id = s.subject_id AND s.subject_type = 'project'
 WHERE p.created_by <> 'kernel'
ON CONFLICT DO NOTHING;

INSERT INTO collaboration_space_members (space_id, member_type, member_id, added_by)
SELECT s.id, 'agent', p.leader_agent_id, 'kernel'
  FROM collaboration_spaces s
  JOIN projects p ON p.id = s.subject_id AND s.subject_type = 'project'
 WHERE p.leader_agent_id IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO collaboration_space_members (space_id, member_type, member_id, added_by)
SELECT s.id, 'agent', ag.id, 'kernel'
  FROM collaboration_spaces s
  JOIN agents ag ON ag.project_id = s.subject_id AND s.subject_type = 'project'
ON CONFLICT DO NOTHING;
`,
  },
  {
    version: '008_message_loop_guard',
    sql: `
-- Agent 间消息投递的防循环计数（21 号票：因果链 TTL + 无进展预算）。
--
-- ## 为什么是两个整数列，不是扫事件日志数出来的
--
-- 本项目栽过四次（提交 b432014）：拿一个带 limit 的列表去"遍历"或"计数"，
-- 超过 limit 之后数字会静静地停住、看不出它在说谎。链深与无进展计数改走
-- SQL \`列 = 列 + 1\` 原子自增（kernel/tasks/store.ts 的 bumpLoopCounters），
-- 没有任何一步需要拉列表。
--
-- ## 两列的重置条件不同，这是有意的（推演 §3.4、§4.6）
--
-- chain_depth 在人发起消息、或任务状态推进时都会清零（TaskStore.transition
-- 与 resetChainDepth）；no_progress_count **只**在任务状态推进时清零。
-- 否则"人偶尔插一句无关的话"就会连带把无进展预算也免单，预算就形同虚设。
ALTER TABLE tasks ADD COLUMN chain_depth      INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN no_progress_count INTEGER NOT NULL DEFAULT 0;

-- chain_peer_key：链深绑定的"对话对象"（内部字段，不出现在 TaskRecord/API 上）。
--
-- 无进展预算按票面定案是 per-任务（"per-任务连续计数"，字面明确），但因果链 TTL
-- 描述的是"消息带链深度、被消息唤醒后发出的消息深度递增"——这是一条**因果链**
-- 的概念，同一任务上"我问 A"与"我问 B"是两条互不相关的链，不该共享同一个计数。
-- 若只按任务池化，Worker 依次问几个不相关的人一句话就会被错记成一条越来越深的链，
-- 无端逼近熔断（假阳性），而这正是因果链 TTL 要避免误伤的那类正常协作。
--
-- 处置：记住"上一次是在跟谁（哪一对）对话"，对方变了就先把链深重置到 1 再继续，
-- 对方不变（同一对真在来回）才继续累加——这样典型的"A/B 反复打转"仍然会被
-- 正确地累计到熔断，只是不再被无关的第三方对话污染。
-- 三方及以上同时互相打转的极端情形（A↔B 与 A↔C 同时交替进行）没有被这一层
-- 单独兜住，但 no_progress_count（per-任务、不受此列影响）仍然是它的后备防线。
ALTER TABLE tasks ADD COLUMN chain_peer_key TEXT;
`,
  },
  {
    version: '009_team_leader_singleton',
    sql: `
-- 一个团队只有一个活着的 Leader（SPEC §5；06 号票）。
--
-- ## 为什么必须放在数据库，而不是只在团队服务里判一下
--
-- 因为"起一个 Leader"有三条互不相交的路：按模板实例化（TeamAssetService.instantiate，
-- Manager 的 spawn_worker 与 REST /instantiate 都走它）、人的直接控制面
-- （POST /api/agents 带 role: leader，SPEC §5 允许人绕过 Manager）、以及
-- **把一个停用的 Leader 重新启用**（AgentSupervisor.enable）。
--
-- 最后那条是最阴的：服务层的闸门在报错时会告诉人"先 disable 现有的那个，再起新的"，
-- 于是 disable L1 → 起 L2 → enable L1 这个序列**由错误信息本身教出来**，
-- 走完就是两个活着的 Leader。它们各维护一份 plan.md、各自派单各自验收，
-- 在团队频道上只表现为"有人在重复干活"，没有任何报错。
-- 服务层的"先查再改"在并发下也必然有窗口——与 Manager 单例同款理由（004 迁移）。
--
-- ## 判据的三个条件各自为什么在
--
-- - \`role = 'leader'\`：Worker 一个团队可以有很多个。
-- - \`state <> 'disabled'\`：停用正是"换人"的第一步，把停用的算进来这道闸门就从
--   "防重复"变成"锁死"，人连换 Leader 都做不到。**error 算活着**——那是个还在册、
--   待人排障的 Leader，多起一个只会让两份 plan.md 同时存在，根因一点没解决。
-- - \`team_id IS NOT NULL\`：不属于任何团队的 leader 角色 Agent（人直接建的临时统筹、
--   项目的 leader_agent_id）互不冲突，NULL 在唯一索引里本来也不相等，写出来是为了
--   让"这条约束只管团队内部"一眼可见。
CREATE UNIQUE INDEX agents_team_leader_uidx ON agents (team_id)
  WHERE role = 'leader' AND state <> 'disabled' AND team_id IS NOT NULL;
`,
  },
  {
    version: '010_task_worktrees',
    sql: `
-- per-task worktree 台账（07 号票；SPEC §8.4；设计文档 07 §七）。
--
-- 破例建表的理由与 agents / tasks / projects 相同：worktree 的当前态
-- （在哪、分支是什么、清理走到哪一步）必须**可查询且唯一**，内核清理、
-- 重派幂等复用、启动对账（10 号票）都要读它；从事件流折叠既慢又容易与真相分叉。
-- 创建/清理/降级仍然产生事件（由调用方写），事件日志依旧是变更历史的单点真相。
--
-- **刻意不给 tasks 表加 repo 列**：跨仓库任务 = 一个 task_id 多行（一对多），
-- 加列只能表达"最多挂一个仓库"（设计 §十三边界条件 5）。
CREATE TABLE task_worktrees (
  task_id        TEXT        NOT NULL,
  -- Workspace 注册表（repos.yaml）里的仓库名。不加外键：注册表是文件资产，
  -- 不是数据库对象，名字本身就是引用。
  repo_name      TEXT        NOT NULL,

  -- 建 worktree 那一刻的仓库绝对路径快照。注册表后来改了 path 不影响既存现场。
  repo_path      TEXT        NOT NULL,
  -- <worktrees根>/<taskId>/<repoName>/（设计 §六）。存绝对路径而不是每次现算，
  -- 与 tasks.dir 同款理由。
  worktree_path  TEXT        NOT NULL,
  -- coagent/task/<taskId>。带 coagent/ 前缀，用户在仓库里一眼分辨哪些 ref 是平台造的。
  branch         TEXT        NOT NULL,
  -- 任务分支的起点（裁决点 7：显式指定 / origin/HEAD / 当前 HEAD，实际用的必须留痕）。
  base_commit    TEXT        NOT NULL,
  -- 清理时分支的头。验收方按分支验，这个坐标与 base 一起圈定交付范围。
  head_commit    TEXT,

  -- active / kept / archived / removed / cleanup_failed。
  -- 取值与迁移规则在 kernel/worktrees/types.ts，刻意不用 CHECK 约束（与任务状态机同款理由）。
  state          TEXT        NOT NULL DEFAULT 'active',
  -- keep / archive / delete（裁决点 5，默认 delete 带干净度准入）。
  cleanup_policy TEXT        NOT NULL DEFAULT 'delete',
  -- 清理的如实记录：降级原因（"工作区脏，delete 自动降级 keep"）、归档落点等。
  cleanup_note   TEXT,
  -- cleanup_failed 的可见记录（§十三边界条件 7：重试仍失败不静默放弃）。
  last_error     TEXT,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (task_id, repo_name)
);

-- "这个仓库现在挂着几个 worktree"查这里，不数目录（设计 §六）。
CREATE INDEX task_worktrees_repo_idx  ON task_worktrees (repo_name);
-- 启动对账按 state 捞"还挂着/清失败"的现场。
CREATE INDEX task_worktrees_state_idx ON task_worktrees (state);
`,
  },
  {
    version: '011_task_plan_node',
    sql: `
-- 节点 ↔ task-id 对账（09 号票；SPEC §8.5 第 3 件感知事）。
--
-- 破例加列而不是只落事件：SPEC §7 的纪律是"加事件类型不加表，除非确实需要
-- 可查询的当前态"，而对账正是需要可查询的当前态——GUI 的项目图要为每个节点
-- 显示"它那一单现在什么状态"。从事件流折叠的话，每渲染一次项目图就要全表扫。
--
-- **不加外键指向任何东西**：plan.md 是 Leader 全权所有的活文档，节点随时可能被
-- 重写掉。外键会让"Leader 删了个节点"变成数据库错误，而 SPEC §8.5 明说重写即
-- 重规划、零摩擦。节点没了就是对账对不上，那是一条顾问式警告，不是一次写入失败。
ALTER TABLE tasks ADD COLUMN plan_node_id TEXT;

-- 对账是按项目查"这些节点各自挂着哪单"，所以索引带上 project_id。
CREATE INDEX tasks_plan_node_idx ON tasks (project_id, plan_node_id)
  WHERE plan_node_id IS NOT NULL;
`,
  },
];
