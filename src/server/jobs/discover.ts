import { and, eq, inArray } from "drizzle-orm";
import { db, schema } from "../db";
import { qbit, type QbitTorrentInfo } from "../qbit/client";
import { getSettings, type Settings } from "../config";
import { getAdapters } from "../pt/registry";
import type { FreeTorrent } from "../pt/types";
import { infoHashFromTorrent, torrentContentName } from "../services/torrentFile";
import { logEvent } from "../services/events";
import { demandHeuristic } from "../services/value";
import { isNewFreeCycle } from "../services/freeCycle";
import {
  recordCandidates,
  type CandidateDecision,
  type CandidateObservation,
} from "../services/discoverLog";
import { unblockDownload } from "../services/downloadControl";
import { ensureFreshObservation, isAdditionAllowed, getDiskGuardState, getAdmissionBudget } from "./diskGuard";
import { ACTIVE_STATES, whereStillActive } from "./reconcile";

const GB = 1024 ** 3;

async function getSeen(siteId: string, torrentId: string) {
  const rows = await db
    .select()
    .from(schema.seenSiteTorrents)
    .where(
      and(
        eq(schema.seenSiteTorrents.siteId, siteId),
        eq(schema.seenSiteTorrents.siteTorrentId, torrentId),
      ),
    );
  return rows[0] ?? null;
}

/** 记录/更新本周期入场标记（freeEndTime 作为周期标识） */
async function markSeen(siteId: string, torrentId: string, freeEndTime: Date | null) {
  await db
    .insert(schema.seenSiteTorrents)
    .values({ siteId, siteTorrentId: torrentId, freeEndTime, seenAt: new Date() })
    .onConflictDoUpdate({
      target: [schema.seenSiteTorrents.siteId, schema.seenSiteTorrents.siteTorrentId],
      set: { freeEndTime, seenAt: new Date() },
    });
}

/**
 * seen 是否阻止本次入场：同一 free 周期内防抖；新周期且本地已无活跃记录则恢复资格。
 * （seen 不再是永久排除，交接文稿 §6.3）
 */
async function seenBlocks(t: FreeTorrent, now: number): Promise<boolean> {
  const rec = await getSeen(t.siteId, t.torrentId);
  if (!rec) return false;
  if (!isNewFreeCycle(rec.freeEndTime, t.freeEndTime, now)) return true;
  // 新周期：本地仍有非终态记录（活跃/已脱管）时不重加，由已有行走恢复路径
  const rows = await db
    .select({ id: schema.torrents.id })
    .from(schema.torrents)
    .where(
      and(
        eq(schema.torrents.siteId, t.siteId),
        eq(schema.torrents.siteTorrentId, t.torrentId),
        inArray(schema.torrents.state, [...ACTIVE_STATES, "untracked"]),
      ),
    );
  return rows.length > 0;
}

type FilterSettings = Pick<Settings, "onlyTimeLimitedFree" | "minFreeHours" | "minSizeGB" | "maxSizeGB"> &
  Partial<
    Pick<
      Settings,
      "minSeeders" | "maxTorrentAgeHours" | "vipMaxTorrentAgeHours" | "bigPackMinGB" | "bigPackMinLeechers" | "bigPackMinSeeders"
    >
  >;

/** 发布至今的小时数；发布时间未知返回 null */
export function torrentAgeHours(t: FreeTorrent, now = Date.now()): number | null {
  if (!t.createdAt) return null;
  return Math.max(0, (now - t.createdAt.getTime()) / 3600000);
}

/** 单种上传上限（MB/s，十进制）→ qBittorrent upLimit（B/s）；0 = 不限，返回 undefined */
export function perTorrentUpLimitBytes(mbps: number | undefined): number | undefined {
  return mbps && mbps > 0 ? Math.round(mbps * 1e6) : undefined;
}

/** 体积达到大包门槛（minGB = 0 表示关闭大包规则） */
export function isBigPack(sizeBytes: number, minGB: number | undefined): boolean {
  return (minGB ?? 0) > 0 && sizeBytes >= (minGB ?? 0) * GB;
}

