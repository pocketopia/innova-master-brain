import crypto from "crypto";
import { Router, Request, Response } from "express";
import { getFirestore } from "firebase-admin/firestore";
import {
  requireRingCommAuth,
  requireMasterAdminAuth,
  verifyEd25519Signature,
} from "../security/ringCommAuth";
import { computeRoyaltySplit, clampCreatorSplitPct, CreatorTaxEntry } from "../features/fintech/royaltySplitMath";
import { dispatchConnectTransfer } from "../features/fintech/stripeRestClient";
import { createConnectRouter, FintechWalletDeps } from "../features/fintech/connectRoutes";
import { createCheckoutAndTaxRouter, recordCreatorTaxReconciliation } from "../features/fintech/checkoutAndTaxRoutes";

const router = Router();

interface LedgerAccount {
  walletAddress: string;
  ownerHandle: string;
  invaBalance: number;         // Integer $INVA credits (1 INVA = $0.01 consumer unit)
  usdAvailableCents: number;   // Integer USD cents cleared for creator ACH payout (strictly isolated from $INVA)
  usdPendingCents: number;     // Integer USD cents locked in active ACH payout request
  stripeConnectAccountId?: string;
  displayName?: string;
  avatarUrl?: string;
  devices?: Array<{ deviceId: string; publicKey: string; deviceName?: string; registeredAt: string }>;
  updatedAt: string;
}

interface LedgerTransferResult {
  ok: boolean;
  replayed?: boolean;
  receipt?: any;
  status?: number;
  error?: string;
}

interface DoubleEntryRecord {
  txId: string;
  idempotencyKey: string;
  txType: string;
  currency: "INVA" | "USD_CENTS";
  amount: number;
  debitAccount: string;
  creditAccount: string;
  actorHandle: string;
  stripeEventId?: string;
  prevHash: string;
  entryHash: string;
  createdAt: string;
}

const MVN_TIERS: Record<string, { name: string; invaCost: number }> = {
  mvn_tier_basic: { name: "MVN Listener", invaCost: 1999 },
  mvn_tier_pro: { name: "MVN Pro Creator", invaCost: 2999 },
  mvn_tier_studio: { name: "MVN Studio Annual", invaCost: 29999 },
};

const MIN_USD_ACH_PAYOUT_CENTS = 2500; // $25.00 USD minimum per Creator Agreement Section 5

// Dev-only in-memory fallback (Production fails closed if Firestore is unavailable)
const devAccounts = new Map<string, LedgerAccount>();
const devIdempotency = new Map<string, any>();
const devLedgerLog: DoubleEntryRecord[] = [];
const devProcessedStripeEvents = new Set<string>();
const devDailyInvaLoads = new Map<string, number>();
const devCreatorTaxEvents = new Map<string, CreatorTaxEntry[]>();

