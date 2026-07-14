import type { MomentumStats } from "./types.js";

interface SwapPoint {
  ts: number;
  buy: boolean;
  quote: number;        // volume in quote units
  price: number | null;
}

const HOUR = 3600;
const FIVE_MIN = 300;

/**
 * In-memory rolling window (1h) of swaps per token.
 * Feeds the screener columns: buys/sells, volume, price change.
 */
export class MomentumTracker {
  private swaps = new Map<string, SwapPoint[]>();

  addSwap(
    token: string,
    ts: number,
    buy: boolean,
    quote: number,
    price: number | null,
  ): void {
    const key = token.toLowerCase();
    let arr = this.swaps.get(key);
    if (!arr) {
      arr = [];
      this.swaps.set(key, arr);
    }
    arr.push({ ts, buy, quote, price });
    if (arr.length > 5000) arr.splice(0, arr.length - 5000);
  }

  prune(now: number): void {
    for (const [k, arr] of this.swaps) {
      const cutoff = now - HOUR;
      let i = 0;
      while (i < arr.length && arr[i].ts < cutoff) i++;
      if (i > 0) arr.splice(0, i);
      if (!arr.length) this.swaps.delete(k);
    }
  }

  stats(token: string, now = Math.floor(Date.now() / 1000)): MomentumStats | null {
    const arr = this.swaps.get(token.toLowerCase());
    if (!arr || !arr.length) return null;

    const s: MomentumStats = {
      buys5m: 0, sells5m: 0, vol5m: 0,
      buys1h: 0, sells1h: 0, vol1h: 0,
      change1h: null, lastTradeAt: null,
    };
    let firstPrice: number | null = null;
    let lastPrice: number | null = null;

    for (const p of arr) {
      if (p.ts < now - HOUR) continue;
      s.vol1h += p.quote;
      if (p.buy) s.buys1h++; else s.sells1h++;
      if (p.ts >= now - FIVE_MIN) {
        s.vol5m += p.quote;
        if (p.buy) s.buys5m++; else s.sells5m++;
      }
      if (p.price != null) {
        if (firstPrice === null) firstPrice = p.price;
        lastPrice = p.price;
      }
      s.lastTradeAt = p.ts;
    }
    if (firstPrice != null && lastPrice != null && firstPrice > 0) {
      s.change1h = ((lastPrice - firstPrice) / firstPrice) * 100;
    }
    s.vol5m = round4(s.vol5m);
    s.vol1h = round4(s.vol1h);
    if (s.change1h != null) s.change1h = Math.round(s.change1h * 10) / 10;
    return s;
  }
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}