export function passesFilters(
  t: FreeTorrent,
  s: FilterSettings,
  now = Date.now(),
): { ok: boolean; reason?: string } {
  const minSeeders = s.minSeeders ?? 0;
  if (t.seeders < minSeeders) return { ok: false, reason: `做种者 ${t.seeders} < ${minSeeders}` };
  const age = torrentAgeHours(t, now);
  if (age !== null) {
    if (s.maxTorrentAgeHours && age > s.maxTorrentAgeHours) {
      return { ok: false, reason: `发布 ${age.toFixed(0)}h > ${s.maxTorrentAgeHours}h` };
    }
    if (t.vipOnly && s.vipMaxTorrentAgeHours && age > s.vipMaxTorrentAgeHours) {
      return { ok: false, reason: `VIP 非 free 老种：发布 ${age.toFixed(0)}h > ${s.vipMaxTorrentAgeHours}h` };
    }
  }
  if (t.freeEndTime === null) {
    if (s.onlyTimeLimitedFree) return { ok: false, reason: "不限时 free（已配置只收限时）" };
  } else {
    const remainingHours = (t.freeEndTime.getTime() - now) / 3600000;
    if (remainingHours < s.minFreeHours) {
      return { ok: false, reason: `free 剩余 ${remainingHours.toFixed(1)}h < ${s.minFreeHours}h` };
    }
  }
  const sizeGB = t.sizeBytes / GB;
  if (s.minSizeGB > 0 && sizeGB < s.minSizeGB) return { ok: false, reason: `太小 ${sizeGB.toFixed(1)}GB` };
  if (s.maxSizeGB > 0 && sizeGB > s.maxSizeGB) return { ok: false, reason: `太大 ${sizeGB.toFixed(1)}GB` };
  if (isBigPack(t.sizeBytes, s.bigPackMinGB)) {
    const minL = s.bigPackMinLeechers ?? 0;
    const minS = s.bigPackMinSeeders ?? 0;
    if (t.leechers < minL) return { ok: false, reason: `大包下载者 ${t.leechers} < ${minL}` };
    if (t.seeders < minS) return { ok: false, reason: `大包做种者 ${t.seeders} < ${minS}` };
  }
  return { ok: true };
}

/**
 * 入场排序（交接文稿 §10.1）：需求启发式（log1p(leechers/(seeders+1))）× 新鲜度
 * （0.5^(发布小时数 / ageHalfLifeHours)，发布时间未知按刚发布计；半衰期 0 = 不看年龄），
 * 按 0.1 分桶保证可传递的确定性排序，同档内 free 截止时间升序作次级；
 * 不限时 free 不再被无条件排到最后（同档内排在有限期之后，但高需求档整体优先）。
 */
export function rankCandidates(list: FreeTorrent[], now = Date.now(), ageHalfLifeHours = 0): FreeTorrent[] {
  const freshness = (t: FreeTorrent) => {
    const age = torrentAgeHours(t, now);
    return ageHalfLifeHours > 0 && age !== null ? 0.5 ** (age / ageHalfLifeHours) : 1;
  };
  const bucket = (t: FreeTorrent) => Math.round(demandHeuristic(t.leechers, t.seeders) * freshness(t) * 10);
  return [...list].sort((a, b) => {
    const d = bucket(b) - bucket(a);
    if (d !== 0) return d;
    const at = a.freeEndTime?.getTime() ?? Infinity;
    const bt = b.freeEndTime?.getTime() ?? Infinity;
    if (at !== bt) return at - bt;
    return a.torrentId < b.torrentId ? -1 : a.torrentId > b.torrentId ? 1 : 0;
  });
}

export interface AdmissionSelection {
  /** 本轮尝试添加（rank = 在排序后候选中的名次） */
  batch: { t: FreeTorrent; rank: number }[];
  /** 放不下：留到空间腾出来再加（不标记 seen） */
  deferred: { t: FreeTorrent; rank: number }[];
  /** 超出每轮添加上限 */
  rankedOut: { t: FreeTorrent; rank: number }[];
  /** 大包个数/总体积已到上限：留到在手的大包删掉后再加（不标记 seen） */
  bigPackCapped: { t: FreeTorrent; rank: number }[];
}

