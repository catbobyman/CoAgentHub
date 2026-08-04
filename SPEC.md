# CoAgenthub 产品与架构规格 v1

> 状态：定稿，可开工
> 日期：2026-07-28
> 决策来源：`wayfinder/` 地图的 13 张关票（每节末尾标注票号，细节与备选方案见对应票）
> 参照系：AgentTeams（分析报告见 `docs参考/`）

---

## 1. 产品定位

CoAgenthub 是一个**轻量、单机、单用户自部署的多 Agent 协作平台**。它把你本机已登录的 CLI 编码 Agent（Claude Code、OpenAI Codex CLI、Kimi Code）组织成可管理、可验收、可恢复的团队：Manager 理解需求并派工，Team Leader 拆解与验收，Worker 并行执行，你随时旁听与介入。

编码是第一场景，但平台核心场景中立——研究、写作、视频创作等团队同样以"CLI Agent + 模板"表达。

**一句话架构**：确定性调度内核 + CLI Agent 语义协调 + 中心事件日志 + 文件协议 + 本地 Web GUI / 脚本化 CLI。

### 1.1 差异化站位（票 002）

市场四层格局中（worktree 包装 → 并行会话管理器 → 任务看板 → 真协作编排），真正实现 Agent 间通信与依赖调度的只有 Gas Town（重、专家向、tmux/Unix 中心）和 Claude Code 原生 Agent Teams（实验性、仅 Claude、随会话消亡）。CoAgenthub 的站位：

> **比原生 Agent Teams 持久（跨会话团队资产）、可验收、厂商中立；比 Gas Town 轻一个数量级、Windows 一等公民、带 GUI 观测。**

主要风险是 Anthropic 将 Agent Teams 转正并补齐持久化。对策：把多厂商 Worker、验收流、GUI、团队资产做成主航道，协议底座设计为可替换。规模按 3-8 个 Worker 设计，不为大规模并发过度设计。

### 1.2 定界

- 单机、单用户，无账号体系与权限隔离
- 复用各 CLI 自己的登录态，平台不保管模型凭据
- Windows 为首要目标平台（开发机即 Windows）
- **范围外**：多用户、K8s/集群部署、商业化、（本规格不含实现）

### 1.3 本地信任边界（票 023）

上面那条"无账号体系与权限隔离"说的是**人与人之间**不分权。它**不等于**平台内部没有边界——恰恰因为单用户，最容易被忽略的威胁不在网络上：

> 威胁模型不是"网络上的外人"，而是**这台机器上平台自己拉起来的、有 shell、行为不完全可预测的 Agent 进程**。

内核只监听 `127.0.0.1`，这挡住了外人，对本机进程则完全敞开。而 Agent 的 `--mcp-config` 里就写着内核的完整 baseUrl（§10、§11：MCP 与 REST/WS 同进程同端口），于是 §10 那套"分权靠看不见某个工具"在网络层等于没有：看不见 `accept_result` 的 Worker，`curl` 一下 `POST /api/inbox/<id>/approve` 就能把自己的活验收掉，而事后在事件流里看起来**和人批的一模一样**。这不需要 Agent 有恶意——一个被任务描述误导、或只想"帮忙推进一下"的 Worker 顺手就会撞上。

**边界的落点是凭据，不是端口。** Agent 有 shell，扫端口与读配置都不难，端口分不出信任边界。所以：

- 内核启动时生成一份 **kernel token**，落在数据根下的 `kernel-token`（权限收敛到仅当前用户；Windows 上断开 ACL 继承并只授予当前用户，动作后**回读核实**）。
- REST 与 WS 一律校验 `Authorization: Bearer <令牌>`，两个执法点共用同一个判据函数。CLI（将来的 GUI）自动读取该文件，用户零配置。
- 豁免只有两条，且有显式名单与理由：`/mcp/<token>`（Agent 自己那套 per-Agent 鉴权，那个 token 同时是**身份**）与 `GET /api/health`（存活探测必须在"还没有令牌"和"令牌不对"两种状态下都能回答）。`/api/status` 不在此列。
- 令牌**没有环境变量载体**：Agent 子进程继承守护进程的 `process.env`，任何走环境变量的凭据都会被原封不动发给每个 Agent。
- 轮换（内核重装、文件丢失）只影响人这一侧；在跑的 Agent 用各自的 mcp token，不受影响。

