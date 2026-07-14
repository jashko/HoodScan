import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { PaymentService, PRICES } from "../src/payments.js";
import { Store } from "../src/store.js";
import { testConfig } from "./helpers.js";

const TREASURY = "0x00000000000000000000000000000000000bEEF0";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const TOKEN = "0x2222222222222222222222222222222222222222";

function svc(overrides = {}) {
  const store = new Store();
  const cfg = testConfig({ treasuryAddress: TREASURY, usdg: USDG, weth: WETH, ...overrides });
  const paid: string[] = [];
  const p = new PaymentService(store, cfg, { onPaid: (o) => paid.push(o.id) });
  return { store, cfg, p, paid };
}

test("payments disabled without treasury", () => {
  const { p } = svc({ treasuryAddress: null });
  assert.equal(p.enabled(), false);
  assert.throws(() => p.createOrder("pro", "USDG"), /disabled/);
});

test("PRO order: unique USDG amount, 6 decimals, base price preserved", () => {
  const { p } = svc();
  const o = p.createOrder("pro", "USDG");
  assert.equal(o.product, "pro");
  assert.equal(o.currency, "USDG");
  assert.equal(o.payTo, TREASURY);
  // base 19 USDG = 19_000000 units + small nonce
  const units = BigInt(o.amountUnits);
  assert.ok(units >= 19_000000n && units < 19_100000n, `got ${units}`);
  assert.equal(o.status, "pending");
});

test("two orders get distinct amounts (nonce)", () => {
  const { p } = svc();
  const a = p.createOrder("pro", "USDG");
  const b = p.createOrder("pro", "USDG");
  assert.notEqual(a.amountUnits, b.amountUnits);
});

test("boost requires valid token address", () => {
  const { p } = svc();
  assert.throws(() => p.createOrder("boost", "USDG", "notanaddress"), /valid tokenAddress/);
  const o = p.createOrder("boost", "USDG", TOKEN);
  assert.equal(o.tokenAddress, TOKEN);
});

test("profile is sanitized: scripts stripped, http-only links", () => {
  const { p } = svc();
  const o = p.createOrder("boost", "USDG", TOKEN, {
    website: "javascript:alert(1)",
    telegram: "@safe_handle",
    x: "<script>evil</script>handle",
    description: "hi <img src=x onerror=alert(1)>",
  });
  assert.equal(o.profile?.website, undefined); // non-http dropped
  assert.equal(o.profile?.telegram, "@safe_handle");
  assert.ok(!o.profile?.x?.includes("<"));
  assert.ok(!o.profile?.description?.includes("<"));
});

test("settle marks paid on EXACT amount match and activates PRO key", () => {
  const { store, p, paid } = svc();
  const o = p.createOrder("pro", "USDG");
  const wrong = p.settle(USDG, BigInt(o.amountUnits) + 1n, "0xtx1");
  assert.equal(wrong, null, "off-by-one must not settle");

  const ok = p.settle(USDG, BigInt(o.amountUnits), "0xtx2");
  assert.ok(ok);
  assert.equal(ok!.status, "paid");
  assert.equal(ok!.txHash, "0xtx2");
  assert.ok(ok!.apiKey && ok!.apiKey.startsWith("hs_"));
  assert.deepEqual(paid, [o.id]);

  const key = store.getApiKey(ok!.apiKey!);
  assert.equal(key?.tier, "pro");
});

test("settle wrong currency does not match", () => {
  const { p } = svc();
  const o = p.createOrder("pro", "USDG");
  const res = p.settle(WETH, BigInt(o.amountUnits), "0xtx");
  assert.equal(res, null);
});

test("boost activates on payment and shows on the token", () => {
  const { store, p } = svc();
  const o = p.createOrder("boost", "USDG", TOKEN, { telegram: "@team" });
  p.settle(USDG, BigInt(o.amountUnits), "0xtx");
  const boost = store.getBoost(TOKEN);
  assert.ok(boost);
  assert.equal(boost!.tier, "boost");
  assert.equal(boost!.profile?.telegram, "@team");
  assert.ok(boost!.until > Math.floor(Date.now() / 1000));
});

test("expired order is not settled", () => {
  const { store, p } = svc();
  const o = p.createOrder("pro", "USDG");
  o.expiresAt = Math.floor(Date.now() / 1000) - 10;
  store.putOrder(o);
  const res = p.settle(USDG, BigInt(o.amountUnits), "0xtx");
  assert.equal(res, null);
});

test("scanChunk settles from a Transfer log to treasury", async () => {
  const { store, p } = svc();
  const o = p.createOrder("pro", "USDG");
  const reader = {
    async getLogs() {
      return [
        {
          address: USDG,
          topics: [
            ethers.id("Transfer(address,address,uint256)"),
            ethers.zeroPadValue("0x00000000000000000000000000000000000000ab", 32),
            ethers.zeroPadValue(TREASURY, 32),
          ],
          data: ethers.toBeHex(BigInt(o.amountUnits), 32),
          blockNumber: 10,
          transactionHash: "0xdeadbeef",
        },
      ];
    },
  } as any;
  await p.scanChunk(reader, 1, 100);
  assert.equal(store.getOrder(o.id)?.status, "paid");
  assert.equal(store.getOrder(o.id)?.txHash, "0xdeadbeef");
});

test("all product prices are positive and dated", () => {
  for (const k of ["boost", "promoted", "pro"] as const) {
    assert.ok(PRICES[k].usdg > 0 && PRICES[k].weth > 0 && PRICES[k].days > 0);
  }
});
