# 在 Cloudflare 上把 AI Agent 平台成本打掉 90%：0-Hold Control Plane、无状态 Brain 与 Meta-Harness 架构实践

> 本文基于 **Open Managed Agents（OMA）** 从 [ADR 0018](./adr/0018-event-sourced-harness-projection-and-slot-runners.md) 到 [ADR 0019](./adr/0019-effect-control-plane-and-stateless-brain-decoupling.md) 的真实生产重构写就。我们系统拆解了 AI Agent 运行时在 Cloudflare Durable Objects / Workers / Queues / D1 上的计费结构，给出了一套**控制面 / Brain / 工具面三层解耦 + Effect.js 统一运行时内核 + Event Log 唯一真相源**的 Meta-Harness 架构，并复盘了重构过程中在真实 workerd 与 PostgreSQL/MySQL 上踩出的几个隐蔽分布式竞态。

---

## 一、反直觉的账单：Cloudflare 上最贵的不是 SQLite，而是 Durable Object 的「空等 GB-s」

在 Cloudflare 上构建有状态 AI Agent 平台，最自然的初版设计往往是「**一个 Session = 一个 Durable Object（`SessionDO`）**」：

1. 客户端把 `user.message` 发进 `SessionDO`；
2. `SessionDO` 打开内嵌 SQLite 写事件、组装上下文，**直接发起 LLM Streaming HTTP 请求**；
3. 模型吐出 `tool_use`，`SessionDO` 调沙箱（Cloudflare Containers / E2B / Daytona）或外部 MCP，**在 DO 里 `await` 等工具返回**；
4. 模型继续流式输出，DO 通过 WebSocket 把每一个 token chunk 实时推给前端。

这套单体 DO 架构在开发期非常顺手，但一旦进入百万级 Turn（1M–10M turns/月）生产流量，账单会迅速暴露一个致命的结构性错配。

### 1.1 先看单价真相：DO SQLite 并不贵，甚至比 D1 更便宜

把 Cloudflare 官方定价按维度拆开，会发现很多工程师对 DO 和 D1 存在误解：

| 计费项 | Cloudflare D1 | Durable Objects (SQLite-backed) | 结论 |
|---|---|---|---|
| **行读取** | `$0.001 / 百万行`（含 25B 免费） | `$0.001 / 百万行`（含 25B 免费） | 完全一致 |
| **行写入** | `$1.00 / 百万行`（含 50M 免费） | `$1.00 / 百万行`（含 50M 免费） | 完全一致 |
| **持久化存储** | `$0.75 / GB-月` | **`$0.20 / GB-月`** | **DO SQLite 便宜 3.75×** |
| **请求次数** | Workers `$0.30 / 百万 req` | **DO `$0.15 / 百万 req`** | **DO 请求便宜一半** |
| **墙钟时长（Duration）** | 无 | **`$12.50 / 百万 GB-s`（固定按 128 MB = 0.125 GB 计）** | **唯一成本黑洞** |

注意最后一行：**Stateless Workers 与 Queue Consumer Workers 只按请求数和 CPU 时间（CPU ms）计费，等待网络 I/O（LLM 首字延迟、Token 流式接收、沙箱命令执行、MCP HTTP 调用）的墙钟时长完全免费（$0）**；而 Durable Object 只要有请求或 `keepAliveWhile()` / `ctx.waitUntil()` 挂在栈上，就会按固定 128 MB 持续燃烧 GB-s！

### 1.2 算一笔真实账：1M Turns / 月 与 10M Turns / 月

假设一次典型的 Coding Agent Turn（含 1–2 次 LLM 流式调用 + 1–3 次工具执行）平均耗时 **30–60 秒墙钟时间**，其中真正消耗 CPU 的只有几十毫秒，**99% 以上的时间都在空等网络 I/O**：