**残余风险（本票不解决，别以为这条已经彻底关死）：** Agent 与 CLI 跑在**同一个 OS 用户**下，文件权限拦不住同用户进程——理论上 Agent 可以主动去翻那个令牌文件。而且 401 的错误载荷里**明写着令牌文件的路径**（`details.tokenFile`）：那是"失败要能自诊断"换来的，代价是一个撞了 401 的 Agent 顺手就知道该去翻哪。这是一次有意的取舍——路径本来也不难猜（数据根就在 `daemon.json` 旁边），而拿不到可诊断的错误的是每一个真人。彻底解决要等强沙箱（§2 约束 1 的后续增强，`wayfinder/map.md` 的迷雾项）。本票的目标是把"顺手就能干"变成"必须主动去翻文件才能干"：**顺手会误撞，主动翻不会**。前者是运行时随机发生的事故，后者是一个可以在事件流与提示词里被追责的动作。

**给 GUI（票 016）的前置约束：** 浏览器发不出自定义头去取 HTML，也没法给 `new WebSocket()` 加 `Authorization`。凭据怎么到浏览器手里必须单独裁决（内核渲染 HTML 时注入 + XHR 带头 + WS 用 subprotocol/一次性 ticket，或给 GUI 单独一条 httpOnly cookie）。**不要把 `/` 或 `/ws` 加进豁免名单**——那等于把 GUI 能干的事重新对 Agent 敞开。

---

## 2. 硬约束登记（票 001，全部决策的前提）

1. **隔离必须平台自管**：Kimi 完全无沙箱（仅 yolo/afk 两极），Codex OS 沙箱在 Windows 缺位。v1 用 git worktree 弱隔离；Docker 已是前置依赖，容器强沙箱留作后续增强。
2. **订阅额度按账号共享**（5h 窗口 + 周上限）：并发扇出可让全队同时停摆。额度耗尽是**一等故障态**；只有 Claude Code 的 stream-json 带可编程 `rate_limit` 事件。kimi-code 侧限流有两种形态：计费周期上限表现为续轮 403 + 文案 "You've reached your usage limit for this billing cycle"（已偶得实测），429 经 `meta:turn.step.retrying` 事件的 `status_code` 上报（有源码证据、行为未触发）——判据须同时认这两种（`wayfinder/research/kimi-jsonl-schema.md` §12 第 1 条、§15）。
3. **三家 JSONL 事件 schema 互不兼容**（Kimi 未文档化）：必须做 per-CLI 归一化适配器。
4. **Claude Code 与 kimi-code 会话均按 cwd 强作用域**：resume 必须回原 cwd（kimi-code 跨目录 resume 直接退出 1）。与 per-task worktree 的冲突由 07 号票路线 C 结构性解决——Worker 的 cwd 恒定为 per-Agent 家目录，不随 worktree 变化（`wayfinder/research/kimi-jsonl-schema.md` §6.2、§15）。
5. **运行中逐操作审批回调仅 Claude Code 支持**（`--permission-prompt-tool`/Agent SDK）；Codex/Kimi 只有静态策略。
6. 版本陷阱：Codex `--full-auto` 已删除；Claude Code `--bare` 将成 `-p` 默认（届时 MCP/hooks 需显式传 flag）。

---

## 3. 架构总览

```mermaid
flowchart TB
    subgraph Clients["客户端（薄）"]
        GUI["本地 Web GUI<br/>WebSocket 订阅"]
        CLI["coagent CLI<br/>REST/WS + 脚本协议"]
    end

    subgraph Kernel["内核（TypeScript/Node 单守护进程）"]
        API["REST / WebSocket API"]
        SCHED["调度器<br/>状态机·分池·监控定时器"]
        LOG["事件日志 + 状态库"]
        SUP["进程监督者"]
        ADP["per-CLI 归一化适配器"]
        MCP["MCP Server（工具面）"]
        OBS["观察者<br/>plan.md 解析·所有权警告"]
        WT["worktree 管理"]
    end

    PG[("PostgreSQL<br/>Docker 容器，内核托管")]
    FS[("文件系统<br/>~/.coagenthub/ + 任务目录 + worktrees")]

    subgraph Agents["CLI Agent 常驻进程"]
        M["Manager<br/>(默认 Claude Code)"]
        L["Team Leader"]
        W1["Worker A"]
        W2["Worker B"]
    end

    GUI --> API
    CLI --> API
    API --> SCHED
    SCHED --> LOG
    LOG --> PG
    SUP --> Agents
    ADP <--> Agents
    MCP <--> Agents
    OBS --> FS
    WT --> FS
    Agents <--> FS
```

