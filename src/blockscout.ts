/**
 * Blockscout v2 REST client (robinhoodchain.blockscout.com/api/v2).
 * Used for enrichment that is expensive via raw RPC:
 *  - contract creator (deployer) of a token
 *  - holder concentration (top holders share)
 * All methods fail soft (return null) — safety scoring treats that as "unknown".
 */

export interface HolderSlice {
  topShare: number | null; // 0..1 share held by top-10 (excluding the pool itself)
  holdersCount: number | null;
}

export interface BlockscoutLike {
  getCreator(address: string): Promise<string | null>;
  getHolders(token: string, excludeAddrs: string[]): Promise<HolderSlice | null>;
}

export class BlockscoutClient implements BlockscoutLike {
  constructor(private baseUrl: string) {}

  private async get(path: string): Promise<any | null> {
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async getCreator(address: string): Promise<string | null> {
    const j = await this.get(`/addresses/${address}`);
    const creator = j?.creator_address_hash ?? j?.creator_address ?? null;
    return typeof creator === "string" ? creator.toLowerCase() : null;
  }

  async getHolders(
    token: string,
    excludeAddrs: string[],
  ): Promise<HolderSlice | null> {
    const j = await this.get(`/tokens/${token}/holders`);
    const items: any[] = j?.items ?? [];
    if (!items.length) return null;

    const exclude = new Set(excludeAddrs.map((a) => a.toLowerCase()));
    let total: bigint | null = null;
    // token payload on each item carries total_supply in Blockscout v2
    const ts = items[0]?.token?.total_supply;
    if (typeof ts === "string" && ts.length) total = BigInt(ts);
    if (total === null || total === 0n) return { topShare: null, holdersCount: items.length };

    const top = items
      .filter((it) => !exclude.has(String(it?.address?.hash ?? "").toLowerCase()))
      .slice(0, 10)
      .reduce((acc: bigint, it) => acc + BigInt(it?.value ?? "0"), 0n);

    // integer share in basis points to avoid float on bigint
    const bps = Number((top * 10000n) / total);
    return { topShare: bps / 10000, holdersCount: items.length };
  }
}
