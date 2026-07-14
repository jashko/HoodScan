import { ethers } from "ethers";

export interface LogFilter {
  fromBlock: number;
  toBlock: number;
  topics?: (string | string[] | null)[];
  address?: string;
}

export interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  transactionHash: string;
}

/** Thin chain-read interface so the indexer/safety modules are testable with mocks. */
export interface ChainReader {
  getBlockNumber(): Promise<number>;
  getLogs(filter: LogFilter): Promise<RawLog[]>;
  /** eth_call; `from` enables impersonated simulations (e.g. transfer from the pool). */
  call(to: string, data: string, from?: string): Promise<string>;
  getCode(address: string): Promise<string>;
  getStorageAt(address: string, slot: string): Promise<string>;
  getBlockTimestamp(blockNumber: number): Promise<number>;
}

export class EthersChainReader implements ChainReader {
  readonly provider: ethers.JsonRpcProvider;
  private tsCache = new Map<number, number>();

  constructor(rpcUrl: string, chainId: number) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl, chainId, {
      staticNetwork: ethers.Network.from(chainId),
      batchMaxCount: 10,
    });
  }

  getBlockNumber(): Promise<number> {
    return this.provider.getBlockNumber();
  }

  async getLogs(filter: LogFilter): Promise<RawLog[]> {
    const logs = await this.provider.getLogs({
      fromBlock: filter.fromBlock,
      toBlock: filter.toBlock,
      topics: filter.topics,
      address: filter.address,
    });
    return logs.map((l) => ({
      address: l.address,
      topics: [...l.topics],
      data: l.data,
      blockNumber: l.blockNumber,
      transactionHash: l.transactionHash,
    }));
  }

  call(to: string, data: string, from?: string): Promise<string> {
    return this.provider.call(from ? { to, data, from } : { to, data });
  }

  getCode(address: string): Promise<string> {
    return this.provider.getCode(address);
  }

  getStorageAt(address: string, slot: string): Promise<string> {
    return this.provider.getStorage(address, slot);
  }

  async getBlockTimestamp(blockNumber: number): Promise<number> {
    const hit = this.tsCache.get(blockNumber);
    if (hit) return hit;
    const b = await this.provider.getBlock(blockNumber);
    const ts = b?.timestamp ?? Math.floor(Date.now() / 1000);
    this.tsCache.set(blockNumber, ts);
    if (this.tsCache.size > 5000) this.tsCache.clear();
    return ts;
  }
}

/** True when an error is an EVM revert (vs. transport failure). */
export function isRevert(e: unknown): boolean {
  const err = e as { code?: string; message?: string };
  const msg = (err?.message ?? "").toLowerCase();
  return (
    err?.code === "CALL_EXCEPTION" ||
    msg.includes("revert") ||
    msg.includes("execution reverted")
  );
}

/** Retry helper for flaky public RPCs. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
  delayMs = 500,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (isRevert(e)) throw e; // reverts are deterministic — don't retry
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw lastErr;
}
