import type { FreeTorrent, PtAdapter, PtCategory, SiteUserStats } from "./types";

export interface MTeamOptions {
  apiKey: string;
  baseUrl?: string;
  /** search 的 mode 列表，如 ["normal"] 或 ["movie", "tvshow"]；配置了 categories 时忽略 */
  modes?: string[];
  /** 只搜索这些分类 id（叶子分类），mode 按分类归属自动推导 */
  categories?: string[];
  pageSize?: number;
  /** VIP（下载不计量）窗口：期间非 free 种子也作为候选 */
  vip?: VipOptions;
}

export interface VipOptions {
  /** auto：从账号资料读取；manual：用 manualUntil；off：不使用 */
  mode: "auto" | "manual" | "off";
  manualUntil?: Date | null;
  /** 非 free 种子入选的最少下载者数（需求太低的不值得占盘） */
  minLeechers?: number;
}

/** M-Team 账号资料里表示 tracker 不统计下载量的权限 */
export const NO_DOWNLOAD_AUTHORITY = "USER_TRACKER_NO_DOWNLOAD";

interface MtCategoryEntry {
  id: string | number;
  nameChs?: string;
  nameCht?: string;
  nameEng?: string;
  parent?: string | number | null;
}

interface MtCategoryList {
  list?: MtCategoryEntry[];
  [group: string]: unknown;
}

/** categoryList 响应里 mode 分组的 key（waterfall 是全集视图，排除） */
const CATEGORY_GROUPS = ["adult", "movie", "music", "tvshow", "anime"] as const;
/** search API 支持的 mode；分组不在其中的（如 anime）归入 normal 模式搜索 */
const SEARCH_MODES = new Set(["normal", "adult", "movie", "music", "tvshow"]);

interface MtStatus {
  discount?: string;
  discountEndTime?: string | null;
  seeders?: string | number;
  leechers?: string | number;
  timesCompleted?: string | number;
  mallSingleFree?: { status?: string; endDate?: string | null } | null;
}

interface MtTorrent {
  id: string | number;
  name?: string;
  createdDate?: string | null;
  size?: string | number;
  category?: string | number;
  status?: MtStatus;
}

const FREE_DISCOUNTS = new Set(["FREE", "_2X_FREE"]);

export interface MtMemberProfile {
  username?: string;
  authorities?: string[];
  memberStatus?: { vip?: boolean; vipUntil?: string | null } | null;
  memberCount?: {
    uploaded?: string | number;
    downloaded?: string | number;
    shareRate?: string | number;
    bonus?: string | number;
  };
}

/** M-Team 时间字符串为东八区，无时区标记，固定按 UTC+8 解析 */
export function parseMtTime(s: string | null | undefined): Date | null {
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, se] = m;
  const utcMs = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h) - 8,
    Number(mi),
    Number(se ?? 0),
  );
  return new Date(utcMs);
}

/** 三套 free 机制取有效者；非 free 返回 undefined，free 无到期返回 null */
export function effectiveFreeEnd(status: MtStatus | undefined): Date | null | undefined {
  if (!status) return undefined;
  if (status.mallSingleFree?.status === "ONGOING") {
    return parseMtTime(status.mallSingleFree.endDate);
  }
  if (status.discount && FREE_DISCOUNTS.has(status.discount)) {
    return parseMtTime(status.discountEndTime);
  }
  return undefined;
}

/**
 * 自动模式的 VIP 窗口：资料里 vip=true、vipUntil 在未来，且账号有"tracker 不统计下载量"权限
 * 三者同时成立才算（权限名变了就保守地不启用，宁可只下 free）。
 */
export function vipWindowFromProfile(p: MtMemberProfile | null | undefined, now = Date.now()): Date | null {
  if (!p?.memberStatus?.vip) return null;
  if (!p.authorities?.includes(NO_DOWNLOAD_AUTHORITY)) return null;
  const until = parseMtTime(p.memberStatus.vipUntil);
  return until && until.getTime() > now ? until : null;
}