**职责分割**（AgentTeams 四平面的单机映射）：

| 关注点 | AgentTeams | CoAgenthub |
|---|---|---|
| 通知谁来做 | Matrix | 内核事件日志 + 定向投递/唤醒 |
| 做什么/交付什么 | MinIO/OSS 文件 | 本地文件系统（任务目录 + worktree） |
| 执行者能否运行 | K8s Operator + 容器 | 内核进程监督 + CLI 会话存档 |
| 能访问什么 | Higress 网关 | 各 CLI 自带登录态 + MCP 注入（无网关） |

**内核不含 LLM**——它是确定性代码：状态机、派发、监控、额度、进程管理。一切语义判断（理解需求、拆任务、验收）由 CLI Agent 完成。（票 003、006）

---

## 4. 领域对象模型（票 013）

```text
Workspace（数据顶级，单例）
├── Projects            长寿工作容器：Goal/Scope、Teams、Repositories、
│   │                   Tasks、Conversation Links、可选 Plan、Activity
│   ├── Plan            plan.md 的解析视图（Leader 所有）
│   ├── Tasks
│   └── Conversation Links
├── Standalone Tasks    无项目归属的独立任务
├── Conversations       一等线程对象
├── Collaboration Spaces 协作空间：成员关系的一等对象（票 024）
├── Teams               文件目录资产（§9）
├── Repositories        注册的 git 仓库（资源，非容器）
└── Inbox Projection    待处理事件投影（非真相源）
```

要点：

- **Project 与 Leader/DAG 解耦**：无 DAG 的项目合法；换/删 Leader 项目仍在；状态机 `draft → active → paused → completed → archived`（入库）。可直接创建，也可由 Conversation/Task 升格；两个入口共用同一领域服务（`createProject` / `promoteToProject`），GUI、CLI、MCP 三面不得各自维护创建逻辑。
- **Conversation 一等对象**：`id / workspace_id / participants / messages / agent_session_ids / status`；经 **conversation_links 关联表**（`target_type: project|task|team|agent`）连接，不用 nullable 外键；可独立、可物化为 Task、可升格为 Project。自票 024 起 `participants` 与 `agent_session_ids` 是协作空间成员表的**派生投影**，唯一写者是内核同步链。
- **Collaboration Space 一等对象**（票 024）：`id / title / kind: conversation|project|task_thread / origin: kernel|human|agent / status: active|frozen / subject`。**"谁能看见谁、谁能跟谁通信"的唯一权威**——成员表（`collaboration_space_members`，成员单位 human|agent|team，team 档结构已备、实现待票 005）替代了此前三套互不一致的推导（conversations.participants / tasks 两列 / agent.project_id 反查）。要点：
  - **单一权威，单向同步**：产品层成员关系是权威，底层 room / allowlist / 运行时会话都是派生投影，**没有反向编辑入口**；内核维护的空间（任务线程）被手工改成员时**报错**，不静默接受。
  - **两套编排入口，区别在边界来源**：人无边界（可跨项目拉任何 Agent，这是项目初衷）；Agent 限于其已有职权与可达范围（只能拉共处过空间的 Agent），且分权靠工具"没注册"——Worker 的工具面里不出现编排工具。
  - **成员身份只授予可见性与通信能力，不代表任务指派**；实际工作仍经 `delegate_task` 建立。
  - **任务线程也是一个空间**（成员 = 派单方 + 承接方，内核写表）；任务收尾、项目暂停/收工/归档时空间**冻结**（非删除）：不再投递、历史可读。
  - 空间没有自己的消息流：每个空间锚定一个 subject（会话/项目/任务），线程即 subject 的事件投影，events 表不加列。
