import { describe, expect, test } from "bun:test";
import { contentRootIndex, isBigPack, perTorrentUpLimitBytes, passesFilters, rankCandidates, selectForAdmission } from "./discover";
import type { FreeTorrent } from "../pt/types";

const GB = 1024 ** 3;
const NOW = Date.parse("2026-08-28T00:00:00Z");

function torrent(partial: Partial<FreeTorrent>): FreeTorrent {
  return {
    siteId: "mteam",
    torrentId: "1",
    name: "t",
    sizeBytes: 10 * GB,
    freeEndTime: new Date(NOW + 48 * 3600_000),
    seeders: 1,
    leechers: 1,
    snatched: 0,
    ...partial,
  };
}

const base = { onlyTimeLimitedFree: true, minFreeHours: 24, minSizeGB: 0, maxSizeGB: 200 };

describe("passesFilters", () => {
  test("限时 free 且剩余充足 → 通过", () => {
    expect(passesFilters(torrent({}), base, NOW).ok).toBe(true);
  });

  test("不限时 free 在 onlyTimeLimitedFree 时被过滤", () => {
    const r = passesFilters(torrent({ freeEndTime: null }), base, NOW);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("不限时");
  });

  test("不限时 free 在关闭开关时通过", () => {
    const r = passesFilters(torrent({ freeEndTime: null }), { ...base, onlyTimeLimitedFree: false }, NOW);
    expect(r.ok).toBe(true);
  });

  test("剩余时间不足 minFreeHours 被过滤", () => {
    const r = passesFilters(torrent({ freeEndTime: new Date(NOW + 10 * 3600_000) }), base, NOW);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("free 剩余");
  });

  test("体积上下限", () => {
    expect(passesFilters(torrent({ sizeBytes: 500 * GB }), base, NOW).ok).toBe(false);
    expect(passesFilters(torrent({ sizeBytes: 1 * GB }), { ...base, minSizeGB: 2 }, NOW).ok).toBe(false);
    expect(passesFilters(torrent({ sizeBytes: 1 * GB }), { ...base, maxSizeGB: 0 }, NOW).ok).toBe(true);
  });
});

describe("passesFilters：做种者与发布年龄（盒子刷流选种）", () => {
  const H = 3600_000;
  test("做种者少于 minSeeders 被过滤；不配置时不过滤", () => {
    const dead = torrent({ seeders: 0, leechers: 120 });
    expect(passesFilters(dead, { ...base, minSeeders: 1 }, NOW).ok).toBe(false);
    expect(passesFilters(dead, base, NOW).ok).toBe(true);
    expect(passesFilters(torrent({ seeders: 1 }), { ...base, minSeeders: 1 }, NOW).ok).toBe(true);
  });

  test("VIP 非 free 老种按 vipMaxTorrentAgeHours 过滤，站点 free 不受影响", () => {
    const old = new Date(NOW - 5 * 365 * 24 * H);
    const s = { ...base, vipMaxTorrentAgeHours: 72 };
    expect(passesFilters(torrent({ vipOnly: true, createdAt: old }), s, NOW).ok).toBe(false);
    expect(passesFilters(torrent({ vipOnly: true, createdAt: new Date(NOW - 2 * H) }), s, NOW).ok).toBe(true);
    expect(passesFilters(torrent({ createdAt: old }), s, NOW).ok).toBe(true);
  });

  test("maxTorrentAgeHours 对全部候选生效；发布时间未知不过滤", () => {
    const s = { ...base, maxTorrentAgeHours: 48 };
    expect(passesFilters(torrent({ createdAt: new Date(NOW - 49 * H) }), s, NOW).ok).toBe(false);
    expect(passesFilters(torrent({ createdAt: new Date(NOW - 47 * H) }), s, NOW).ok).toBe(true);
    expect(passesFilters(torrent({ createdAt: null }), s, NOW).ok).toBe(true);
  });
});

