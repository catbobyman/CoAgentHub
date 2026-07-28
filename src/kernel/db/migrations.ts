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
];