- **旧架构（LLM Streaming + Tool Wait 全在 `SessionDO` 内执行）**：
  - 每次 Turn 让 DO 醒着 45 秒：`45 s × 0.125 GB = 5.625 GB-s / turn`；
  - **1M turns / 月**：`5.625M GB-s` → 仅 DO Duration 一项就需要 **`~$65–$70/月`**；如果包含多步循环（150–450 秒/任务）或长连接 SSE/长轮询挂在 DO 上，1M turns 很容易飙到 **`$266–$715/月`**；
  - **10M turns / 月**：光空等 GB-s 账单就高达 **`$700–$7,000+/月`**。

- **新架构（0-Hold Control Plane DO + Stateless Queue Consumer Worker + 150ms 瞬态 Delta 合并）**：
  - DO 只负责 3 件短平快的事：
    1. 接收 `user.message` / `user.tool_result` → **~5ms** DO SQLite 原子落盘 + **~2ms** `SESSION_WORK_QUEUE.send()` 投递 → 立刻返回并休眠；
    2. 接收无状态 Queue Worker 每 **150ms** 合并推送一次的瞬态 Delta 批次（`POST /__internal/transient-deltas`）→ **~2ms** 推给 Hibernatable WebSocket 客户端 → 立刻休眠；
    3. 接收步骤提交（`agent.message` / `agent.tool_use` / `session.status_idle`）→ **~5ms** SQLite 原子落盘 → 立刻休眠。
  - 整个 45 秒的 Turn 里，DO 累计活跃墙钟总计不到 **~100–250ms**（`0.025 GB-s / turn`）：
    - **1M turns / 月**：DO 总耗时 `~25,000 GB-s`，**完全落在 Cloudflare 每月 400,000 GB-s 的免费额度内（DO Duration = `$0`）**！
    - **10M turns / 月**：DO 总耗时 `~250,000 GB-s`，**依然在 400,000 GB-s 免费额度内**！
  - 总体 Cloudflare 计算成本下降 **85%–97%**，同时把原来卡在 HTTP `ctx.waitUntil` 30 秒硬上限上的慢模型/长工具任务，无缝迁到了拥有 **15 分钟墙钟预算 + 5 分钟 CPU 预算（`cpu_ms: 300000`）+ `$0` 等待计费** 的 Cloudflare Queue Consumer Worker 上。

### 1.3 顺带厘清一个常见误区：D1 动态分片 vs DO SQLite

很多人会问：「那干脆把所有状态都放 D1，按租户或 Session 动态创建 D1 不就行了？」

事实是：**截至目前，Cloudflare D1 依然没有运行时动态绑定 API（不存在 `env.D1.get(dbId)`）**。要在 D1 里做分片，只有两条路：
1. 在 `wrangler.jsonc` 里静态枚举固定数量的绑定池（如 OMA 现有的 `AUTH_DB_00..03` + `ROUTER_DB`）；
2. 走 Cloudflare REST API，但该接口有 **1,200 req / 5 分钟（= 4 QPS）** 的硬限流，根本不能上热路径。

而 Durable Object 拥有原生的 `env.SESSION_DO.idFromName(key)` 动态无限分片能力、单线程无锁 `storage.transactionSync()` 原子事务，以及单实例零失效成本的内存热缓存。通过把 DO SQLite 封装为标准 `SqlClient`（`packages/sql-client/src/adapters/cf-do.ts` 中的 `CfDoSqlClient`），我们既拿到了 DO SQLite 的动态分片和低存储单价，又保留了在 Node 上无缝切换到 PostgreSQL / MySQL / SQLite 的统一抽象边界。

---

## 二、Harness 架构基石（ADR 0018）：Event Log 唯一真相源、可重建索引与 CC 风格工具并发