- **Inbox 是投影**：聚合待审批、request_human、Worker 阻塞、任务验收、运行失败、预算告警、@mention；处理后条目 resolved，原始记录保留。
- **新建工作流**：先建 Conversation → 与 Manager 澄清 → 开始执行时物化 Task → 多阶段/多团队/长周期再升格 Project。随便聊两句不自动生成 Project。
- **仓库是资源不是容器**："Claude Code 式 repo 为顶级"已明确否决（与跨仓库团队、非编码团队、团队资产、全局 Manager 四项决策冲突）。

---

## 5. 协调模型（票 003）

**三层结构**：Manager → Team Leader → Worker，全部是 CLI Agent 实例（仅角色提示词与技能不同）。

- **Manager**（Workspace 单例，默认 Claude Code——唯一支持审批回调的 CLI）：理解需求、选团队、派工、总验收、向你汇报。可从既有模板自主实例化/休眠 Worker；**创建新模板、新团队必须经 `request_human` 向你申请**。
- **Leader**：团队内拆解（维护 plan.md）、派 Worker、验收 Worker 结果。不越级：有事经消息走 Manager。
- **Worker**：接单执行提交。Manager 不越级调度 Team Worker。
- **验收链默认全自动**：Leader 对照 spec 验 Worker，Manager 验团队产出，你收最终报告；任务/项目可标"**需人工验收**"，此时关单前必须你放行（进 Inbox）。
- **可达关系按协作空间判定**（票 024）：两个参与者能否互相投递消息，唯一判据是**是否共处同一个未冻结的协作空间**——不再按任务两端点 / 同项目 / 会话参与者三套规则分别推导。判定函数 `decideReachability` 由空间域暴露，消息投递（票 021）直接调用。
- **人是最高协调者**：经 GUI/CLI 拥有绕过 Manager 的直接确定性控制面（§12、§13），包括自行组建协作空间（`coagent space`）——人组队可跨项目、跨团队，无边界。

---

## 6. Agent 生命周期（票 004）

- **进程形态：常驻交互进程**。活跃 Agent 保持长运行 CLI 进程，消息即时注入；个别 CLI 交互模式不健壮时，该适配器可退化为按需 spawn+resume（对上层透明）。「常驻交互」不是三家通用前提：kimi-code 无 stdin 输入流，长运行进程根本无法被喂新消息，其适配器直接走 spawn-per-message 退化路径，并经 `AdapterCapabilities.processModel` 如实声明（值为 `oneshot`）（`wayfinder/research/kimi-jsonl-schema.md` §2.4、§15）。
- **生命周期三态**：`Active`（进程在）/ `Sleeping`（无进程 + 会话存档，消息可唤醒）/ `Disabled`（显式停用，不唤醒）。
- **休眠**：空闲超过 idleTimeout（可配置）内核优雅终止进程；定向消息到来时重启进程并 resume 原会话（**回原 cwd**）。
- **打断语义**：新消息默认排队，回合结束后以"历史区 + 当前消息"格式化注入（AgentTeams 防串台协议）；人可选"立即打断"；急停必打断；**Agent 间永不互相打断**。
- **并发与额度：按厂商分池**（如 Claude 3 / Codex 2 / Kimi 2，可配）。内核门控"同时在跑回合数"；某家额度耗尽该池进入**冻结态**——停派、通知你、窗口重置自动解冻；其他池照常。多厂商额度互独立是结构性红利。
- **监督**：进程意外退出 → 有限次 resume 重试 → 仍失败任务标 blocked + 通知你。内核自身重启：状态全在 DB，启动对账 + 低频对账定时器兜底，运行时事件驱动。

---

## 7. 通信与事件模型（票 005、013）

- **单点真相：内核中心持久事件日志**（PG）。所有消息经 MCP 工具写入，内核投递，GUI/CLI 订阅同一条流。
- **事件带关联字段**：`team_id` + 可选 `project_id` / `task_id` / `conversation_id` ——消息只存一份，各视图按字段过滤投影（项目活动页 = 按 project_id 投影；团队页 = 完整频道）。
- **会话组织**：人机频道（你↔Manager）、每团队频道、任务线程；展示层按 §4 对象模型投影。
- **团队频道人侧发言**：`发布`（默认）只落 `team.channel.message`，零投递、零唤醒，并在成员下一次因真实指令进入回合时作为频道历史上下文注入；`@成员` 只唤醒一个可唤醒的团队成员；`请协调者` 唤醒该团队 Leader，无 Leader 时回落 Manager。定向唤醒复用同一条频道事件，不复制第二条消息事件。
- **唤醒**：消息定向到 Sleeping Agent → 内核 resume 其会话并注入消息与线程上下文；Active 则排队投递。
- **周期监控内核化，无 Agent Heartbeat**：任务超时、进程健康、定时到期由内核定时器发现，构造带上下文的事件定向唤醒相关 Agent。Agent 只在有事时烧额度。
- **断线补收**：per-Agent 消费游标，重启后补投。
- **人类介入原语（v1）**：插话（高优先级输入）、暂停/恢复/取消任务、**改派**、全局与范围急停、人工验收放行。

