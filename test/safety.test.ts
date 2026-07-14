import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { SafetyEngine } from "../src/safety.js";
import { Store } from "../src/store.js";
import { EIP1967_IMPL_SLOT, TRANSFER_TOPIC, erc20Iface } from "../src/abi.js";
import { CANONICAL_TOKENS } from "../src/config.js";
import type { TrackedToken } from "../src/types.js";
import {
  LOCKER,
  MockBlockscout,
  MockReader,
  NPM,
  WETH,
  registerHealthyContract,
  registerNpmPosition,
  testConfig,
} from "./helpers.js";

const TOKEN = "0x2222222222222222222222222222222222222222";
const POOL = "0x3333333333333333333333333333333333333333";
const DEPLOYER = "0x4444444444444444444444444444444444444444";
const RUGGER = "0x6666666666666666666666666666666666666666";

function tracked(overrides: Partial<TrackedToken> = {}): TrackedToken {
  return {
    meta: {
      address: TOKEN,
      name: "Cash Cat Jr",
      symbol: "KITTEN",
      decimals: 18,
      totalSupply: "1000000000000000000000000",
    },
    pool: {
      address: POOL,
      token0: WETH,
      token1: TOKEN,
      fee: 10000,
      createdBlock: 100,
      createdAt: 1_700_000_000,
      factory: "0xfac70fac70fac70fac70fac70fac70fac70fac70",
    },
    quote: "WETH",
    deployer: DEPLOYER,
    firstSeenAt: 1_700_000_000,
    safety: null,
    priceQuote: null,
    liquidityQuote: null,
    ...overrides,
  };
}

function mintLog(tokenId: bigint, blockNumber: number) {
  return {
    address: NPM,
    topics: [
      TRANSFER_TOPIC,
      ethers.zeroPadValue(ethers.ZeroAddress, 32),
      ethers.zeroPadValue(LOCKER, 32),
      ethers.toBeHex(tokenId, 32),
    ],
    data: "0x",
    blockNumber,
    transactionHash: "0x" + "cd".repeat(32),
  };
}

function setPoolWethBalance(reader: MockReader, wei: bigint) {
  reader.onCall(
    WETH,
    erc20Iface.encodeFunctionData("balanceOf", [POOL]),
    erc20Iface.encodeFunctionResult("balanceOf", [wei]),
  );
}

test("fake canonical ticker from wrong address => SCAM with full confidence", async () => {
  const cfg = testConfig();
  const engine = new SafetyEngine(new MockReader(), new Store(), cfg, null);
  const t = tracked({
    meta: { address: "0x9999999999999999999999999999999999999999", name: "Tesla", symbol: "TSLA", decimals: 18, totalSupply: "1" },
  });
  const report = await engine.score(t);
  assert.equal(report.verdict, "SCAM");
  assert.equal(report.score, 0);
  assert.equal(report.confidence, 1);
  assert.equal(report.checks[0].id, "fake_stock");
});

test("canonical token itself is NOT flagged as fake", async () => {
  const cfg = testConfig({ npmAddress: null });
  const reader = new MockReader();
  setPoolWethBalance(reader, 10n * 10n ** 18n);
  const engine = new SafetyEngine(reader, new Store(), cfg, null);
  const t = tracked({
    meta: { address: CANONICAL_TOKENS.TSLA, name: "Tesla Stock Token", symbol: "TSLA", decimals: 18, totalSupply: "1" },
  });
  const report = await engine.score(t);
  assert.notEqual(report.verdict, "SCAM");
});

test("all-clear token => GREEN 100 with high confidence", async () => {
  const cfg = testConfig();
  const store = new Store();
  store.recordDeployer(DEPLOYER, 1);
  const reader = new MockReader();
  reader.pushLog(mintLog(7n, 105));
  registerNpmPosition(reader, 7n, { token0: WETH, token1: TOKEN, fee: 10000 }, LOCKER);
  setPoolWethBalance(reader, 10n * 10n ** 18n);
  registerHealthyContract(reader, TOKEN, POOL);
  const blockscout = new MockBlockscout(DEPLOYER, { topShare: 0.2, holdersCount: 500 });
  const engine = new SafetyEngine(reader, store, cfg, blockscout);

  const report = await engine.score(tracked());
  assert.equal(report.verdict, "GREEN");
  assert.equal(report.score, 100);
  assert.equal(report.confidence, 1);
  assert.equal(report.checks.length, 7);
  assert.ok(report.checks.every((c) => c.status !== "fail"));
});

