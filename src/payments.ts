import crypto from "node:crypto";
import { TRANSFER_TOPIC } from "./abi.js";
import type { Config } from "./config.js";
import type { ChainReader } from "./rpc.js";
import { withRetry } from "./rpc.js";
import { Store } from "./store.js";
import type {
  ApiKeyInfo,
  BoostInfo,
  Order,
  PayCurrency,
  Product,
  TokenProfile,
} from "./types.js";
import { ethers } from "ethers";

/**
 * On-chain payments on Robinhood Chain itself — no processor, no KYC middleman.
 *
 * Flow:
 *  1. POST /api/orders → order with an EXACT amount to send (base price + unique
 *     nonce in smallest units) to the treasury address, in USDG or WETH.
 *  2. Buyer sends the transfer from any wallet.
 *  3. The indexer feeds Transfer(to=treasury) logs into settle(); an exact
 *     amount match marks the order paid and activates the entitlement:
 *     boost/promoted on the token, or an API key for PRO.
 *
 * The unique-amount trick removes the need for per-order deposit addresses.
 */

export const PRICES: Record<Product, { usdg: number; weth: number; days: number }> = {
  boost:    { usdg: 199, weth: 0.05,  days: 30 },
  promoted: { usdg: 99,  weth: 0.025, days: 1 },
  pro:      { usdg: 19,  weth: 0.005, days: 30 },
};

const ORDER_TTL_S = 24 * 3600;
const NONCE_RANGE = 100_000; // unique suffix in smallest units
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/** Strip control chars / angle brackets and cap length — defuses stored XSS from team profiles. */
function clean(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = Array.from(v).filter((c) => c > "\u001f" && c !== "\u007f" && !"<>\"'`".includes(c)).join("").trim().slice(0, max);
  return s.length ? s : undefined;
}

function sanitizeProfile(p?: TokenProfile): TokenProfile | undefined {
  if (!p || typeof p !== "object") return undefined;
  const out: TokenProfile = {
    website: clean(p.website, 120),
    telegram: clean(p.telegram, 80),
    x: clean(p.x, 80),
    description: clean(p.description, 280),
    logoUrl: clean(p.logoUrl, 200),
  };
  // only keep http(s) links to avoid javascript:/data: URIs
  for (const k of ["website", "logoUrl"] as const) {
    if (out[k] && !/^https?:\/\//i.test(out[k]!)) out[k] = undefined;
  }
  return Object.values(out).some(Boolean) ? out : undefined;
}

export class PaymentService {
  constructor(
    private store: Store,
    private cfg: Config,
    private hooks: { onPaid?: (o: Order) => void } = {},
  ) {}

  enabled(): boolean {
    return Boolean(this.cfg.treasuryAddress);
  }

  currencyMeta(c: PayCurrency): { address: string; decimals: number } {
    return c === "USDG"
      ? { address: this.cfg.usdg, decimals: 6 }
      : { address: this.cfg.weth, decimals: 18 };
  }

  createOrder(
    product: Product,
    currency: PayCurrency,
    tokenAddress?: string,
    profile?: TokenProfile,
  ): Order {
    if (!this.enabled()) throw new Error("payments disabled: TREASURY_ADDRESS not set");
    if (product === "boost" || product === "promoted") {
      if (!tokenAddress || !ADDR_RE.test(tokenAddress)) {
        throw new Error(`${product} requires a valid tokenAddress`);
      }
    }
    const safeProfile = product === "boost" ? sanitizeProfile(profile) : undefined;
    const { decimals } = this.currencyMeta(currency);
    const price = PRICES[product];
    const base = BigInt(Math.round((currency === "USDG" ? price.usdg : price.weth) * 10 ** 6));
    // scale base (expressed in 1e6) to token decimals, then add unique nonce units
    const baseUnits = (base * 10n ** BigInt(decimals)) / 10n ** 6n;
    const nonce = BigInt(this.store.nextOrderNonce() % NONCE_RANGE);
    const amountUnits = baseUnits + nonce;
    const now = Math.floor(Date.now() / 1000);

    const order: Order = {
      id: crypto.randomBytes(8).toString("hex"),
      product,
      status: "pending",
      currency,
      amountUnits: amountUnits.toString(),
      amountHuman: ethers.formatUnits(amountUnits, decimals),
      payTo: this.cfg.treasuryAddress!,
      tokenAddress: tokenAddress?.toLowerCase(),
      profile: safeProfile,
      createdAt: now,
      expiresAt: now + ORDER_TTL_S,
    };
    this.store.putOrder(order);
    return order;
  }

  /** Match a confirmed transfer (token, value) against pending orders. */
  settle(tokenAddress: string, valueUnits: bigint, txHash: string): Order | null {
    const token = tokenAddress.toLowerCase();
    for (const o of this.store.pendingOrders()) {
      const { address } = this.currencyMeta(o.currency);
      if (address !== token) continue;
      if (BigInt(o.amountUnits) !== valueUnits) continue;
      o.status = "paid";
      o.paidAt = Math.floor(Date.now() / 1000);
      o.txHash = txHash;
      this.activate(o);
      this.store.putOrder(o);
      this.hooks.onPaid?.(o);
      console.log(`[payments] order ${o.id} (${o.product}) paid in tx ${txHash}`);
      return o;
    }
    return null;
  }

  private activate(o: Order): void {
    const until = (o.paidAt ?? 0) + PRICES[o.product].days * 86400;
    if (o.product === "boost" || o.product === "promoted") {
      const boost: BoostInfo = {
        tokenAddress: o.tokenAddress!,
        tier: o.product,
        until,
        profile: o.profile,
        orderId: o.id,
      };
      this.store.setBoost(boost);
    } else if (o.product === "pro") {
      const key: ApiKeyInfo = {
        key: "hs_" + crypto.randomBytes(16).toString("hex"),
        tier: "pro",
        until,
        orderId: o.id,
      };
      this.store.putApiKey(key);
      o.apiKey = key.key;
    }
  }

  /** Scan a block range for Transfer(*, treasury) of USDG/WETH and settle. */
  async scanChunk(reader: ChainReader, fromBlock: number, toBlock: number): Promise<void> {
    if (!this.enabled() || !this.store.pendingOrders().length) return;
    try {
      const logs = await withRetry(() =>
        reader.getLogs({
          fromBlock,
          toBlock,
          topics: [TRANSFER_TOPIC, null, ethers.zeroPadValue(this.cfg.treasuryAddress!, 32)],
        }),
      );
      for (const log of logs) {
        const token = log.address.toLowerCase();
        if (token !== this.cfg.usdg && token !== this.cfg.weth) continue;
        if (!log.data || log.data === "0x") continue;
        this.settle(token, BigInt(log.data), log.transactionHash);
      }
    } catch (e) {
      console.error("[payments] scan error:", (e as Error).message);
    }
  }
}
