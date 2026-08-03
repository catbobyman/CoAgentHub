# CoAgenthub

CoAgenthub 是一个轻量、单机、单用户自部署的多 Agent 协作平台。`coagent` CLI 是本地 Kernel 的薄客户端：高频入口负责发起、沟通和旁听工作，对象子命令提供不依赖模型理解的确定性控制面。

当前版本要求 Node.js 20.11 或更高版本；默认本地配置还需要可用的 Docker Engine 来承载 PostgreSQL 容器。

## 从源码运行

```shell
npm ci
npm run build
npm link
coagent --help
```

除 `daemon` 控制命令外，需要访问 Kernel 的命令会在守护进程未运行时默认尝试启动它。自动启动可能同时准备本地 PostgreSQL；自动化环境不允许这类副作用时，请显式加 `--no-daemon-start`，并自行保证守护进程已就绪。

## CLI 命令面（SPEC §13）

裸 `coagent` 先显示工作台摘要；在 stdin/stdout 都是 TTY、未使用机器输出或 `--quiet`，且 Manager 已初始化时，随后进入逐行 Manager 对话。输入 `/exit` 或按 Ctrl-D 退出。脚本中使用裸命令只会得到摘要，不会等待交互输入。

```text
# 高频工作流
coagent
coagent status
coagent do "<诉求>" [--agent <Agent>] [--project <项目>] [--team <团队>] [--direct]
                         [--review human|auto] [--wait|--no-wait|--detach]
coagent say <agent:…|task:…|conversation:…|team:…> "<消息>" [--interrupt]
                         [--mention <Agent> | --coordinator]
coagent watch <agent:…|task:…|conversation:…|project:…|team:…>
coagent inbox list|show|approve|reject|dismiss
coagent gui [--no-open]

# 确定性对象控制面
coagent task list|show|create|assign|reassign|pause|resume|cancel|retry
coagent project list|show|create|resume|pause|complete|archive|dag
coagent space list|show|create|add|remove|freeze|unfreeze|reach
coagent team list|show|create|add|remove|spawn
coagent manager status|init
coagent agent list|show|create|logs|sleep|wake|disable|enable
coagent daemon status|start|stop|restart|logs

# 紧急控制
coagent emergency-stop <task:…|project:…|team:…|agent:…> [--reason <说明>]
coagent emergency-stop --all --yes [--reason <说明>]
```

运行任一层级的 `--help` 可查看该命令的参数、必填项和状态约束，例如：

```shell
coagent task create --help
coagent task reassign --help
coagent emergency-stop --help
```

“先建现场、后选人”的确定性流程为：

```shell
coagent task create "整理发布清单" --spec "列出发布前必须完成的核对项" \
  --project release-v1 --team core --review auto
coagent task assign task:tsk_042 --agent api-worker --note "现在可以开工"
```

### 图形界面

`coagent gui` 是打开本地 GUI 的唯一正门：它换一张一次性登录票并拉起默认浏览器。

```shell
coagent gui
```

凭据链是「一次性 ticket → httpOnly cookie」：CLI 持本地 kernel token 换票，浏览器打开 `/auth?ticket=…` 后内核当场核销并下发会话 cookie，再 302 进界面。票据两分钟内有效且只能核销一次——同一条 URL 再打开会得到 401。登录后 cookie 留在浏览器里，此后直接访问打印出来的地址即可，不必每次都走本命令。

界面是固定三栏（左侧工作树 / 主视图 / 可选检查器），**主视图形态由左树选中的对象自动决定，没有模式开关**：

| 选中 | 主视图 |
| --- | --- |
| 工作区 | 工作台：跨项目状态、异常、预算、待审批 |
| 项目 | 执行驾驶舱：当前目标、正在工作的 Agents、待你处理、任务执行图、最近活动、预算；标签页为 `总览｜任务｜团队｜仓库｜活动`（活动 = 团队频道按项目投影） |
| 任务 / 会话 / 团队频道 | 时间流：派单、计划、工具调用、审批、提交、验收在同一条时间线上，顶部是任务元信息与 [暂停][改派][取消]，底部是排队式输入框（插话默认排队，可立即打断） |
| 收件箱 | 分屏：事件列表 + 详情 + 动作条，键盘逐条批处理（`↑/↓` 或 `j/k` 换条，`A` 通过、`R` 打回、`D` 划掉，`Esc` 收起表单） |
| Agent / 仓库 | 资源详情页（只读） |

任务执行图读的是项目 Leader 那份 `plan.md`：文件改动后内核重新解析并广播，图会自己更新，不需要刷新页面。收件箱里处理过的条目**不会消失**，而是标成「已处理」留在原地，可在「显示已处理」里回溯——收件箱是事件的投影，不是真相源。

在无浏览器的环境里用 `--no-open` 只打印入口地址：

```shell
coagent gui --no-open --json
```

GUI 与 CLI 共享同一套 Kernel API 与同一份鉴权，两边看到的状态一致；Agent 自己拿不到这套凭据。