在把计算拆出 DO 之前，必须先解决 Harness 本身的状态一致性与吞吐问题。旧版运行时存在三大顽疾：
1. **每次唤醒都做 O(N) 全量历史扫描**：判断工具是否已回答、寻找活跃 Outcome、检查 `requires_action` 都要遍历整个事件流；
2. **双真相源漂移**：`SessionDO` 在 `events` 表之外，还在 `cf_agents_state` 里维护 `pending_tool_calls`、`outcome` 等可变影子状态，一旦发生驱逐或崩溃，两份状态极易分叉；
3. **工具串行阻塞模型循环**：模型一口气提出 4 个只读文件查询，Harness 却在单条链路里串行 `await`，既拉长延迟，又把模型进程和沙箱 I/O 死死绑在一起。

### 2.1 唯一真相源与可重建性不变量（Rebuildability Invariant）

ADR 0018 在 `packages/session-runtime-contract/src/projection.ts` 中确立了一个纯净、零 I/O、零平台依赖（可直接编译为 Rust/WASM）的归约内核：

- **Event Log 是唯一的领域真相源**。每条已提交事件在落盘时获得严格单调且**不可变**的 `event_seq`（即使之后对排队中的用户输入补写 `processed_at`，也绝不改变 `event_seq`）。
- 引入两张轻量投影加速表（PG / MySQL / D1 / DO SQLite schema 一致）：
  - `session_thread_projection`（每个 `(workspace_id, session_id, thread_id)` 仅 1 行）：记录 `applied_seq`、`phase`（`idle | running | parked_worker | requires_action | terminated`）、`last_compacted_seq`、`open_worker_count`、`open_client_count`、`ready_kind`（`none | model | outcome | compact`）以及租约 Fence 字段；
  - `session_open_calls`（稀疏表，仅存当前未关闭的调用，关闭即 `DELETE`）：记录每个打开调用的 `call_kind`、`lane`、`state`、`concurrency`、`resource_key`、`external_handle`。
- **可重建性不变量**：任何时候 `TRUNCATE` 这两张投影表，将 `seq = 1..N` 的已提交事件重新喂给 `foldSessionEvent`，**必然产出字节级完全一致的投影状态和调度决策（`decideSessionStep`）**。

### 2.2 Claude Code 风格的 Per-Call 工具并发与模型 Turn Park

在 `packages/session-runtime-contract/src/tool-dispatch.ts` 与 `packages/agent-harness/src/pi-loop-tools.ts` 中，我们将模型推理（Model Dispatcher）与持久化工具执行（Durable Tool Worker）彻底拆开：

```text
Model Step (Stateless Brain)
  │  发出 [read(a.ts), read(b.ts), edit(a.ts), bash("npm test")]
  ▼
ToolRequestDispatcher ──► 写入 managed_tool_requests (SQL) ──► 模型 Turn 立刻 Park!
                                       │
                                       ▼
                        ToolRequestWorker (Stateless Pool)
                         ├── read(a.ts)  [read_only, concurrent] ──┐ 并发执行
                         ├── read(b.ts)  [read_only, concurrent] ──┘
                         ├── edit(a.ts)  [resource_key="file:/a.ts"] ──► 锁释放后执行
                         └── bash(...)   [exclusive]                 ──► 独占屏障后执行
                                       │
                                       ▼ (严格按 admission order 发布)
                         POST user.tool_result ──► 唤醒下一轮 Model Step
```

- 每个工具调用基于静态能力与实参动态判定并发级别（`read_only` / 细粒度路径 `resource_key` / `exclusive`，支持对只读 `bash` 命令做 AST 安全白名单识别）；
- `FencedResourceLockTable` 支持目录与文件前缀包含冲突检测（如修改目录 `/src` 与读取 `/src/a.ts` 互斥），且所有并发上限受 `maxSessionConcurrency` 严格约束；
- 模型步骤一发出工具调用就立刻 **Park 并释放计算槽位**，工具完成后按入队顺序发布 `user.tool_result`，再唤醒下一轮模型步骤。

### 2.3 两个真实生产级踩坑复盘（PR #641 实测）

在把 ADR 0018 推过真实 Cloudflare workerd 和 PostgreSQL 集成测试时，我们踩中并根治了两个极具代表性的分布式 Bug：

