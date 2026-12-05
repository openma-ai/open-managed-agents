# Cloudflare 上构建 AI Agent 平台的真实成本账单与克制架构：为什么「1 DO = 1 Session + 工具异步 Hold」才是正解

> 本文基于 **Open Managed Agents（OMA）** 从 [ADR 0018](./adr/0018-event-sourced-harness-projection-and-slot-runners.md) 到 [ADR 0019](./adr/0019-control-plane-and-stateless-brain-decoupling.md) 的真实重构与推演写就。我们在精算完 Cloudflare Durable Objects / Workers / Queues / D1 的每一项真实单价、并实际推演过「Queue Worker 拆流」与「自研多 Session 分片 DO」之后，得出了一个反浮躁、极其务实的工程结论：**不要在 DO 上玩奇技淫巧；保持「1 DO = 1 Session」边界，用 Durable Tool Request（模型轮次异步 Park，并在稳态把 Cloudflare 工具 drain 移出 `SessionDO.ctx.waitUntil()`）拿走长等待账单，同时把精力投入到 Event Log 真相源、统一 `SqlClient` 与无竞态运行时内核上，才是 80/20 最优解。**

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

### 1.2 为什么我们果断放弃了方案 3 和方案 4？

把账单放在真实业务视角下看，结论瞬间无比清晰：

1. **方案 3（1-DO + Queue Worker 150ms 推流）是伪优化**：
   - 在 100 万 Turns/月下只比方案 2 省了 **`$1.5/月`**（`$17.5` vs `$19.0`）；在 1,000 万 Turns/月下虽然 DO Duration 降为 `$0`，但每 150ms 敲一次 DO 产生了 **10.4 亿次 DO Request（`$156/月`）+ Queue 费（`$24/月`）**；
   - 同时带来严重的 **上下文 I/O 放大**（每轮短工具循环都要跨进程全量重拉并序列化 200 KB–2 MB 对话历史，再把每个流式 chunk 二次转发回 DO）以及 Queue 整批 15 分钟超时重投复杂度。
2. **方案 4（手搓多 Session 分片 DO）是过度设计的奇技淫巧**：
   - 在 1,000 万 Turns/月这种体量下，光上游 LLM Token 成本就高达 **$10 万–$50 万/月**，方案 2 的 `$237/月` 连总账单的 **0.05%** 都不到；
   - 为了省几十到两百美元，自己去维护分片目录、6 维负载汇报、跨片扇出查询、冷热数据淘汰回 R2、128 MB 共享内存 OOM 爆炸半径、单 DO 10 GB SQLite 上限与单调用 6 并发出站连接争抢，完全得不偿失。
> **三平面执行与实现现状说明**：Cloudflare 与 Node 现已完整落地 `managed_tool_requests` 持久化、模型轮次 Park（`parkAfterEnqueue: true`）、同轮工具并发、崩溃恢复以及 **0 DO 挂起墙钟的三平面拆分**：
> 1. **`sandbox_local`**（仅 `bash`/`read`/`write`/`edit`/`glob`/`grep`）：直接在沙箱容器内通过现有 ACP work 二进制（`OPENMA_WORK_MODE=tool-worker`）拉取 `/v1/oma/sessions/:sessionId/tool-requests/{claim,heartbeat,complete}` 执行，使用受 `oma-sandbox` 严格 6 段路径放行约束的加密短令牌 `oma_tw_v1.`，Vault 凭证永不进沙箱。
> 2. **`host_io`**（`web_search`/`web_fetch`/`codemode`/`mcp_invoke`/`mcp__*`）：**绝对不进沙箱容器**，由无状态 Cloudflare Worker Queue（`HOST_TOOL_QUEUE`，只计 CPU、15 分钟墙钟上限）在主控/边缘无状态执行并把 `user.tool_result` 推回 `SessionDO`；若未配置 `HOST_TOOL_QUEUE` 绑定则安全回退本地 drain。
> 3. **`session_local`**（`schedule*`/`browser_*`/`call_agent_*`/`general_subagent`/`acp_install`/未知工具）：保留在 `SessionDO` 本地。
> Node 侧同步支持通过 `OMA_ROLE=tool` 独立进程或沙箱 Pull 路由协同执行（统一适配 D1/SQLite/PostgreSQL/MySQL），使 `SessionDO` 真正进入下表**方案 2** 稳态。

3. **方案 2（1 DO = 1 Session + 工具异步 Hold 目标稳态）赢在克制**：
   - **当 Cloudflare 工具 drain 移出 `SessionDO` 后，即可砍掉约 67% DO 时长**（10 万 turns `$0`，100 万 turns `$19/月`，1,000 万 turns `$236.7/月` vs 方案 1 `$704.0/月`），因为静默等 30–600 秒的沙箱命令不再占住 DO；
   - **零分片代码、零迁移心智**：Cloudflare 原生替你无限水平扩展，每个会话独享 128 MB 内存、10 GB SQLite、6 条出站连接和零跨网延迟热缓存，单会话故障零连坐；
   - **零上下文 I/O 放大、0ms 流式延迟**：短流式 LLM 输出留在 `SessionDO` 本地就地跑，直接 `$0` 推给 Hibernatable WebSocket，租户级列表/统计留在统一主库（D1 / PG / MySQL），各司其职。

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
2. **把长等待拆异步（80/20），让短流式就地跑**：通过 `managed_tool_requests` 模型 Turn Park 与三平面异步执行拆分（Node 支持 `OMA_ROLE=tool` 与 Pull Worker；Cloudflare 上 `sandbox_local` 由容器内 pull worker 执行、`host_io` 走无状态 `HOST_TOOL_QUEUE` 不进沙箱、`session_local` 留 DO），彻底拿走约 67% 的 DO 时长账单。同时让短流式留在 `SessionDO` 本地直推 Hibernatable WS，避免 DO Request 费和上下文 I/O 放大。
3. **用不可变事件日志和统一 `SqlClient` 换长期演进自由**：核心领域不绑死 D1 或某家云厂商，PostgreSQL / MySQL / D1 / DO SQLite 跑同一套归约与调度内核。
4. **删代码比加代码更值钱**：清掉 10,700 行不再需要的 `RuntimeRoom` / `oma bridge` 中继栈，比新造任何酷炫抽象都更能提升系统可靠性。
