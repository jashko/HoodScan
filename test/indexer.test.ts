import test from "node:test";
import assert from "node:assert/strict";
import { Indexer } from "../src/indexer.js";
import { MomentumTracker } from "../src/momentum.js";
import { Store } from "../src/store.js";
import {
  MockBlockscout,
  MockReader,
  WETH,
  poolCreatedLog,
  registerErc20,
  swapLog,
  testConfig,
} from "./helpers.js";

const TOKEN = "0x2222222222222222222222222222222222222222";
const POOL = "0x3333333333333333333333333333333333333333";
const DEPLOYER = "0x4444444444444444444444444444444444444444";

test("indexer decodes PoolCreated, classifies quote and stores token", async () => {
  const cfg = testConfig();
  const store = new Store();
  const reader = new MockReader();
  registerErc20(reader, TOKEN, {
    name: "Cash Cat Jr",
    symbol: "KITTEN",
    decimals: 18,
    totalSupply: 1_000_000n * 10n ** 18n,
  });
  const blockscout = new MockBlockscout(DEPLOYER, null);
  const idx = new Indexer(reader, store, cfg, blockscout);

  const log = poolCreatedLog(WETH, TOKEN, 10000, POOL, 100);
  const tracked = await idx.processLog(log);

  assert.ok(tracked, "token should be tracked");
  assert.equal(tracked!.meta.symbol, "KITTEN");
  assert.equal(tracked!.quote, "WETH");
  assert.equal(tracked!.pool.address, POOL);
  assert.equal(tracked!.pool.fee, 10000);
  assert.equal(tracked!.deployer, DEPLOYER);
  assert.equal(store.allTokens().length, 1);
  assert.equal(store.deployerStats(DEPLOYER)?.tokensCreated, 1);
});

test("indexer skips already-tracked token on second pool", async () => {
  const cfg = testConfig();
  const store = new Store();
  const reader = new MockReader();
  registerErc20(reader, TOKEN, {
    name: "X",
    symbol: "X",
    decimals: 18,
    totalSupply: 1n,
  });
  const idx = new Indexer(reader, store, cfg, null);

  const a = await idx.processLog(poolCreatedLog(WETH, TOKEN, 10000, POOL, 100));
  const b = await idx.processLog(
    poolCreatedLog(WETH, TOKEN, 3000, "0x5555555555555555555555555555555555555555", 101),
  );
  assert.ok(a);
  assert.equal(b, null, "duplicate token should be skipped");
  assert.equal(store.allTokens().length, 1);
});

test("swap events feed momentum: buys, volume, price", async () => {
  const cfg = testConfig({ logChunk: 200 });
  const store = new Store();
  const reader = new MockReader();
  registerErc20(reader, TOKEN, {
    name: "Cash Kitten",
    symbol: "KITTEN",
    decimals: 18,
    totalSupply: 10n ** 24n,
  });
  const tracker = new MomentumTracker();
  const idx = new Indexer(reader, store, cfg, null, {}, tracker);

  reader.pushLog(poolCreatedLog(WETH, TOKEN, 10000, POOL, 120));
  // user buys: pool receives 2 WETH (amount0 > 0), sends out 1000 tokens (amount1 < 0)
  reader.pushLog(swapLog(POOL, 2n * 10n ** 18n, -1000n * 10n ** 18n, 130));
  // user sells: pool pays out 1 WETH, receives 600 tokens
  reader.pushLog(swapLog(POOL, -(10n ** 18n), 600n * 10n ** 18n, 140));

  await idx.scanRange(100, 200);

  const stats = tracker.stats(TOKEN, 1_700_000_100);
  assert.ok(stats, "momentum stats exist");
  assert.equal(stats!.buys1h, 1);
  assert.equal(stats!.sells1h, 1);
  assert.equal(stats!.vol1h, 3); // 2 + 1 WETH
  assert.equal(stats!.buys5m, 1);
  const t = store.getToken(TOKEN)!;
  assert.ok(t.priceQuote && t.priceQuote > 0, "price updated from swap");
});

test("indexer scans ranges in chunks and reports found count", async () => {
  const cfg = testConfig({ logChunk: 50 });
  const store = new Store();
  const reader = new MockReader();
  registerErc20(reader, TOKEN, {
    name: "Y",
    symbol: "Y",
    decimals: 18,
    totalSupply: 1n,
  });
  reader.pushLog(poolCreatedLog(WETH, TOKEN, 10000, POOL, 120));
  const idx = new Indexer(reader, store, cfg, null);

  const found = await idx.scanRange(100, 200);
  assert.equal(found, 1);
  assert.equal(store.getLastBlock(), 200);
});