1. **Cloudflare workerd 冻结时钟陷阱（Frozen Clock Bug）**
   - **现象**：同一批并发派发两个只读工具（`read_1`、`read_2`），在 Node 下并发度稳定为 `2`，但在 Cloudflare workerd 中并发度退化为 `1`，耗时从 `20ms` 暴涨到 `527ms`。
   - **根因**：为了防止侧信道时序攻击，Cloudflare workerd 在两次 I/O 之间**冻结 `Date.now()` 返回值**。我们的 `ToolRequestDispatcher` 为了保证 `created_at` 严格单调递增，把同一 tick 内的第 2 个调用的 `createdAt` 人工 `+1ms`，并顺手把 `availableAt` 也设成了 `createdAt`！结果在 workerd 冻结时钟下，Worker 立刻 poll 时看到的 `now` 仍停留在 `+0ms`，而 `read_2` 的 `available_at_ms = now + 1ms > now`，被 SQL 条件 `available_at_ms <= ?` 判定为「未来任务」，被迫等下一个 500ms 轮询周期才被认领。
   - **修复**：严格分离「排序单调时间戳 `createdAt`」与「立即可领时间戳 `availableAt = rawNowIso`」。修复后 workerd 中 10/10 并发测试瞬间降到 **20ms**、`peakRo === 2`。
2. **并行工具回执的 `laterAnswerEventIds` 抢跑竞态**
   - **现象**：PostgreSQL 集成测试中，`db_read_1` 与 `db_read_2` 几乎同时完成并写入 `managed_session_events`。Execution #1 消费 `db_read_1` 时，意外抢跑发起 Model Turn 2（触发 `db_bash_1`），导致事件顺序错乱成 `[db_read_1, db_bash_1, db_read_2]`。
   - **根因**：`DefaultNodeManagedSessionRunner.accept()` 在构造 `priorWire` 时正确排除了 `input.laterAnswerEventIds`，但在构造 `primaryHistoryEvents` 传给模型投影时漏掉了该过滤条件，导致 Execution #1 提前「偷看」到了排队中、尚未被 Execution #2 盖章 `processed_at` 的 `db_read_2` 回执，误以为整批工具全部关闭。
   - **修复**：在 `primaryHistoryEvents` 构造处对齐过滤 `!input.laterAnswerEventIds?.has(event.id)`，并补齐确定性单测回归。

---

## 三、三面解耦与 Effect.js 统一内核（ADR 0019）

有了 ADR 0018 的事件投影与持久化工具队列，ADR 0019 正式完成最后一公里：**把控制面（Control Plane）、大脑面（Stateless Brain）与工具面（Tool Plane）彻底解耦，并用 Effect.js 统一并发与生命周期内核**。

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   Control Plane (0-Hold SessionDO / Node HTTP)             │
│  • 唯一 Event Log + Projection 写入者（SqlClient: CfDoSql / D1 / PG / MySQL）│
│  • SessionDoProjectionCache（单线程热缓存，写即失效，<0.1ms 命中）            │
│  • Hibernatable WebSocket 订阅 + POST /__internal/transient-deltas (2ms)   │
│  • 投递 SessionWorkQueueMessage (~2ms) → 立即休眠 ($0 GB-s) + alarm 兜底    │
└───────────────────┬───────────────────────────────────────▲────────────────┘
                    │ ~2ms Queue.send / SQL Claim           │ 150ms 合并 Delta RPC
                    │ (at-least-once hint)                  │ + 原子事件提交
┌───────────────────▼───────────────────────────────────────┴────────────────┐
│            Stateless Brain & Tool Plane (CF Queue Worker / Node Role)       │
│  • Cloudflare Queue Consumer: 15 min wall-clock, 5 min CPU, $0 wait billing │
│  • Node Roles: OMA_ROLE = all | control-plane | brain | tool (Effect Layer) │
│  • EffectSlotRunner: Semaphore + Queue.sliding(1) + Scope 心跳防竞态        │
│  • CoalescingFanoutBuffer: 150ms 合并连续 delta，边界 *_end 立即 FIFO Flush  │
└────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 为什么选 Effect.js 作为运行时内核？