### 目标引用

显式目标使用 `type:id`，例如 `task:tsk_042`、`project:prj_007`、`agent:worker-1`、`team:frontend`、`conversation:cnv_007`。对象命令也接受其帮助中注明的裸 ID；Agent、Project、Team 等具备稳定名称的对象可在相应命令中使用名称便利别名。

前缀不是注释：把 `project:` 引用传给只接受 `task:` 的命令会直接失败，不会剥掉前缀后猜测。Task、Conversation 和 Space 不按标题做模糊匹配。

`say --interrupt` 只对 Agent 和 Task 目标有效。Task 目标会把消息写入任务线程并投给线程成员；Conversation 目标保留在人机频道中，不能使用 `--interrupt`。

团队频道有三档人侧发言：`coagent say team:<名字> "<消息>"` 默认只发布到频道，不投递、不唤醒任何 Agent；`--mention <Agent>` 定向唤醒一位团队成员；`--coordinator` 请团队 Leader 处理，团队没有 Leader 时由内核回落到 Manager。`--mention` 与 `--coordinator` 互斥，团队频道没有“当前回合”，因此明确拒绝 `--interrupt`。

在仓库目录（或其子目录）运行 `coagent do` 时，CLI 会把调用时的绝对当前目录交给内核，内核按各团队的 `repos.yaml` 自动推断管辖团队。嵌套仓库取最深登记；同一最深根被多个团队登记时返回冲突，要求显式 `--team`，不会按文件顺序猜。`--team` 或 `--agent` 始终优先于目录推断；没有命中时沿用 Manager/唯一 Worker 的现有路由。无论命中、覆盖还是回退，路由目标与原因都会出现在 stderr 的进度说明及 JSON 结果的 `routing.reason` 中。`--workspace` 只切换 CoAgenthub 数据根，不改变这次调用的仓库目录。

`task create` 只建立 `unassigned` 任务、任务目录和任务线程，不会选择或唤醒 Worker；之后用 `task assign` 完成首次指派。`assign` 只允许 `unassigned → assigned`，会同步任务线程成员并投递完整现场；首次投递失败会补偿回 `unassigned`、空执行者与原成员，不会留下看似已指派但实际无人收到的任务。重复首次指派返回退出码 4，已指派任务改人应使用 `task reassign`。

`emergency-stop` 是物理急停，不是普通的暂停通知。它先按目标找到活动任务与执行者，再按“进程闭包”展开：因为进程按 Agent 停止，同一 Agent 名下所有处于 `assigned` 或 `in_progress` 的任务都会一并暂停，即使其中有任务不直接属于指定的 Task/Project/Team 范围；返回的 summary 会列出实际波及的全部任务。Agent 范围即使没有活动任务也会停止目标进程；`--all --yes` 暂停全部活动任务并停止全部活动 Agent。常规调度变更优先使用 `task pause` 或 `task reassign`。

急停是一轮“收敛到当前固定点”的操作，不是永久冻结规则：它会反复吸收操作期间新进入范围的任务与被消息重新唤醒的 Agent，直到本轮没有活动目标再返回；返回后新发生的派单不会被这条旧命令持续拦截。需要持续禁止某个 Agent 被消息唤醒时，用 `agent disable`；需要暂停项目调度时，用 `project pause`。

## 统一脚本协议

通用选项可写在子命令前或后。选项只有在命令确实具有对应语义时才会生效；把 `--yes`、`--wait`、`--project` 等传给不支持它的命令会以退出码 2 拒绝，不会静默忽略。

| 选项 | 语义与适用范围 |
| --- | --- |
| `--json` | 有限结果输出一个格式化 JSON 值；流式命令每个事件输出一行紧凑 JSON。 |
| `--jsonl` | 有限结果输出一行紧凑 JSON；流式结果一项一行。不能与 `--json` 同用。 |
| `--quiet` | 压制进度和非必要的人类可读输出；`watch` 事件及 `logs` 内容是主结果，不会被吞掉。 |
| `--workspace <目录>` | 覆盖 CoAgenthub 数据根，等价于为本次进程设置 `COAGENTHUB_HOME`。它不改变 Agent 的工作目录，也不等同于项目仓库路径。 |
| `--yes` | 确认大范围紧急停止；`emergency-stop --all` 必须显式提供。 |
| `--wait` / `--no-wait` | 仅用于 `do`；前者等任务进入等待终点后返回，后者在派发后返回。`--detach` 是明确表达“不等待”的便利别名。两种方向互斥。 |
| `--timeout <秒>` | 正数秒；约束网络请求，且在 `do --wait`、`watch` 等长运行命令中约束等待。`daemon logs` 不执行网络或等待，因此拒绝该选项。 |
| `--project <项目>` | `do`、`task list`、`task create` 的项目上下文；`team spawn` 也可用它关联项目。 |
| `--team <团队>` | `do`、`task list`、`task create` 的团队上下文。 |
| `--no-daemon-start` | Kernel 未运行时不自动启动，直接返回前置条件失败；`daemon` 子命令本身拒绝这个无意义选项。 |

