import { v3PoolIface } from "./abi.js";
import type { ChainReader } from "./rpc.js";
import type { TrackedToken } from "./types.js";

/**
 * Spot price of the tracked token in quote units, from Uniswap v3 slot0.
 * price(token1/token0) = (sqrtPriceX96^2 / 2^192) adjusted by decimals.
 */
export async function fetchPrice(
  reader: ChainReader,
  t: TrackedToken,
  quoteDecimals: number,
): Promise<number | null> {
  try {
    const data = v3PoolIface.encodeFunctionData("slot0", []);
    const out = await reader.call(t.pool.address, data);
    const slot0 = v3PoolIface.decodeFunctionResult("slot0", out);
    const sqrtPriceX96 = BigInt(slot0[0]);
    if (sqrtPriceX96 === 0n) return null;

    const tokenIsToken0 = t.pool.token0 === t.meta.address;
    const tokenDecimals = t.meta.decimals;

    // ratio = token1 per token0, scaled by 1e18 for precision
    const num = sqrtPriceX96 * sqrtPriceX96 * 10n ** 18n;
    const ratio1per0 = Number(num >> 192n) / 1e18;
    if (!isFinite(ratio1per0) || ratio1per0 <= 0) return null;

    let price: number;
    if (tokenIsToken0) {
      // quote is token1: price token0 in token1
      price = ratio1per0 * 10 ** (tokenDecimals - quoteDecimals);
    } else {
      price = (1 / ratio1per0) * 10 ** (tokenDecimals - quoteDecimals);
    }
    return isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}