在重构前，Slot 并发控制、Push-Wake 唤醒、租约心跳续期、超时取消和错误分类散落在 `setTimeout`、`AbortController` 和手写 `Map` 里，极易出现「心跳回调在 `settle` 之后触发」或「部分启动失败导致资源泄漏」的幽灵 bug。

在 `@open-managed-agents/session-runtime-contract/effect-kernel` 与 `@open-managed-agents/agent-harness/effect-brain` 中，我们用 Effect.js 原语从结构上消除了这些问题：

1. **三类显式服务契约（`Context.Tag`）与类型化错误（`Data.TaggedError`）**：
   - `SessionControlPlanePort`、`BrainStepExecutorPort`、`EphemeralFanoutPort`、`SessionWorkDispatcherPort`；
   - `ControlPlaneError`、`LeaseLostError`、`BrainStepError`、`BrainCancelledError`、`FanoutError`；
   - 宿主对外 Promise 边界通过 `runKernelEffect` 统一解包 `Exit/Cause`，绝不向外部调用方泄漏 `FiberFailure`。
2. **`EffectSlotRunner` 从结构上消灭「续租 vs 结算」竞态**：
   - `Effect.makeSemaphore(maxSlots)` 严格执行槽位背压；
   - `Queue.sliding(1)` 无界安全地合并突发 Push-Wake 信号；
   - 每个 Slot 在独立 `Effect.scoped` 内同时 fork `stepFiber` 与 `heartbeatFiber`：
     - 一旦 `renewThreadClaim` 返回 `LeaseLostError`，心跳 Fiber 立即中断 `stepFiber` 并同步触发关联的 `AbortSignal`，毫秒级终止在途 LLM / 沙箱请求，且跳过 `settleThreadClaim`；
     - 一旦 `stepFiber` 完成，主流程**先显式 `Fiber.interrupt(heartbeatFiber)` 并等待心跳完全退出**，再 Flush 尾部瞬态 Delta，最后才执行 `settleThreadClaim`——续租与结算竞态在结构上不可能发生。
3. **150ms 严格 FIFO 瞬态流合并（`CoalescingFanoutBuffer`）**：
   - 100 tokens/s 的快模型如果逐 token 调一次 DO RPC，10 秒就会打爆 1,000 次 DO 请求；
   - `CoalescingFanoutBuffer` 用纯函数 `coalesceTransientFrames` 合并同一 `(type, id, threadId)` 的连续 `message_delta` / `thinking_delta` / `tool_input_delta`，每 150ms 批量发一次 `POST /__internal/transient-deltas`；
   - 遇到 `*_end` 生命周期边界或 `Scope` 退出时立即 Flush，且所有 Flush 通过 1-permit `Semaphore` 串行化，保证客户端收到的帧严格 FIFO，不乱序、不丢尾，**实测把高频流式输出对 DO 的 RPC 压力压低 10×–30×**。

### 3.2 0-Hold `SessionDO` 的一个关键细节：热路径零冷启动探测

在实测 Cloudflare `SessionDO` 接收 `POST /__internal/transient-deltas` 时，我们发现了一个隐藏的成本/延迟放大器：
如果瞬态 Delta 路由走了常规 `fetchInner()` -> `ensureSchema()`，当 DO 刚从休眠中被唤醒时，会顺带触发异步 `backfillStaleTurnEvents`（查 `MAIN_MCP` + 查 D1 `managed_sessions`）和沙箱预热！

