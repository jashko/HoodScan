import { ethers } from "ethers";
import {
  EIP1967_IMPL_SLOT,
  RISKY_SELECTORS,
  TRANSFER_TOPIC,
  erc20Iface,
  npmIface,
} from "./abi.js";
import { CANONICAL_TOKENS, type Config } from "./config.js";
import type { BlockscoutLike } from "./blockscout.js";
import { isRevert, type ChainReader } from "./rpc.js";
import { Store } from "./store.js";
import type {
  SafetyCheck,
  SafetyReport,
  TokenMeta,
  TrackedToken,
  Verdict,
} from "./types.js";

const BASE_SCORE = 50;
const SINK = "0x000000000000000000000000000000000000dEaD";

function unknown(id: string, label: string, detail: string): SafetyCheck {
  return { id, label, status: "unknown", detail, scoreDelta: 0 };
}

export class SafetyEngine {
  constructor(
    private reader: ChainReader,
    private store: Store,
    private cfg: Config,
    private blockscout: BlockscoutLike | null = null,
  ) {}

  /** 1. Fake canonical ticker (AAPL/TSLA/... from a non-official address) → SCAM.
   *  Deterministic by construction: exact match against the official registry. */
  checkFakeStock(meta: TokenMeta): SafetyCheck | null {
    const sym = meta.symbol.toUpperCase().trim();
    const canonical = CANONICAL_TOKENS[sym];
    if (canonical && canonical !== meta.address) {
      return {
        id: "fake_stock",
        label: "Fake Stock Token",
        status: "fail",
        detail: `Symbol "${sym}" imitates the canonical Robinhood token ${canonical} — this contract is NOT it.`,
        scoreDelta: -100,
      };
    }
    return null;
  }

  /** 2. Honeypot simulation: impersonate the POOL via eth_call and try to
   *  transfer 1 wei of the token out. Blacklists/pauses/sell-blocks revert here. */
  async checkHoneypot(t: TrackedToken): Promise<SafetyCheck> {
    try {
      const data = erc20Iface.encodeFunctionData("transfer", [SINK, 1n]);
      await this.reader.call(t.meta.address, data, t.pool.address);
      return {
        id: "honeypot",
        label: "Sell simulation",
        status: "pass",
        detail: "Transfers out of the pool succeed — no transfer-level honeypot detected.",
        scoreDelta: +10,
      };
    } catch (e) {
      if (isRevert(e)) {
        return {
          id: "honeypot",
          label: "Sell simulation",
          status: "fail",
          detail:
            "Token transfers FROM THE POOL revert — classic honeypot/blacklist pattern. Selling may be impossible.",
          scoreDelta: -40,
        };
      }
      return unknown("honeypot", "Sell simulation", `Simulation unavailable: ${(e as Error).message}`);
    }
  }

  /** 3. Contract risk: upgradeable proxy + dangerous owner selectors in bytecode. */
  async checkContractRisk(t: TrackedToken): Promise<SafetyCheck> {
    try {
      const impl = await this.reader
        .getStorageAt(t.meta.address, EIP1967_IMPL_SLOT)
        .catch(() => ethers.ZeroHash);
      if (impl && impl !== ethers.ZeroHash) {
        return {
          id: "contract_risk",
          label: "Contract risk",
          status: "fail",
          detail: "Upgradeable proxy (EIP-1967): the owner can swap the token logic at any time.",
          scoreDelta: -15,
        };
      }
      const code = await this.reader.getCode(t.meta.address);
      if (!code || code === "0x") {
        return unknown("contract_risk", "Contract risk", "Bytecode not readable.");
      }
      const hits = Object.entries(RISKY_SELECTORS)
        .filter(([sel]) => code.includes(sel))
        .map(([, label]) => label);
      if (hits.length) {
        return {
          id: "contract_risk",
          label: "Contract risk",
          status: "warn",
          detail: `Owner-privilege functions in bytecode: ${hits.join("; ")}.`,
          scoreDelta: -10,
        };
      }
      return {
        id: "contract_risk",
        label: "Contract risk",
        status: "pass",
        detail: "No mint/blacklist/pause/limit selectors, not a proxy.",
        scoreDelta: +5,
      };
    } catch (e) {
      return unknown("contract_risk", "Contract risk", `Check failed: ${(e as Error).message}`);
    }
  }

  /** 4. Ownership: renounced → pass; active owner → warn. */
  async checkOwnership(t: TrackedToken): Promise<SafetyCheck> {
    try {
      const data = erc20Iface.encodeFunctionData("owner", []);
      const out = await this.reader.call(t.meta.address, data);
      const owner = String(
        erc20Iface.decodeFunctionResult("owner", out)[0],
      ).toLowerCase();
      if (owner === ethers.ZeroAddress || owner === SINK.toLowerCase()) {
        return {
          id: "ownership",
          label: "Ownership",
          status: "pass",
          detail: "Ownership renounced.",
          scoreDelta: +10,
        };
      }
      return {
        id: "ownership",
        label: "Ownership",
        status: "warn",
        detail: `Owner is active: ${owner}`,
        scoreDelta: -5,
      };
    } catch {
      return unknown("ownership", "Ownership", "No owner() — not Ownable or non-standard.");
    }
  }

