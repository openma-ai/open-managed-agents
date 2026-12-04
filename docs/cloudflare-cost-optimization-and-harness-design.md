# 在 Cloudflare 上把 AI Agent 平台成本打掉 95%：从「1 Session 1 DO」到租户分片 `TenantShardDO`、工具异步 Hold 与 Meta-Harness 架构实践

> 本文基于 **Open Managed Agents（OMA）** 从 [ADR 0018](./adr/0018-event-sourced-harness-projection-and-slot-runners.md) 到 [ADR 0019](./adr/0019-control-plane-and-stateless-brain-decoupling.md) 的真实生产重构与账单精算写就。我们系统拆解了 Cloudflare Durable Objects / Workers / Queues / D1 的真实计费陷阱——包括很多团队忽略的 **DO `$0` CPU 计费、流式推回 DO 的隐性 Request 成本、以及无状态拆分带来的上下文 I/O 放大**——最终给出「**租户级多 Session 分片 `TenantShardDO` + 沙箱工具异步 Hold + 统一 `SqlClient` 与 `RuntimeSlotRunner` 内核**」的收敛架构。

---

## 一、反直觉的账单真相：为什么「盲目拆到 Queue Worker」反而可能更贵？

在 Cloudflare 上构建有状态 AI Agent 平台，最常见的初版架构是「**1 Session = 1 Durable Object（`SessionDO`）**」：

1. 客户端把 `user.message` 发进该会话专属的 `SessionDO`；
2. `SessionDO` 写完 SQLite 后，在 DO 内部直接发起 LLM 流式请求；
3. 模型吐出 `tool_use`，`SessionDO` 调沙箱（Cloudflare Containers / E2B / Daytona）或外部 MCP，**同步 `await` 等 30–120 秒工具返回**；
4. 模型继续流式输出，DO 通过 WebSocket 把 token 实时推给前端。

### 1.1 先看四条被严重低估的 Cloudflare 官方计费事实

| 计费项 | Stateless Workers / Queues | Durable Objects (SQLite-backed) | 关键启示 |
|---|---|---|---|
| **CPU 时间** | **`$0.02 / 百万 CPU ms`**（`= $20 / 百万 CPU 秒`，含 30M ms 免费） | **`$0`（完全不收 CPU 费！）** | **干 CPU 活（解析流/JSON/SQLite），DO 比 Worker 便宜 12.8×** |
| **墙钟时长（Duration）** | `$0`（等 I/O 免费） | **`$12.50 / 百万 GB-s`**（固定按 128 MB = `$1.5625 / 百万活跃秒`，含 400k GB-s 免费） | **同 DO 内并发请求共享一份墙钟，不按并发数叠加！** |
| **请求次数** | Workers `$0.30 / 百万 req`（含 10M 免费）<br>Queues `$0.40 / 百万 ops`（含 1M 免费，每条消息 3 ops） | **DO `$0.15 / 百万 req`**（含 1M 免费）<br>**Hibernatable WS 下行推流 `$0`** | **高频 RPC 敲 DO 会把省下的 Duration 费吃光** |
| **SQLite 存储 / 行读写** | D1 存储 `$0.75 / GB-月` | **DO 存储 `$0.20 / GB-月`**（读 `$0.001/M`、写 `$1.00/M` 与 D1 一致） | DO SQLite 便宜 3.75×，且原生动态无限分片 |

注意两条最反直觉的推论：
1. **1 个 DO 7×24 全月满跑不休眠**：`2,592,000 秒 × 0.125 GB = 324,000 GB-s/月`，**完全落在 400,000 GB-s 免费额度内（`$0`）**；超出免费额度后，每满载 1 个常亮 DO 全月也封顶 **`$4.05/月`**！
2. **「1-Session-DO + Queue Worker 每 150ms 推 Delta 回 DO」暗藏两颗雷**：
   - **DO Request 账单反杀**：一个 15 秒流式回答按 150ms 合并 = 100 次 DO RPC；到 1,000 万 Turns/月时就是 **10.4 亿次 DO 请求 = `$156/月`**，加上 Queue 费 `$24/月`，账单飙到 **`$183/月`**！
   - **上下文 I/O 放大**：每轮 LLM 都在无状态 Worker 里冷起，必须跨网络把 200 KB–2 MB 的历史上下文整包拉出、反序列化、组装 Prompt，再把流式 token 序列化回传给 DO 转发——短工具多轮循环（`LLM → read 20ms → LLM → edit 15ms`）下内部 I/O 放大 10×–20×。

### 1.2 四种架构的精确月度边际账单对比

以典型 Coding Agent Turn（**15 秒 LLM 流式输出 + 30 秒沙箱工具执行 = 45 秒/Turn**，已扣除 Cloudflare Paid Plan 免费额度）精算：

