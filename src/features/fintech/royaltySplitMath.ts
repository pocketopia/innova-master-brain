// Pure integer-cent marketplace royalty split & IRS 1099-K fee reconciliation utilities
export const DAILY_INVA_CLOSED_LOOP_CAP = 200_000; // $2,000.00/day FinCEN closed-loop prepaid ceiling
export const MIN_USD_ACH_PAYOUT_CENTS = 2_500;     // $25.00 minimum creator ACH payout
export const DEFAULT_KREATION_CREATOR_SPLIT_PCT = 80;

export interface RoyaltySplitBreakdown {
  grossCents: number;
  creatorSplitPct: number;
  creatorNetCents: number;
  platformFeeCents: number;
}

export interface CreatorTaxEntry {
  txId: string;
  createdAt: string;
  txType: string;
  grossCents: number;
  platformFeeCents: number;
  creatorNetCents: number;
  rail: "STRIPE_USD" | "INVA_SETTLED_USD";
  referenceId?: string;
}

export function clampCreatorSplitPct(rawPct: unknown, fallback = DEFAULT_KREATION_CREATOR_SPLIT_PCT): number {
  const n = Math.trunc(Number(rawPct));
  if (!Number.isFinite(n) || n < 10 || n > 95) return fallback;
  return n;
}

export function computeRoyaltySplit(
  grossCents: number,
  creatorSplitPct = DEFAULT_KREATION_CREATOR_SPLIT_PCT
): RoyaltySplitBreakdown {
  const gross = Math.max(0, Math.trunc(Number(grossCents) || 0));
  const pct = clampCreatorSplitPct(creatorSplitPct);
  const creatorNetCents = Math.floor((gross * pct) / 100);
  return { grossCents: gross, creatorSplitPct: pct, creatorNetCents, platformFeeCents: gross - creatorNetCents };
}

function csvEscape(v: unknown): string {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function formatCreator1099KCsv(params: {
  handle: string;
  walletAddress: string;
  taxYear: number;
  entries: CreatorTaxEntry[];
}): string {
  const header = [
    "TaxYear", "CreatorHandle", "WalletAddress", "TransactionId", "TimestampUTC",
    "Rail", "Type", "GrossSalesUSD", "PlatformFeeDeductedUSD", "NetCreatorRoyaltyUSD", "ReferenceId",
  ].join(",");

  const rows = params.entries.map((e) =>
    [
      params.taxYear, params.handle, params.walletAddress, e.txId, e.createdAt, e.rail, e.txType,
      (e.grossCents / 100).toFixed(2), (e.platformFeeCents / 100).toFixed(2),
      (e.creatorNetCents / 100).toFixed(2), e.referenceId || "",
    ].map(csvEscape).join(",")
  );

  const grossTot = params.entries.reduce((s, e) => s + e.grossCents, 0);
  const feeTot = params.entries.reduce((s, e) => s + e.platformFeeCents, 0);
  const netTot = params.entries.reduce((s, e) => s + e.creatorNetCents, 0);

  const totalRow = [
    params.taxYear, params.handle, params.walletAddress, "TOTAL_RECONCILIATION",
    new Date().toISOString(), "ALL_RAILS", "OBBBA_1099K_THRESHOLD_GT_20K_AND_200_TX",
    (grossTot / 100).toFixed(2), (feeTot / 100).toFixed(2), (netTot / 100).toFixed(2),
    `txCount=${params.entries.length}`,
  ].map(csvEscape).join(",");

  return [header, ...rows, totalRow].join("\n") + "\n";
}
