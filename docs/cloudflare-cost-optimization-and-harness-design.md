# Cloudflare 上构建 AI Agent 平台的真实成本账单与架构演进：「1 DO = 1 Session + 三平面工具异步 Hold + 自适应合并 `HOST_BRAIN_QUEUE`」

> 本文基于 **Open Managed Agents（OMA）** 从 [ADR 0018](./adr/0018-event-sourced-harness-projection-and-slot-runners.md) 到 [ADR 0019](./adr/0019-control-plane-and-stateless-brain-decoupling.md) 的真实重构与演进写就。最初我们对比了「朴素 150ms Queue 拆流」与「1 DO + 工具异步 Hold」；随着超长思考（60s–300s 推理）成为绝对主流场景，我们在保留 **1 DO = 1 Session（拒绝手搓多 Session 分片 DO）** 与 **三平面工具 Hold** 的基础上，进一步实现了基于 **自适应合并 + 无订阅跳过** 的可选无状态 LLM Brain Worker（`HOST_BRAIN_QUEUE`）——最终在 **交互式短对话（省 ~57%–64%）** 和 **超长思考（省 85%–98%）** 两条曲线上全面优于把 LLM 留在 DO 内。

---

## 一、先算清楚 Cloudflare 真实的四笔账

很多关于 Cloudflare Durable Objects「太贵」的讨论，往往只看了 DO Duration 单价，却忽略了另外三项隐藏计费与 I/O 成本：

| 计费项 | Stateless Workers / Queues | Durable Objects (SQLite-backed) | 关键事实 |
|---|---|---|---|
| **CPU 时间** | **`$0.02 / 百万 CPU ms`**（`= $20 / 百万 CPU 秒`，含 30M ms 免费） | **`$0`（不收 CPU 费）** | 干 CPU 活（解析流/JSON/SQLite），DO 比 Worker 便宜 12.8× |
| **墙钟时长（Duration）** | `$0`（等网络 I/O 免费） | **`$12.50 / 百万 GB-s`**（固定按 128 MB = `$1.5625 / 百万活跃秒`，含 400k GB-s 免费） | 空闲且使用 Hibernatable WS 时为 `$0`；有挂起 `fetch()` / timer 才计费 |
| **请求次数** | Workers `$0.30 / 百万 req`（含 10M 免费）<br>Queues `$0.40 / 百万 ops`（含 1M 免费，每条消息 3 ops） | **DO `$0.15 / 百万 req`**（含 1M 免费）<br>**Hibernatable WS 下行推流 `$0`** | 高频 RPC 推流回 DO 会立刻产生巨额 DO Request 账单 |
| **SQLite 存储** | D1 存储 `$0.75 / GB-月` | **DO 存储 `$0.20 / GB-月`**（行读 `$0.001/M`、行写 `$1.00/M`） | DO SQLite 比 D1 便宜 3.75×，且原生按 Session 无限水平扩展 |

### 1.1 真实账单对比（15s LLM 流式 + 30s 沙箱工具 = 45s / Turn）

扣除 Cloudflare Paid Plan 每月免费额度（400k GB-s / 1M DO req / 1M Queue ops / 30M CPU ms）后的真实边际月费：

| 月度规模 | 方案 1：旧版 1-DO-1-Session<br>（同步等 LLM 15s + 工具 30s） | **方案 2（目标稳态）：1-DO-1-Session + 工具异步 Hold**<br>（DO 只留 LLM 15s，工具由外部 Worker/容器异步回调） | 方案 3：1-DO + Queue Worker<br>（150ms 合并推 Delta 回 DO） | 方案 4：手搓多 Session 分片 DO<br>（目录片 + 自动扩缩 + 冷热淘汰） |
|---|---:|---:|---:|---:|
| **10 万 Turns / 月** | `$2.0` | **`$0.0`** | `$1.4` | `$0.0` |
| **50 万 Turns / 月** | `$30.3` | **`$6.9`** | `$8.5` | `$5.1` |
| **100 万 Turns / 月** | `$65.8` | **`$19.0`** | `$17.5` | `$12.3` |
| **500 万 Turns / 月** | `$349.4` | **`$115.8`** | `$90.9` | `$30.1` |
| **1,000 万 Turns / 月** | `$704.0` | **`$236.7`** | `$182.9`（其中 **DO Req `$156`** + Queue `$24`） | `$34.7` |

### 1.2 从「朴素 150ms Queue」到「自适应合并 `HOST_BRAIN_QUEUE`」（交互式 vs 超长思考）

