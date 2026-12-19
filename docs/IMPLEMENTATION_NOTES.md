# 实施说明：排序、空间清理与下载生命周期改造

> 对应设计文稿：`handoff-sorting-optimization-v2.md`（用户提供的优化计划）。
> 实施范围：Phase 0（核验）+ Phase 1（业务语义与磁盘控制）+ Phase 2/3 核心（纯规划器、价值估计、EMA 修复、free 周期重入）。
> 测试：`bun test` 61 pass / 0 fail；`tsc --noEmit` 通过；`vite build` 通过。均为纯函数单测与编译验证，
> **未连接真实 qBittorrent / M-Team / Postgres 做集成验证**（见"上线前置核验项"）。

## 1. Phase 0 核验结论（旧代码 → 现状）

| 计划假设 | 核验结果 |
|---|---|
| 添加前按体积预清理/预留 | 属实：旧 `discover` 计算 `pendingBytes + batchBytes` 预算并调用 `cleanSpace(batchBytes + pendingBytes)`，且按完整体积 skip 候选 |
| 磁盘空间来源 | `qbit /sync/maindata → server_state.free_space_on_disk`，单卷（默认保存路径）；旧代码缺字段时返回 **0**（危险：未知被当成零空间） |
| freeGuard 停止语义 | 旧实现 `stopTorrents` 整体停止，**上传一起停**（与"只停下载"的确认语义不符） |
| seen 永久排除 | 属实：`seen_site_torrents` 命中即永久跳过 |
| EMA | 固定 alpha=0.3 对瞬时 `upspeed` 平滑，`prev===0` 兼作未初始化标记 |
| free 到期删除硬优先 | 属实：`stopped_free_expired` 绝对优先，其余按 score 升序贪心 |

## 2. 修改文件与控制流

### 新增
- `src/server/jobs/diskGuard.ts` — 高频（默认 5s）空间观测 + 压力状态机（HEALTHY/PRESSURE/RECLAIMING/BLOCKED/UNKNOWN）+ 清理执行闭环。触发条件唯一：`实测剩余 < 阈值`。**释放记账**：删除下发即把预计释放量记入台账，有效剩余 = 实测 + 未到账释放，缺口 = `threshold - 有效剩余`；每 tick 按缺口把整份计划一次批量下发（不再一个一个等 settle），缺口 ≤ 0 时只等待到账（RECLAIMING）。记账只会让删除更保守（有效剩余 ≥ 实测），实测恢复到阈值以上即清账停删。**新增门控也按有效剩余**：RECLAIMING 视为已释放，放行 discover 加种/恢复下载（删除绝大多数即时生效，只是 qBittorrent 空间数字刷新滞后，不必为此卡新下载）；释放是否真到账交给下面的对账，没到账转 BLOCKED 再阻断。**到账核对**：用 maindata 的 `dl_info_data`（会话累计下载）差分把并发下载写入扣掉：到账量 = 剩余变化 + 期间写入；确认窗口（`releaseConfirmWindowSec`，默认 90s ≈ 3 个 qBittorrent 空间刷新周期）到期后仍未到账超过容差（max(1GB, 20%) + 最近 30s 写入）→ `release_not_observed` 异常态：停止删除并阻断新增，到账追上后自动解除；到期后 qBittorrent 仍持有该种子 → `delete_not_confirmed`，种子消失后自动解除；规划不可行（`no_safe_candidates` 等）也报 BLOCKED，但每 60s 重试规划，可行即解除。任何熔断在实测恢复到阈值以上时复位；观测失效（UNKNOWN）不解除熔断。不再有删除数量/字节上限（零预留策略下加了多少就得删多少，计数上限只会在同样场景再次卡死）。缺 `dl_info_data` 时退化为不扣写入：不判 `release_not_observed`，只核实种子消失。qBittorrent 重启（计数归零）时已确认消失的条目视为到账。纯决策逻辑在 `diskGuardPolicy.ts`（有测试）。dry-run 只记录计划（签名去重防事件刷屏），不删除、不记账、不解除压力。
- `src/server/jobs/evictionPlanner.ts` — **纯**规划器 `planEviction(candidates, needBytes, valueUnit)`：4 个启发式（legacy 对照 / 损失密度 / 剩余缺口修正 / 单项覆盖）→ 去冗余 → 有界单项替换 → 统一比较（总损失 → 超额释放 → 数量 → 稳定 ID）。保护期候选默认避开、覆盖不了时降级动用并标记 `usedProtected`。真实清理 / dry-run / UI 共用。
- `src/server/services/value.ts` — 保留价值估计：`expectedUploadBytes = EMA 速率 × 统一窗口`（rate_proxy）；缺速率用批内有效速率中位数先验（global_prior）；整批无速率退回 log1p 需求启发式（fallback_heuristic），**同一计划内单位一致，不混合求和**。free 到期/未完成不归零。
- `src/server/services/ema.ts` — 时间感知 EMA：`alpha = 1 - 2^(-dt/halfLife)`（真半衰期）；null 显式表示未初始化；无效区间（dt≤0、计数回退）由调用方跳过重建基线。拆分/合并区间结果一致（有测试）。
- `src/server/services/freeCycle.ts` — free 周期判定：记录截止未过 = 同周期（延期不建新周期）；已跨过记录截止后再见 free 且截止更晚 = 新周期；记录为不限时 free 保守视为同周期。
- `src/server/services/downloadControl.ts` — 下载阻断控制：原因合并（清一个不清其他）；物理机制首选 filePrio=0（全部文件不下载，已有分片继续上传），失败降级整体 stop 并记 `download_block_degraded` 事件（显式暴露"上传也停了"的缺口，不悄悄退化）。
- 测试：`evictionPlanner.test.ts`（含 §9.4 反例、§15.3 小规模穷举对照、去冗余、保护降级、tie-break）、`value.test.ts`、`ema.test.ts`、`freeCycle.test.ts`、`discover.test.ts` 增补 `rankCandidates`。

