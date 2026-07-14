/**
 * Backfill the index from a past block to the chain head.
 *   START_BLOCK=2300000 npm run backfill
 * or: npm run backfill -- 2300000
 */
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { EthersChainReader } from "../src/rpc.js";
import { BlockscoutClient } from "../src/blockscout.js";
import { MomentumTracker } from "../src/momentum.js";
import { Indexer } from "../src/indexer.js";
import { SafetyEngine } from "../src/safety.js";

const cfg = loadConfig();
const argBlock = Number(process.argv[2] ?? NaN);
const from = Number.isFinite(argBlock)
  ? argBlock
  : cfg.startBlock === "latest"
    ? NaN
    : cfg.startBlock;

if (!Number.isFinite(from)) {
  console.error("Usage: npm run backfill -- <fromBlock>   (or set START_BLOCK in .env)");
  process.exit(1);
}

const store = Store.load(cfg.dataFile);
const reader = new EthersChainReader(cfg.rpcUrl, cfg.chainId);
const blockscout = new BlockscoutClient(cfg.blockscoutApi);
const momentum = new MomentumTracker();
const safety = new SafetyEngine(reader, store, cfg, blockscout);
const indexer = new Indexer(reader, store, cfg, blockscout, {}, momentum);

const head = await reader.getBlockNumber();
console.log(`Backfilling ${from} → ${head} (${head - from} blocks, chunk ${cfg.logChunk})…`);

const t0 = Date.now();
const found = await indexer.scanRange(from, head);
console.log(`Indexed ${found} tokens in ${((Date.now() - t0) / 1000).toFixed(1)}s. Scoring…`);

let scored = 0;
for (const t of store.allTokens()) {
  if (t.safety) continue;
  try {
    t.safety = await safety.score(t);
    store.upsertToken(t);
    scored++;
    if (scored % 25 === 0) {
      console.log(`  scored ${scored}…`);
      store.persist();
    }
  } catch {
    /* soft fail */
  }
}
store.persist();
console.log(`Done. ${found} new tokens, ${scored} scored. Store: ${cfg.dataFile}`);