/** 大包配额：在手（下载中 + 做种中）的受管大包个数与总体积，及其上限（0 = 不限） */
export interface BigPackQuota {
  minGB: number;
  maxCount: number;
  maxBytes: number;
  count: number;
  bytes: number;
}

/**
 * 按名次贪心入场：放得下（体积 ≤ 剩余预算）的才加，放不下的推迟，后面体积更小的仍可入场。
 * 推迟的不占每轮添加名额；大包会在保护期过后、预算回升时重新轮到。
 */
export function selectForAdmission(
  ranked: FreeTorrent[],
  budgetBytes: number,
  maxAdd: number,
  bigPack?: BigPackQuota,
): AdmissionSelection {
  const out: AdmissionSelection = { batch: [], deferred: [], rankedOut: [], bigPackCapped: [] };
  let remaining = budgetBytes;
  let bigCount = bigPack?.count ?? 0;
  let bigBytes = bigPack?.bytes ?? 0;
  ranked.forEach((t, i) => {
    const item = { t, rank: i + 1 };
    const big = bigPack !== undefined && isBigPack(t.sizeBytes, bigPack.minGB);
    if (out.batch.length >= maxAdd) out.rankedOut.push(item);
    else if (t.sizeBytes > remaining) out.deferred.push(item);
    else if (
      big &&
      ((bigPack.maxCount > 0 && bigCount >= bigPack.maxCount) ||
        (bigPack.maxBytes > 0 && bigBytes + t.sizeBytes > bigPack.maxBytes))
    ) {
      out.bigPackCapped.push(item);
    } else {
      out.batch.push(item);
      remaining -= t.sizeBytes;
      if (big) {
        bigCount++;
        bigBytes += t.sizeBytes;
      }
    }
  });
  return out;
}

/** 在手的受管大包（watcher 添加、仍在下载或做种）个数与总体积 */
async function currentBigPackQuota(s: Settings): Promise<BigPackQuota | undefined> {
  if (s.bigPackMinGB <= 0) return undefined;
  const rows = await db
    .select({ sizeBytes: schema.torrents.sizeBytes })
    .from(schema.torrents)
    .where(
      and(
        eq(schema.torrents.addedByWatcher, true),
        inArray(schema.torrents.state, ["downloading", "completed"]),
      ),
    );
  const big = rows.filter((r) => isBigPack(r.sizeBytes, s.bigPackMinGB));
  return {
    minGB: s.bigPackMinGB,
    maxCount: s.bigPackMaxActive,
    maxBytes: s.bigPackMaxTotalGB * GB,
    count: big.length,
    bytes: big.reduce((sum, r) => sum + r.sizeBytes, 0),
  };
}

/**
 * qBittorrent 中已被占用的内容根名称 → 占用它的种子名。
 * 取 content_path 的最后一段（缺字段时退回种子名）；不区分分类和保存路径，宁可多拦。
 */
export function contentRootIndex(
  infos: Pick<QbitTorrentInfo, "name" | "content_path">[],
): Map<string, string> {
  const index = new Map<string, string>();
  for (const q of infos) {
    const root = q.content_path?.split(/[\\/]/).filter(Boolean).pop() ?? q.name;
    if (root && !index.has(root)) index.set(root, q.name);
  }
  return index;
}

/** 再次 free：恢复被 free 到期阻断的种子的下载（保留部分数据续下，§6.2） */
async function resumeReFreed(allFound: FreeTorrent[], now: number): Promise<void> {
  const s = getSettings();
  const blocked = await db
    .select()
    .from(schema.torrents)
    .where(eq(schema.torrents.state, "stopped_free_expired"));
  if (blocked.length === 0) return;

  const foundByKey = new Map(allFound.map((t) => [`${t.siteId}:${t.torrentId}`, t]));
  const leadMs = s.freeStopLeadMinutes * 60 * 1000;
  for (const row of blocked) {
    if (!row.siteId || !row.siteTorrentId) continue;
    const t = foundByKey.get(`${row.siteId}:${row.siteTorrentId}`);
    if (!t) continue;
    // 剩余授权太短（freeGuard 会立即再停）则不折腾
    if (t.freeEndTime !== null && t.freeEndTime.getTime() - now <= leadMs * 2) continue;
    try {
      await unblockDownload(row, "free_expired");
      await db
        .update(schema.torrents)
        .set({ state: "downloading", freeEndTime: t.freeEndTime })
        .where(whereStillActive(row.id));
      await logEvent(
        "free_reentered",
        `再次进入 free，恢复下载（复用已有 ${(row.progress * 100).toFixed(1)}% 数据）: ${row.name}`,
        { torrentRef: row.infoHash },
      );
    } catch (e) {
      await logEvent("discover_error", `恢复下载失败: ${row.name}: ${String(e)}`, {
        torrentRef: row.infoHash,
      });
    }
  }
}