我们将其改造成 `SessionDO.fetch()` 最顶层的零开销快路径：
- 只确保 DO 本地 SQLite 的 `events` / `streams` 表就绪；
- 直接调用 `applyTransientDeltaBatch()` 推送给 Hibernatable WebSockets；
- **0 次 D1 查询、0 次 `MAIN_MCP` RPC、0 次沙箱预热**——在真实 Cloudflare workerd 集成测试中，一次包含 `start + delta + end` 的批量 RPC 仅耗时 **2ms**。

### 3.3 Node 侧与多存储后端的完全统一

遵循「核心领域与存储无关、全面覆盖项目支持的存储后端」原则，本次重构同步完成了 Node 与 `apps/main` 的架构收敛：

- **统一 `SqlClient`**：为 5 个官方适配器（`CfD1SqlClient`、`CfDoSqlClient`、`BetterSqlite3SqlClient`、`PostgresSqlClient`、`Mysql2SqlClient`）加上统一 `SQL_CLIENT_BRAND` 标记，`apps/main` 路由与服务全面从裸 `D1Database` 迁移到 `resolveTenantSql()` / `SqlClient`；
- **可组合 Node 角色（`OMA_ROLE`）**：通过 `packages/control-plane-node/src/lib/node-role-layers.ts` 的 Effect `Layer` 组合：
  - `OMA_ROLE=all`（默认）：单进程零配置启动 HTTP + Brain + Tool + Scheduler，保持极简自托管体验；
  - `OMA_ROLE=control-plane`：纯 API/SSE 控制面 + Scheduler，不启任何 LLM/Tool 轮询器；
  - `OMA_ROLE=brain` / `OMA_ROLE=tool`：独立无状态执行节点，支持按负载分别水平扩缩容，且启动失败自动按 LIFO 逆序回滚已启动平面；
- **清理 10,700 行历史债务**：彻底退役被 CMA Environment Work（ADR 0005 / 0008）取代的 `RuntimeRoom` DO（在 `wrangler.jsonc` 中写入 `v6 deleted_classes: ["RuntimeRoom"]` 迁移墓碑）、`AcpProxyHarness`（`acp-proxy-loop.ts`）与 `oma bridge` CLI 子命令，同时将 `apps/agent/src/runtime/session-do.ts` 进一步瘦身至 **7,715 行** 并收紧 CI 行数棘轮。

---

## 四、给后来者的五条 Meta-Harness 架构铁律

回顾从单体 DO 演进到 0-Hold Control Plane + 无状态 Brain/Tool 的全过程，有五条原则在 Cloudflare、Node 乃至未来的 Rust/WASM 内核上都同样适用：

1. **Event Log 是唯一真相源，投影永远可丢弃重建**：任何缓存和索引表一旦失去 `TRUNCATE + replay === identical` 的约束，分布式故障下迟早会漂移。
2. **永远不要让有状态协调节点（DO / 数据库事务）持有慢 I/O**：DO 的强项是 2–5ms 的强一致事务、单线程热缓存与 Hibernatable WS；凡是超过 50ms 的网络等待（LLM、沙箱、MCP），一律推给按 CPU 计费的无状态 Worker / 独立进程池。
3. **把队列投递视为纯唤醒提示（Wake Hint），用租约 Fence 对抗 At-Least-Once**：Cloudflare Queues、PG `LISTEN/NOTIFY`、DO `alarm()` 都只负责低延迟唤醒或兜底；正确性完全由控制面的单调 `generation` 租约与幂等 `applied_seq` 折叠保证。
4. **瞬态流与持久事件分离，并在边界处做时间窗合并**：Token 级流式体验属于瞬态表现层，不需要逐 token 写事件日志或逐 token 敲 DO；150ms 合并 + 边界立即 Flush 在人类肉眼零感知的前提下能省下 90%+ 的内部通信开销。
5. **警惕运行时的非对称假设（如 workerd 冻结时钟）**：凡是跨 Node 与 Edge 运行的核心调度器，切勿把单调排序键与墙钟可执行时间混为一谈，必须用真实 workerd 与真实关系型数据库双端验证。