常见的无人值守调用：

```shell
coagent do "给订单服务加限流" \
  --agent api-worker --direct --wait --timeout 900 \
  --workspace /srv/coagenthub/run-42 --json
```

`--json` 与 `--jsonl` 是协议选择，不是“尽量输出 JSON”的提示；参数错误和运行时错误也会返回结构化错误信封。调用方仍必须检查进程退出码。

```json
{"error":{"code":"invalid_transition","message":"…","details":{"taskId":"tsk_042"}}}
```

## stdout / stderr 纪律

- stdout 只承载命令的主结果：人类可读结果、JSON/JSONL、`watch` 事件，以及用户明确请求的 `logs` 内容。
- stderr 承载进度、路由说明、警告、诊断日志和人类模式错误。使用 `--json`、`--jsonl` 或 `--quiet` 时，非必要进度会被压制。
- 机器模式下的结构化错误信封写到 stdout，进程同时返回非零退出码；不要只靠“stdout 是否非空”判断成功。
- 默认不输出堆栈。仅在本地排障时设置 `COAGENTHUB_DEBUG=1`，堆栈会写到 stderr，可能包含环境路径等敏感上下文。

因此可以安全地把结构化结果交给解析器，同时把诊断单独留存：

```shell
coagent task list --json >tasks.json 2>coagent.err
coagent watch task:tsk_042 --jsonl | jq -c .
```

## 稳定退出码

| 退出码 | 含义 | 典型结构化错误码 |
| ---: | --- | --- |
| 0 | 成功；幂等的“已经处于目标状态”也可成功 | — |
| 1 | 未分类执行失败或内核内部错误 | `internal` |
| 2 | 命令用法、请求参数、方法或本地凭据错误 | `invalid_request`、`unauthorized`、`method_not_allowed` |
| 3 | 目标不存在 | `not_found`、`task_not_found`、`project_not_found`、`agent_not_found` |
| 4 | 当前状态冲突或非法状态迁移 | `conflict`、`invalid_transition` |
| 5 | 与本次 `do --wait` 关联的审批被拒绝 | — |
| 6 | API 请求或等待超时 | `timeout` |
| 7 | 运行前置条件未满足，例如禁止自动启动且 Kernel 未运行 | `precondition_failed` |
| 8 | 厂商额度池已冻结 | `quota_frozen` |

退出码是脚本分支的主依据；`error.code` 用于在同一类退出码内做更细的诊断。不要对 4、5、7、8 做无条件快速重试。

## 无人值守 `do` 演示

仓库中的 `examples/unattended-do.mjs` 会真实启动 `coagent do`，固定追加 `--wait --json`，解析成功结果，并按上表原样传播退出码：

```shell
npm run demo:unattended -- "给订单服务加限流" \
  --agent api-worker --direct --timeout 900 \
  --workspace /srv/coagenthub/run-42 --no-daemon-start
```

成功时 stdout 是一行以 `{"ok":true,...}` 开头的 JSON；子进程的 stderr 会原样转发。失败时脚本把稳定退出码对应的简短说明写到 stderr，并以同一个码退出。脚本拒绝调用方再传 `--json`、`--jsonl`、`--wait`、`--no-wait` 或 `--detach`，避免覆盖它所演示的协议。

默认用当前 Node 直接执行发布包里的 `dist/cli/index.js`，因此 Windows 上不依赖 `.cmd` 垫片，也不会为了兼容垫片开启 shell。若要从尚未构建的源码树验证，可指定 Node 和源码入口参数；`COAGENT_DEMO_CLI_ARGS` 必须是 JSON 字符串数组：

```powershell
$env:COAGENT_DEMO_CLI = (Get-Command node).Source
$env:COAGENT_DEMO_CLI_ARGS = '["--import","tsx","src/cli/index.ts"]'
npm run demo:unattended -- "检查当前项目" --agent worker-1 --direct --timeout 120
```

无人值守不等于无副作用：`do` 会创建会话/任务，并可能让 Agent 修改其工作目录。生产自动化应使用专用 `--workspace`，显式选择 Agent/Team/Project，设置有限 `--timeout`，并在不允许拉起本地服务时使用 `--no-daemon-start`。紧急全停是独立命令，必须显式写 `--all --yes`；不要把 `--yes` 当作通用“免交互”开关。

## 开发验证

```shell
npm run typecheck
npm run build
npm run test:unit
```

完整集成测试会串行启动本地测试依赖，耗时明显长于单元测试；开发时可先运行与改动对应的测试文件。

GUI 的浏览器冒烟单独一档，跑前需要先 `npm run build`（它验的是内核直供的 `dist/gui` 产物，不是开发服务器）：

```shell
npm run test:gui:e2e
```
