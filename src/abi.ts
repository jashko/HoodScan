import { ethers } from "ethers";

/** Uniswap v3 factory event — indexed by topic0, factory address NOT required. */
export const POOL_CREATED_SIG =
  "PoolCreated(address,address,uint24,int24,address)";
export const POOL_CREATED_TOPIC = ethers.id(POOL_CREATED_SIG);

export const poolCreatedIface = new ethers.Interface([
  "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)",
]);

/** Uniswap v3 pool Swap event — for momentum tracking. */
export const SWAP_SIG =
  "Swap(address,address,int256,int256,uint160,uint128,int24)";
export const SWAP_TOPIC = ethers.id(SWAP_SIG);

export const swapIface = new ethers.Interface([
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
]);

export const erc20Iface = new ethers.Interface([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 value) returns (bool)",
  "function owner() view returns (address)",
]);

export const v3PoolIface = new ethers.Interface([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);

/** NonfungiblePositionManager bits used for LP-lock heuristics. */
export const npmIface = new ethers.Interface([
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
]);

export const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");

/** EIP-1967 implementation slot — non-zero => upgradeable proxy. */
export const EIP1967_IMPL_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/**
 * Function selectors that signal owner privileges dangerous for holders.
 * Presence in bytecode is a heuristic (selector may be dead code) — scored as warn.
 */
export const RISKY_SELECTORS: Record<string, string> = {
  "40c10f19": "mint(address,uint256) — supply can be inflated",
  "f9f92be4": "blacklist(address)",
  "8456cb59": "pause()",
  "8a8c523c": "enableTrading() — trading can be gated",
  "ec28438a": "setMaxTxAmount(uint256)",
  "751039fc": "removeLimits() — hidden limit switches",
};