/**
 * 发现 free 种子并添加到 qBittorrent。
 * 不做空间预留、不按候选体积提前清理（交接文稿 §5.4）；磁盘压力/未知时整体暂缓新增下载增长（反压），
 * 实际空间变化由 diskGuard 高频监控处理。
 * 入场时按容量预算筛选：只加清理不必删保护期新种就放得下的候选（见 diskGuardPolicy.admissionBudget）。
 */
export async function discover(): Promise<void> {
  const s = getSettings();
  if (!s.discoverEnabled || !qbit.configured) return;
  const now = Date.now();

  // 磁盘门控：观测新鲜化后按有效剩余放行（HEALTHY / RECLAIMING），压力、熔断、观测失效时暂缓新增下载增长。
  // 暂缓时仍照常搜索与评估（不添加、不恢复），把压力期间错过的候选记入候选日志
  await ensureFreshObservation();
  const additionAllowed = isAdditionAllowed();

  // 收集站点 free 列表
  const allFound: FreeTorrent[] = [];
  for (const adapter of getAdapters()) {
    try {
      allFound.push(...(await adapter.searchFree()));
    } catch (e) {
      await logEvent("discover_error", `[${adapter.siteId}] 搜索失败: ${String(e)}`);
    }
  }

  const observations: CandidateObservation[] = [];
  try {
    await evaluate(allFound, additionAllowed, now, observations);
  } finally {
    // 候选日志是辅助数据：失败只记日志，不影响本轮结果
    try {
      await recordCandidates(observations, new Date(now));
    } catch (e) {
      console.error("[discover] recordCandidates failed:", e);
    }
  }
}