describe("rankCandidates", () => {
  test("新鲜度：同样需求下新种排在老种之前；半衰期 0 时不看年龄", () => {
    const H = 3600_000;
    const fresh = torrent({ torrentId: "fresh", leechers: 30, seeders: 3, createdAt: new Date(NOW - 1 * H) });
    const old = torrent({ torrentId: "old", leechers: 60, seeders: 1, createdAt: new Date(NOW - 200 * H) });
    expect(rankCandidates([old, fresh], NOW, 24).map((t) => t.torrentId)).toEqual(["fresh", "old"]);
    expect(rankCandidates([fresh, old], NOW, 0).map((t) => t.torrentId)).toEqual(["old", "fresh"]);
  });

  test("需求为主：高需求排在低需求之前，即使低需求的 deadline 更紧", () => {
    const hot = torrent({ torrentId: "hot", leechers: 50, seeders: 2, freeEndTime: new Date(NOW + 72 * 3600_000) });
    const cold = torrent({ torrentId: "cold", leechers: 1, seeders: 100, freeEndTime: new Date(NOW + 25 * 3600_000) });
    expect(rankCandidates([cold, hot]).map((t) => t.torrentId)).toEqual(["hot", "cold"]);
  });

  test("需求同档时 free 截止时间升序作次级", () => {
    const late = torrent({ torrentId: "late", leechers: 0, seeders: 0, freeEndTime: new Date(NOW + 48 * 3600_000) });
    const soon = torrent({ torrentId: "soon", leechers: 0, seeders: 0, freeEndTime: new Date(NOW + 24 * 3600_000) });
    expect(rankCandidates([late, soon]).map((t) => t.torrentId)).toEqual(["soon", "late"]);
  });

  test("不限时 free 不被无条件排到最后：高需求不限时优先于低需求限时", () => {
    const unlimited = torrent({ torrentId: "unl", leechers: 80, seeders: 1, freeEndTime: null });
    const urgent = torrent({ torrentId: "urg", leechers: 0, seeders: 50, freeEndTime: new Date(NOW + 25 * 3600_000) });
    expect(rankCandidates([urgent, unlimited]).map((t) => t.torrentId)).toEqual(["unl", "urg"]);
  });

  test("同档内不限时排在有限期之后", () => {
    const unlimited = torrent({ torrentId: "unl", leechers: 0, seeders: 0, freeEndTime: null });
    const limited = torrent({ torrentId: "lim", leechers: 0, seeders: 0, freeEndTime: new Date(NOW + 48 * 3600_000) });
    expect(rankCandidates([unlimited, limited]).map((t) => t.torrentId)).toEqual(["lim", "unl"]);
  });
});

describe("contentRootIndex", () => {
  test("按 content_path 最后一段建索引：9/27 的同内容种子会撞上 9/24 那个", () => {
    const index = contentRootIndex([
      { name: "Bitchinbubba", content_path: "/media/torrent/pt-watcher/Bitchinbubba" },
      { name: "single", content_path: "/media/torrent/pt-watcher/movie.mkv/" },
    ]);
    expect(index.get("Bitchinbubba")).toBe("Bitchinbubba");
    expect(index.get("movie.mkv")).toBe("single");
    expect(index.has("Other")).toBe(false);
  });

  test("缺 content_path 时退回种子名", () => {
    expect(contentRootIndex([{ name: "Foo" }]).get("Foo")).toBe("Foo");
  });
});

