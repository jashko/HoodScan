import { ethers } from "ethers";
import {
  POOL_CREATED_TOPIC,
  SWAP_TOPIC,
  erc20Iface,
  poolCreatedIface,
  swapIface,
} from "./abi.js";
import type { Config } from "./config.js";
import type { ChainReader, RawLog } from "./rpc.js";
import { withRetry } from "./rpc.js";
import type { BlockscoutLike } from "./blockscout.js";
import type { MomentumTracker } from "./momentum.js";
import type { PaymentService } from "./payments.js";
import { Store } from "./store.js";
import type { PoolInfo, TokenMeta, TrackedToken } from "./types.js";

export interface IndexerHooks {
  onNewToken?: (t: TrackedToken) => Promise<void> | void;
  onSwap?: (t: TrackedToken) => void;
}

/**
 * Indexes ALL Uniswap-v3-compatible PoolCreated events by topic0 — no factory
 * address needed (NOXA launches are covered automatically), plus Swap events
 * for tracked pools to feed momentum stats.
 */
export class Indexer {
  constructor(
    private reader: ChainReader,
    private store: Store,
    private cfg: Config,
    private blockscout: BlockscoutLike | null = null,
    private hooks: IndexerHooks = {},
    private momentum: MomentumTracker | null = null,
    private payments: PaymentService | null = null,
  ) {}

  setHooks(hooks: IndexerHooks): void {
    this.hooks = hooks;
  }

  decodePoolCreated(log: RawLog): PoolInfo | null {
    try {
      const parsed = poolCreatedIface.parseLog({ topics: log.topics, data: log.data });
      if (!parsed) return null;
      return {
        address: String(parsed.args.pool).toLowerCase(),
        token0: String(parsed.args.token0).toLowerCase(),
        token1: String(parsed.args.token1).toLowerCase(),
        fee: Number(parsed.args.fee),
        createdBlock: log.blockNumber,
        createdAt: 0,
        factory: log.address.toLowerCase(),
      };
    } catch {
      return null;
    }
  }

  classify(pool: PoolInfo): { token: string; quote: "WETH" | "USDG" | "OTHER" } {
    const { weth, usdg } = this.cfg;
    if (pool.token0 === weth) return { token: pool.token1, quote: "WETH" };
    if (pool.token1 === weth) return { token: pool.token0, quote: "WETH" };
    if (pool.token0 === usdg) return { token: pool.token1, quote: "USDG" };
    if (pool.token1 === usdg) return { token: pool.token0, quote: "USDG" };
    return { token: pool.token0, quote: "OTHER" };
  }

  async fetchTokenMeta(address: string): Promise<TokenMeta> {
    const call = async (fn: string): Promise<ethers.Result | null> => {
      try {
        const data = erc20Iface.encodeFunctionData(fn, []);
        const out = await withRetry(() => this.reader.call(address, data));
        return erc20Iface.decodeFunctionResult(fn, out);
      } catch {
        return null;
      }
    };
    const [name, symbol, decimals, totalSupply] = await Promise.all([
      call("name"),
      call("symbol"),
      call("decimals"),
      call("totalSupply"),
    ]);
    return {
      address: address.toLowerCase(),
      name: name ? String(name[0]) : "<unreadable>",
      symbol: symbol ? String(symbol[0]) : "???",
      decimals: decimals ? Number(decimals[0]) : 18,
      totalSupply: totalSupply ? String(totalSupply[0]) : "0",
    };
  }

  async processLog(log: RawLog): Promise<TrackedToken | null> {
    const pool = this.decodePoolCreated(log);
    if (!pool) return null;
    const { token, quote } = this.classify(pool);
    if (this.store.hasToken(token)) return null;

    pool.createdAt = await this.reader
      .getBlockTimestamp(pool.createdBlock)
      .catch(() => Math.floor(Date.now() / 1000));

    const meta = await this.fetchTokenMeta(token);
    const deployer = this.blockscout ? await this.blockscout.getCreator(token) : null;
    if (deployer) this.store.recordDeployer(deployer, pool.createdAt);

    const tracked: TrackedToken = {
      meta,
      pool,
      quote,
      deployer,
      firstSeenAt: pool.createdAt,
      safety: null,
      priceQuote: null,
      liquidityQuote: null,
    };
    this.store.upsertToken(tracked);
    await this.hooks.onNewToken?.(tracked);
    return tracked;
  }