| 月度规模 | A1：现状 1-Session-DO<br>（同步等 45s） | A2：1-Session-DO + 工具异步 Hold<br>（只等 LLM 15s） | A3：1-Session-DO + Queue Worker<br>（150ms 推 Delta） | A4：租户分片 `TenantShardDO`（8 片）+ 工具异步 Hold<br>（无 Worker 拆流） |
|---|---:|---:|---:|---:|
| **10 万 Turns / 月** | `$2.0` | **`$0.0`** | `$1.4` | **`$0.0`** |
| **50 万 Turns / 月** | `$30.3` | `$6.9` | `$8.5` | **`$5.1`** |
| **100 万 Turns / 月** | `$65.8` | `$19.0` | `$17.5` | **`$12.3`**（4 片 `$8.0`） |
| **500 万 Turns / 月** | `$349.4` | `$115.8` | `$90.9` | **`$30.1`**（4 片 `$14.8`） |
| **1,000 万 Turns / 月** | **`$704.0`**<br>（`56.25M GB-s`） | **`$236.7`**<br>（`18.75M GB-s`） | **`$182.9`**<br>（Duration `$0`，但 **DO Req `$156`** + Queue `$24`） | **`$34.7`**<br>（Duration 封顶 `$27` + Req `$7`，**0 Queue / 0 跨进程 I/O**） |

结论非常干脆：
- 仅把 **30 秒静默沙箱工具等待** 改为 **异步 Hold（不占 DO）**，就能立刻砍掉 **67%** 账单（`$704 → $237`）；
- 再把控制面从「1 Session = 1 DO」升级为「**租户级多 Session 共享 `TenantShardDO`**」，同租户并发会话共享同一份 128 MB 墙钟并直接通过原生 `session:<id>` tag 推 Hibernatable WS，1,000 万 Turns/月直接压到 **`$34.7/月`（比现状降 95%，比 Queue Worker 再省 81%，且零上下文 I/O 放大）**！

### 1.3 顺带厘清：为什么不能用「D1 动态分片」替代 DO SQLite？

截至目前，Cloudflare D1 依然没有运行时动态绑定 API（不存在 `env.D1.get(dbId)`）。做分片只有静态绑定池（如 `AUTH_DB_00..03`）或限流 4 QPS 的 REST API。而 `TenantShardDO` 既拥有原生动态寻址（`env.TENANT_SHARD_DO.idFromName(workspaceId)`），又提供单线程无锁 `transactionSync()`、`$0.20/GB` 低存储单价与零跨网延迟的本地 SQLite——通过统一的 `CfDoSqlClient` 适配，和 Node 侧 PostgreSQL / MySQL 跑完全同一套领域代码。

---

## 二、Harness 架构基石（ADR 0018）：Event Log 唯一真相源、可重建索引与工具异步 Hold

要把「1-Session-DO」改造成「租户多 Session `TenantShardDO`」，前提是先把业务状态机彻底解耦成纯数据与可重建投影：

### 2.1 唯一真相源与可重建性不变量（Rebuildability Invariant）

ADR 0018 在 `packages/session-runtime-contract/src/projection.ts` 中确立了纯函数归约内核：
- **Event Log 是唯一领域真相源**：每条已提交事件在落盘时获得严格单调且不可变的 `event_seq`；
- 两张轻量多 Session 投影表（主键均自带 `(workspace_id, session_id, thread_id)`，PG / MySQL / D1 / DO SQLite schema 完全一致）：
  - `session_thread_projection`：记录 `applied_seq`、`phase`（`idle | running | parked_worker | requires_action | terminated`）、`last_compacted_seq`、`open_worker_count`、`open_client_count`、`ready_kind` 与租约 Fence；
  - `session_open_calls`（稀疏表，关闭即 `DELETE`）：记录当前未闭合工具调用的 `lane`、`state`、`concurrency`、`resource_key`。
- **可重建性不变量**：任何时候清空两张投影表，按 `event_seq = 1..N` 重放 `managed_session_events`，必然得到完全一致的投影与调度决策（`decideSessionStep`）。

### 2.2 CC 风格工具并发与「模型 Turn 立刻 Park + 沙箱工具异步 Hold」

```text
Model Step (在 TenantShardDO 内就地执行，单步 ≤ 5min)
  │  发出 [read(a.ts), read(b.ts), edit(a.ts), bash("pnpm test")]
  ▼
SqlToolRequestStore ──► 写入 managed_tool_requests ──► 模型 Turn 立刻 Park + 释放热内存缓存!
                                       │
                                       ▼ (0 LLM 槽位占用，空闲时 DO 休眠 $0)
                        Sandbox / Durable Tool Worker
                         ├── read(a.ts)  [read_only, concurrent] ──┐ 并发执行
                         ├── read(b.ts)  [read_only, concurrent] ──┘
                         ├── edit(a.ts)  [resource_key="file:/a.ts"]
                         └── bash(...)   [exclusive，超时可配 120s-600s / 长命令退后台]
                                       │
                                       ▼ (异步回调 + DO alarm() 兜底)
                       POST /tool-result ──► 写 user.tool_result ──► 唤醒下一轮 Model Step
```

