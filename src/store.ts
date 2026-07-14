import fs from "node:fs";
import path from "node:path";
import type {
  ApiKeyInfo,
  BoostInfo,
  DeployerStats,
  Order,
  TrackedToken,
} from "./types.js";

/**
 * MVP store: in-memory maps + JSON snapshot on disk.
 * Interface is deliberately narrow so it can be swapped for Postgres in week 2.
 */
export class Store {
  private tokens = new Map<string, TrackedToken>(); // key: token address
  private byPool = new Map<string, string>();       // pool address -> token address
  private deployers = new Map<string, DeployerStats>();
  private orders = new Map<string, Order>();        // order id -> order
  private boosts = new Map<string, BoostInfo>();    // token address -> boost
  private apiKeys = new Map<string, ApiKeyInfo>();  // key -> info
  private orderNonce = 1;
  private lastBlock = 0;

  constructor(private file: string | null = null) {}

  static load(file: string): Store {
    const s = new Store(file);
    try {
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        for (const t of raw.tokens ?? []) {
          s.tokens.set(t.meta.address, t);
          s.byPool.set(t.pool.address, t.meta.address);
        }
        for (const d of raw.deployers ?? []) s.deployers.set(d.address, d);
        for (const o of raw.orders ?? []) s.orders.set(o.id, o);
        for (const b of raw.boosts ?? []) s.boosts.set(b.tokenAddress, b);
        for (const k of raw.apiKeys ?? []) s.apiKeys.set(k.key, k);
        s.orderNonce = raw.orderNonce ?? 1;
        s.lastBlock = raw.lastBlock ?? 0;
      }
    } catch (e) {
      console.error(`[store] failed to load ${file}, starting fresh:`, e);
    }
    return s;
  }

  persist(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          lastBlock: this.lastBlock,
          orderNonce: this.orderNonce,
          tokens: [...this.tokens.values()],
          deployers: [...this.deployers.values()],
          orders: [...this.orders.values()],
          boosts: [...this.boosts.values()],
          apiKeys: [...this.apiKeys.values()],
        },
        null,
        0,
      ),
      { mode: 0o600 },
    );
    fs.renameSync(tmp, this.file);
  }

  upsertToken(t: TrackedToken): void {
    this.tokens.set(t.meta.address, t);
    this.byPool.set(t.pool.address, t.meta.address);
  }

  getToken(address: string): TrackedToken | undefined {
    return this.tokens.get(address.toLowerCase());
  }

  tokenByPool(pool: string): TrackedToken | undefined {
    const addr = this.byPool.get(pool.toLowerCase());
    return addr ? this.tokens.get(addr) : undefined;
  }

  hasToken(address: string): boolean {
    return this.tokens.has(address.toLowerCase());
  }

  allTokens(): TrackedToken[] {
    return [...this.tokens.values()].sort(
      (a, b) => b.firstSeenAt - a.firstSeenAt,
    );
  }

  recordDeployer(address: string, now: number): DeployerStats {
    const key = address.toLowerCase();
    const cur = this.deployers.get(key);
    if (cur) {
      cur.tokensCreated += 1;
      return cur;
    }
    const fresh: DeployerStats = { address: key, tokensCreated: 1, firstSeenAt: now };
    this.deployers.set(key, fresh);
    return fresh;
  }

  deployerStats(address: string): DeployerStats | undefined {
    return this.deployers.get(address.toLowerCase());
  }

  setLastBlock(b: number): void {
    if (b > this.lastBlock) this.lastBlock = b;
  }

  getLastBlock(): number {
    return this.lastBlock;
  }

  /* ---------- monetization ---------- */

  nextOrderNonce(): number {
    return this.orderNonce++;
  }

  putOrder(o: Order): void {
    this.orders.set(o.id, o);
  }
  getOrder(id: string): Order | undefined {
    return this.orders.get(id);
  }
  pendingOrders(): Order[] {
    const now = Math.floor(Date.now() / 1000);
    const out: Order[] = [];
    for (const o of this.orders.values()) {
      if (o.status === "pending" && o.expiresAt < now) o.status = "expired";
      if (o.status === "pending") out.push(o);
    }
    return out;
  }

  setBoost(b: BoostInfo): void {
    this.boosts.set(b.tokenAddress, b);
  }
  getBoost(token: string): BoostInfo | undefined {
    const b = this.boosts.get(token.toLowerCase());
    if (!b) return undefined;
    if (b.until < Math.floor(Date.now() / 1000)) {
      this.boosts.delete(token.toLowerCase());
      return undefined;
    }
    return b;
  }
  activePromoted(): BoostInfo[] {
    const now = Math.floor(Date.now() / 1000);
    return [...this.boosts.values()].filter((b) => b.tier === "promoted" && b.until >= now);
  }

  putApiKey(k: ApiKeyInfo): void {
    this.apiKeys.set(k.key, k);
  }
  getApiKey(key: string): ApiKeyInfo | undefined {
    const k = this.apiKeys.get(key);
    if (!k) return undefined;
    if (k.until < Math.floor(Date.now() / 1000)) return undefined;
    return k;
  }

  revenue(): { paidOrders: number; byProduct: Record<string, number> } {
    const byProduct: Record<string, number> = {};
    let paidOrders = 0;
    for (const o of this.orders.values()) {
      if (o.status !== "paid") continue;
      paidOrders++;
      byProduct[o.product] = (byProduct[o.product] ?? 0) + 1;
    }
    return { paidOrders, byProduct };
  }

  stats() {
    const tokens = this.allTokens();
    const last24h = tokens.filter(
      (t) => t.firstSeenAt > Date.now() / 1000 - 86400,
    );
    return {
      totalTokens: tokens.length,
      last24h: last24h.length,
      scam: tokens.filter((t) => t.safety?.verdict === "SCAM").length,
      red: tokens.filter((t) => t.safety?.verdict === "RED").length,
      lastBlock: this.lastBlock,
    };
  }
}