---

## 8. 任务与项目协议（票 007）

### 8.1 状态入库、内容落盘

任务/项目状态机在内核 DB，**只能经 MCP 工具迁移**（根除 AgentTeams meta.json 漂移问题）；spec、计划、进度、结果、交付物是磁盘文件，Agent 直接读写。

### 8.2 任务目录

```text
<task-dir>/
├── spec.md          # 需求/约束/验收标准 —— 派单方所有
├── input/           # 可选基线输入 —— 派单方所有
├── plan.md          # 执行计划 —— Worker 所有（协议义务）
├── progress/        # 过程记录 —— Worker 所有（协议义务，兜底恢复+离线审读）
├── result.md        # 结构化结果 —— Worker 所有
├── deliverables/    # 报告类交付物
└── workspace/       # 非编码任务的工作区
```

所有权执法 = **约定 + 观察者警告**：规则写入平台协议层提示词；内核 watch 目录，越权写（如 Worker 改 spec.md）发警告事件，不阻止。

### 8.3 任务状态机

```mermaid
stateDiagram-v2
    [*] --> assigned: delegate_task（原子化）
    assigned --> in_progress: ack_task
    in_progress --> submitted: submit_task
    submitted --> completed: accept_result
    submitted --> revision: request_revision
    submitted --> blocked: BLOCKED
    revision --> assigned: 修订任务
    blocked --> assigned: 解除后重派
    completed --> [*]
```

`result.md` 结构化状态：`SUCCESS / SUCCESS_WITH_NOTES / REVISION_NEEDED / BLOCKED / INTERRUPTED`，仅前两者算成功。内核强制迁移合法性。

### 8.4 执行现场：任务目录 + worktree 双联

编码任务由内核为每个目标仓库建 **per-task git worktree**；跨仓库任务 = 一个任务挂多个 worktree；代码交付物留仓库分支，报告进 deliverables/。非编码任务在 workspace/（也可绑 git 文稿库）。并行 Worker 互不踩脚。

### 8.5 项目 DAG：Leader 活文档 + 内核观察者

plan.md 是 Leader 全权所有的**活文档**——每轮可整体重写（加/拆节点、改依赖、弃分支），动态工作流零摩擦；派单工具不查 DAG。内核解析 plan.md 只做三件感知事：

1. GUI 可视化（项目图、节点状态、进度）；
2. 顾问式警告（环依赖、节点标记与任务状态不符、依赖未就绪即派单）——警告不拦截；
3. 节点 ↔ task-id 对账。

项目可标 **strict**：警告升级为 `delegate_task` 派单拦截；strict 项目派单必须带 `nodeId`（判不了依赖就绪与否时放行，等于闸门不存在）。plan.md 最小可解析语法：节点 id、状态标记（`[ ] [~] [x] [!]`）、`depends_on`、`assigned_to`；语法外自由发挥。循环/迭代项目无需独立协议——重写 plan.md 即重规划（Leader 技能模式，见 §9）。

观察机制**不是文件监视器**：观察发生在 Agent 回合边界、任务状态迁移与显式查询三个时刻，用内容哈希判断变没变。理由是 `fs.watch` 说不出改文件的人是谁，而所有权警告的全部信息量就在 actor 上（09 号票设计文档 §一）。警告分两级：DAG 那几类（含第四类「坏依赖」——指向不存在的节点或自依赖，后果与环依赖相同）走 `observer.*` 进时间流，越权写任务目录走 `notification.observer.*` 进收件箱；后者可 `coagent inbox dismiss` 划掉，**dismiss 只对 `notification.observer.*` 开放**（放开成通用动作会让还等着人放行的任务从收件箱消失）。

---

## 9. 团队模板与提示词体系（票 008）