### 2.3 两个真实生产级踩坑复盘（PR #641 实测）

1. **Cloudflare workerd 冻结时钟陷阱（Frozen Clock Bug）**：workerd 在两次 I/O 之间冻结 `Date.now()`。此前为了保证 `created_at` 严格递增把同 tick 第 2 个工具的 `createdAt` 和 `availableAt` 都 `+1ms`，导致 SQL `available_at_ms <= now` 在冻结时钟下将其误判为未来任务，并发度从 2 退化为 1、耗时从 20ms 暴涨到 527ms。将「单调排序键 `createdAt`」与「立即可领时间 `availableAt`」彻底解耦后恢复稳定 20ms。
2. **并行工具回执 `laterAnswerEventIds` 抢跑竞态**：PostgreSQL 集成测试中双读并行完成时，Execution #1 在构造 `primaryHistoryEvents` 时漏滤 `laterAnswerEventIds`，提前偷看了排队中的第 2 条回执导致抢跑发起下一轮模型调用。对齐过滤条件后彻底根治。

---

## 三、租户级多 Session `TenantShardDO` 与统一运行时内核（ADR 0019）

有了全表带 `(workspace_id, session_id)` 的多 Session Schema，以前因为 `cf_agents_state` / 单例 `this._state` 被迫「1 Session = 1 DO」的历史包袱彻底消失。ADR 0019 的 Cloudflare 与 Node 终态架构如下：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   Thin Entry Worker (鉴权 / 路由 / 大文件直传 R2)            │
└───────────────────┬───────────────────────────────────────┬────────────────┘
                    │ hash(workspaceId[, sessionId])        │ 大附件二进制直写 R2
                    ▼                                       ▼