  /** Feed one Swap log into momentum (buy/sell, quote volume, executed price). */
  async processSwapLog(log: RawLog): Promise<void> {
    if (!this.momentum) return;
    const t = this.store.tokenByPool(log.address);
    if (!t || t.quote === "OTHER") return;
    try {
      const parsed = swapIface.parseLog({ topics: log.topics, data: log.data });
      if (!parsed) return;
      const a0 = BigInt(parsed.args.amount0);
      const a1 = BigInt(parsed.args.amount1);
      const tokenIs0 = t.pool.token0 === t.meta.address;
      const tokenAmt = tokenIs0 ? a0 : a1;
      const quoteAmt = tokenIs0 ? a1 : a0;
      const buy = tokenAmt < 0n; // pool sends token out => user bought
      const qDec = t.quote === "USDG" ? 6 : 18;
      const abs = (x: bigint) => (x < 0n ? -x : x);
      const quoteF = Number(abs(quoteAmt)) / 10 ** qDec;
      const tokenF = Number(abs(tokenAmt)) / 10 ** t.meta.decimals;
      const price = tokenF > 0 ? quoteF / tokenF : null;
      const ts = await this.reader
        .getBlockTimestamp(log.blockNumber)
        .catch(() => Math.floor(Date.now() / 1000));
      this.momentum.addSwap(t.meta.address, ts, buy, quoteF, price);
      if (price != null && isFinite(price)) t.priceQuote = price;
      this.hooks.onSwap?.(t);
    } catch {
      /* malformed log — skip */
    }
  }

  async scanRange(fromBlock: number, toBlock: number): Promise<number> {
    let found = 0;
    for (let start = fromBlock; start <= toBlock; start += this.cfg.logChunk) {
      const end = Math.min(start + this.cfg.logChunk - 1, toBlock);

      const poolLogs = await withRetry(() =>
        this.reader.getLogs({ fromBlock: start, toBlock: end, topics: [POOL_CREATED_TOPIC] }),
      );
      for (const log of poolLogs) {
        const t = await this.processLog(log);
        if (t) {
          found++;
          console.log(
            `[indexer] new token ${t.meta.symbol} (${t.meta.address}) pool=${t.pool.address} quote=${t.quote} block=${t.pool.createdBlock}`,
          );
        }
      }

      if (this.momentum) {
        const swapLogs = await withRetry(() =>
          this.reader.getLogs({ fromBlock: start, toBlock: end, topics: [SWAP_TOPIC] }),
        ).catch(() => [] as RawLog[]);
        for (const log of swapLogs) await this.processSwapLog(log);
      }

      await this.payments?.scanChunk(this.reader, start, end);

      this.store.setLastBlock(end);
    }
    return found;
  }

  /** Poll loop: follow chain head. Survives RPC outages (retries forever). */
  async runLive(signal?: AbortSignal): Promise<void> {
    let cursor: number | null = null;
    while (cursor === null && !signal?.aborted) {
      try {
        cursor =
          this.cfg.startBlock === "latest"
            ? await this.reader.getBlockNumber()
            : Math.max(this.cfg.startBlock, this.store.getLastBlock() + 1);
      } catch (e) {
        console.error(`[indexer] RPC unreachable (${(e as Error).message}), retrying in 5s…`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    if (cursor === null) return;

    console.log(`[indexer] live from block ${cursor}`);
    while (!signal?.aborted) {
      try {
        const head = await this.reader.getBlockNumber();
        if (head >= cursor) {
          await this.scanRange(cursor, head);
          cursor = head + 1;
          this.momentum?.prune(Math.floor(Date.now() / 1000));
          this.store.persist();
        }
      } catch (e) {
        console.error("[indexer] loop error:", (e as Error).message);
      }
      await new Promise((r) => setTimeout(r, this.cfg.pollIntervalMs));
    }
  }
}