  /** 5. LP lock heuristic via NonfungiblePositionManager (see README). */
  async checkLpLock(t: TrackedToken): Promise<SafetyCheck> {
    if (!this.cfg.npmAddress) {
      return unknown("lp_lock", "LP lock", "Position manager address not configured — set NPM_ADDRESS.");
    }
    try {
      const logs = await this.reader.getLogs({
        fromBlock: t.pool.createdBlock,
        toBlock: t.pool.createdBlock + 1000,
        address: this.cfg.npmAddress,
        topics: [TRANSFER_TOPIC, ethers.zeroPadValue(ethers.ZeroAddress, 32)],
      });
      const owners = new Set<string>();
      for (const log of logs.slice(0, 25)) {
        const tokenId = BigInt(log.topics[3]);
        const posData = npmIface.encodeFunctionData("positions", [tokenId]);
        const out = await this.reader.call(this.cfg.npmAddress, posData).catch(() => null);
        if (!out) continue;
        const pos = npmIface.decodeFunctionResult("positions", out);
        if (
          String(pos.token0).toLowerCase() !== t.pool.token0 ||
          String(pos.token1).toLowerCase() !== t.pool.token1 ||
          Number(pos.fee) !== t.pool.fee
        )
          continue;
        const ownData = npmIface.encodeFunctionData("ownerOf", [tokenId]);
        const ownOut = await this.reader.call(this.cfg.npmAddress, ownData).catch(() => null);
        if (!ownOut) continue;
        owners.add(String(npmIface.decodeFunctionResult("ownerOf", ownOut)[0]).toLowerCase());
      }
      if (!owners.size) {
        return unknown(
          "lp_lock",
          "LP lock",
          "No LP positions found near pool creation (non-NPM liquidity or out of scan window).",
        );
      }
      const unlocked = [...owners].filter((o) => !this.cfg.knownLockers.includes(o));
      if (!unlocked.length) {
        return {
          id: "lp_lock",
          label: "LP lock",
          status: "pass",
          detail: "All LP positions held by burn/locker addresses — liquidity cannot be pulled.",
          scoreDelta: +25,
        };
      }
      return {
        id: "lp_lock",
        label: "LP lock",
        status: "fail",
        detail: `LP position owner(s) can withdraw liquidity: ${unlocked.slice(0, 3).join(", ")}`,
        scoreDelta: -25,
      };
    } catch (e) {
      return unknown("lp_lock", "LP lock", `Check failed: ${(e as Error).message}`);
    }
  }

  /** 6. Serial deployer (from our index + Blockscout). */
  checkDeployer(deployer: string | null): SafetyCheck {
    if (!deployer) {
      return unknown("deployer", "Deployer history", "Deployer not resolved (Blockscout unavailable).");
    }
    const n = this.store.deployerStats(deployer)?.tokensCreated ?? 1;
    if (n <= 1)
      return {
        id: "deployer",
        label: "Deployer history",
        status: "pass",
        detail: "First token from this wallet in our index.",
        scoreDelta: +10,
      };
    if (n <= 3)
      return {
        id: "deployer",
        label: "Deployer history",
        status: "warn",
        detail: `Deployer created ${n} tokens.`,
        scoreDelta: 0,
      };
    return {
      id: "deployer",
      label: "Deployer history",
      status: "fail",
      detail: `Serial deployer: ${n} tokens from the same wallet.`,
      scoreDelta: -15,
    };
  }

  /** 7. Holder concentration via Blockscout (top-10 share, pool & lockers excluded). */
  async checkHolders(meta: TokenMeta, exclude: string[]): Promise<SafetyCheck> {
    const slice = this.blockscout
      ? await this.blockscout.getHolders(meta.address, exclude)
      : null;
    if (!slice || slice.topShare === null) {
      return unknown("holders", "Holder concentration", "Holder data unavailable.");
    }
    const pct = Math.round(slice.topShare * 100);
    if (slice.topShare < 0.3)
      return {
        id: "holders",
        label: "Holder concentration",
        status: "pass",
        detail: `Top-10 wallets hold ${pct}% (pool excluded).`,
        scoreDelta: +15,
      };
    if (slice.topShare <= 0.6)
      return {
        id: "holders",
        label: "Holder concentration",
        status: "warn",
        detail: `Top-10 wallets hold ${pct}%.`,
        scoreDelta: -5,
      };
    if (slice.topShare <= 0.85)
      return {
        id: "holders",
        label: "Holder concentration",
        status: "fail",
        detail: `Top-10 wallets hold ${pct}% — dump risk.`,
        scoreDelta: -20,
      };
    return {
      id: "holders",
      label: "Holder concentration",
      status: "fail",
      detail: `Top-10 wallets hold ${pct}% — extreme concentration.`,
      scoreDelta: -35,
    };
  }