早期放弃「150ms 固定高频推流 Queue」的核心原因在于：15s 交互式对话按 150ms 推回 DO 会触发 ~100 次 RPC（1,000 万 turns 光 DO Request 就要 `$156/月`），相对于留在 DO 内的 `$236.7/月` 并不算大胜。但在真实 Agent 工作负载中，**大部分请求都是 60s–300s 的超长思考**；只要把 `CoalescingFanoutBuffer` 升级为 **按帧类型自适应窗口 + 无订阅跳过**：

- **Thinking 帧（`thinking_start` / `thinking_delta`）按 1000ms 聚合**；**正文输出（`message_*` / `tool_input_*`）按 250ms 聚合**；
- **静默期（TTFT 或无 chunk 间隙）0 次 DO RPC**；
- **无在线 WS/hook 订阅者时直接跳过中间 delta 推送**（仅每 5s 探测一次是否有新客户端连接，结束时一次性 `/__internal/brain/commit`）；
- `HOST_BRAIN_QUEUE` 强制使用 **`max_batch_size: 1`**（单批 15 分钟墙钟独立归单个超长思考 Turn 所有，避免连带阻塞或重试其他 Session）。

单次 LLM 调用账单对比（按每 100 万次 LLM 调用计）：

| 场景 | 留在 `SessionDO` | 外置 `HOST_BRAIN_QUEUE`（自适应聚合） | 成本变化 |
|---|---:|---:|---|
| **15s 交互式对话**（2s TTFT + 13s 输出） | `$23.44` | **~$8.5–$10.1**（~45–54 次 RPC） | **便宜 ~57%–64%** |
| **120s 超长思考**（105s 思考 + 15s 输出） | `$187.50` | **~$15–$27**（思考 1s 聚合 + 输出 250ms 聚合） | **便宜 85%–92%** |
| **300s 深度思考**（无前端在线观看） | `$468.75` | **~$2.5–$4**（跳过 delta，仅 prepare + commit） | **便宜 ~99%** |

同时我们依然坚决拒绝 **方案 4（手搓多 Session 分片 DO）**：
- 为了极其微小的 DO 费用去维护分片目录、6 维负载汇报、冷热数据淘汰、128 MB 共享内存 OOM 爆炸半径、单 DO 10 GB SQLite 上限与 6 并发出站连接争抢，完全得不偿失；保留 1-DO-per-session 控制面（未绑定 `HOST_BRAIN_QUEUE` 或非 Pi harness 时零配置回退本地执行）是最稳健的工程边界。
> **实现现状说明**：Cloudflare 与 Node 现已完整落地 `managed_tool_requests` 三平面工具拆分（`sandbox_local` 容器 pull worker、`host_io` 无状态 `HOST_TOOL_QUEUE`、`session_local` 留 DO）以及可选的 **LLM Brain 无状态外置通道 `HOST_BRAIN_QUEUE`**（`apps/agent/src/runtime/cf-host-brain-queue.ts` + `session-do-brain-bridge.ts`）：开启后，长工具等待与 60s–300s 超长思考全部在 DO 之外执行，`SessionDO` 只作为轻量控制面与实时 WS 扇出节点（未配置 Queue 时零配置回退 DO 本地执行）。

---

## 二、真正值得投入精力的架构升级（ADR 0018 + ADR 0019）

省下折腾分片奇技淫巧的精力后，我们把全部工程投入放在了真正让系统更稳、更快、跨云同构的四件事上：

### 2.1 Event Log 唯一真相源与可重建索引（ADR 0018）

在 `packages/session-runtime-contract/src/projection.ts` 中确立零 I/O 纯函数归约内核：
- **Event Log 是唯一领域真相源**：每条事件落盘即获得单调且不可变的 `event_seq`；
- 两张轻量投影加速表（PG / MySQL / D1 / DO SQLite schema 一致）：`session_thread_projection` 与稀疏表 `session_open_calls`；
- **可重建性不变量**：任意时刻清空投影表并按 `event_seq = 1..N` 重放事件日志，产出字节级一致的状态与调度决策（`decideSessionStep`）。

### 2.2 CC 风格工具并发与沙箱工具异步 Hold（ADR 0018）

```text
Model Step (在 SessionDO / Node Brain 内单步执行，硬超时 ≤ 5min)
  │  发出 [read(a.ts), read(b.ts), edit(a.ts), bash("pnpm test")]
  ▼
ToolRequestDispatcher ──► 写入 managed_tool_requests ──► 模型 Turn 立刻 Park!
                                       │
                                       ▼ (三平面零 DO 挂起异步执行：Node 支持 OMA_ROLE=tool 与 Pull Worker；
                                          CF `sandbox_local` 进容器 pull worker，
                                          `host_io` 走无状态 HOST_TOOL_QUEUE，DO 挂起时长为 0)
                        Durable Tool Worker / Sandbox / HOST_TOOL_QUEUE
                         ├── read(a.ts)  [parallel_safe] ──┐ 并发执行
                         ├── read(b.ts)  [parallel_safe] ──┘
                         ├── edit(a.ts)  [resource_serial: file:/a.ts]
                         └── bash(...)   [exclusive，超时可配 120s-600s]
                                       │
                                       ▼ (严格按入队顺序发布回执)
                         user.tool_result ──► 唤醒下一轮 Model Step
```