┌───────────────────────────────────────────────────┐   ┌────────────────────┐
│  TenantShardDO (单租户隔离 1 DO ≤ 1 租户；6 维压力精准自动扩缩 #0..#N)     │   │  R2 / Sandbox      │
│  • 强租户隔离：首次绑定 workspaceId，跨租户 403 拒访  │   │  (异步长工具执行)   │
│  • 统一 CfDoSqlClient（与 Node PG/MySQL 同套表）：  │   └─────────┬──────────┘
│    managed_session_events / projection / tools    │             │ 异步回调
│  • 原生 Hibernatable WS (tag: session:<id>)：      │◄────────────┘ /tool-result
│    O(1) 精准推流，0 跨 DO RPC 费，$0 下行推流       │
│  • TenantHotCache (32 MiB LRU)：                   │
│    热会话 0 跨进程 I/O，进入 tool Hold 立刻驱逐释放  │
│  • RuntimeSlotRunner (Semaphore+SlidingQueue+Scope)│
│    同租户多会话共享一份 128 MB Duration，alarm 兜底 │
└───────────────────────────────────────────────────┘
```

### 3.1 为什么用租户级共享，而不是全平台混跑？

1. **硬安全边界与零邻居干扰**：每个 `TenantShardDO` 首次触达即把 `workspace_id` 持久化写入 `tenant_shard_meta`，后续任何带不同 `x-oma-workspace-id` 的请求直接 fail-closed 返回 `403`。租户 A 的 SQLite、128 MB 堆内存、WebSocket 和并发槽位与租户 B 物理隔离，单个大租户突刺绝不会波及别人。
2. **6 维精准分片 + Auto-Scaling 算法（`@open-managed-agents/session-runtime-contract/tenant-sharding`）**：
   - 彻底告别死板的静态 `hash(sessionId) % N`（低峰浪费 N 倍 DO 墙钟、改 N 必丢老会话），由单租户目录片 `${workspaceId}#0` 基于 6 维实时指标（`activeSessions` 32、`inFlightSlots` 8、`sqliteBytes` 2 GiB 软顶 / 6 GiB 硬封、`hotCacheBytes` 24 MiB、`totalSessions` 500、`websocketCount` 256）精准决策：
     1. **低负载 First-Fit 装箱（`pressure < 0.75`）**：优先落到最小编号可用片（`#0`），让高编号分片自然空闲并在 10 秒后 Hibernation 休眠至 **`$0` Duration（自动缩容）**；
     2. **高峰突发 Least-Loaded 均摊（`0.75 ≤ pressure < 1.0`）**：在剩余有余量的开放片里选压力最低的一片，防单热片排队；
     3. **饱和自动扩容 Scale-Out（`pressure ≥ 1.0`）**：全片饱和自动签发 `${workspaceId}#(maxIndex + 1)`，无静态上限；配合 **70% 滞回重开（Hysteresis）**防抖动，以及 6 GiB SQLite 硬封 `draining`（永不逼近 10 GiB 硬顶）；
   - **零迁移出生钉片（Birth Pinning）**：每个会话创建时把分配到的 `shardKey`（`x-oma-shard-key`）不可变落盘，后续请求 0 目录跳数直达原分片，扩缩容全程零数据迁移。
3. **守住 Cloudflare 三条硬限制**：
   - **128 MB 内存红线**：`TenantHotCache` 按字节预算（默认 32 MiB）执行 LRU 驱逐，并在会话进入 `parked_worker` / `requires_action` 时立刻释放内存；图片/PDF/大附件由入口 Worker 直传 R2，绝不常驻 DO 堆内存。
   - **单调用 6 并发出站连接限制**：常规 `POST /events` 与 `/tool-result` 各自作为独立入站请求触发自己的 LLM 调用，天然不冲突；`alarm()` 兜底扫描把单次槽位上限压在 `alarmMaxSlots = 4`，留足安全余量。
   - **15 分钟 `alarm()` 上限 vs 30 秒 `waitUntil` 死限**：彻底不用 30 秒必死的 Worker `waitUntil`；每个 LLM Step 硬超时 ≤ 5 分钟，每个沙箱工具按需异步 Hold，每步落盘推进状态并由 `alarm()` 续接，逻辑上支持无限时长任务与崩溃秒级断点续跑。

### 3.2 统一的 `RuntimeSlotRunner` 内核与 Node 侧多存储对齐

在 `@open-managed-agents/session-runtime-contract/runtime-kernel` 与 `@open-managed-agents/agent-harness/brain-step` 中，Cloudflare `TenantShardDO` 与 Node `NodeProjectionSlotRunner` 共用同一套并发调度原语：
- **`RuntimeSlotRunner`**：用 `Effect.Semaphore` 控背压、`Queue.sliding(1)` 合并突发唤醒、每槽位独立 `Scope` + `Fiber` 跑租约心跳——一旦 `renewThreadClaim` 抛 `LeaseLostError` 毫秒级中断在途请求，完成时先显式 `Fiber.interrupt` 并等待心跳退出再 `settleThreadClaim`，从结构上消灭「续租 vs 结算」竞态；
- **统一 `SqlClient`**：为 5 个适配器（`CfD1`、`CfDo`、`BetterSqlite3`、`Postgres`、`Mysql2`）打上统一 `SQL_CLIENT_BRAND`，`apps/main` 全面脱离裸 `D1Database`；
- **可组合 Node 角色（`OMA_ROLE`）**：单进程默认 `OMA_ROLE=all`，生产按需拆分为 `control-plane` / `brain` / `tool` 独立水平扩容，启动失败自动 LIFO 逆序回滚；
- **清理 10,700+ 行历史债务**：彻底退役被 CMA Environment Work 取代的 `RuntimeRoom` DO（含 `v6 deleted_classes` 迁移墓碑）、`AcpProxyHarness` 与 `oma bridge`。

---

## 四、给后来者的五条 Cloudflare Agent 架构铁律

1. **先算清 CPU、Duration、Request 三笔账，再决定拆不拆 Worker**：Cloudflare DO 不收 CPU 费且并发请求共享墙钟；在没有把控制面做成多 Session 分片前，为了省 DO Duration 而用 150ms RPC 高频推流回 DO，极易被 DO Request 费和上下文 I/O 放大反杀。
2. **长耗时必须和短流式分开治**：沙箱工具/外部等待（30s–10min+，0 流式输出）必须**异步 Hold + 回调唤醒**；短流式 LLM 输出（5–20s）放在租户共享的 `TenantShardDO` 里就地直推 Hibernatable WS，综合成本与 I/O 最优。
3. **Event Log 是唯一真相源，投影永远可丢弃重建**：有了多 Session 原生的 `managed_session_events` 与 `session_thread_projection`，DO 才能从 7,700 行的单会话单体彻底退化成轻薄的租户分片控制面。
4. **用字节预算 LRU + 停车即驱逐管住 128 MB**：不要在 DO 里无界缓存历史上下文，也不要把大附件二进制塞进 DO 堆内存；热会话享零网络延迟，停车等工具立刻腾内存。
5. **警惕平台硬限制与非对称行为**：牢记 workerd 冻结时钟、Worker `waitUntil` 30s 死限、以及单调用 6 并发出站连接上限——所有核心调度逻辑都必须在真实 `workerd` 和真实 PostgreSQL / MySQL 上双端实测通过。
