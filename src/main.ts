import { loadConfig } from "./config.js";
import { Store } from "./store.js";
import { EthersChainReader } from "./rpc.js";
import { BlockscoutClient } from "./blockscout.js";
import { Indexer } from "./indexer.js";
import { SafetyEngine } from "./safety.js";
import { MomentumTracker } from "./momentum.js";
import { PaymentService } from "./payments.js";
import { TelegramAlerts } from "./telegram.js";
import { fetchPrice } from "./price.js";
import { createApi } from "./api.js";
import type { Order, QuickCheckResult } from "./types.js";

async function main() {
  const cfg = loadConfig();
  const store = Store.load(cfg.dataFile);
  const reader = new EthersChainReader(cfg.rpcUrl, cfg.chainId);
  const blockscout = new BlockscoutClient(cfg.blockscoutApi);
  const safety = new SafetyEngine(reader, store, cfg, blockscout);
  const momentum = new MomentumTracker();
  const payHooks: { onPaid?: (o: Order) => void } = {};
  const payments = new PaymentService(store, cfg, payHooks);
  const telegram = new TelegramAlerts(cfg, payments);

  const indexer = new Indexer(reader, store, cfg, blockscout, {}, momentum, payments);

  const quickCheck = async (address: string): Promise<QuickCheckResult> => {
    const meta = await indexer.fetchTokenMeta(address);
    const deployer = await blockscout.getCreator(address);
    const report = await safety.quickCheck(meta, deployer);
    return {
      meta,
      deployer,
      report,
      note: "Live scan (token has no indexed pool yet) — pool-dependent checks are marked unknown.",
    };
  };

  const { app, sse } = createApi(store, cfg, { tracker: momentum, quickCheck, payments });

  payHooks.onPaid = (o) => {
    sse.broadcast("order", { id: o.id, product: o.product, status: o.status });
    telegram.postOrderPaid(o).catch(() => {});
    store.persist();
  };

  // wire hooks now that sse exists
  indexer.setHooks({
    onNewToken: async (t) => {
      t.safety = await safety.score(t);
      t.priceQuote = await fetchPrice(reader, t, t.quote === "USDG" ? 6 : 18);
      store.upsertToken(t);
      sse.broadcast("token", { address: t.meta.address, symbol: t.meta.symbol, verdict: t.safety.verdict, score: t.safety.score });
      await telegram.postNewToken(t);
    },
  });

  app.listen(cfg.port, () => {
    console.log(`[api] HoodScan on http://localhost:${cfg.port} (chain ${cfg.chainId})`);
    console.log(`[api] telegram: channel ${telegram.channelEnabled() ? "ON" : "off"}, bot ${telegram.enabled() ? "ON" : "off"}`);
    console.log(`[api] payments: ${payments.enabled() ? `ON → ${cfg.treasuryAddress}` : "off (set TREASURY_ADDRESS)"}`);
  });

  if (telegram.enabled()) {
    telegram.runCommands(store, quickCheck).catch((e) => console.error("[telegram] bot loop died:", e));
  }

  // periodic re-score of recent tokens (holders/liquidity/momentum drift)
  setInterval(async () => {
    const recent = store
      .allTokens()
      .filter((t) => t.firstSeenAt > Date.now() / 1000 - 6 * 3600)
      .slice(0, 30);
    for (const t of recent) {
      try {
        t.safety = await safety.score(t);
        t.priceQuote = (await fetchPrice(reader, t, t.quote === "USDG" ? 6 : 18)) ?? t.priceQuote;
        store.upsertToken(t);
      } catch {
        /* soft fail */
      }
    }
    sse.broadcast("stats", store.stats());
    store.persist();
  }, 120_000);

  await indexer.runLive();
}

main().catch((e) => {
  console.error("fatal:", e);
  process.exit(1);
});
