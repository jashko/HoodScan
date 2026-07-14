/**
 * Smoke test against the REAL chain. Run on a machine with internet:
 *   npm run smoke
 * Verifies: RPC reachable, chain id, latest block, recent PoolCreated events.
 */
import { loadConfig } from "../src/config.js";
import { EthersChainReader } from "../src/rpc.js";
import { POOL_CREATED_TOPIC } from "../src/abi.js";
import { Indexer } from "../src/indexer.js";
import { Store } from "../src/store.js";

const cfg = loadConfig();
const reader = new EthersChainReader(cfg.rpcUrl, cfg.chainId);

const head = await reader.getBlockNumber();
console.log(`RPC OK: ${cfg.rpcUrl}`);
console.log(`Latest block: ${head}`);

const span = 5000;
const logs = await reader.getLogs({
  fromBlock: Math.max(0, head - span),
  toBlock: head,
  topics: [POOL_CREATED_TOPIC],
});
console.log(`PoolCreated events in last ${span} blocks: ${logs.length}`);

const store = new Store();
const idx = new Indexer(reader, store, cfg, null, {});
for (const log of logs.slice(-5)) {
  const t = await idx.processLog(log);
  if (t) console.log(` · ${t.meta.symbol.padEnd(10)} ${t.meta.address} quote=${t.quote} factory=${t.pool.factory}`);
}
console.log("Smoke OK.");