### 删除
- `src/server/jobs/spaceClean.ts`（含 `reserveBytes` 语义、free 到期硬优先、贪心按分删除）。

### 修改
- `discover.ts` — 移除空间预检/预算/`cleanSpace` 调用/按完整体积 skip（§3 全部旧规则）；入场排序改为需求启发式分桶降序 + 同档 deadline 升序（不限时不再无条件垫底）；磁盘门控：HEALTHY / RECLAIMING 放行，PRESSURE / BLOCKED / UNKNOWN 整轮暂缓新增（`discover_deferred` 事件，附实测剩余与待到账释放）；`seen` 改为周期防抖（`markSeen` 记录 freeEndTime，新周期且本地无活跃记录时恢复资格）；被阻断种子再次 free → 恢复下载（复用已有数据）。
- `freeGuard.ts` — `stopTorrents` → `blockDownload(row, "free_expired")`；语义为只阻断下载、保留上传。
- `reconcile.ts` — EMA 改为累计计数差分 + dt 半衰期混合；计数回退/dt≤0 跳过采样只重建基线；收养行不再用瞬时 upspeed 伪造均线（`emaInitialized=false`）；`stopped_free_expired` 状态粘滞（filePrio 会让 qBit 报 progress=1，不能据此判完成），且冻结 sizeBytes/progress（filePrio 改变 qBit 已选体积口径）。
- `qbit/client.ts` — `freeSpaceOnDisk` 返回 `number | null`（缺失 ≠ 0）；新增 `torrentFiles` / `setFilePrio`。
- `config.ts` — 新增 `diskCheckIntervalSec(5)`、`diskObservationMaxAgeSec(20)`、`releaseConfirmWindowSec(90)`（取代早期的 `maxDeletesPerEpisode`/`deleteSettleTimeoutSec`，旧 JSON 中的这两个键会被忽略）、`predictionHorizonSec(86400)`、`uploadEmaHalfLifeSec(233，后按线上数据调整为 21600，见 §7)`；`spaceCleanIntervalSec` 保留但标记 deprecated（兼容旧 JSON）；旧权重字段保留、注释标 legacy。
- `routes.ts` — `/status` 增加 `pressure`；新增 `GET /plan`（最近计划 + 压力状态）；手动 `start` 走 `clearAllBlocks`（用户显式操作视为接受非 free 计费）。
- `schema.ts` + `drizzle/0002_*.sql` — torrents 增 `ema_initialized / expected_upload_bytes / prediction_kind / predicted_at / download_block`；seen 增 `free_end_time`；新表 `eviction_plans`。迁移含回填：`up_ema>0 → ema_initialized=true`；存量 `stopped_free_expired` → `download_block={reasons:["free_expired"],mechanism:"stopped"}`（如实记录旧机制）。
- 前端 — `Torrents.tsx`：删掉按 score 升序模拟清理顺序；新增清理计划面板（后端实际计划；HEALTHY 显示"当前无需清理"；dry-run 标"演练模式，不会执行"）；评分列改为"预计上传"（窗口内字节，tooltip 带预测类型/legacy 分/预测时间）。`Dashboard.tsx`：磁盘卡片压力徽标。`Settings.tsx`：新字段分组、legacy 权重改名、`spaceClean` 间隔换成 `diskGuard`。