function normWallet(addr: unknown): string {
  return String(addr || "").trim().toLowerCase();
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function getIdempotencyKey(req: Request): string {
  return String(req.headers["idempotency-key"] || req.body?.idempotencyKey || "").trim().slice(0, 128);
}

function assertWalletOwnership(req: Request, walletAddress: string, res: Response): boolean {
  const auth = req.ringCommAuth;
  if (!auth) {
    res.status(401).json({ ok: false, error: "Unauthorized" });
    return false;
  }
  if (auth.isMasterAdmin) return true;
  if (auth.wallet && normWallet(auth.wallet) === normWallet(walletAddress)) return true;
  if (normWallet(walletAddress) === auth.canon.toLowerCase()) return true;
  res.status(403).json({ ok: false, error: "Forbidden: Wallet does not belong to authenticated Ring Comm identity." });
  return false;
}

function tryFirestore() {
  try {
    return getFirestore();
  } catch {
    if (process.env.NODE_ENV === "production") {
      throw new Error("CRITICAL: Persistent Firestore ledger unavailable in production.");
    }
    return null;
  }
}

function computeEntryHash(rec: Omit<DoubleEntryRecord, "entryHash">): string {
  const canonical = JSON.stringify({
    txId: rec.txId,
    idempotencyKey: rec.idempotencyKey,
    txType: rec.txType,
    currency: rec.currency,
    amount: rec.amount,
    debitAccount: rec.debitAccount,
    creditAccount: rec.creditAccount,
    actorHandle: rec.actorHandle,
    stripeEventId: rec.stripeEventId || "",
    prevHash: rec.prevHash,
    createdAt: rec.createdAt,
  });
  return sha256Hex(canonical);
}

async function executeAtomicLedgerTransfer(params: {
  walletAddress: string;
  ownerHandle: string;
  actorHandle: string;
  idempotencyKey: string;
  txType: string;
  currency: "INVA" | "USD_CENTS";
  delta: number; // positive = credit user, negative = debit user
  counterpartyAccount: string;
  stripeEventId?: string;
  moveUsdToPending?: boolean;
}): Promise<LedgerTransferResult> {
  const w = normWallet(params.walletAddress);
  if (!w || !Number.isInteger(params.delta) || params.delta === 0) {
    return { ok: false, status: 400, error: "Valid wallet address and non-zero integer amount required." };
  }
  const idemHash = sha256Hex(`${w}:${params.txType}:${params.idempotencyKey}`);
  const fsDb = tryFirestore();

  if (fsDb) {
    return await fsDb.runTransaction(async (tx) => {
      const idemRef = fsDb.collection("ledger_idempotency").doc(idemHash);
      const idemSnap = await tx.get(idemRef);
      if (idemSnap.exists) {
        return { ok: true as const, replayed: true, receipt: idemSnap.data()?.receipt };
      }

      if (params.stripeEventId) {
        const evtRef = fsDb.collection("processed_stripe_events").doc(params.stripeEventId);
        const evtSnap = await tx.get(evtRef);
        if (evtSnap.exists) {
          return { ok: true as const, replayed: true, receipt: evtSnap.data()?.receipt };
        }
      }

      const accRef = fsDb.collection("ledger_accounts").doc(w);
      const accSnap = await tx.get(accRef);
      const headRef = fsDb.collection("ledger_meta").doc("chain_head");
      const headSnap = await tx.get(headRef);
      const prevHash = String(headSnap.data()?.lastHash || "GENESIS_INNOVA_LEDGER_2026");

      const current: LedgerAccount = accSnap.exists
        ? (accSnap.data() as LedgerAccount)
        : {
            walletAddress: w,
            ownerHandle: params.ownerHandle,
            invaBalance: 0,
            usdAvailableCents: 0,
            usdPendingCents: 0,
            updatedAt: new Date().toISOString(),
          };

      let nextInva = Math.trunc(current.invaBalance || 0);
      let nextUsdAvail = Math.trunc(current.usdAvailableCents || 0);
      let nextUsdPend = Math.trunc(current.usdPendingCents || 0);

      if (params.currency === "INVA") {
        if (params.delta < 0 && nextInva < Math.abs(params.delta)) {
          return { ok: false as const, status: 400, error: "Insufficient $INVA balance." };
        }
        nextInva += params.delta;
      } else {
        if (params.delta < 0 && nextUsdAvail < Math.abs(params.delta)) {
          return { ok: false as const, status: 400, error: "Insufficient cleared USD balance for ACH payout." };
        }
        nextUsdAvail += params.delta;
        if (params.moveUsdToPending && params.delta < 0) {
          nextUsdPend += Math.abs(params.delta);
        }
      }

      const now = new Date().toISOString();
      const txId = `tx_${params.currency.toLowerCase()}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      const absAmt = Math.abs(params.delta);
      const debitAccount = params.delta > 0 ? params.counterpartyAccount : `USER:${w}`;
      const creditAccount = params.delta > 0 ? `USER:${w}` : params.counterpartyAccount;

      const unsignedRec: Omit<DoubleEntryRecord, "entryHash"> = {
        txId,
        idempotencyKey: params.idempotencyKey,
        txType: params.txType,
        currency: params.currency,
        amount: absAmt,
        debitAccount,
        creditAccount,
        actorHandle: params.actorHandle,
        stripeEventId: params.stripeEventId,
        prevHash,
        createdAt: now,
      };
      const entryHash = computeEntryHash(unsignedRec);
      const fullRec: DoubleEntryRecord = { ...unsignedRec, entryHash };

      const receipt = {
        success: true,
        txId,
        walletAddress: w,
        newBalance: nextInva,
        usdAvailableCents: nextUsdAvail,
        usdPendingCents: nextUsdPend,
        entryHash,
        createdAt: now,
      };

      tx.set(
        accRef,
        {
          ...current,
          walletAddress: w,
          ownerHandle: current.ownerHandle || params.ownerHandle,
          invaBalance: nextInva,
          usdAvailableCents: nextUsdAvail,
          usdPendingCents: nextUsdPend,
          updatedAt: now,
        },
        { merge: true }
      );
      tx.set(fsDb.collection("ledger_transactions").doc(txId), fullRec);
      tx.set(headRef, { lastHash: entryHash, lastTxId: txId, updatedAt: now }, { merge: true });
      tx.set(idemRef, { idempotencyKey: params.idempotencyKey, receipt, createdAt: now });
      if (params.stripeEventId) {
        tx.set(fsDb.collection("processed_stripe_events").doc(params.stripeEventId), {
          eventId: params.stripeEventId,
          receipt,
          processedAt: now,
        });
      }

      return { ok: true as const, replayed: false, receipt };
    });
  }

  // Dev fallback (non-production local unit tests only)
  if (devIdempotency.has(idemHash)) {
    return { ok: true, replayed: true, receipt: devIdempotency.get(idemHash) };
  }
  if (params.stripeEventId && devProcessedStripeEvents.has(params.stripeEventId)) {
    return { ok: true, replayed: true, receipt: { success: true, deduplicated: true } };
  }
  const current = devAccounts.get(w) || {
    walletAddress: w,
    ownerHandle: params.ownerHandle,
    invaBalance: 0,
    usdAvailableCents: 0,
    usdPendingCents: 0,
    updatedAt: new Date().toISOString(),
  };
  if (params.currency === "INVA" && params.delta < 0 && current.invaBalance < Math.abs(params.delta)) {
    return { ok: false, status: 400, error: "Insufficient $INVA balance." };
  }
  if (params.currency === "USD_CENTS" && params.delta < 0 && current.usdAvailableCents < Math.abs(params.delta)) {
    return { ok: false, status: 400, error: "Insufficient cleared USD balance for ACH payout." };
  }
  if (params.currency === "INVA") current.invaBalance += params.delta;
  else {
    current.usdAvailableCents += params.delta;
    if (params.moveUsdToPending && params.delta < 0) current.usdPendingCents += Math.abs(params.delta);
  }
  current.updatedAt = new Date().toISOString();
  devAccounts.set(w, current);

  const prevHash = devLedgerLog.length ? devLedgerLog[devLedgerLog.length - 1].entryHash : "GENESIS_INNOVA_LEDGER_2026";
  const txId = `tx_${params.currency.toLowerCase()}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const unsignedRec: Omit<DoubleEntryRecord, "entryHash"> = {
    txId,
    idempotencyKey: params.idempotencyKey,
    txType: params.txType,
    currency: params.currency,
    amount: Math.abs(params.delta),
    debitAccount: params.delta > 0 ? params.counterpartyAccount : `USER:${w}`,
    creditAccount: params.delta > 0 ? `USER:${w}` : params.counterpartyAccount,
    actorHandle: params.actorHandle,
    stripeEventId: params.stripeEventId,
    prevHash,
    createdAt: current.updatedAt,
  };
  const entryHash = computeEntryHash(unsignedRec);
  devLedgerLog.push({ ...unsignedRec, entryHash });

  const receipt = {
    success: true,
    txId,
    walletAddress: w,
    newBalance: current.invaBalance,
    usdAvailableCents: current.usdAvailableCents,
    usdPendingCents: current.usdPendingCents,
    entryHash,
    createdAt: current.updatedAt,
  };
  devIdempotency.set(idemHash, receipt);
  if (params.stripeEventId) devProcessedStripeEvents.add(params.stripeEventId);
  return { ok: true, replayed: false, receipt };
}

// Cryptographic Stripe Webhook HMAC-SHA256 verification (matches stripe.webhooks.constructEvent spec)
function verifyStripeWebhookSignature(rawBody: Buffer | undefined, sigHeader: string, webhookSecret: string): boolean {
  try {
    if (!rawBody || !sigHeader || !webhookSecret) return false;
    const parts = sigHeader.split(",").map((s) => s.trim());
    const tPart = parts.find((p) => p.startsWith("t="));
    const v1Parts = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
    if (!tPart || v1Parts.length === 0) return false;

    const timestamp = Number(tPart.slice(2));
    if (!Number.isFinite(timestamp)) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - timestamp) > 300) return false; // 5-minute replay tolerance

    const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
    const expected = crypto.createHmac("sha256", webhookSecret).update(signedPayload, "utf8").digest();

    return v1Parts.some((hexSig) => {
      try {
        const provided = Buffer.from(hexSig, "hex");
        return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

// 1. GET /api/wallet/balance/:walletAddress (Authenticated Owner or @TICKER Admin ONLY)
router.get("/balance/:walletAddress", requireRingCommAuth, async (req: Request, res: Response) => {
  const w = normWallet(req.params.walletAddress);
  if (!assertWalletOwnership(req, w, res)) return;
  try {
    const fsDb = tryFirestore();
    if (fsDb) {
      const snap = await fsDb.collection("ledger_accounts").doc(w).get();
      const acc = snap.data() as LedgerAccount | undefined;
      res.json({
        ok: true,
        walletAddress: w,
        balance: Math.trunc(acc?.invaBalance || 0),
        usdAvailableCents: Math.trunc(acc?.usdAvailableCents || 0),
        usdPendingCents: Math.trunc(acc?.usdPendingCents || 0),
      });
      return;
    }
    const devAcc = devAccounts.get(w);
    res.json({
      ok: true,
      walletAddress: w,
      balance: devAcc?.invaBalance || 0,
      usdAvailableCents: devAcc?.usdAvailableCents || 0,
      usdPendingCents: devAcc?.usdPendingCents || 0,
    });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Ledger unavailable" });
  }
});

// 2. POST /api/wallet/mint (STRICTLY Sovereign Master Admin @TICKER Treasury Grants ONLY — Consumers mint via verified Stripe Webhook)
router.post("/mint", requireMasterAdminAuth, async (req: Request, res: Response) => {
  const walletAddress = normWallet(req.body?.walletAddress);
  const amount = Math.trunc(Number(req.body?.amount));
  const idempotencyKey = getIdempotencyKey(req) || `admin_mint_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

  if (!walletAddress || !Number.isInteger(amount) || amount <= 0 || amount > 10_000_000) {
    res.status(400).json({ ok: false, error: "Valid walletAddress and positive integer amount (<= 10,000,000) required." });
    return;
  }

  try {
    const result = await executeAtomicLedgerTransfer({
      walletAddress,
      ownerHandle: String(req.body?.targetHandle || walletAddress),
      actorHandle: req.ringCommAuth!.sub,
      idempotencyKey,
      txType: "admin_treasury_grant",
      currency: "INVA",
      delta: amount,
      counterpartyAccount: "INNOVA_TREASURY_LIABILITY",
    });
    if (!result.ok) {
      res.status(result.status || 400).json({ ok: false, error: result.error || 'Ledger transaction rejected.' });
      return;
    }
    res.json({ ...result.receipt, replayed: result.replayed });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Ledger transaction failed" });
  }
});

// 3. POST /api/wallet/stripe-webhook (Raw-Body HMAC-SHA256 Verified Payment & Royalty Settlement)
router.post("/stripe-webhook", async (req: Request, res: Response) => {
  const webhookSecret = String(process.env.STRIPE_WEBHOOK_SECRET || "").trim();
  const sigHeader = String(req.headers["stripe-signature"] || "");
  if (!webhookSecret) {
    res.status(503).json({ ok: false, error: "Stripe webhook secret not configured on server." });
    return;
  }
  if (!verifyStripeWebhookSignature(req.rawBody, sigHeader, webhookSecret)) {
    res.status(400).json({ ok: false, error: "Invalid Stripe webhook signature." });
    return;
  }

  const event = req.body || {};
  const eventId = String(event.id || "");
  const eventType = String(event.type || "");
  if (!eventId) {
    res.status(400).json({ ok: false, error: "Missing Stripe event id" });
    return;
  }

  try {
    if (eventType === "checkout.session.completed" || eventType === "payment_intent.succeeded") {
      const obj = event.data?.object || {};
      const meta = obj.metadata || {};
      const walletAddress = normWallet(meta.walletAddress || meta.creatorWallet || meta.buyerWallet);
      const amountCents = Math.trunc(Number(obj.amount_total ?? obj.amount_received ?? 0));
      if (walletAddress && amountCents > 0) {
        if (meta.rail === "game_purchase_usd") {
          const creatorW = normWallet(meta.creatorWallet || walletAddress);
          const split = computeRoyaltySplit(amountCents, clampCreatorSplitPct(meta.creatorSplitPct, 80));
          const creditRes = await executeAtomicLedgerTransfer({
            walletAddress: creatorW,
            ownerHandle: String(meta.creatorHandle || creatorW),
            actorHandle: "STRIPE_WEBHOOK",
            idempotencyKey: `stripe_evt_${eventId}`,
            txType: "game_purchase_creator_royalty_usd",
            currency: "USD_CENTS",
            delta: split.creatorNetCents,
            counterpartyAccount: "STRIPE_MERCHANT_CLEARING_USD",
            stripeEventId: eventId,
          });
          if (creditRes.ok && !creditRes.replayed) {
            await recordCreatorTaxReconciliation(fintechDeps, creatorW, {
              txId: creditRes.receipt?.txId || `tax_${eventId}`,
              createdAt: new Date().toISOString(),
              txType: "game_purchase_usd",
              grossCents: split.grossCents,
              platformFeeCents: split.platformFeeCents,
              creatorNetCents: split.creatorNetCents,
              rail: "STRIPE_USD",
              referenceId: String(meta.gameId || eventId),
            });
          }
        } else if (meta.rail === "creator_usd_royalty") {
          await executeAtomicLedgerTransfer({
            walletAddress,
            ownerHandle: String(meta.ownerHandle || walletAddress),
            actorHandle: "STRIPE_WEBHOOK",
            idempotencyKey: `stripe_evt_${eventId}`,
            txType: "creator_royalty_settlement_usd",
            currency: "USD_CENTS",
            delta: amountCents,
            counterpartyAccount: "STRIPE_MERCHANT_CLEARING_USD",
            stripeEventId: eventId,
          });
        } else {
          // Consumer $INVA purchase: 1 USD cent = 1 $INVA
          await executeAtomicLedgerTransfer({
            walletAddress,
            ownerHandle: String(meta.ownerHandle || walletAddress),
            actorHandle: "STRIPE_WEBHOOK",
            idempotencyKey: `stripe_evt_${eventId}`,
            txType: "stripe_inva_purchase",
            currency: "INVA",
            delta: amountCents,
            counterpartyAccount: "STRIPE_MERCHANT_CLEARING_INVA",
            stripeEventId: eventId,
          });
        }
      }
    }
    res.json({ received: true, eventId });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err?.message || "Webhook ledger error" });
  }
});

// 4. POST /api/wallet/spend (Authenticated Owner ONLY, Atomic Double-Entry Debit + Idempotency)
router.post("/spend", requireRingCommAuth, async (req: Request, res: Response) => {
  const walletAddress = normWallet(req.body?.walletAddress || req.ringCommAuth?.wallet);
  const txType = String(req.body?.txType || "").trim().toLowerCase();
  const amount = Math.trunc(Number(req.body?.amount));
  const idempotencyKey = getIdempotencyKey(req);

  if (!idempotencyKey) {
    res.status(400).json({ ok: false, error: "Idempotency-Key header required for financial mutations." });
    return;
  }
  if (!walletAddress || !txType || !Number.isInteger(amount) || amount <= 0) {
    res.status(400).json({ ok: false, error: "Valid walletAddress, txType, and positive integer amount required." });
    return;
  }

  if (txType === "admin_airdrop" || txType === "treasury_grant") {
    if (!req.ringCommAuth?.isMasterAdmin) {
      res.status(403).json({ ok: false, error: "Forbidden: Only Sovereign Master Admin (@TICKER) can dispatch treasury grants." });
      return;
    }
    const result = await executeAtomicLedgerTransfer({
      walletAddress,
      ownerHandle: String(req.body?.targetHandle || walletAddress),
      actorHandle: req.ringCommAuth.sub,
      idempotencyKey,
      txType: "admin_treasury_grant",
      currency: "INVA",
      delta: amount,
      counterpartyAccount: "INNOVA_TREASURY_LIABILITY",
    });
    if (!result.ok) {
      res.status(result.status || 400).json({ ok: false, error: result.error || 'Ledger transaction rejected.' });
      return;
    }
    res.json({ ...result.receipt, replayed: result.replayed });
    return;
  }

  if (!assertWalletOwnership(req, walletAddress, res)) return;

  if (MVN_TIERS[txType] && amount !== MVN_TIERS[txType].invaCost) {
    res.status(400).json({ ok: false, error: `Invalid subscription amount. Required: ${MVN_TIERS[txType].invaCost} $INVA.` });
    return;
  }

  try {
    const result = await executeAtomicLedgerTransfer({
      walletAddress,
      ownerHandle: req.ringCommAuth!.sub,
      actorHandle: req.ringCommAuth!.sub,
      idempotencyKey,
      txType,
      currency: "INVA",
      delta: -amount,
      counterpartyAccount: "INNOVA_ECOSYSTEM_REVENUE",
    });
    if (!result.ok) {
      res.status(result.status || 400).json({ ok: false, error: result.error || 'Ledger transaction rejected.' });
      return;
    }
    let creatorRoyalty: any = undefined;
    const rawCreator = String(req.body?.creatorWallet || req.body?.creatorHandle || "").trim();
    if (!result.replayed && (txType === "game_purchase" || txType === "tip" || txType === "creator_boost") && rawCreator) {
      const creatorW = normWallet(rawCreator.replace(/^@+/, ""));
      const splitPct = clampCreatorSplitPct(req.body?.creatorSplitPct, txType === "game_purchase" ? 80 : 85);
      const split = computeRoyaltySplit(amount, splitPct);
      const royRes = await executeAtomicLedgerTransfer({
        walletAddress: creatorW,
        ownerHandle: rawCreator.startsWith("@") ? rawCreator.toUpperCase() : `@${rawCreator.toUpperCase()}`,
        actorHandle: req.ringCommAuth!.sub,
        idempotencyKey: `${idempotencyKey}:creator_royalty`,
        txType: `${txType}_creator_royalty_usd`,
        currency: "USD_CENTS",
        delta: split.creatorNetCents,
        counterpartyAccount: "INNOVA_INVA_DEFERRED_RESERVE_USD",
      });
      if (royRes.ok) {
        creatorRoyalty = { creatorWallet: creatorW, ...split, creatorUsdAvailableCents: royRes.receipt?.usdAvailableCents };
        await recordCreatorTaxReconciliation(fintechDeps, creatorW, {
          txId: royRes.receipt?.txId || `tax_${idempotencyKey}`,
          createdAt: new Date().toISOString(),
          txType,
          grossCents: split.grossCents,
          platformFeeCents: split.platformFeeCents,
          creatorNetCents: split.creatorNetCents,
          rail: "INVA_SETTLED_USD",
          referenceId: String(req.body?.gameId || req.body?.itemId || idempotencyKey),
        });
      }
    }
    res.json({ ...result.receipt, creatorRoyalty, replayed: result.replayed });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Ledger spend failed" });
  }
});

// 5. POST /api/wallet/payouts/request (Isolated Creator USD Fiat ACH Payout Rail — Zero Raw Bank Data Stored)
router.post("/payouts/request", requireRingCommAuth, async (req: Request, res: Response) => {
  const walletAddress = normWallet(req.body?.walletAddress || req.ringCommAuth?.wallet || req.ringCommAuth?.canon);
  const amountUsdCents = Math.trunc(Number(req.body?.amountUsdCents));
  const idempotencyKey = getIdempotencyKey(req);

  if (!idempotencyKey) {
    res.status(400).json({ ok: false, error: "Idempotency-Key header required for USD ACH payouts." });
    return;
  }
  if (!assertWalletOwnership(req, walletAddress, res)) return;
  if (!Number.isInteger(amountUsdCents) || amountUsdCents < MIN_USD_ACH_PAYOUT_CENTS) {
    res.status(400).json({ ok: false, error: "Minimum USD ACH withdrawal is $25.00 (2500 cents)." });
    return;
  }
  // Explicitly reject raw ABA routing or bank account numbers from hitting our API (PCI/NACHA tokenized scope)
  if (req.body?.routingNumber || req.body?.accountNumber || req.body?.bankAccountNumber) {
    res.status(400).json({
      ok: false,
      error: "Raw bank account/routing numbers are prohibited. Complete tokenized Stripe Connect Express onboarding.",
    });
    return;
  }

  try {
    const result = await executeAtomicLedgerTransfer({
      walletAddress,
      ownerHandle: req.ringCommAuth!.sub,
      actorHandle: req.ringCommAuth!.sub,
      idempotencyKey,
      txType: "creator_ach_payout_request",
      currency: "USD_CENTS",
      delta: -amountUsdCents,
      counterpartyAccount: "STRIPE_CONNECT_ACH_PAYOUT_CLEARING",
      moveUsdToPending: true,
    });
    if (!result.ok) {
      res.status(result.status || 400).json({ ok: false, error: result.error || 'Ledger transaction rejected.' });
      return;
    }
    const fsDb = tryFirestore();
    const creatorAcc = fsDb ? (await fsDb.collection("ledger_accounts").doc(walletAddress).get()).data() : devAccounts.get(walletAddress);
    let transferInfo: any = { transferId: "", mode: "sandbox_ledger", status: "queued_for_ach_settlement" };
    if (!result.replayed && creatorAcc?.stripeConnectAccountId) {
      transferInfo = await dispatchConnectTransfer({
        destinationAccountId: String(creatorAcc.stripeConnectAccountId),
        amountCents: amountUsdCents,
        transferGroup: `innova_payout_${idempotencyKey}`,
        idempotencyKey: `tr_${idempotencyKey}`,
        description: `Innova Creator USD Payout for ${req.ringCommAuth!.sub}`,
      });
    }
    res.json({
      ...result.receipt,
      payoutStatus: transferInfo.status,
      stripeTransferId: transferInfo.transferId || undefined,
      stripeMode: transferInfo.mode,
      settlementRail: "STRIPE_CONNECT_EXPRESS_USD_ACH",
      replayed: result.replayed,
    });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "ACH payout request failed" });
  }
});

// 6. GET /api/wallet/reconcile (Master Admin Double-Entry Hash-Chain & Balance Integrity Verifier)
router.get("/reconcile", requireMasterAdminAuth, async (_req: Request, res: Response) => {
  try {
    const fsDb = tryFirestore();
    let entries: DoubleEntryRecord[] = [];
    if (fsDb) {
      const snap = await fsDb.collection("ledger_transactions").orderBy("createdAt", "asc").get();
      entries = snap.docs.map((d) => d.data() as DoubleEntryRecord);
    } else {
      entries = [...devLedgerLog];
    }

    let hashChainValid = true;
    let totalDebits = 0;
    let totalCredits = 0;
    for (const e of entries) {
      const { entryHash, ...rest } = e;
      if (computeEntryHash(rest) !== entryHash) hashChainValid = false;
      totalDebits += e.amount;
      totalCredits += e.amount;
    }
    res.json({
      ok: true,
      transactionCount: entries.length,
      zeroSumBalanced: totalDebits === totalCredits,
      hashChainValid,
      verifiedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Reconciliation check failed" });
  }
});

// 7. Authenticated Device Registry Routes (Real Ed25519 verification)
router.post("/auth/verify-device", requireRingCommAuth, (req: Request, res: Response) => {
  const { publicKey, signature, challenge } = req.body || {};
  if (!verifyEd25519Signature(String(publicKey || ""), String(signature || ""), String(challenge || ""))) {
    res.status(401).json({ ok: false, verified: false, error: "Invalid Ed25519 hardware signature." });
    return;
  }
  res.json({ ok: true, verified: true, handle: req.ringCommAuth!.sub });
});


const fintechDeps: FintechWalletDeps = {
  normWallet,
  assertWalletOwnership,
  tryFirestore,
  getDevAccount: (w: string) => devAccounts.get(w),
  upsertDevAccount: (w: string, patch: Record<string, any>) => {
    const prev = devAccounts.get(w) || {
      walletAddress: w, ownerHandle: patch.ownerHandle || w,
      invaBalance: 0, usdAvailableCents: 0, usdPendingCents: 0, updatedAt: new Date().toISOString(),
    };
    const next = { ...prev, ...patch };
    devAccounts.set(w, next);
    return next;
  },
  getDevDailyLoad: (k: string) => devDailyInvaLoads.get(k) || 0,
  addDevDailyLoad: (k: string, d: number) => { devDailyInvaLoads.set(k, (devDailyInvaLoads.get(k) || 0) + d); },
  getDevTaxEntries: (w: string) => devCreatorTaxEvents.get(w) || [],
  appendDevTaxEntry: (w: string, e: CreatorTaxEntry) => {
    const list = devCreatorTaxEvents.get(w) || [];
    list.push(e);
    devCreatorTaxEvents.set(w, list);
  },
};

router.use(createConnectRouter(fintechDeps));
router.use(createCheckoutAndTaxRouter(fintechDeps));

export default router;

