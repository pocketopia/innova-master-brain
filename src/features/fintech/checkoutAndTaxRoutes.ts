import { Router, Request, Response } from "express";
import { requireRingCommAuth } from "../../security/ringCommAuth";
import {
  DAILY_INVA_CLOSED_LOOP_CAP,
  CreatorTaxEntry,
  clampCreatorSplitPct,
  computeRoyaltySplit,
  formatCreator1099KCsv,
} from "./royaltySplitMath";
import { createStripeCheckoutSession } from "./stripeRestClient";
import { FintechWalletDeps, validateSafeReturnUrl } from "./connectRoutes";

export async function checkAndReserveDailyInvaLoad(
  deps: FintechWalletDeps,
  walletAddress: string,
  addInva: number
): Promise<{ allowed: boolean; usedToday: number; remaining: number }> {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${walletAddress}_${day}`;
  const fsDb = deps.tryFirestore();
  if (fsDb) {
    const ref = fsDb.collection("ledger_daily_inva_loads").doc(key);
    const used = Math.trunc(Number((await ref.get()).data()?.loadedInva || 0));
    if (used + addInva > DAILY_INVA_CLOSED_LOOP_CAP) {
      return { allowed: false, usedToday: used, remaining: Math.max(0, DAILY_INVA_CLOSED_LOOP_CAP - used) };
    }
    await ref.set({ walletAddress, day, loadedInva: used + addInva, updatedAt: new Date().toISOString() }, { merge: true });
    return { allowed: true, usedToday: used + addInva, remaining: DAILY_INVA_CLOSED_LOOP_CAP - (used + addInva) };
  }
  const used = deps.getDevDailyLoad(key);
  if (used + addInva > DAILY_INVA_CLOSED_LOOP_CAP) {
    return { allowed: false, usedToday: used, remaining: Math.max(0, DAILY_INVA_CLOSED_LOOP_CAP - used) };
  }
  deps.addDevDailyLoad(key, addInva);
  return { allowed: true, usedToday: used + addInva, remaining: DAILY_INVA_CLOSED_LOOP_CAP - (used + addInva) };
}

export async function recordCreatorTaxReconciliation(
  deps: FintechWalletDeps,
  creatorWallet: string,
  entry: CreatorTaxEntry
): Promise<void> {
  const w = deps.normWallet(creatorWallet);
  const fsDb = deps.tryFirestore();
  if (fsDb) {
    await fsDb.collection("ledger_creator_tax_events").doc(entry.txId).set({ ...entry, creatorWallet: w });
    return;
  }
  deps.appendDevTaxEntry(w, entry);
}

export function createCheckoutAndTaxRouter(deps: FintechWalletDeps): Router {
  const sub = Router();

  sub.post("/checkout/create-session", requireRingCommAuth, async (req: Request, res: Response) => {
    const w = deps.normWallet(req.body?.walletAddress || req.ringCommAuth?.wallet || req.ringCommAuth?.canon);
    if (!deps.assertWalletOwnership(req, w, res)) return;

    const rail = String(req.body?.rail || "inva_topup").trim().toLowerCase();
    const amountCents = Math.trunc(Number(req.body?.amountCents));
    if (!Number.isInteger(amountCents) || amountCents < 100 || amountCents > DAILY_INVA_CLOSED_LOOP_CAP) {
      res.status(400).json({
        ok: false,
        error: `Amount must be between $1.00 (100 cents) and $${(DAILY_INVA_CLOSED_LOOP_CAP / 100).toFixed(2)} daily cap.`,
      });
      return;
    }

    const successUrl = validateSafeReturnUrl(req.body?.successUrl, "https://innovaecosystems.com/?checkout=success");
    const cancelUrl = validateSafeReturnUrl(req.body?.cancelUrl, "https://innovaecosystems.com/?checkout=cancel");

    try {
      if (rail === "inva_topup") {
        const cap = await checkAndReserveDailyInvaLoad(deps, w, amountCents);
        if (!cap.allowed) {
          res.status(400).json({
            ok: false,
            error: `Closed-loop FinCEN daily load limit ($2,000.00 / 200,000 $INVA/day) exceeded. Remaining today: ${cap.remaining.toLocaleString()} $INVA.`,
          });
          return;
        }
        const sess = await createStripeCheckoutSession({
          amountCents,
          productName: `${amountCents.toLocaleString()} Closed-Loop $INVA Credits`,
          description: "Non-cashable Innova Ecosystem digital credits (100 $INVA = $1.00 purchasing power).",
          successUrl,
          cancelUrl,
          metadata: { rail: "inva_topup", walletAddress: w, ownerHandle: req.ringCommAuth!.sub },
        });
        res.json({ ok: true, rail, amountCents, invaCredits: amountCents, remainingDailyInva: cap.remaining, ...sess });
        return;
      }

      if (rail === "game_purchase_usd") {
        const gameId = String(req.body?.gameId || "").trim().slice(0, 80);
        const gameTitle = String(req.body?.gameTitle || "Kreation Indie Game").trim().slice(0, 100);
        const creatorHandle = String(req.body?.creatorHandle || "@INDIE_STUDIO").trim().toUpperCase();
        const creatorWallet = deps.normWallet(req.body?.creatorWallet || creatorHandle.replace(/^@+/, ""));
        const splitPct = clampCreatorSplitPct(req.body?.creatorSplitPct, 80);
        if (!gameId || !creatorWallet) {
          res.status(400).json({ ok: false, error: "gameId and creatorWallet/creatorHandle are required." });
          return;
        }
        const split = computeRoyaltySplit(amountCents, splitPct);
        const sess = await createStripeCheckoutSession({
          amountCents,
          productName: `Kreation OS: ${gameTitle}`,
          description: `Buy-to-Own license (${split.creatorSplitPct}% creator royalty to ${creatorHandle}).`,
          successUrl,
          cancelUrl,
          metadata: {
            rail: "game_purchase_usd",
            buyerWallet: w,
            buyerHandle: req.ringCommAuth!.sub,
            gameId,
            gameTitle,
            creatorWallet,
            creatorHandle,
            creatorSplitPct: String(split.creatorSplitPct),
          },
        });
        res.json({ ok: true, rail, split, ...sess });
        return;
      }

      res.status(400).json({ ok: false, error: "Unsupported checkout rail. Use 'inva_topup' or 'game_purchase_usd'." });
    } catch (err: any) {
      const msg = String(err?.message || "Checkout session creation failed");
      res.status(msg.startsWith("STRIPE_KEY_REQUIRED") ? 503 : 400).json({ ok: false, error: msg });
    }
  });

  sub.get("/tax/1099k-export", requireRingCommAuth, async (req: Request, res: Response) => {
    const w = deps.normWallet(req.query.walletAddress || req.ringCommAuth?.wallet || req.ringCommAuth?.canon);
    if (!deps.assertWalletOwnership(req, w, res)) return;
    const taxYear = Number(req.query.year) || new Date().getUTCFullYear();
    const fmt = String(req.query.format || "json").toLowerCase();

    try {
      const fsDb = deps.tryFirestore();
      let entries: CreatorTaxEntry[] = [];
      if (fsDb) {
        const snap = await fsDb.collection("ledger_creator_tax_events").where("creatorWallet", "==", w).get();
        entries = snap.docs
          .map((d) => d.data() as CreatorTaxEntry)
          .filter((e) => String(e.createdAt || "").startsWith(String(taxYear)));
      } else {
        entries = deps.getDevTaxEntries(w).filter((e) => String(e.createdAt || "").startsWith(String(taxYear)));
      }

      const grossCents = entries.reduce((s, e) => s + e.grossCents, 0);
      const platformFeeCents = entries.reduce((s, e) => s + e.platformFeeCents, 0);
      const creatorNetCents = entries.reduce((s, e) => s + e.creatorNetCents, 0);

      if (fmt === "csv") {
        const csv = formatCreator1099KCsv({ handle: req.ringCommAuth!.sub, walletAddress: w, taxYear, entries });
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="innova-1099k-statement-${taxYear}.csv"`);
        res.send(csv);
        return;
      }

      res.json({
        ok: true,
        taxYear,
        handle: req.ringCommAuth!.sub,
        walletAddress: w,
        obbbaFederal1099KThreshold: { grossUsd: 20000, transactions: 200 },
        summary: { txCount: entries.length, grossCents, platformFeeCents, creatorNetCents },
        entries,
      });
    } catch (err: any) {
      res.status(503).json({ ok: false, error: err?.message || "Tax reconciliation export failed." });
    }
  });

  return sub;
}