## 3. EMA 半衰期迁移换算

旧行为：alpha=0.3、reconcile 默认 120s → 等价半衰期 `-120·ln2/ln0.7 ≈ 233.2s`，一期默认 `uploadEmaHalfLifeSec=233` 就是这个迁移等价值。
线上数据表明几分钟的记忆对 24h 预测窗口太短（见 §7），**默认值已改为 21600（6h）**；若要复现旧的平滑强度，按 `-interval·ln2/ln0.7` 换算填入即可。半衰期按真实时间差计算，改采样间隔不影响它。

legacy `ageHalfLifeDays` 未改公式（真实半衰期 = 14·ln2 ≈ 9.7 天），仅在 UI 改名为"衰减时间常数（e-folding）"——选择"改名不改行为"路线（§8.6 两个选项之一）；新价值模型不使用该参数。

## 4. 与设计文稿的偏离及理由

1. **压力下未阻断存量下载写入**（§5.2 的 `blockNewDownloadGrowth` 只实现为"暂缓 discover 新增/恢复"）。理由：对全部下载中种子做 filePrio 翻转的震荡与风险（压力事件可能频繁进出）大于收益；存量下载继续、由删除恢复空间。后续可加 `disk_pressure` 阻断原因批量应用。
2. **再次 free 的发现依赖 discover 的 searchFree 召回**（§10.3 要求独立复查）。头部召回可能永远看不到旧种的新 free 周期——已知召回偏差，未实现独立 getDetail 轮询（站点限速考虑）。后续可对 `stopped_free_expired` 行加低频（如每日）getDetail 复查。
3. **计划持久化按签名去重**而非每 tick 落库（避免 5s 级写放大），签名含 status/选中集合/按 GB 取整的缺口。
4. **单卷假设**：qBittorrent 只报默认保存路径卷，`volumeKey="qbit-default"` 常量；多卷/多实例部署不在一期。
5. **单进程单执行器**：并发安全靠 scheduler 的 job 互斥（同进程）；未实现跨进程 Postgres 租约锁（§14.1），多副本部署会破坏单卷单清理器不变量——部署上必须单副本。
6. **非 feasible 计划不做部分删除**（遵循 §5.3 伪代码：直接 BLOCKED）。这与旧行为（能删多少删多少）不同，是设计文稿的明确选择。
7. `torrents.score` 仍在规划时批量更新（legacy 展示 + 对照方案输入），API 未加 legacy 标记字段，前端已把它降级为 tooltip。

## 5. 上线前置核验项（未完成，不能声称已验证）

- **filePrio 语义集成验证**（§6.4 硬性前置）：需在真实 qBittorrent（≥5.2，API key 认证）上验证：全部文件置 0 后 ① 不再下载新载荷 ② 已有分片仍上传 ③ `torrents/info` 的 `size/progress` 口径变化与 reconcile 冻结逻辑相符 ④ 恢复置 1 + start 后正常续下。失败路径（无元数据）已降级为整体 stop 并有事件，但降级率需观察。
- **恢复文件优先级会覆盖用户手动反选**（收养种子若用户只下了部分文件，恢复时会全选）。一期已知限制。
- 站点计费边界（§14.4）：本地 stop/filePrio 响应成功 ≠ 站点侧零计费保证，需观察 M-Team 实际计量。
- dry-run 真实环境走查：压力事件 → 计划事件 → 恢复事件的完整序列。
- 迁移在真实数据库上的执行（`bun run start` 自动跑 drizzle 迁移）。

