# 让开源版扛住大流量：借鉴 GeFeiSites 用 Durable Object 的经验

*English: [SCALING.md](./SCALING.md)*

状态：第 0 步（大部分）和第 1 步**已实现**，第 2 步**没做**，见下面「实现情况」；§1 之后是当初的方案，留作背景。Cloudflare 限额按官方文档 2026-12-11 核对：
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/)、
[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)、
[Queues limits](https://developers.cloudflare.com/queues/platform/limits/)。价格不在这里写，以官方定价页为准。


## 实现情况（2026-12-11）

**第 0 步，做了的：**

- consumer 批内合并：同一批里同一个会话 / 访客的多条事件合成一条 upsert，结果和逐条写完全一样（`shared/ingestwrite.ts`，测试逐表核对）。一个 PV 带 5 条 pulse 的会话，从 6 条 sessions upsert 变成 1 条。
- 写入「恰好一次」：先查这批 eid 哪些已经写过，只给新事件做 upsert；整批一次 D1 `batch()`（原子）。重投的消息什么都不改，计数也不会多加。
- 队列：`max_batch_size` 100、`max_retries` 10；失败只重试出错的那几条消息，带退避（5 秒起翻倍到 300 秒；DO 报 overloaded 时 30 秒起到 600 秒）。
- ingest：一个请求的事件装成一条队列消息（`{v:2, rows}`，太大才拆）；站点配置内存缓存 30 秒、黑名单 60 秒；日志抽样 10%。
- 记账：consumer 每批打一行 `consumer_writes …`（事件数、新事件、写入行数、碰到几个 DO、重试几条）；DO 里一条语句读超过 20 万行打日志。

**第 0 步，没做的：** 删 events 索引（要在真实数据上 EXPLAIN 才能定）；pulse 不进 events / 改上报节奏（会改变停留时长的口径，是产品决定）；`max_concurrency` 没设死（D1 站和 DO 站混在一起，按实际积压再调）。

**第 1 步，做了：** 每站一个 SQLite Durable Object（`SiteStore`），按站开、能搬回去。

- `sites.store`（迁移 0022）：`d1` → `d1>do`（两边写，读 D1）→ `do` → `do>d1`（两边写，读 DO）→ `d1`。
- `siteDb(env, siteId)` 给出和 D1 用法一样的客户端，按语句里的表名分流：per-site 表（events_*、sessions、identities、visitor_profiles、三张 rollup）去 DO，其他去 D1；一条语句两边的表都碰到就直接报错。`queries.ts` 的 SQL 一行没改。
- 搬家由 cron 每 5 分钟推进（`shared/storemove.ts`）：等 60 秒模式缓存过期 → 分批拷历史（事件按 eid 恰好一次）→ 等搬家前开始的会话全部结束 → 补拷 + 按月核对事件数 → 切换 → 24 小时后删旧侧原始数据（D1 一直保留 rollup 副本，给站点列表和跨站排名用）。核对 3 次不过就放弃，站点留在原处。界面在 ⚙ 设置 →「存储与保留」。
- cron：rollup、每日批处理、异常检测、保留清理对 DO 站逐个在对象里跑；批处理水位按站分开。**跨站的人群聚类只在 D1 内部、各 DO 内部做，不跨库**：同一批农场同时打几个 DO 站，会在各站分别被发现，不会合成一个集群。

**第 2 步（单站分片）没做，原因：** 看板有二十多个查询函数（去重计数、中位数、漏斗、访客路径），分片后每个都要改成「各片查完在 Worker 里合并」，出错面比第 1 步大得多。一个对象约 1000 请求/秒，consumer 每次 RPC 带一整批（最多 100 条），请求次数不是瓶颈，瓶颈是一个 SQLite 的写入速度（没压测过，要实测）；而一条 Queue 本身也只有 5000 条消息/秒。真有站到这个量级，再按 §3 的 visitor_id 哈希方案做。

**测试：** `npm test`（Node 22 内置 SQLite，不需要 Cloudflare 账号）核对：两边表结构一致；批内合并 = 逐条写；重投不改数据；所有看板查询 D1 和 DO 结果完全一样；consumer 按模式分流、只重试出错的消息；D1 → DO → D1 完整搬一趟（搬家期间两边写的事件只算一次）不丢数据；取消搬家；cron 在 D1 站和 DO 站混合时都能跑。

**升级顺序：** 先 `npm run db:migrate:remote`（迁移 0022），再**先部署 consumer**（`SiteStore` 类在它里面，别的 worker 绑定它；它也认新旧两种队列消息），然后其他 worker。`npm run deploy:all` 已经按这个顺序。

## 1. 现在的瓶颈在哪

写入链路：`f.js → ingest Worker → Queue → consumer Worker → 一个 D1`。

| 环节 | 能不能扛 | 说明 |
|---|---|---|
| ingest Worker | 能 | 无状态，随流量自动扩；每个请求 1 次站点配置 KV 读 + 1～2 次黑名单 KV 读 |
| Queue | 单队列 5000 条/秒 | 超过后 `sendBatch` 抛错，ingest 回 503，**这批事件直接丢**（`workers/ingest/src/index.ts` 243 行） |
| consumer → D1 | **主要瓶颈** | 见下 |
| 看板 / 定时任务 | 和写入抢同一个 D1 | 当天数据、访客路径、批处理都直接扫 `events_YYYYMM` |

D1 的硬约束：**一个库同一时间只执行一条查询**（单线程，官方：每条 1ms 时约 1000 条/秒，每条 100ms 时约 10 条/秒），库最大 10 GB 且不能提，单条语句 / 一次 batch 最长 30 秒。

pvuv 每条事件在 D1 里要做的事（`workers/consumer/src/index.ts`）：

- 1 条 `INSERT OR IGNORE` 进 `events_YYYYMM`：表本身 + **8 个索引**，约 9 次 B 树写入；
- 1 条 sessions upsert（表 + 2 个索引）；
- 1 条 visitor_profiles upsert；有 user_id 时再加 1 条 identities。

即每条事件 3～4 条语句、十几行写入。`page_pulse` 按 15s/30s/60s/120s 退避上报，停留久的页面一个 PV 会带出 4～6 条 pulse，写入量是 PV 的数倍。

后果（**整个实例所有站共用这一个上限**）：

1. 持续写入速度大约是每秒几百条事件量级（取决于语句耗时，没压测过，要实测）。超过后队列积压，Queue 消费并发最多 250，但 D1 单线程，并发多了只是互相排队、更容易超时；batch 失败 `retryAll()` 立即重试，3 次后进死信队列——**等于丢数据**。
2. 一个站火了，所有站的统计一起变慢（GeFeiSites 原话：「一个游戏站火了，全部站一起排队」）。
3. 看板查询、每小时 rollup、每日批处理跑的时候，写入在后面排队；一条慢查询（最长 30 秒）就能卡住 30 秒的写入。
4. 10 GB 天花板：月分区表都在同一个库里，分区只方便删，不能突破容量。

## 2. GeFeiSites 学到了什么

GeFeiSites 遇到的是同一个问题（哥飞 2026-11-16「D1 的性能不行，访问量一大就会出问题」），做法和踩过的坑：

| 经验 | GeFeiSites 的代码 | 对 pvuv 的意义 |
|---|---|---|
| **控制面留在 D1，访客数据按站搬进各自的 SQLite Durable Object**，每个站一个单独的写入者，互不排队 | `src/core/sitestore.ts` `SiteStore` | 同样拆：users / sites / tokens / rollup_* 留 D1；events / sessions / profiles / identities 按站进 DO |
| **做一个跟 D1 用法一样的客户端**（`prepare/bind/first/all/run/batch`），业务 SQL 一行不改，只把 `env.DB` 换成 `siteDb(env, siteId)` | `DoDb` / `DoStatement` | `queries.ts` 两千行 SQL 可以原样跑在 DO 上，改动面最小 |
| **一批语句一次往返、在对象里一个事务**（`transactionSync`） | `SiteStore.query(list)` | consumer 把一批消息按站分组，每站一次 RPC |
| 建表跟着代码走，表缺了自愈：记录跑到第几条建表语句，缺表 / 缺列时全部重跑一遍 | `migrate()` + `schemaStale` | pvuv 现在 `ensureEventColumns` 也是这个思路，搬进 DO 里照用 |
| **默认关、按站开、能搬回去**：D1 → 两边都写（DualDb）→ 核对 → 只写 DO；切回同理 | `storemove.ts`、`DualDb` | 开源用户升级不能一次把所有数据挪走；小站一直用 D1 也行 |
| **单个对象也有上限**（软上限约 1000 请求/秒，超了回 overloaded）→ 同一个类按名字多建几个对象分片，`站点id#s<k>` | `shards.ts`、`shardStoreName` | 不改 wrangler 配置、不加 DO migration 就能分片 |
| 分片规则只看 key 本身算哈希，不查库；哈希要打散（FNV 最低位恰好是奇偶，n=2 时全落一片） | `shards.ts` | pvuv 按 visitor_id 哈希分片（见 §3.3） |
| 计数类的键按键的哈希固定放在一个分片，**同一个键只在一处计数**，结果精确 | `quotaShardOf` | 同理：同一个访客 / 会话只在一个分片 |
| 出错分类：带 `retryable` 且不带 `overloaded` 的**只读**请求换新 stub 重试一次；`overloaded` 不重试（越试越堵）；写入不自动重试（不幂等） | `retryableRead` | pvuv 的事件有 `eid` 唯一索引，写入是幂等的，可以放心重试，但 overloaded 要**退避**而不是立刻重试 |
| D1 每发一次查询 Worker 侧要 0.3～0.4ms CPU，10 条并成一次 batch 只要 0.4ms | `dbbatch.ts` | consumer、api 里能并的都并 |
| 热点读放缓存：KV 写入贵，TTL 按「每样东西一天只写一次」定 | `hotcache.ts` | 看板历史数据（rollup）可以放缓存；当天实时数据不放 |
| 按「站 × 操作」统计写了多少行，只打日志，不多写库 | `dowrites.ts` | 先上这个，才知道钱和时间花在哪 |
| 一条语句读行数超过 2000 就打日志（不打参数） | `HEAVY_ROWS` | 同上 |
| 日志抽样 `head_sampling_rate: 0.1` | `wrangler.jsonc` | ingest 每天几百万次请求，日志按量收费 |
| **DO 的 migrations 改了就不能回滚到改之前的版本**；分片用同一个类，不需要新 migration | AGENTS.md | pvuv 只加一次 `new_sqlite_classes`，以后都不动 |

## 3. 方案：分三步，每步都能单独上线

### 第 0 步：不改架构，先把单库的余量挤出来（几天）

1. **consumer 批内合并**：同一批里同一个 session_id 的多条事件（尤其 pulse）先在内存里合成一条 sessions upsert；visitor_profiles 同理。语句数从每事件 3～4 条降到约 1.5 条。
2. **减索引**：events 表 8 个索引逐个对照 `queries.ts` / `batch.ts` / `rollup.ts` 的查询，用不上的删掉（每少一个索引，每条事件少一次写入）。只对新月份表生效，老表不动。
3. **page_pulse 不再整行写进 events**：它是行为数据的载体，增量合进 sessions 就行；需要原始 pulse 的检测（`batch.ts`、`rollup.ts` 里用到停留时长的地方）改读 sessions。要先确认所有用到 pulse 行的查询。这一项收益最大（写入量是 PV 的数倍），但改动也最大，单独一个 PR。
4. **队列消费**：`max_batch_size` 提到 100（官方上限）；设 `max_concurrency`（D1 单线程，并发多了只排队，建议 2～4，压测定）；失败时 `retryAll({ delaySeconds })` 带退避，`max_retries` 调大；死信队列写一个重放脚本。
5. **ingest 内存缓存**：站点配置在 isolate 内存里缓存 60 秒（和现有 botdir 一样），KV 读降一大半；黑名单同理短缓存。
6. **写入记账 + 慢查询日志**（照 `dowrites.ts`）；ingest / consumer 开日志抽样。
7. **超 5000 条/秒**：一个 Queue 消息里装一个请求的全部事件（现在一条事件一条消息），或者按 site_id 哈希分到多条队列。

预期：单库能扛的流量翻几倍，但「所有站共用一个写入者」和「10 GB」这两个根问题还在。

### 第 1 步：每个站一个 Durable Object（主体，照搬 GeFeiSites SiteStore）

```
ingest → Queue → consumer ──按 site_id 分组──► SiteStore(site_id)   各站自己的 SQLite：events_YYYYMM / sessions / identities / visitor_profiles
                                   └─ 没开的站 ─► D1（不变）
api / console ── siteDb(env, siteId) ──► 开了的站读 DO，没开的读 D1（同一套 SQL）
cron rollup  ── 每站一次 RPC，在对象里算好聚合 ──► 写回 D1 的 rollup_* （很小）
D1：users / sites / api_tokens / funnels / rollup_* / cluster_flags / anomaly_reports（控制面 + 聚合结果）
```

要点：

- **新增**：`shared/sitestore.ts`（`SiteStore` 类 + `DoDb` 客户端，接口和 D1 一样）；所有 worker 的 wrangler 配置加同一个 DO 绑定，只有 consumer（或单独一个 worker）导出类，其他 worker 用 `script_name` 绑。
- **consumer**：一批消息按站分组；开了 DO 的站，每站一次 `stub.query([...])`，在对象里一个事务提交；没开的站照旧走 D1 batch。事件有 `eid` 唯一索引，失败整批重试是安全的；`overloaded` 的站单独 `retry({ delaySeconds })`，不拖累同批其他站。
- **api / console**：`queries.ts` 的函数已经接收 `db` 参数，换成 `siteDb(env, siteId)` 即可；当天数据的查询变成只跑在这个站自己的对象里，不再和别的站、别的写入抢。
- **cron**：
  - rollup：对每个开了 DO 的站调一次，对象里跑原来的聚合 SQL，返回聚合行写 D1。站多时分批，每次定时任务有上限。
  - 每日人群分析（`batch.ts`）现在是**跨站**扫（`site_id IN (SELECT site_id FROM sites)`），找跨站的网络 / 指纹集群。拆成两段：各站对象里先按 ip24 / tls_fp / fp_hash 做 GROUP BY 出候选（几百行），cron 在 Worker 里合并后再判定。这是改动最大的地方，要单独设计和测试。
  - retention：每个对象自己按天删，每次有上限。
- **搬家**（照 `storemove.ts`）：站长在 console 里按站点「启用」→ 两边都写 → 后台把历史数据分批拷进对象 → 核对行数 → 只写 DO。能切回 D1。新装的实例可以考虑新站默认直接用 DO。
- **容量**：每个站自己 10 GB（付费计划），不再全实例共用 10 GB。
- **Workers Paid 才有 Queues**，pvuv 本来就要求付费计划，DO 不增加门槛。

### 第 2 步：单站再分片（只给超大站，默认关）

一个对象软上限约 1000 请求/秒；consumer 每次 RPC 带一整批（最多 100 条），所以真正的上限是一个 SQLite 的写入速度，一个站大概每秒几千到上万条事件（要压测）。再往上就分片：

- 对象名 `站点id#s<k>`，同一个类，不加 DO migration（GeFeiSites 的做法）。
- **按 visitor_id 哈希分片**（不是按 session_id、不是随机）：
  - 一个访客的所有事件、会话、画像在同一个分片 → 访客路径、画像查询只问一个对象；
  - **UV 可以直接相加**：同一个访客只会出现在一个分片，各分片的 `COUNT(DISTINCT visitor_id)` 加起来就是总 UV，不用 HyperLogLog；
  - PV、事件数、会话数、跳出数都可加；页面 / 来源排行各分片 GROUP BY 后在 Worker 里合并再取 top N（各分片多取一些，例如 top N×2）。
- 分片数开了以后不能改（`hash % n` 会对不上）；要更多只能「关掉、再开一批新的」，或者按日期切代际（新一天起用新 n，查询按日期选代际）。统计数据按天分区，按日期切代际比 GeFeiSites 的记录分片简单得多。
- 哈希用 FNV-1a + murmur3 收尾打散，测试核对 n=2～16 各分片在平均数 ±25% 以内（照 `shards.ts` 的测试）。

## 4. 不建议的做法

- **ingest 直接写 DO、去掉 Queue**：能省掉 Queues（理论上免费计划也能跑），但一个事件一次 DO 请求，热门站很快撞 1000 请求/秒；Queue 是天然的削峰和批量，留着。可以作为「小站 / 免费计划」的可选模式，以后再说。
- **一个全局 DO 做写入缓冲**：又回到「所有站一个写入者」。
- **只靠 D1 读副本（read replication）**：只能分担读，写入单线程的问题不变。

## 5. 顺序和工作量（粗估）

| 步骤 | 工作量 | 收益 | 风险 |
|---|---|---|---|
| 0.1～0.2、0.4～0.6 | 2～3 天 | 中 | 低 |
| 0.3 pulse 不进 events | 3～5 天 | 大 | 中（检测逻辑要改读法） |
| 1 每站一个 DO + 搬家 | 2～3 周 | 根治「互相排队」和 10 GB | 中高（cron 跨站分析要拆） |
| 2 单站分片 | 1 周 | 只对超大站 | 中 |

先做第 0 步并加上写入记账，拿真实数据（每事件写几行、D1 每批耗时、队列积压）决定第 1 步要不要马上做。上第 1 步前写一个压测脚本（往队列灌事件，看 consumer 每秒能消化多少、D1 / DO 每批耗时），前后对比。