/**
 * 叠加 VIP 窗口后的有效免费截止：站点 free 截止与 VIP 截止取较晚者；不限时 free 仍为 null；
 * 非 free 在窗口内以 VIP 截止为准（vipOnly）。返回 undefined 表示不可下载。
 */
export function withVipWindow(
  siteFreeEnd: Date | null | undefined,
  vipUntil: Date | null,
): { end: Date | null | undefined; vipOnly: boolean } {
  if (siteFreeEnd === null) return { end: null, vipOnly: false };
  if (!vipUntil) return { end: siteFreeEnd, vipOnly: false };
  if (siteFreeEnd === undefined) return { end: vipUntil, vipOnly: true };
  return { end: siteFreeEnd.getTime() >= vipUntil.getTime() ? siteFreeEnd : vipUntil, vipOnly: false };
}

/** 站点限流后的冷却时长：期间不再发任何请求（重试会延长封禁） */
export const RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;

/** M-Team 限流提示（繁/简），以及常见英文写法 */
export function isRateLimitMessage(msg: string): boolean {
  return /請求過於頻繁|请求过于频繁|too many requests|rate limit/i.test(msg);
}

class RateLimitedError extends Error {}

export class MTeamAdapter implements PtAdapter {
  readonly siteId = "mteam";
  private baseUrl: string;
  private apiKey: string;
  private modes: string[];
  private categories: string[];
  private pageSize: number;
  private lastRequestAt = 0;
  /**
   * 站点返回「請求過於頻繁」后的冷却截止（ms）；冷却期内直接失败，不再打站点。
   * 放在类上：改设置会重建 adapter，冷却不能因此清零。
   */
  static rateLimitedUntil = 0;
  private categoryCache: { at: number; list: PtCategory[] } | null = null;
  private profileCache: { at: number; data: MtMemberProfile | null } | null = null;
  private vip: VipOptions;

  constructor(opts: MTeamOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.m-team.cc/api").replace(/\/+$/, "");
    this.modes = opts.modes?.length ? opts.modes : ["normal"];
    this.categories = opts.categories ?? [];
    this.pageSize = opts.pageSize ?? 100;
    this.vip = opts.vip ?? { mode: "off" };
  }

  private authHeaders(): Record<string, string> {
    return { "x-api-key": this.apiKey };
  }

  /** API 节流：请求间隔 >= 1s */
  private async throttle() {
    const wait = this.lastRequestAt + 1000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequestAt = Date.now();
  }