## 6. 回退说明

- 模型层：规划器保留 `legacy_score_asc` 对照策略；把其余策略视为不可用即回到近似旧排序（但不会恢复 free 到期硬优先/预留——按设计文稿回退原则，这些业务语义不回退）。
- 执行层：`cleanEnabled=false` 停止一切删除（压力状态与新增暂缓仍生效）；`cleanDryRun=true` 全程演练。
- 熔断 BLOCKED 的解除条件：实测空间恢复到阈值以上（含手动删种腾出空间）；异常态（释放未到账 / 删除未确认）在到账追上或种子消失后自动解除，规划不可行在候选变化后自动解除。释放确实不落地（错卷、硬链接等）时会一直停在异常态，需要人工处理。

## 7. 基于线上数据的默认值调整与无数据种子清理（2026-09-27）

数据窗口：种子/系统快照 2026-09-24 19:28 ～ 09-27 17:04（约 2.9 天，10198 条种子快照、248 份带完整候选的清理计划），事件与终态记录自 8 月 28 日起；配置自 9 月 2 日未变，期间只有 9 月 24 日一次版本切换。结论：

- **上传强烈前置且高度集中。** 每 GB 体积的小时上传率：0–1h 23.5 MB → 3–6h 17.7 → 6–12h 7.1 → 12–24h 4.8 → 24–48h 7.8 → 48–72h 1.7 → 72h+ 0.1。按年龄分上传份额 0–6h 35%、6–24h 27%、24–48h 33%、48h+ 5%；前 5% 的种子贡献 65% 上传。
- **清理的有效策略是"删闲置最久的一个"。** 缺口中位 0.37 GB，四种启发式经去冗余与单项替换后全部收敛到 lossValue 最小的单个种子（248/248 份计划各方案总损失相同），`strategy` 字段永远显示 `legacy_score_asc` 只是稳定排序的副作用。lossValue = EMA × 24h，半衰期 233s 只记住最近几分钟，因此排序 ≈ 闲置时长。
- **233s 的问题在底部。** 24h 窗口可评估 2452 条预测（7743 条因删除删失）：Σ预测/Σ实际 = 1.85（几分钟的爆发被外推成一天）；42% 的预测 < 1 MB，但这批之后 24h 实际平均上传 126 MB；被保留候选中损失值 < 1 KB 的一档实际上传 381 MB，高于 1–100 MB 档的 140 MB。头部分得开（预测最高十分位实际中位 1.7 GB），底部排序是噪声。
- **决策层对比**（每批 ≥ 20 个年龄 ≥ 6h 的候选、30 批；看各预测器"最先删的 1 个 / 最先删的 10%"在之后 24h 的实际上传，越小越好）：当前模型 89 / 123 MB；EMA 半衰期 6h 52 / 41 MB；max(EMA, 近 24h 均速) 54 / 41 MB；最老优先 190 / 83 MB；随机 2017 / 4519 MB。6h 窗口同样成立（39 / 22 MB → 21 / 15 MB）。删失偏差：真正被删的种子不在可评估集合里，各预测器在同一存活样本上比较。→ `uploadEmaHalfLifeSec` 默认 233 → 21600。EMA 是按真实时间差的时间感知实现，采样间隔不变时只是记忆变长；新种在保护期内不参与删除，冷启动期间的低 EMA 不构成风险。
- **保护期从未成为约束。** 每份计划的未保护候选至少 69 个（p10），1735 份计划无一动用保护期种子；而 9 月 24 日以来 248 次删除中 111 次（45%）删的是不到 24h 的种子。→ `newTorrentProtectHours` 默认 6 → 24，零成本。
- **无数据僵尸。** free 到期阻断时进度为 0 的种子（一个月 7 次阻断中 5 次；通常是入场时只有 1 个做种且很快消失）没有任何数据，可释放字节为 0，规划器按 `zero_reclaim` 永久排除，qBittorrent 里已积累 6 个（126～669 小时）。新增 `freeExpiredNoDataPurgeHours`（默认 24）：free 截止后超过 N 小时仍无数据即删除，记 `free_expired_purged` 事件；删除后为终态，再次 free 由 discover 按新周期正常重新入场（`seen` 只对同周期防抖）。有数据的阻断种子仍交给清理规划按价值处理。
- **上行带宽是硬顶。** 小时采样上传速度 p50 3.5 MB/s、p90 4.5、最高 4.8，29% 的采样 ≥ 4.0；部署所在网络上行 35 Mbps（≈ 4.4 MB/s），高峰时段已饱和，UTC 12–16 时低谷 1.4～1.9 MB/s。饱和时段删哪个种子都不影响总上传，上述模型改进只在非饱和时段起作用；更换网络后应重新评估。入场侧不是瓶颈：3 天内站点给出的限时 free 全部入场（无 ranked_out / deferred）。
- **部署注意。** `saveSettings` 落库的是完整合并对象，已保存过配置的实例不会跟随代码默认值变化：升级后需在设置页或 `PUT /api/settings` 显式改 `uploadEmaHalfLifeSec` / `newTorrentProtectHours`；`freeExpiredNoDataPurgeHours` 是新键，旧 JSON 缺失时取默认值生效。