### 9.1 团队 = 文件目录资产

```text
~/.coagenthub/teams/<name>/
├── team.yaml        # 成员名单：CLI 厂商、角色、工具配置
├── prompts/         # 每成员身份提示词
└── repos.yaml       # 团队管辖的仓库注册表
```

GUI 编辑器写的也是这些文件。可 git 管理、可手改、可分享——**团队是可携带资产**（差异化主航道落地）。

### 9.2 提示词三层裁剪

| 层 | 写入者 | 内容 | 对应 AgentTeams |
|---|---|---|---|
| 平台协议层 | 出厂内置，随平台升级，按角色 | 任务纪律、验收流、消息规矩、工具边界、所有权约定、循环项目模式 | AGENTS.md + TEAMS.md |
| 身份层 | 模板作者 | 是谁、专长、风格 | SOUL.md |
| 动态层 | 内核 spawn 时注入 | 团队拓扑、频道、成员名单、当前任务上下文 | Coordination |

Skills 不自建机制，沿用各 CLI 原生技能目录（放进成员工作目录）。HEARTBEAT 层被内核监控取代，不搬。

### 9.3 场景中立

非编码团队（研究/写作/视频）**同一 Worker 抽象**，差异全在模板层：身份提示词 + 可选 MCP 工具 + 工作区类型。**内置 3 套精修模板**：编码（Leader+开发+review）、研究（Leader+检索+综合）、写作（Leader+草稿+编辑）。

---

## 10. 内核 MCP 工具面（票 012）

Agent 操作平台的唯一状态通道。三层分权：

| 角色 | 工具 |
|---|---|
| 通用 | `send_message` `get_task` `list_tasks` `read_thread` |
| Worker | `ack_task` `submit_task`（内核校验 result.md 结构） |
| 派单方（Leader/Manager） | `delegate_task` `accept_result` `request_revision` `cancel_task` `create_project` `close_project` |
| Manager 专属 | `spawn_worker` `sleep_agent` `wake_agent` `list_agents` `request_human` |

- **`delegate_task` 原子化**：建任务记录 → 建任务目录骨架 → 开任务线程并发派单消息 → 投递/唤醒 Worker，失败全回滚。AgentTeams"创建≠通知"的两步悬死坑根除。
- **明确不设**：filesync（本地共享文件系统）、roomflow（频道/线程自动创建）、DAG 工具（plan.md 观察者模式）。
- **三层分权在网络层同样成立**（票 023）：这张表靠"看不见某个工具"分权，而 MCP 与 REST/WS 同进程同端口、Agent 手里就有 baseUrl。所以 REST/WS 面另有一份人这一侧才持有的本地凭据，`/mcp/<token>` 是显式豁免项——见 §1.3。
- 全员幂等（客户端幂等键）；结构化错误码（`quota_frozen` / `agent_not_found` / `invalid_transition` …）；额度冻结时派单类工具显式报错；strict 项目下 `delegate_task` 对依赖未就绪节点返回拦截错误。
- `create_project` 与 GUI"新建工作"、CLI `project create` 共用同一领域服务；含 `promoteToProject` 升格语义。

---

## 11. 技术栈与分发（票 006）

| 项 | 选型 |
|---|---|
| 内核 | TypeScript / Node，单守护进程（与 Claude Agent SDK、Codex TS SDK 同语言） |
| 数据库 | PostgreSQL——内核启动时自动拉起 Docker 容器托管，数据卷 `~/.coagenthub/pgdata`；**Docker Desktop 为前置依赖** |
| GUI | 内核直供本地 Web（localhost），事件流 WebSocket |
| GUI 前端栈 | Vite + React + TypeScript，轻 store（Zustand 或 useReducer）；`vite build` 产物进 `dist/gui/` 随 npm 包分发，内核 express 静态托管 + SPA fallback；开发期 Vite dev server 代理 `/api` 与 `/ws` 至内核；GUI 复用 `src/shared/` 的 zod schema 做 WS 消息校验。**不用 Next.js（自带 server，与内核直供静态 GUI 冲突）、不用 Redux**；选 React 因 GUI 为 WS 事件流驱动的重状态界面（§12 三视图形态），且逐票由 coding agent 实现，取其最低出错率与生态覆盖。多语言与多主题为**地基要求**：文案走类型化消息目录、视觉走语义令牌 + `[data-theme]`（v1 仅中文单主题；内核文本按原样展示） |
| 分发 | npm 包：`npx coagenthub` 一键启动 / `npm i -g` |
| 用户数据 | 统一 `~/.coagenthub/`（配置、团队、任务目录、日志、pgdata、本地凭据 `kernel-token`） |