describe("selectForAdmission", () => {
  const ids = (xs: { t: FreeTorrent }[]) => xs.map((x) => x.t.torrentId);

  test("预算够时按名次加入，不超过每轮上限", () => {
    const list = ["a", "b", "c"].map((id) => torrent({ torrentId: id, sizeBytes: 10 * GB }));
    const r = selectForAdmission(list, 100 * GB, 2);
    expect(ids(r.batch)).toEqual(["a", "b"]);
    expect(ids(r.rankedOut)).toEqual(["c"]);
    expect(r.deferred).toEqual([]);
  });

  test("放不下的大包推迟，后面体积更小的仍可入场", () => {
    const list = [
      torrent({ torrentId: "big", sizeBytes: 640 * GB }),
      torrent({ torrentId: "s1", sizeBytes: 5 * GB }),
      torrent({ torrentId: "s2", sizeBytes: 5 * GB }),
    ];
    const r = selectForAdmission(list, 12 * GB, 10);
    expect(ids(r.deferred)).toEqual(["big"]);
    expect(ids(r.batch)).toEqual(["s1", "s2"]);
    expect(r.batch.map((x) => x.rank)).toEqual([2, 3]);
  });

  test("预算按已选体积递减：累计超出的推迟", () => {
    const list = ["a", "b", "c"].map((id) => torrent({ torrentId: id, sizeBytes: 10 * GB }));
    const r = selectForAdmission(list, 25 * GB, 10);
    expect(ids(r.batch)).toEqual(["a", "b"]);
    expect(ids(r.deferred)).toEqual(["c"]);
  });

  test("预算 ≤ 0：全部推迟，推迟的不占名额", () => {
    const list = ["a", "b", "c"].map((id) => torrent({ torrentId: id }));
    const r = selectForAdmission(list, -5 * GB, 1);
    expect(r.batch).toEqual([]);
    expect(ids(r.deferred)).toEqual(["a", "b", "c"]);
    expect(r.rankedOut).toEqual([]);
  });
});

describe("大包规则", () => {
  const base = { onlyTimeLimitedFree: false, minFreeHours: 0, minSizeGB: 0, maxSizeGB: 0 };
  const big = { ...base, bigPackMinGB: 30, bigPackMinLeechers: 50, bigPackMinSeeders: 5 };

  test("门槛 0 = 关闭：大体积不受下载者/做种者下限约束", () => {
    expect(isBigPack(100 * GB, 0)).toBe(false);
    expect(passesFilters(torrent({ sizeBytes: 100 * GB, leechers: 1, seeders: 1 }), { ...big, bigPackMinGB: 0 }, NOW).ok).toBe(true);
  });

  test("大包需要足够的下载者和做种者；小种不受影响", () => {
    expect(passesFilters(torrent({ sizeBytes: 40 * GB, leechers: 10, seeders: 20 }), big, NOW).ok).toBe(false);
    expect(passesFilters(torrent({ sizeBytes: 40 * GB, leechers: 300, seeders: 2 }), big, NOW).ok).toBe(false);
    expect(passesFilters(torrent({ sizeBytes: 40 * GB, leechers: 300, seeders: 20 }), big, NOW).ok).toBe(true);
    expect(passesFilters(torrent({ sizeBytes: 10 * GB, leechers: 1, seeders: 1 }), big, NOW).ok).toBe(true);
  });

  test("在手大包个数到上限：大包进 bigPackCapped，小种照常入场", () => {
    const list = [
      torrent({ torrentId: "b1", sizeBytes: 40 * GB }),
      torrent({ torrentId: "b2", sizeBytes: 40 * GB }),
      torrent({ torrentId: "s1", sizeBytes: 5 * GB }),
    ];
    const quota = { minGB: 30, maxCount: 3, maxBytes: 0, count: 2, bytes: 80 * GB };
    const r = selectForAdmission(list, 1000 * GB, 10, quota);
    expect(r.batch.map((x) => x.t.torrentId)).toEqual(["b1", "s1"]);
    expect(r.bigPackCapped.map((x) => x.t.torrentId)).toEqual(["b2"]);
  });

  test("大包总体积上限按本轮已选累计", () => {
    const list = [
      torrent({ torrentId: "b1", sizeBytes: 100 * GB }),
      torrent({ torrentId: "b2", sizeBytes: 100 * GB }),
    ];
    const quota = { minGB: 30, maxCount: 0, maxBytes: 150 * GB, count: 0, bytes: 0 };
    const r = selectForAdmission(list, 1000 * GB, 10, quota);
    expect(r.batch.map((x) => x.t.torrentId)).toEqual(["b1"]);
    expect(r.bigPackCapped.map((x) => x.t.torrentId)).toEqual(["b2"]);
  });
});

describe("perTorrentUpLimitBytes", () => {
  test("MB/s 换算为 B/s；0 或未设 = 不限", () => {
    expect(perTorrentUpLimitBytes(110)).toBe(110_000_000);
    expect(perTorrentUpLimitBytes(0)).toBeUndefined();
    expect(perTorrentUpLimitBytes(undefined)).toBeUndefined();
  });
});