## 8. 入场容量检查（2026-10-11）

- **现象。** 10/8 08:15 ～ 10/10 06:00 一波 free 在 46 小时内加了 360 个种、2956 GB，受管配额只有 1.6 TB。10/9 02:37 ～ 08:16 磁盘上的候选全部在 24h 保护期内（例如 03:21 那次计划，219 个候选、保护期外可释放 0），清理只能降级删保护期新种：47 个，体积合计 790 GB，已下载 76 GB，只上传 3 GB。IPX FHD Pack 301-400（688 GB，2 做种 / 76 下载）02:50 加入，31 分钟后下了 1.3 GB 就被删。
- **原因。** discover 不比较体积与空间（原 §5.4 的取舍），波次总量超过配额后，刚加入的种还没有上传记录，在保护期候选里损失最低，于是加了就删。
- **改动。** discover 入场前按容量预算贪心筛选（`diskGuardPolicy.admissionBudget`、`discover.selectForAdmission`）：
  预算 = (实测剩余 + 待到账释放 − 阈值) − 进行中下载的剩余写入 + 保护期外种子可释放量。
  体积 ≤ 剩余预算的候选按名次入场并扣减预算；放不下的记为 `deferred`（原因 `capacity: …`），不标记 seen，下一轮重新评估，后面体积更小的仍可入场；推迟的不占 `maxAddPerRun` 名额。有推迟时每轮记一条 `discover_deferred` 事件（payload.reason = "capacity"，含预算各项）。
- **仍不做的。** 不预留空间、不按候选体积提前清理；实际腾空间仍由 diskGuard 按缺口执行。

## 9. 盒子刷流选种：做种者、发布年龄、慢车清理（2026-12-17）

- **现象。** VPS（Hetzner，1 Gbps）上 VIP 期开跑 45 分钟：50 个种子，上传累计 0.13 GB。入场的 VIP 非 free 种多是 2012–2023 年的老种：站点显示 1 个做种、100+ 下载者，qBittorrent 里连不上那个做种者、可用度 0.2–0.6——整个种子群凑不齐一份完整副本，大家卡在同样缺的分片上，我们手里的分片别人也都有，所以既下不完也传不出。
- **原因。** ① VIP 期额外搜索只按下载者数排序（`LEECHERS DESC`），头部几乎全是死种；② 入场排序 `log1p(leechers/(seeders+1))` 在 seeders = 0/1 时最大，系统性偏向死种；③ 不看发布时间，而上传强烈前置（§7：每 GB 每小时 0–6h 18 MB → 3 天以上 < 0.1 MB）。
- **公开做法。** 盒子刷流工具（Vertex、nas-tools / MoviePilot 刷流、ptool 等）的共同点：只追新种（发布后几十分钟到几小时）；要求有做种者、限制做种数上限与下载者下限；删种看「做种 N 小时后上传速度低于阈值」「下载 N 小时进度/速度过低（慢车）」「free 到期未完成」。
- **改动。**
  - 候选带上站点发布时间（M-Team `createdDate`，UTC+8）。
  - 新过滤：`minSeeders`（默认 1）、`maxTorrentAgeHours`（默认 0 = 不限）、`vipMaxTorrentAgeHours`（VIP 非 free 候选，默认 72）。
  - 排序：需求分 × 新鲜度 `0.5^(发布小时数 / rankAgeHalfLifeHours)`（默认 24；0 = 旧行为）。
  - VIP 期加一路 `CREATED_DATE DESC` 搜索（最新发布的非 free 种）。
  - 慢车清理 `stalledDownloadPurgeHours`（默认 0 = 关闭）：pt-watcher 添加的种子入场超过 N 小时仍未下完，且 N 小时内 qBittorrent 没见过完整副本（`seen_complete`），连同数据删除，事件 `stalled_purged`。