test("honeypot revert forces RED even when everything else is clean", async () => {
  const cfg = testConfig();
  const store = new Store();
  store.recordDeployer(DEPLOYER, 1);
  const reader = new MockReader();
  reader.pushLog(mintLog(7n, 105));
  registerNpmPosition(reader, 7n, { token0: WETH, token1: TOKEN, fee: 10000 }, LOCKER);
  setPoolWethBalance(reader, 10n * 10n ** 18n);
  registerHealthyContract(reader, TOKEN, POOL);
  // override: transfers from the pool revert
  reader.onCall(
    TOKEN,
    erc20Iface.encodeFunctionData("transfer", ["0x000000000000000000000000000000000000dEaD", 1n]),
    new Error("execution reverted: BLACKLISTED"),
    POOL,
  );
  const blockscout = new MockBlockscout(DEPLOYER, { topShare: 0.2, holdersCount: 500 });
  const engine = new SafetyEngine(reader, store, cfg, blockscout);

  const report = await engine.score(tracked());
  assert.equal(report.verdict, "RED");
  assert.ok(report.score <= 35);
  const hp = report.checks.find((c) => c.id === "honeypot");
  assert.equal(hp?.status, "fail");
});

test("EIP-1967 proxy is flagged as contract risk", async () => {
  const cfg = testConfig({ npmAddress: null });
  const reader = new MockReader();
  setPoolWethBalance(reader, 10n * 10n ** 18n);
  reader.onStorage(TOKEN, EIP1967_IMPL_SLOT, "0x" + "11".repeat(32));
  const engine = new SafetyEngine(reader, new Store(), cfg, null);

  const report = await engine.score(tracked());
  const risk = report.checks.find((c) => c.id === "contract_risk");
  assert.equal(risk?.status, "fail");
  assert.ok(risk!.detail.toLowerCase().includes("proxy"));
});

test("risky selectors in bytecode => warn with named functions", async () => {
  const cfg = testConfig({ npmAddress: null });
  const reader = new MockReader();
  setPoolWethBalance(reader, 10n * 10n ** 18n);
  reader.onCode(TOKEN, "0x600160015540c10f19f9f92be4"); // contains mint + blacklist selectors
  const engine = new SafetyEngine(reader, new Store(), cfg, null);

  const report = await engine.score(tracked());
  const risk = report.checks.find((c) => c.id === "contract_risk");
  assert.equal(risk?.status, "warn");
  assert.ok(risk!.detail.includes("mint"));
});

test("unlocked LP + serial deployer + concentrated holders + dust => RED 0", async () => {
  const cfg = testConfig();
  const store = new Store();
  for (let i = 0; i < 5; i++) store.recordDeployer(RUGGER, i);
  const reader = new MockReader();
  reader.pushLog(mintLog(9n, 106));
  registerNpmPosition(reader, 9n, { token0: WETH, token1: TOKEN, fee: 10000 }, RUGGER);
  setPoolWethBalance(reader, 10n ** 16n);
  const blockscout = new MockBlockscout(RUGGER, { topShare: 0.92, holdersCount: 12 });
  const engine = new SafetyEngine(reader, store, cfg, blockscout);

  const report = await engine.score(tracked({ deployer: RUGGER }));
  assert.equal(report.verdict, "RED");
  assert.equal(report.score, 0);
});

test("missing NPM config degrades to unknown, not crash; verdict YELLOW on low confidence", async () => {
  const cfg = testConfig({ npmAddress: null });
  const reader = new MockReader();
  setPoolWethBalance(reader, 10n * 10n ** 18n);
  const engine = new SafetyEngine(reader, new Store(), cfg, null);
  const report = await engine.score(tracked());
  const lp = report.checks.find((c) => c.id === "lp_lock");
  assert.equal(lp?.status, "unknown");
  assert.equal(report.verdict, "YELLOW"); // score 70 but confidence too low for GREEN
  assert.ok(report.confidence < 0.5);
});

test("quickCheck works without a pool and marks pool checks unknown", async () => {
  const cfg = testConfig();
  const reader = new MockReader();
  reader.onCode(TOKEN, "0x600160015d");
  const blockscout = new MockBlockscout(DEPLOYER, { topShare: 0.25, holdersCount: 100 });
  const engine = new SafetyEngine(reader, new Store(), cfg, blockscout);

  const report = await engine.quickCheck(
    { address: TOKEN, name: "X", symbol: "X", decimals: 18, totalSupply: "1" },
    DEPLOYER,
  );
  assert.ok(report.checks.find((c) => c.id === "honeypot")?.status === "unknown");
  assert.ok(report.checks.find((c) => c.id === "lp_lock")?.status === "unknown");
  assert.ok(report.score > 0);
});