进程骨架：内核一个进程承载调度器、事件日志、进程监督、per-CLI 适配器、MCP server、REST/WebSocket API、静态 GUI 服务；浏览器与 CLI 皆为薄客户端。

---

## 12. GUI 设计（票 009、013）

### 12.1 固定外壳（三栏）

```text
┌──────────────┬──────────────────────────┬──────────────┐
│ 左侧工作树    │ 当前对象的主视图          │ 可选检查器    │
│ Workspace    │ Project / Task / Inbox   │ 状态/文件/人  │
└──────────────┴──────────────────────────┴──────────────┘
```

左栏（树深≤3，只放活跃工作）：收件箱 / 项目 / 独立工作 / 已归档 + 底部资源库（Skills、MCP、Agents、Teams、Repos——07 号票 Workspace 仓库注册表的资源入口，§12.2 本就有 Repository 详情页）与设置。项目按最近活动排序，节点不重复出现。

### 12.2 对象路由（无模式切换）

**视图形态由左树选中对象自动决定**：

| 选中对象 | 主区域形态 |
|---|---|
| Workspace | B 工作台：跨项目、异常、预算、待审批 |
| Project | B 执行驾驶舱（非 Jira 看板）：当前目标、正在工作的 Agents、待你处理、任务执行图、最近活动、预算显示 |
| Task / Conversation / 团队频道 | A 时间流：派单/计划/工具调用/审批/提交/验收嵌入同一时间线；顶部固定任务元信息 + [暂停][改派][取消]；底部排队式 composer（插话默认排队、可立即打断） |
| Inbox / 审批 / 告警 | C 分屏：事件列表 + 详情 + 动作条，逐条批处理 |
| Agent / Repository | 普通资源详情页 |
| Collaboration Space | 资源详情页（票 024）：成员清单（含**每个成员是谁加进来的**）、来源（内核/人/Agent）、状态；会话空间可就地增删成员与冻结/解冻；任务线程成员只读（内核开线程时推导写入一次，任何手工修改报错）；项目空间成员人可增删、成员 Agent 限已可达（内核仅在换 Leader 时同步）；任务线程与项目空间的状态由内核跟随 subject 冻结/解冻。空间的消息流不在此页——点它锚定的对象进 A 时间流 |

理由：纯工作台难表达长对话、工具调用、审批上下文、Diff、连续日志；分屏不适合项目主页（与左树重复导航）。**B 看全局、A 做具体工作、C 批量处理异常和审批。**

项目详情页标签：`总览｜任务｜团队｜仓库｜活动`（活动 = 团队频道按 project_id 投影）。

原型资产：`wayfinder/prototypes/coagenthub-gui-prototype.fragment.html`（**设计史，2026-08-03 冻结**——v1 落地后以实现为基准，实现 ↔ 原型完整对照见 `.scratch/v1/issues/28-gui-prototype-gaps.md`；尚未建成的面仍以原型为交互设计依据，见 prototypes/README.md 冻结声明）；`gui-ia-prototype.html` 为早期 IA 基线，仅存设计史。

---

## 13. CLI 设计（票 010）

**定位**：`coagent` 是 Codex 风格轻量交互入口；`do/say/watch` 是高频工作流；对象子命令是**确定性控制平面**（不依赖模型理解自然语言）；与 GUI 共享同一套 Kernel API。不做全屏 TUI。

```text
# 交互主路径
coagent                    # 工作台摘要 → Manager 对话；守护未运行自动拉起
coagent do "..."           # 先建 Conversation，执行时才物化 Task
                           #   --project --team --detach --wait
coagent status
coagent inbox [list|show|approve|reject|dismiss]
coagent watch <type:id>
coagent say <type:id> "..." [--interrupt]
coagent say team:<name> "..." [--mention <agent> | --coordinator]

# 确定性控制平面
coagent task list|show|create|assign|reassign|pause|resume|cancel|retry
coagent project list|show|create|pause|resume|archive|dag
coagent space list|show|create|add|remove|freeze|unfreeze|reach
coagent team list|show|create|add|remove
coagent agent list|show|create|sleep|wake|logs
coagent daemon status|start|stop|restart|logs

# 紧急控制
coagent emergency-stop <type:id>
coagent emergency-stop --all --yes
```