- **部署注意。** 新键在旧配置 JSON 里缺失时取默认值，所以 `minSeeders=1`、`vipMaxTorrentAgeHours=72`、`rankAgeHalfLifeHours=24` 升级后立即生效；慢车清理需要显式打开。

## 10. 大包规则：限量蹭首发热度，过了就删（2026-12-17）

盒子（5 TB 网络盘）上的观察：此前进来的 40 GB 以上的包都是 VIP 期按下载者数选中的多年老合集，上传只有下载量的
0.07–0.08 倍（5–15 GB 的新种是 0.85 倍）；而站点上刚发布的限时 free 蓝光/成人大包（30–300 GB）在发布后
0–3 小时常有 100–300 个下载者，6–24 小时中位数降到约 20。原有的清理只在空间不足时触发，大包下完后会一直占着空间和读写。

- `bigPackMinGB`（默认 0 = 关闭整组）：体积达到门槛的候选按大包处理。家里实例不受影响。
- 入场：`bigPackMinLeechers` / `bigPackMinSeeders` 额外下限；在手（下载中 + 做种中）的受管大包个数 `bigPackMaxActive`、
  总体积 `bigPackMaxTotalGB` 有上限，超出的记 `deferred`（`big_pack_cap`），不标记 seen，名额空出后可再入场。
- 删种（freeGuard 每轮）：只看已下完的受管大包。上传 ≥ 体积 × `bigPackUploadCapRatio`（M-Team 对盒子 IP 在发布
  72 小时内最多计 3 倍）→ 删；做种满 `bigPackMaxSeedHours` → 删；做种满 `bigPackEvictAfterHours` 后，用至少
  `bigPackEvictWindowHours` 之前的种子快照差分出的平均上传 < `bigPackEvictMinUpMBps` → 删。没有够老的快照时不按速率判。
  事件 `big_pack_evicted`。
- 单种上传上限 `perTorrentUpLimitMBps`（默认 0 = 不限）：添加种子时以 qBittorrent `upLimit` 写入。M-Team 规定单种上传
  最高 1 Gbps（wiki seedbox-rules），盒子设 110 MB/s。只作用于 pt-watcher 添加的种子；手动添加的需自己设。

## 11. 站点限流：不重试，冷却 30 分钟（2026-12-19）

盒子实例加了电影/剧集分类后，每轮 discover 要搜 2 个 mode × 4 次，失败时每次再重试 2 次，每 10 分钟一轮。
2026-12-18 14:18Z 起 M-Team 对 `/torrent/search` 一直返回「請求過於頻繁」，到 12-19 05Z 只零星成功过几次，新种基本停了。

- 返回「請求過於頻繁」（或 HTTP 429）时不再重试，进入 30 分钟冷却；冷却期内所有 M-Team 请求直接失败、不打站点。冷却记在类上，改设置重建 adapter 不会清零。
- VIP 期每个 mode 少搜一次：最新发布头部已包含最新的 free 种，不再单独搜 `discount=FREE`（非 VIP 期照旧）。每轮从 8 次降到 6 次。
- 盒子实例同时把 `discoverIntervalSec` 从 600 调到 1800。
