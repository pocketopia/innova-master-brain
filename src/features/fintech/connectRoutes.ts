import { Router, Request, Response } from "express";
import { getFirestore } from "firebase-admin/firestore";
import { requireRingCommAuth, isAllowedInnovaOrigin } from "../../security/ringCommAuth";
import { DAILY_INVA_CLOSED_LOOP_CAP, CreatorTaxEntry } from "./royaltySplitMath";
import {
  isStripeConfigured,
  createOrResumeExpressAccount,
  retrieveExpressAccountStatus,
  createExpressDashboardLoginLink,
} from "./stripeRestClient";

export interface FintechWalletDeps {
  normWallet: (v: unknown) => string;
  assertWalletOwnership: (req: Request, walletAddress: string, res: Response) => boolean;
  tryFirestore: () => ReturnType<typeof getFirestore> | null;
  getDevAccount: (wallet: string) => any;
  upsertDevAccount: (wallet: string, patch: Record<string, any>) => any;
  getDevDailyLoad: (dayKey: string) => number;
  addDevDailyLoad: (dayKey: string, deltaInva: number) => void;
  getDevTaxEntries: (wallet: string) => CreatorTaxEntry[];
  appendDevTaxEntry: (wallet: string, entry: CreatorTaxEntry) => void;
}

export function validateSafeReturnUrl(raw: unknown, fallback: string): string {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if ((u.protocol === "https:" || (local && u.protocol === "http:")) && isAllowedInnovaOrigin(u.origin)) {
      return u.toString();
    }
  } catch {}
  return fallback;
}

export function createConnectRouter(deps: FintechWalletDeps): Router {
  const sub = Router();

  sub.get("/connect/status", requireRingCommAuth, async (req: Request, res: Response) => {
    const w = deps.normWallet(req.query.walletAddress || req.ringCommAuth?.wallet || req.ringCommAuth?.canon);
    if (!deps.assertWalletOwnership(req, w, res)) return;
    try {
      const fsDb = deps.tryFirestore();
      const acc: any = fsDb
        ? (await fsDb.collection("ledger_accounts").doc(w).get()).data() || null
        : deps.getDevAccount(w);

      let connectState: any = null;
      if (acc?.stripeConnectAccountId) {
        connectState = await retrieveExpressAccountStatus(acc.stripeConnectAccountId);
        if (fsDb) {
          await fsDb.collection("ledger_accounts").doc(w).set(
            {
              stripeChargesEnabled: connectState.chargesEnabled,
              stripePayoutsEnabled: connectState.payoutsEnabled,
              bankName: connectState.bankName || acc.bankName || "",
              bankLast4: connectState.bankLast4 || acc.bankLast4 || "",
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
        }
      }

      res.json({
        ok: true,
        walletAddress: w,
        ownerHandle: req.ringCommAuth!.sub,
        stripeConfigured: isStripeConfigured(),
        connected: Boolean(connectState?.payoutsEnabled && connectState?.chargesEnabled),
        stripeConnectAccountId: acc?.stripeConnectAccountId || "",
        chargesEnabled: Boolean(connectState?.chargesEnabled),
        payoutsEnabled: Boolean(connectState?.payoutsEnabled),
        detailsSubmitted: Boolean(connectState?.detailsSubmitted),
        bankName: connectState?.bankName || acc?.bankName || "",
        bankLast4: connectState?.bankLast4 || acc?.bankLast4 || "",
        invaBalance: Math.trunc(acc?.invaBalance || 0),
        usdAvailableCents: Math.trunc(acc?.usdAvailableCents || 0),
        usdPendingCents: Math.trunc(acc?.usdPendingCents || 0),
        dailyInvaCap: DAILY_INVA_CLOSED_LOOP_CAP,
      });
    } catch (err: any) {
      res.status(503).json({ ok: false, error: err?.message || "Connect status unavailable" });
    }
  });

  sub.post("/connect/onboard", requireRingCommAuth, async (req: Request, res: Response) => {
    if (req.body?.routingNumber || req.body?.accountNumber || req.body?.bankAccountNumber) {
      res.status(400).json({
        ok: false,
        error: "Raw bank routing/account numbers are prohibited. Complete hosted Stripe Connect Express onboarding.",
      });
      return;
    }
    const w = deps.normWallet(req.body?.walletAddress || req.ringCommAuth?.wallet || req.ringCommAuth?.canon);
    if (!deps.assertWalletOwnership(req, w, res)) return;

    const returnUrl = validateSafeReturnUrl(req.body?.returnUrl, "https://innovaecosystems.com/?stripe_connect=return");
    const refreshUrl = validateSafeReturnUrl(req.body?.refreshUrl, "https://innovaecosystems.com/?stripe_connect=refresh");

    try {
      const fsDb = deps.tryFirestore();
      const existingAcct = fsDb
        ? String((await fsDb.collection("ledger_accounts").doc(w).get()).data()?.stripeConnectAccountId || "")
        : String(deps.getDevAccount(w)?.stripeConnectAccountId || "");

      const { account, onboardingUrl } = await createOrResumeExpressAccount({
        existingAccountId: existingAcct || undefined,
        ownerHandle: req.ringCommAuth!.sub,
        walletAddress: w,
        email: typeof req.body?.email === "string" ? req.body.email.trim() : undefined,
        returnUrl,
        refreshUrl,
      });

      const patch = {
        walletAddress: w,
        ownerHandle: req.ringCommAuth!.sub,
        stripeConnectAccountId: account.accountId,
        stripeChargesEnabled: account.chargesEnabled,
        stripePayoutsEnabled: account.payoutsEnabled,
        bankName: account.bankName,
        bankLast4: account.bankLast4,
        updatedAt: new Date().toISOString(),
      };
      if (fsDb) await fsDb.collection("ledger_accounts").doc(w).set(patch, { merge: true });
      else deps.upsertDevAccount(w, patch);

      res.json({ ok: true, ...account, onboardingUrl });
    } catch (err: any) {
      const msg = String(err?.message || "Connect onboarding failed");
      res.status(msg.startsWith("STRIPE_KEY_REQUIRED") ? 503 : 400).json({ ok: false, error: msg });
    }
  });

  sub.post("/connect/login-link", requireRingCommAuth, async (req: Request, res: Response) => {
    const w = deps.normWallet(req.body?.walletAddress || req.ringCommAuth?.wallet || req.ringCommAuth?.canon);
    if (!deps.assertWalletOwnership(req, w, res)) return;
    try {
      const fsDb = deps.tryFirestore();
      const acc = fsDb ? (await fsDb.collection("ledger_accounts").doc(w).get()).data() : deps.getDevAccount(w);
      if (!acc?.stripeConnectAccountId) {
        res.status(400).json({ ok: false, error: "Complete Stripe Connect Express onboarding first." });
        return;
      }
      const loginUrl = await createExpressDashboardLoginLink(String(acc.stripeConnectAccountId));
      res.json({ ok: true, loginUrl });
    } catch (err: any) {
      res.status(503).json({ ok: false, error: err?.message || "Unable to create Express login link." });
    }
  });

  return sub;
}