  /** 8. Real liquidity: quote-token balance sitting in the pool. */
  async checkLiquidity(t: TrackedToken): Promise<SafetyCheck> {
    if (t.quote === "OTHER") {
      return {
        id: "liquidity",
        label: "Liquidity",
        status: "warn",
        detail: "Pool is not quoted in WETH/USDG.",
        scoreDelta: -5,
      };
    }
    try {
      const quoteAddr = t.quote === "WETH" ? this.cfg.weth : this.cfg.usdg;
      const data = erc20Iface.encodeFunctionData("balanceOf", [t.pool.address]);
      const out = await this.reader.call(quoteAddr, data);
      const bal = BigInt(erc20Iface.decodeFunctionResult("balanceOf", out)[0]);
      const decimals = t.quote === "WETH" ? 18 : 6;
      const human = Number(bal) / 10 ** decimals;
      t.liquidityQuote = human;
      const th = t.quote === "WETH" ? { lo: 0.5, hi: 5 } : { lo: 1500, hi: 15000 };
      if (human >= th.hi)
        return {
          id: "liquidity",
          label: "Liquidity",
          status: "pass",
          detail: `${human.toFixed(2)} ${t.quote} in pool.`,
          scoreDelta: +10,
        };
      if (human >= th.lo)
        return {
          id: "liquidity",
          label: "Liquidity",
          status: "warn",
          detail: `Thin liquidity: ${human.toFixed(2)} ${t.quote}.`,
          scoreDelta: 0,
        };
      return {
        id: "liquidity",
        label: "Liquidity",
        status: "fail",
        detail: `Dust liquidity: ${human.toFixed(4)} ${t.quote}.`,
        scoreDelta: -10,
      };
    } catch (e) {
      return unknown("liquidity", "Liquidity", `Check failed: ${(e as Error).message}`);
    }
  }

  private finalize(checks: SafetyCheck[]): SafetyReport {
    let score = BASE_SCORE;
    for (const c of checks) score += c.scoreDelta;
    score = Math.max(0, Math.min(100, score));

    const knownCount = checks.filter((c) => c.status !== "unknown").length;
    const confidence = checks.length
      ? Math.round((knownCount / checks.length) * 100) / 100
      : 0;

    const hasFail = checks.some((c) => c.status === "fail");
    const honeypotFail = checks.some((c) => c.id === "honeypot" && c.status === "fail");

    let verdict: Verdict;
    if (honeypotFail) {
      score = Math.min(score, 35);
      verdict = "RED";
    } else if (score < 40) {
      verdict = "RED";
    } else if (score >= 70 && !hasFail && confidence >= 0.5) {
      verdict = "GREEN";
    } else {
      verdict = "YELLOW";
    }

    return { score, verdict, confidence, checks, computedAt: Math.floor(Date.now() / 1000) };
  }

  /** Full scoring for indexed tokens (has a pool). */
  async score(t: TrackedToken): Promise<SafetyReport> {
    const fake = this.checkFakeStock(t.meta);
    if (fake) {
      return {
        score: 0,
        verdict: "SCAM",
        confidence: 1,
        checks: [fake],
        computedAt: Math.floor(Date.now() / 1000),
      };
    }

    const [honeypot, lp, holders, liq, risk, ownership] = await Promise.all([
      this.checkHoneypot(t),
      this.checkLpLock(t),
      this.checkHolders(t.meta, [t.pool.address, ...this.cfg.knownLockers]),
      this.checkLiquidity(t),
      this.checkContractRisk(t),
      this.checkOwnership(t),
    ]);
    const checks = [honeypot, lp, this.checkDeployer(t.deployer), holders, liq, risk, ownership];
    return this.finalize(checks);
  }

  /** On-demand check for ANY address (no pool required) — powers /api/check and TG /check. */
  async quickCheck(meta: TokenMeta, deployer: string | null): Promise<SafetyReport> {
    const fake = this.checkFakeStock(meta);
    if (fake) {
      return {
        score: 0,
        verdict: "SCAM",
        confidence: 1,
        checks: [fake],
        computedAt: Math.floor(Date.now() / 1000),
      };
    }
    const pseudo: TrackedToken = {
      meta,
      pool: {
        address: ethers.ZeroAddress,
        token0: meta.address,
        token1: ethers.ZeroAddress,
        fee: 0,
        createdBlock: 0,
        createdAt: 0,
        factory: ethers.ZeroAddress,
      },
      quote: "OTHER",
      deployer,
      firstSeenAt: 0,
      safety: null,
      priceQuote: null,
      liquidityQuote: null,
    };
    const [risk, ownership, holders] = await Promise.all([
      this.checkContractRisk(pseudo),
      this.checkOwnership(pseudo),
      this.checkHolders(meta, this.cfg.knownLockers),
    ]);
    const checks = [
      risk,
      ownership,
      this.checkDeployer(deployer),
      holders,
      unknown("honeypot", "Sell simulation", "Needs a known pool — token not in the index yet."),
      unknown("lp_lock", "LP lock", "Needs a known pool — token not in the index yet."),
    ];
    return this.finalize(checks);
  }
}
