import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import type { MomentumTracker } from "./momentum.js";
import { PRICES, type PaymentService } from "./payments.js";
import { Store } from "./store.js";
import type { PayCurrency, Product, QuickCheckResult, TrackedToken } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const FREE_CHECKS_PER_DAY = 20;

export interface ApiDeps {
  tracker?: MomentumTracker | null;
  quickCheck?: (address: string) => Promise<QuickCheckResult>;
  payments?: PaymentService | null;
}

export interface SseHub {
  broadcast(event: string, data: unknown): void;
  clients(): number;
}

/** Tiered rate limits, req/min: anonymous by IP; PRO/team by API key. */
const TIER_LIMITS: Record<string, number> = { free: 240, pro: 1200, team: 6000 };

export function createApi(
  store: Store,
  cfg: Config,
  deps: ApiDeps = {},
): { app: express.Express; sse: SseHub } {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "16kb" }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-XSS-Protection", "1; mode=block");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
    next();
  });

  /* ---------------- tier resolution + rate limiting ---------------- */
  const hits = new Map<string, { n: number; reset: number }>();
  const checkQuota = new Map<string, { n: number; reset: number }>();
  const MAX_SSE_CLIENTS = 500;
  const MAX_Q_LEN = 500;
  const MAX_WATCH_LEN = 2000;

  function cleanupRateMaps(): void {
    const now = Date.now();
    if (hits.size > 1000) {
      for (const [k, v] of hits) { if (v.reset < now) hits.delete(k); }
    }
    if (checkQuota.size > 1000) {
      for (const [k, v] of checkQuota) { if (v.reset < now) checkQuota.delete(k); }
    }
  }
  setInterval(cleanupRateMaps, 60_000);

  app.use("/api/", (req, res, next) => {
    const key = String(req.header("x-api-key") ?? "");
    const info = key ? store.getApiKey(key) : undefined;
    (req as any).tier = info?.tier ?? "free";

    const now = Date.now();
    const bucket = info ? `k:${key}` : `ip:${req.ip}`;
    let h = hits.get(bucket);
    if (!h || h.reset < now) {
      h = { n: 0, reset: now + 60_000 };
      hits.set(bucket, h);
    }
    if (++h.n > (TIER_LIMITS[(req as any).tier] ?? TIER_LIMITS.free)) {
      res.status(429).json({ error: "rate limited", retryInMs: h.reset - now, tier: (req as any).tier });
      return;
    }
    next();
  });

  /* ---------------- SSE hub ---------------- */
  const clients = new Set<express.Response>();
  const sse: SseHub = {
    broadcast(event, data) {
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const res of clients) res.write(frame);
    },
    clients: () => clients.size,
  };

  app.get("/api/stream", (req, res) => {
    if (clients.size >= MAX_SSE_CLIENTS) {
      res.status(429).json({ error: "too many SSE connections" });
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`event: hello\ndata: {"ok":true}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(`: ping\n\n`), 25_000);
    req.on("close", () => {
      clearInterval(ping);
      clients.delete(res);
    });
  });

  /* ---------------- helpers ---------------- */
  const decorate = (t: TrackedToken): TrackedToken & { boost?: unknown } => {
    const boost = store.getBoost(t.meta.address);
    return {
      ...t,
      momentum: deps.tracker ? deps.tracker.stats(t.meta.address) : null,
      ...(boost ? { boost: { tier: boost.tier, until: boost.until, profile: boost.profile ?? null } } : {}),
    };
  };

  /* ---------------- REST ---------------- */
  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      lastBlock: store.getLastBlock(),
      sseClients: sse.clients(),
      payments: Boolean(deps.payments?.enabled()),
    });
  });

  app.get("/api/stats", (_req, res) => {
    res.json({ ...store.stats(), revenue: store.revenue() });
  });

  app.get("/api/pricing", (_req, res) => {
    res.json({
      currencies: ["USDG", "WETH"],
      network: `Robinhood Chain (id ${cfg.chainId})`,
      products: PRICES,
      paymentsEnabled: Boolean(deps.payments?.enabled()),
      freeChecksPerDay: FREE_CHECKS_PER_DAY,
      tiers: TIER_LIMITS,
    });
  });

  app.get("/api/promoted", (_req, res) => {
    const items = store
      .activePromoted()
      .map((b) => store.getToken(b.tokenAddress))
      .filter((t): t is TrackedToken => Boolean(t))
      .map(decorate);
    res.json({ items });
  });

  app.get("/api/tokens", (req, res) => {
    let items = store.allTokens();
    const { verdict, quote, q, watch, sort, dir } = req.query as Record<string, string>;
    if (verdict) items = items.filter((t) => t.safety?.verdict === verdict.toUpperCase());
    if (quote) items = items.filter((t) => t.quote === quote.toUpperCase());
    if (q && q.length <= MAX_Q_LEN) {
      const needle = q.toLowerCase();
      items = items.filter(
        (t) =>
          t.meta.symbol.toLowerCase().includes(needle) ||
          t.meta.name.toLowerCase().includes(needle) ||
          t.meta.address.includes(needle),
      );
    }
    if (watch && watch.length <= MAX_WATCH_LEN) {
      const set = new Set(watch.toLowerCase().split(",").filter(Boolean).slice(0, 100));
      items = items.filter((t) => set.has(t.meta.address));
    }

    let out = items.map(decorate);
    const mul = dir === "asc" ? 1 : -1;
    const key = (t: TrackedToken): number => {
      switch (sort) {
        case "score": return t.safety?.score ?? -1;
        case "liq": return t.liquidityQuote ?? -1;
        case "vol": return t.momentum?.vol5m ?? 0;
        case "change": return t.momentum?.change1h ?? -Infinity;
        case "trades": return (t.momentum?.buys5m ?? 0) + (t.momentum?.sells5m ?? 0);
        default: return t.firstSeenAt;
      }
    };
    if (sort) out = out.sort((a, b) => mul * (key(a) - key(b)));
    // boosted rows float to the top within the current ordering
    out = out.sort((a, b) => Number(Boolean((b as any).boost)) - Number(Boolean((a as any).boost)));

    const limit = Math.min(Number(req.query.limit ?? 100), 500);
    res.json({ explorer: cfg.explorerUrl, count: out.length, items: out.slice(0, limit) });
  });

  app.get("/api/tokens/:address", (req, res) => {
    if (!ADDR_RE.test(req.params.address)) return res.status(400).json({ error: "bad address" });
    const t = store.getToken(req.params.address);
    if (!t) return res.status(404).json({ error: "not indexed" });
    res.json(decorate(t));
  });

  /** On-demand RugCheck. Free tier: 20/day/IP; PRO: unlimited. */
  app.get("/api/check/:address", async (req, res) => {
    const addr = req.params.address;
    if (!ADDR_RE.test(addr)) return res.status(400).json({ error: "bad address" });

    if ((req as any).tier === "free") {
      const now = Date.now();
      const ip = String(req.ip);
      let qta = checkQuota.get(ip);
      if (!qta || qta.reset < now) {
        qta = { n: 0, reset: now + 86_400_000 };
        checkQuota.set(ip, qta);
      }
      if (++qta.n > FREE_CHECKS_PER_DAY) {
        return res.status(402).json({
          error: "free quota exceeded",
          detail: `Free tier: ${FREE_CHECKS_PER_DAY} live checks/day. Go PRO for unlimited.`,
          upgrade: "/api/pricing",
        });
      }
    }

    const known = store.getToken(addr);
    if (known) return res.json({ source: "index", token: decorate(known) });
    if (!deps.quickCheck) return res.status(503).json({ error: "live checks disabled" });
    try {
      const result = await deps.quickCheck(addr.toLowerCase());
      res.json({ source: "live", ...result });
    } catch (e) {
      console.error("[api] check failed:", (e as Error).message);
      res.status(502).json({ error: "check failed" });
    }
  });

  /* ---------------- orders (monetization) ---------------- */
  app.post("/api/orders", (req, res) => {
    if (!deps.payments?.enabled()) {
      return res.status(503).json({ error: "payments not configured (TREASURY_ADDRESS)" });
    }
    const { product, currency, tokenAddress, profile } = (req.body ?? {}) as {
      product?: Product;
      currency?: PayCurrency;
      tokenAddress?: string;
      profile?: Record<string, string>;
    };
    if (!product || !(product in PRICES)) return res.status(400).json({ error: "bad product" });
    const cur: PayCurrency = currency === "WETH" ? "WETH" : "USDG";
    if ((product === "boost" || product === "promoted") && !ADDR_RE.test(tokenAddress ?? "")) {
      return res.status(400).json({ error: "tokenAddress required for boost/promoted" });
    }
    try {
      const order = deps.payments.createOrder(product, cur, tokenAddress, profile);
      store.persist();
      res.json({
        order,
        instructions: `Send EXACTLY ${order.amountHuman} ${order.currency} on Robinhood Chain (id ${cfg.chainId}) to ${order.payTo}. The amount is unique — it identifies your order. Confirmation is automatic within ~1 minute of the transfer.`,
      });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.get("/api/orders/:id", (req, res) => {
    const o = store.getOrder(req.params.id);
    if (!o) return res.status(404).json({ error: "unknown order" });
    res.json({ order: o });
  });

  app.use(express.static(path.join(__dirname, "..", "..", "web")));
  return { app, sse };
}