在 PR #641 真实双端验证中，我们还定位并根治了两个隐蔽分布式 Bug：
1. **Cloudflare workerd 冻结时钟陷阱**：workerd 在两次 I/O 间冻结 `Date.now()`，曾导致同 tick 第 2 个只读工具因 `available_at_ms = now + 1ms > now` 被误判为未来任务、并发度退化为 1（20ms 变 527ms）；严格分离单调排序键 `createdAt` 与立即可领时间 `availableAt` 后恢复稳定 20ms。
2. **PostgreSQL 并行工具回执 `laterAnswerEventIds` 抢跑竞态**：修复 `primaryHistoryEvents` 漏滤排队中回执的问题，消除多工具并发完成时的乱序抢跑。

### 2.3 统一运行时内核 `RuntimeSlotRunner` 与多存储 `SqlClient`（ADR 0019）

- **结构上消灭「续租 vs 结算」竞态**（`packages/session-runtime-contract/src/runtime-kernel.ts` & `packages/agent-harness/src/brain-step.ts`）：
  - 用 `Effect.Semaphore` 控槽位背压、`Queue.sliding(1)` 合并突发唤醒、每槽位独立 `Scope` + `Fiber` 跑租约心跳；
  - `LeaseLostError` 毫秒级中断在途请求并触发关联 `AbortSignal`；步骤完成时**先显式中断并等待心跳 Fiber 彻底退出**，再执行 `settleThreadClaim`；
  - 对外 Promise 边界统一经 `runKernelEffect` 解包，绝不泄漏内部运行时错误；同一套 `RuntimeSlotRunner` 同时驱动 Node（`NodeProjectionSlotRunner`）与 Cloudflare（`RunnerHostDO`）。
- **5 端统一 `SqlClient` 与 Node `OMA_ROLE` 角色解耦**：
  - 为 `CfD1`、`CfDo`、`BetterSqlite3`、`Postgres`、`Mysql2` 五个适配器打上统一 `SQL_CLIENT_BRAND`，`apps/main` 与 `packages/services` 全面脱离裸 `D1Database`；
  - Node 侧通过 Effect `Layer` 组合 `OMA_ROLE=all|control-plane|brain|tool`（默认 `all` 保持零配置自托管，生产按需拆进程水平扩容，启动失败自动 LIFO 逆序回滚）。
- **`SessionDO` 模块化瘦身与 10,700+ 行历史债务清理**：
  - 抽出 `SessionDoProjectionCache`（基于 `CfDoSqlClient`）与 `createSessionDoStreamMethods` 到 `apps/agent/src/runtime/session-do-control-plane.ts`，把 `session-do.ts` 进一步压低并收紧 CI 行数棘轮；
  - 彻底退役被 CMA Environment Work（ADR 0005 / 0008）取代的 `RuntimeRoom` DO（含 `v6 deleted_classes` 迁移墓碑）、`AcpProxyHarness` 与 `oma bridge`。

---

## 三、四条克制的工程结论

1. **先算宏观比例，再谈极致省钱**：当某项基础设施只占总业务成本不到 0.1%（例如 100 万 Turns `$19/月`），任何需要自研分布式分片/迁移机制的优化都是负收益。
2. **把长等待拆异步，连思考流一起自适应外置**：通过 `managed_tool_requests` 三平面工具拆分 + 可选 `HOST_BRAIN_QUEUE`（`max_batch_size: 1`、思考 1000ms / 输出 250ms 自适应合并、静默期 0 RPC、无订阅者跳过 delta），既彻底清零工具等待与 60s–300s 超长思考的 DO 时长，又让交互式短对话同样便宜 ~57%–64%，同时保留无 Queue 绑定时的零配置本地回退。
3. **用不可变事件日志和统一 `SqlClient` 换长期演进自由**：核心领域不绑死 D1 或某家云厂商，PostgreSQL / MySQL / D1 / DO SQLite 跑同一套归约与调度内核。
4. **删代码比加代码更值钱**：清掉 10,700 行不再需要的 `RuntimeRoom` / `oma bridge` 中继栈，比新造任何酷炫抽象都更能提升系统可靠性。