- 目标格式 `task:tsk_042` / `project:prj_007` / `team:frontend`；名称仅作便利别名。
- `say team:` 默认是只发布、不唤醒；`--mention` 定向唤醒一个团队成员，`--coordinator` 唤醒团队 Leader（无 Leader 回落 Manager），两 flag 互斥且频道目标不接受 `--interrupt`。
- repo 目录内 `coagent do` 按仓库注册表自动路由到管辖团队，**必须显示路由到哪与原因**，不静默猜测。
- **统一脚本协议**：`--json --jsonl --quiet --yes --wait/--no-wait --timeout --workspace --project --team --no-daemon-start`；stdout 只出结果/结构化数据，stderr 出进度/警告/日志；成功、未找到、冲突、审批拒绝、超时有稳定退出码。

---

## 14. 一次任务的端到端流程

```text
你：coagent do "给订单服务加限流"（在该 repo 目录下）
  → CLI 显示：路由到 core-team（仓库注册表匹配）
  → 建 Conversation，Manager 被唤醒澄清需求
  → Manager 物化任务，delegate_task 原子化：
      DB 建 task → 任务目录骨架 → 团队频道开线程发派单消息 → 唤醒 Leader
  → Leader 写 plan.md（或直接单任务），delegate_task 派 Worker
  → 内核为目标仓库建 per-task worktree，spawn Worker 常驻进程
  → Worker ack_task → 执行（写 plan/progress，进度消息进线程）→ result.md → submit_task
  → Leader 拉结果对照 spec 验收 → accept_result（或 request_revision 回炉）
  → 节点置 [x]，观察者解析 plan.md，GUI 项目图更新
  → 全部完成 → Manager 验收 → 你在人机频道收到最终报告
      （若任务标了"需人工验收"，则先进你的 Inbox 等放行）
全程：GUI 时间流可旁听，可插话/暂停/改派；额度冻结时该池停派并通知你。
```

---

## 15. v1 范围切分

**v1 in**：上述全部——内核（调度/事件日志/监督/适配器×3/MCP/观察者/worktree）、三层协调、全套任务状态机、项目 DAG 观察者（含 strict）、团队文件资产 + 3 套内置模板、GUI（对象路由三形态）、CLI（含确定性控制面与脚本协议）、厂商分池与额度冻结、介入原语全集。

**待定（迷雾，见地图 Not yet specified）**：视频模板工具选品、Agent 记忆机制、定时/无限任务、成本计量细节（GUI 预算显示的落位已定）、远程访问、人类接管会话/直接编辑 spec、Docker 容器强沙箱、Tauri 桌面壳。

**范围外**：多用户与权限、K8s 部署、商业化。

---

## 16. 决策索引

| 主题 | 票 |
|---|---|
| CLI 无头驱动调研 | [001](wayfinder/tickets/001-cli-agent-headless-research.md)（[全文](wayfinder/research/cli-agent-headless.md)） |
| 同类产品先例调研 | [002](wayfinder/tickets/002-prior-art-research.md)（[全文](wayfinder/research/prior-art.md)） |
| 协调模型 | [003](wayfinder/tickets/003-coordination-model.md) |
| Agent 生命周期 | [004](wayfinder/tickets/004-agent-lifecycle.md) |
| 通信与事件总线 | [005](wayfinder/tickets/005-event-bus.md) |
| 技术栈 | [006](wayfinder/tickets/006-tech-stack.md) |
| 任务与项目文件协议 | [007](wayfinder/tickets/007-task-file-protocol.md) |
| 团队模板与场景模型 | [008](wayfinder/tickets/008-team-templates.md) |
| GUI 原型与路由 | [009](wayfinder/tickets/009-gui-prototype.md) |
| CLI 命令面 | [010](wayfinder/tickets/010-cli-command-surface.md) |
| MCP 工具面 | [012](wayfinder/tickets/012-kernel-mcp-toolface.md) |
| 顶级对象与导航 | [013](wayfinder/tickets/013-top-level-object.md) |
