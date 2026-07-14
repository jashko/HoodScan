import { ethers } from "ethers";
import { erc20Iface, npmIface, poolCreatedIface, swapIface } from "../src/abi.js";
import { loadConfig, type Config } from "../src/config.js";
import type { ChainReader, LogFilter, RawLog } from "../src/rpc.js";
import type { BlockscoutLike, HolderSlice } from "../src/blockscout.js";

export const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
export const NPM = "0x1111111111111111111111111111111111111111";
export const LOCKER = "0x000000000000000000000000000000000000dead";

export function testConfig(overrides: Partial<Config> = {}): Config {
  const cfg = loadConfig({
    RPC_URL: "http://mock",
    NPM_ADDRESS: NPM,
    START_BLOCK: "0",
    DATA_FILE: "",
  } as any);
  return { ...cfg, dataFile: "", ...overrides };
}

/** Programmable mock chain. Call results can be strings or Errors (thrown). */
export class MockReader implements ChainReader {
  head = 1000;
  private calls = new Map<string, string | Error>();
  private codes = new Map<string, string>();
  private storage = new Map<string, string>();
  private logs: RawLog[] = [];

  onCall(to: string, data: string, result: string | Error, from?: string): void {
    this.calls.set(`${to.toLowerCase()}:${data.slice(0, 10)}:${from?.toLowerCase() ?? ""}`, result);
  }
  onCode(addr: string, code: string): void {
    this.codes.set(addr.toLowerCase(), code);
  }
  onStorage(addr: string, slot: string, value: string): void {
    this.storage.set(`${addr.toLowerCase()}:${slot}`, value);
  }
  pushLog(l: RawLog): void {
    this.logs.push(l);
  }

  async getBlockNumber(): Promise<number> {
    return this.head;
  }
  async getLogs(f: LogFilter): Promise<RawLog[]> {
    return this.logs.filter((l) => {
      if (f.address && l.address.toLowerCase() !== f.address.toLowerCase()) return false;
      if (l.blockNumber < f.fromBlock || l.blockNumber > f.toBlock) return false;
      if (f.topics?.length) {
        for (let i = 0; i < f.topics.length; i++) {
          const want = f.topics[i];
          if (want == null) continue;
          const got = l.topics[i];
          if (Array.isArray(want) ? !want.includes(got) : want !== got) return false;
        }
      }
      return true;
    });
  }
  async call(to: string, data: string, from?: string): Promise<string> {
    const sel = data.slice(0, 10);
    const key = `${to.toLowerCase()}:${sel}:${from?.toLowerCase() ?? ""}`;
    const hit = this.calls.get(key) ?? this.calls.get(`${to.toLowerCase()}:${sel}:`);
    if (hit === undefined) throw new Error(`mock: no call registered for ${key}`);
    if (hit instanceof Error) throw hit;
    return hit;
  }
  async getCode(address: string): Promise<string> {
    return this.codes.get(address.toLowerCase()) ?? "0x";
  }
  async getStorageAt(address: string, slot: string): Promise<string> {
    return this.storage.get(`${address.toLowerCase()}:${slot}`) ?? ethers.ZeroHash;
  }
  async getBlockTimestamp(_b: number): Promise<number> {
    return 1_700_000_000;
  }
}

export function registerErc20(
  reader: MockReader,
  addr: string,
  meta: { name: string; symbol: string; decimals: number; totalSupply: bigint },
): void {
  const enc = (fn: string, vals: any[]) => erc20Iface.encodeFunctionResult(fn, vals);
  reader.onCall(addr, erc20Iface.encodeFunctionData("name"), enc("name", [meta.name]));
  reader.onCall(addr, erc20Iface.encodeFunctionData("symbol"), enc("symbol", [meta.symbol]));
  reader.onCall(addr, erc20Iface.encodeFunctionData("decimals"), enc("decimals", [meta.decimals]));
  reader.onCall(addr, erc20Iface.encodeFunctionData("totalSupply"), enc("totalSupply", [meta.totalSupply]));
}

export function poolCreatedLog(
  token0: string,
  token1: string,
  fee: number,
  pool: string,
  blockNumber: number,
  factory = "0xfac70fac70fac70fac70fac70fac70fac70fac70",
): RawLog {
  const encoded = poolCreatedIface.encodeEventLog("PoolCreated", [token0, token1, fee, 60, pool]);
  return {
    address: factory,
    topics: [...encoded.topics],
    data: encoded.data,
    blockNumber,
    transactionHash: "0x" + "ab".repeat(32),
  };
}

export function swapLog(
  pool: string,
  amount0: bigint,
  amount1: bigint,
  blockNumber: number,
): RawLog {
  const encoded = swapIface.encodeEventLog("Swap", [
    "0x00000000000000000000000000000000000000a1",
    "0x00000000000000000000000000000000000000a2",
    amount0,
    amount1,
    2n ** 96n,
    1000n,
    0,
  ]);
  return {
    address: pool,
    topics: [...encoded.topics],
    data: encoded.data,
    blockNumber,
    transactionHash: "0x" + "cd".repeat(32),
  };
}

export function registerNpmPosition(
  reader: MockReader,
  tokenId: bigint,
  pos: { token0: string; token1: string; fee: number },
  owner: string,
): void {
  reader.onCall(
    NPM,
    npmIface.encodeFunctionData("positions", [tokenId]),
    npmIface.encodeFunctionResult("positions", [
      0n, "0x0000000000000000000000000000000000000000",
      pos.token0, pos.token1, pos.fee,
      -887220, 887220, 1000n, 0n, 0n, 0n, 0n,
    ]),
  );
  reader.onCall(
    NPM,
    npmIface.encodeFunctionData("ownerOf", [tokenId]),
    npmIface.encodeFunctionResult("ownerOf", [owner]),
  );
}

/** Green-path extras: sell simulation passes + clean bytecode + renounced owner. */
export function registerHealthyContract(reader: MockReader, token: string, pool: string): void {
  reader.onCall(
    token,
    erc20Iface.encodeFunctionData("transfer", ["0x000000000000000000000000000000000000dEaD", 1n]),
    erc20Iface.encodeFunctionResult("transfer", [true]),
    pool,
  );
  reader.onCode(token, "0x6001600155600a600b");
  reader.onCall(
    token,
    erc20Iface.encodeFunctionData("owner"),
    erc20Iface.encodeFunctionResult("owner", ["0x000000000000000000000000000000000000dEaD"]),
  );
}

export class MockBlockscout implements BlockscoutLike {
  constructor(
    private creator: string | null,
    private holders: HolderSlice | null,
  ) {}
  async getCreator(): Promise<string | null> {
    return this.creator;
  }
  async getHolders(): Promise<HolderSlice | null> {
    return this.holders;
  }
}
