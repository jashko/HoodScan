export type Verdict = "GREEN" | "YELLOW" | "RED" | "SCAM";

export interface TokenMeta {
  address: string;      // lowercase
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: string;  // raw bigint as string
}

export interface PoolInfo {
  address: string;      // lowercase
  token0: string;
  token1: string;
  fee: number;
  createdBlock: number;
  createdAt: number;    // unix seconds
  factory: string;      // emitter of PoolCreated
}

export interface MomentumStats {
  buys5m: number;
  sells5m: number;
  vol5m: number;        // quote units
  buys1h: number;
  sells1h: number;
  vol1h: number;
  change1h: number | null;   // % price change over the window
  lastTradeAt: number | null;
}

export interface TrackedToken {
  meta: TokenMeta;
  pool: PoolInfo;
  quote: "WETH" | "USDG" | "OTHER";
  deployer: string | null;
  firstSeenAt: number;
  safety: SafetyReport | null;
  priceQuote: number | null;
  liquidityQuote: number | null;
  momentum?: MomentumStats | null; // attached at read time, not persisted
}

export type CheckStatus = "pass" | "warn" | "fail" | "unknown";

export interface SafetyCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  scoreDelta: number;
}

export interface SafetyReport {
  score: number;         // 0..100
  verdict: Verdict;
  /** share of checks that returned a definite result (0..1) — data quality */
  confidence: number;
  checks: SafetyCheck[];
  computedAt: number;
}

export interface DeployerStats {
  address: string;
  tokensCreated: number;
  firstSeenAt: number;
}

export interface QuickCheckResult {
  meta: TokenMeta;
  deployer: string | null;
  report: SafetyReport;
  note: string;
}

/* ---------------- monetization ---------------- */

export type Product = "boost" | "promoted" | "pro";
export type PayCurrency = "USDG" | "WETH";
export type OrderStatus = "pending" | "paid" | "expired";

export interface TokenProfile {
  website?: string;
  telegram?: string;
  x?: string;
  description?: string;
  logoUrl?: string;
}

export interface Order {
  id: string;
  product: Product;
  status: OrderStatus;
  currency: PayCurrency;
  /** exact raw units the buyer must send (base price + unique nonce) */
  amountUnits: string;
  amountHuman: string;
  payTo: string;
  tokenAddress?: string;   // boost / promoted
  profile?: TokenProfile;  // boost
  createdAt: number;
  expiresAt: number;
  paidAt?: number;
  txHash?: string;
  /** issued on paid PRO orders */
  apiKey?: string;
}

export interface BoostInfo {
  tokenAddress: string;
  tier: "boost" | "promoted";
  until: number;
  profile?: TokenProfile;
  orderId: string;
}

export interface ApiKeyInfo {
  key: string;
  tier: "pro" | "team";
  until: number;
  orderId: string;
}
