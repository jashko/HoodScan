/**
 * HoodScan config. All chain facts below are from official Robinhood Chain docs:
 * https://docs.robinhood.com/chain/connecting , /chain/contracts
 */

export interface Config {
  rpcUrl: string;
  chainId: number;
  explorerUrl: string;
  blockscoutApi: string;
  weth: string;
  usdg: string;
  npmAddress: string | null; // Uniswap v3 NonfungiblePositionManager (optional)
  knownLockers: string[];
  startBlock: "latest" | number;
  pollIntervalMs: number;
  logChunk: number;
  port: number;
  telegramToken: string | null;
  telegramChannel: string | null;
  dataFile: string;
  /** treasury wallet that receives on-chain payments (boosts / PRO) */
  treasuryAddress: string | null;
}

export const BURN_ADDRESSES = [
  "0x000000000000000000000000000000000000dead",
  "0x0000000000000000000000000000000000000000",
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const lockers = (env.KNOWN_LOCKERS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const start = (env.START_BLOCK ?? "latest").trim();
  return {
    rpcUrl: env.RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
    chainId: Number(env.CHAIN_ID ?? 4663),
    explorerUrl: env.EXPLORER_URL ?? "https://robinhoodchain.blockscout.com",
    blockscoutApi: env.BLOCKSCOUT_API ?? "https://robinhoodchain.blockscout.com/api/v2",
    weth: (env.WETH_ADDRESS ?? "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73").toLowerCase(),
    usdg: (env.USDG_ADDRESS ?? "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168").toLowerCase(),
    npmAddress: env.NPM_ADDRESS ? env.NPM_ADDRESS.toLowerCase() : null,
    knownLockers: [...new Set([...lockers, ...BURN_ADDRESSES])],
    startBlock: start === "latest" ? "latest" : Number(start),
    pollIntervalMs: Number(env.POLL_INTERVAL_MS ?? 4000),
    logChunk: Number(env.LOG_CHUNK ?? 2000),
    port: Number(env.PORT ?? 8080),
    telegramToken: env.TELEGRAM_BOT_TOKEN || null,
    telegramChannel: env.TELEGRAM_CHANNEL || null,
    dataFile: env.DATA_FILE ?? "./data/store.json",
    treasuryAddress: env.TREASURY_ADDRESS ? env.TREASURY_ADDRESS.toLowerCase() : null,
  };
}

/**
 * Canonical Robinhood Stock Tokens / ETFs (official docs, /chain/contracts).
 * Any token that reuses one of these tickers from a DIFFERENT address is a fake.
 */
export const CANONICAL_TOKENS: Record<string, string> = {
  AAPL: "0xaf3d76f1834a1d425780943c99ea8a608f8a93f9",
  AMD: "0x86923f96303d656e4aa86d9d42d1e57ad2023fdc",
  AMZN: "0x12f190a9f9d7d37a250758b26824b97ce941bf54",
  BABA: "0xad25ac6c84d497db898fa1e8387bf6af3532a1c4",
  BE: "0x822cc93ffd030293e9842c30bbd678f530701867",
  COIN: "0x6330d8c3178a418788df01a47479c0ce7ccf450b",
  CRCL: "0xdf0992e440dd0be65bd8439b609d6d4366bf1cb5",
  CRWV: "0x5f10a1c971b69e47e059e1dc91901b59b3fb49c3",
  GOOGL: "0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3",
  INTC: "0xc72b96e0e48ecd4dc75e1e45396e26300bc39681",
  META: "0xc0d6457c16cc70d6790dd43521c899c87ce02f35",
  MSFT: "0xe93237c50d904957cf27e7b1133b510c669c2e74",
  MU: "0xff080c8ce2e5feadaca0da81314ae59d232d4afd",
  NVDA: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec",
  ORCL: "0xb0992820e760d836549ba69bc7598b4af75dee03",
  PLTR: "0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a",
  SNDK: "0xb90a19ff0af67f7779aff50a882a9cff42446400",
  SPCX: "0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea",
  TSLA: "0x322f0929c4625ed5bad873c95208d54e1c003b2d",
  USAR: "0xd917b029c761d264c6a312bbbcda868658ef86a6",
  QQQ: "0xd5f3879160bc7c32ebb4dc785f8a4f505888de68",
  SGOV: "0x92fd66527192e3e61d4ddd13322aa222de86f9b5",
  SLV: "0x411efb0e7f985935daec3d4c3ebaea0d0ad7d89f",
  SPY: "0x117cc2133c37b721f49de2a7a74833232b3b4c0c",
  CUSO: "0xa30fa36db767ad9ed3f7a60fc79526fb4d56d344",
  WETH: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
  USDG: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
};