  private async request<T>(path: string, init: RequestInit, retries = 2): Promise<T> {
    if (Date.now() < MTeamAdapter.rateLimitedUntil) {
      throw new Error(
        `mteam ${path} skipped: rate limited until ${new Date(MTeamAdapter.rateLimitedUntil).toISOString()}`,
      );
    }
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      await this.throttle();
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          ...init,
          headers: { ...this.authHeaders(), ...(init.headers as Record<string, string>) },
        });
        if (res.status === 429) throw new RateLimitedError(`HTTP 429 ${res.statusText}`);
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
        const data = (await res.json()) as { code?: string | number; message?: string; data?: T };
        if (String(data.code) !== "0") {
          const msg = data.message || `mteam code=${data.code}`;
          throw isRateLimitMessage(msg) ? new RateLimitedError(msg) : new Error(msg);
        }
        return data.data as T;
      } catch (e) {
        lastError = e;
        // 限流时重试只会延长封禁：进入冷却，冷却期内所有请求直接失败
        if (e instanceof RateLimitedError) {
          MTeamAdapter.rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
          break;
        }
        // 递增退避：站点偶发认证/网关抖动通常几秒内恢复，间隔太短两次都会撞上
        if (attempt < retries) await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
    throw new Error(`mteam ${path} failed: ${String(lastError)}`);
  }

  private toFreeTorrent(t: MtTorrent, vipUntil: Date | null = null): FreeTorrent | null {
    const { end: freeEnd, vipOnly } = withVipWindow(effectiveFreeEnd(t.status), vipUntil);
    if (freeEnd === undefined) return null;
    return {
      ...(vipOnly ? { vipOnly: true } : {}),
      siteId: this.siteId,
      torrentId: String(t.id),
      name: t.name ?? `mteam-${t.id}`,
      sizeBytes: Number(t.size ?? 0),
      freeEndTime: freeEnd,
      seeders: Number(t.status?.seeders ?? 0),
      leechers: Number(t.status?.leechers ?? 0),
      snatched: Number(t.status?.timesCompleted ?? 0),
      category: t.category != null ? String(t.category) : undefined,
      createdAt: parseMtTime(t.createdDate),
    };
  }

  private async search(body: Record<string, unknown>): Promise<MtTorrent[]> {
    const data = await this.request<{ data?: MtTorrent[] }>("/torrent/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return data?.data ?? [];
  }

  /** 验证 API Key 是否可用，返回账号用户名 */
  async testConnection(): Promise<string> {
    const data = await this.request<{ username?: string }>(
      "/member/profile",
      { method: "POST" },
      0,
    );
    return data?.username ?? "ok";
  }

  async listCategories(): Promise<PtCategory[]> {
    if (this.categoryCache && Date.now() - this.categoryCache.at < 3600_000) {
      return this.categoryCache.list;
    }
    const data = await this.request<MtCategoryList>("/torrent/categoryList", { method: "POST" });
    const entries = data?.list ?? [];
    const parentIds = new Set(entries.map((e) => String(e.parent ?? "")).filter(Boolean));
    const groupOf = new Map<string, string>();
    for (const group of CATEGORY_GROUPS) {
      for (const id of (data?.[group] as (string | number)[] | undefined) ?? []) {
        groupOf.set(String(id), group);
      }
    }
    const list = entries
      .filter((e) => !parentIds.has(String(e.id))) // 只保留叶子分类
      .map((e) => ({
        siteId: this.siteId,
        id: String(e.id),
        name: e.nameChs || e.nameCht || e.nameEng || String(e.id),
        group: groupOf.get(String(e.id)) ?? "normal",
      }));
    this.categoryCache = { at: Date.now(), list };
    return list;
  }

  /** 账号总量统计；带 5 分钟缓存，避免 Dashboard 高频轮询打爆站点 API */
  /** 账号资料（5 分钟缓存），供统计与 VIP 窗口共用 */
  private async profile(): Promise<MtMemberProfile | null> {
    if (this.profileCache && Date.now() - this.profileCache.at < 300_000) return this.profileCache.data;
    const data = await this.request<MtMemberProfile>("/member/profile", { method: "POST" });
    this.profileCache = { at: Date.now(), data: data ?? null };
    return this.profileCache.data;
  }

  /** VIP（下载不计量）窗口截止；资料拉取失败时按不在窗口内处理（只下 free） */
  async accountFreeUntil(): Promise<Date | null> {
    const now = Date.now();
    if (this.vip.mode === "off") return null;
    if (this.vip.mode === "manual") {
      const until = this.vip.manualUntil;
      return until && until.getTime() > now ? until : null;
    }
    try {
      return vipWindowFromProfile(await this.profile(), now);
    } catch {
      return null;
    }
  }

  async getUserStats(): Promise<SiteUserStats | null> {
    const data = await this.profile();
    const mc = data?.memberCount;
    if (!mc) return null;
    const uploadedBytes = Number(mc.uploaded ?? 0);
    const downloadedBytes = Number(mc.downloaded ?? 0);
    const shareRate =
      mc.shareRate != null && mc.shareRate !== ""
        ? Number(mc.shareRate)
        : downloadedBytes > 0
          ? uploadedBytes / downloadedBytes
          : null;
    const stats: SiteUserStats = {
      siteId: this.siteId,
      username: data.username ?? null,
      uploadedBytes,
      downloadedBytes,
      shareRate: shareRate != null && Number.isFinite(shareRate) ? shareRate : null,
      bonus: mc.bonus != null ? Number(mc.bonus) : null,
      vipUntil: (await this.accountFreeUntil())?.toISOString() ?? null,
    };
    return stats;
  }

  /** 生成搜索计划：每个 mode 一项，可带分类过滤 */
  private async searchPlans(): Promise<{ mode: string; categories?: number[] }[]> {
    if (this.categories.length === 0) {
      return this.modes.map((mode) => ({ mode }));
    }
    // 按分类归属的分组推导 mode（anime 等无对应 mode 的归入 normal 搜索）
    const groupOf = new Map((await this.listCategories()).map((c) => [c.id, c.group]));
    const byMode = new Map<string, number[]>();
    for (const id of this.categories) {
      const group = groupOf.get(id) ?? "normal";
      const mode = SEARCH_MODES.has(group) && group !== "normal" ? group : "normal";
      byMode.set(mode, [...(byMode.get(mode) ?? []), Number(id)]);
    }
    return [...byMode.entries()].map(([mode, categories]) => ({ mode, categories }));
  }

  async searchFree(): Promise<FreeTorrent[]> {
    const results = new Map<string, FreeTorrent>();
    const vipUntil = await this.accountFreeUntil();
    const minLeechers = this.vip.minLeechers ?? 0;
    const accept = (t: MtTorrent) => {
      const ft = this.toFreeTorrent(t, vipUntil);
      if (!ft || results.has(ft.torrentId)) return;
      // VIP 期的非 free 候选只收有下载需求的（上传只来自下载者）
      if (ft.vipOnly && ft.leechers < minLeechers) return;
      results.set(ft.torrentId, ft);
    };
    for (const plan of await this.searchPlans()) {
      const base = {
        mode: plan.mode,
        ...(plan.categories?.length ? { categories: plan.categories } : {}),
        visible: 1,
        pageNumber: 1,
        pageSize: this.pageSize,
      };
      // 1) 默认排序头部（mallSingleFree 等不会出现在 discount 过滤结果里）
      for (const t of await this.search(base)) accept(t);
      if (vipUntil) {
        // 2) VIP 期（非 free 也能下，目标是上传最大化）：
        //    最新发布的头部——刷流收益集中在发布后最初几小时（做种少、下载者涌入、发布者在线）；
        //    它已包含最新的 free 种，所以不再单独搜 discount=FREE（少一次请求，站点会限流）。
        //    再加按下载者数排序的头部（多为老种，靠 discover 的年龄/做种者过滤把死种挡掉）
        for (const t of await this.search({ ...base, sortField: "CREATED_DATE", sortDirection: "DESC" })) accept(t);
        for (const t of await this.search({ ...base, sortField: "LEECHERS", sortDirection: "DESC" })) accept(t);
      } else {
        // 2) 非 VIP：discount=FREE 过滤搜索，按发布时间倒序
        const freeBatch = await this.search({
          ...base,
          discount: "FREE",
          sortDirection: "DESC",
          sortField: "CREATED_DATE",
        });
        for (const t of freeBatch) accept(t);
      }
    }
    return [...results.values()];
  }

  async getDetail(torrentId: string): Promise<FreeTorrent | null> {
    const form = new URLSearchParams({ id: torrentId });
    let t: MtTorrent | null;
    try {
      t = await this.request<MtTorrent>("/torrent/detail", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
    } catch {
      return null;
    }
    if (!t) return null;
    const ft = this.toFreeTorrent(t, await this.accountFreeUntil());
    // 非 free 也要返回基本信息（freeEndTime 置为过去，让调用方判定已到期）
    return (
      ft ?? {
        siteId: this.siteId,
        torrentId: String(t.id),
        name: t.name ?? `mteam-${t.id}`,
        sizeBytes: Number(t.size ?? 0),
        freeEndTime: new Date(0),
        seeders: Number(t.status?.seeders ?? 0),
        leechers: Number(t.status?.leechers ?? 0),
        snatched: Number(t.status?.timesCompleted ?? 0),
      }
    );
  }

  async fetchTorrentFile(torrentId: string): Promise<Uint8Array> {
    const url = await this.request<string>(`/torrent/genDlToken?id=${torrentId}`, {
      method: "POST",
    });
    if (!url) throw new Error("genDlToken returned empty url");
    await this.throttle();
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download .torrent failed: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}