async function evaluate(
  allFound: FreeTorrent[],
  additionAllowed: boolean,
  now: number,
  observations: CandidateObservation[],
): Promise<void> {
  const s = getSettings();
  const note = (
    torrent: FreeTorrent,
    decision: CandidateDecision,
    extra: Omit<CandidateObservation, "torrent" | "decision"> = {},
  ) => observations.push({ torrent, decision, ...extra });

  // 已阻断种子再次 free → 恢复下载
  if (additionAllowed && allFound.length > 0) await resumeReFreed(allFound, now);

  // 过滤 + 周期防抖
  const candidates: FreeTorrent[] = [];
  for (const t of allFound) {
    const f = passesFilters(t, s, now);
    if (!f.ok) {
      note(t, "filtered", { reason: f.reason });
      continue;
    }
    if (await seenBlocks(t, now)) {
      note(t, "seen");
      continue;
    }
    candidates.push(t);
  }
  const ranked = rankCandidates(candidates, now, s.rankAgeHalfLifeHours);

  if (!additionAllowed) {
    const st = getDiskGuardState();
    const space =
      st.freeBytes === null
        ? "空间未知"
        : `实测剩余 ${(st.freeBytes / GB).toFixed(1)}GB` +
          (st.pendingReleaseBytes > 0 ? `，待到账释放 ${(st.pendingReleaseBytes / GB).toFixed(1)}GB` : "");
    ranked.forEach((t, i) => note(t, "deferred", { reason: st.state, rank: i + 1 }));
    await logEvent(
      "discover_deferred",
      `磁盘状态 ${st.state}（${space}），本轮暂缓添加新种与恢复下载（${ranked.length} 个可入场候选已记入候选日志）`,
      {
        payload: {
          state: st.state,
          freeBytes: st.freeBytes,
          pendingReleaseBytes: st.pendingReleaseBytes,
          deferredCandidates: ranked.length,
        },
      },
    );
    return;
  }
  if (ranked.length === 0) return;

  const budget = await getAdmissionBudget(now);
  const bigQuota = await currentBigPackQuota(s);
  const { batch, deferred, rankedOut, bigPackCapped } = selectForAdmission(
    ranked,
    budget?.budgetBytes ?? 0,
    s.maxAddPerRun,
    bigQuota,
  );
  rankedOut.forEach(({ t, rank }) => note(t, "ranked_out", { rank }));
  bigPackCapped.forEach(({ t, rank }) =>
    note(t, "deferred", {
      reason: `big_pack_cap: 在手大包 ${bigQuota?.count ?? 0} 个 / ${((bigQuota?.bytes ?? 0) / GB).toFixed(0)}GB`,
      rank,
    }),
  );
  if (deferred.length > 0) {
    const budgetGB = ((budget?.budgetBytes ?? 0) / GB).toFixed(1);
    deferred.forEach(({ t, rank }) =>
      note(t, "deferred", { reason: `capacity: ${(t.sizeBytes / GB).toFixed(1)}GB > 预算 ${budgetGB}GB`, rank }),
    );
    const deferredBytes = deferred.reduce((sum, { t }) => sum + t.sizeBytes, 0);
    await logEvent(
      "discover_deferred",
      `容量不足：${deferred.length} 个候选（共 ${(deferredBytes / GB).toFixed(1)}GB）放不下，等空间腾出再加；` +
        `可用预算 ${budgetGB}GB（剩余高出阈值 ${((budget?.headroomBytes ?? 0) / GB).toFixed(1)}GB，` +
        `下载中待写入 ${((budget?.pendingWriteBytes ?? 0) / GB).toFixed(1)}GB，` +
        `保护期外可释放 ${((budget?.unprotectedReclaimBytes ?? 0) / GB).toFixed(1)}GB）`,
      {
        payload: {
          reason: "capacity",
          budgetBytes: budget?.budgetBytes ?? null,
          headroomBytes: budget?.headroomBytes ?? null,
          pendingWriteBytes: budget?.pendingWriteBytes ?? null,
          unprotectedReclaimBytes: budget?.unprotectedReclaimBytes ?? null,
          deferredCandidates: deferred.length,
          deferredBytes,
          addedThisRound: batch.length,
        },
      },
    );
  }

  // 内容根名称占用表：不同站点种子可能是同一份内容，落到同一目录会共用文件，
  // 删除其中一个（连同文件）会把另一个变成没有数据的空壳
  let contentRoots: Map<string, string> | null = null;

  for (const { t, rank } of batch) {
    try {
      const adapter = getAdapters().find((a) => a.siteId === t.siteId)!;
      const file = await adapter.fetchTorrentFile(t.torrentId);
      const infoHash = await infoHashFromTorrent(file);

      // DB 已有记录（通常是 reconcile 收养的手动添加种子）：回填站点信息，
      // 让它获得 freeGuard 保护（freeGuard 按 site_id 是否存在判定）
      const existing = (
        await db.select().from(schema.torrents).where(eq(schema.torrents.infoHash, infoHash))
      )[0];
      if (existing) {
        if (!existing.siteId) {
          await db
            .update(schema.torrents)
            .set({ siteId: t.siteId, siteTorrentId: t.torrentId, freeEndTime: t.freeEndTime })
            .where(eq(schema.torrents.id, existing.id));
          await logEvent(
            "site_backfilled",
            `识别到手动添加的站点 free 种子，已补全信息并纳入 free 到期保护: ${existing.name}`,
            { torrentRef: infoHash, payload: { siteId: t.siteId, siteTorrentId: t.torrentId } },
          );
        }
        await markSeen(t.siteId, t.torrentId, t.freeEndTime);
        note(t, "existing", { reason: existing.siteId ? "db_record" : "db_backfilled", rank, infoHash });
        continue;
      }

      // qBittorrent 已有但 DB 没有（手动添加且 reconcile 尚未跑，或在非受管分类）
      const inQbit = (await qbit.torrentsInfo({ hashes: [infoHash] }))[0];
      if (inQbit) {
        const managed = new Set(s.managedCategories).has(inQbit.category);
        if (managed) {
          await db.insert(schema.torrents).values({
            infoHash,
            siteId: t.siteId,
            siteTorrentId: t.torrentId,
            name: inQbit.name,
            sizeBytes: inQbit.size,
            category: inQbit.category,
            state: inQbit.progress >= 1 ? "completed" : "downloading",
            addedByWatcher: false,
            freeEndTime: t.freeEndTime,
            progress: inQbit.progress,
            ratio: inQbit.ratio,
            // 收养前的流量不计入 pt-watcher 统计，计数器从当前值起算
            lastUploadedBytes: inQbit.uploaded,
            lastDownloadedBytes: inQbit.downloaded,
            seeders: t.seeders,
            leechers: t.leechers,
            addedAt: new Date(inQbit.added_on * 1000),
          });
          await logEvent(
            "adopted",
            `识别到手动添加的站点 free 种子，已收养并纳入 free 到期保护: ${inQbit.name}`,
            { torrentRef: infoHash, payload: { siteId: t.siteId, siteTorrentId: t.torrentId } },
          );
        } else {
          await logEvent(
            "discover_skipped",
            `种子已存在于 qBittorrent 非受管分类 [${inQbit.category}]，跳过: ${inQbit.name}`,
            { torrentRef: infoHash },
          );
        }
        await markSeen(t.siteId, t.torrentId, t.freeEndTime);
        note(t, "existing", { reason: managed ? "adopted" : "unmanaged_category", rank, infoHash });
        continue;
      }

      contentRoots ??= contentRootIndex(await qbit.torrentsInfo());
      const contentName = torrentContentName(file);
      const clash = contentRoots.get(contentName);
      if (clash !== undefined) {
        await logEvent(
          "discover_skipped",
          `内容目录「${contentName}」已被 qBittorrent 中的「${clash}」占用，跳过以免共用文件: ${t.name}`,
          { torrentRef: infoHash, payload: { siteId: t.siteId, siteTorrentId: t.torrentId, contentName } },
        );
        await markSeen(t.siteId, t.torrentId, t.freeEndTime);
        note(t, "filtered", { reason: `content_path_conflict: ${contentName}`, rank, infoHash });
        continue;
      }

      await qbit.addTorrentFile(file, {
        filename: `${t.siteId}-${t.torrentId}.torrent`,
        category: s.incomingCategory,
        tags: s.watcherTag,
        upLimitBytesPerSec: perTorrentUpLimitBytes(s.perTorrentUpLimitMBps),
      });
      await db.insert(schema.torrents).values({
        infoHash,
        siteId: t.siteId,
        siteTorrentId: t.torrentId,
        name: t.name,
        sizeBytes: t.sizeBytes,
        category: s.incomingCategory,
        state: "downloading",
        addedByWatcher: true,
        freeEndTime: t.freeEndTime,
        seeders: t.seeders,
        leechers: t.leechers,
      });
      contentRoots.set(contentName, t.name);
      await markSeen(t.siteId, t.torrentId, t.freeEndTime);
      note(t, "added", { rank, infoHash });
      await logEvent(
        "added",
        t.vipOnly
          ? `添加种子（VIP 期，非 free）: ${t.name} (${(t.sizeBytes / GB).toFixed(1)}GB, 可下载至 ${t.freeEndTime?.toISOString()})`
          : `添加 free 种子: ${t.name} (${(t.sizeBytes / GB).toFixed(1)}GB, free 至 ${
              t.freeEndTime ? t.freeEndTime.toISOString() : "不限"
            })`,
        {
          torrentRef: infoHash,
          payload: {
            siteId: t.siteId,
            siteTorrentId: t.torrentId,
            siteCategory: t.category ?? null,
            sizeBytes: t.sizeBytes,
            freeEndTime: t.freeEndTime,
            seeders: t.seeders,
            leechers: t.leechers,
            snatched: t.snatched,
            vipOnly: t.vipOnly ?? false,
            rank,
          },
        },
      );
    } catch (e) {
      note(t, "error", { reason: String(e).slice(0, 500), rank });
      await logEvent("discover_error", `添加失败: ${t.name}: ${String(e)}`);
    }
  }
}
