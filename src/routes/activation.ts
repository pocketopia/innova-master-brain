import crypto from "crypto";
import { Router, Request, Response } from "express";
import { getFirestore } from "firebase-admin/firestore";
import {
  requireRingCommAuth,
  signRingCommToken,
  isAllowedInnovaOrigin,
} from "../security/ringCommAuth";

const router = Router();

const ACTIVATION_BASE_URL = "https://innovaecosystems.com/activate";
const ACTIVATION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const HANDOFF_TTL_MS = 60 * 1000;         // 60 seconds single-use web return nonce

const VALID_PLATFORMS = new Set(["dashboard", "kreation", "mvn", "archaven", "hektic", "streamshare"]);
const VALID_MODES = new Set(["web", "tv", "roku"]);

interface ActivationRecord {
  userCode: string;
  devicePollHash: string;
  platform: string;
  mode: "web" | "tv" | "roku";
  deviceLabel: string;
  returnUrl: string;
  status: "pending" | "approved" | "consumed";
  createdAtMs: number;
  expiresAtMs: number;
  approvedAtMs?: number;
  approvedHandle?: string;
  approvedCanon?: string;
  approvedWallet?: string;
  approvedRole?: "god_mode" | "studio" | "creator" | "player";
  handoffNonceHash?: string;
  handoffExpiresAtMs?: number;
}

// Dev-only fallback store when Firestore is disconnected locally
const devActivations = new Map<string, ActivationRecord>();
const devNonceIndex = new Map<string, string>(); // handoffNonceHash -> userCode

// Lightweight sliding-window IP rate limiters tuned per endpoint
const rateBuckets = new Map<string, number[]>();
function allowRate(bucketKey: string, maxReq: number, windowMs: number): boolean {
  const now = Date.now();
  const arr = (rateBuckets.get(bucketKey) || []).filter((ts) => now - ts < windowMs);
  if (arr.length >= maxReq) return false;
  arr.push(now);
  rateBuckets.set(bucketKey, arr);
  if (rateBuckets.size > 4000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (!v.length || now - v[v.length - 1] > windowMs) rateBuckets.delete(k);
    }
  }
  return true;
}

function getClientIp(req: Request): string {
  return String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
}

function sha256Hex(v: string): string {
  return crypto.createHash("sha256").update(v, "utf8").digest("hex");
}

function safeHexEqual(aHex: string, bHex: string): boolean {
  try {
    const a = Buffer.from(aHex, "hex");
    const b = Buffer.from(bHex, "hex");
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function generateUserCode(): string {
  // Unambiguous Crockford-like alphabet (no 0/O/1/I/L)
  const chars = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  const bytes = crypto.randomBytes(6);
  let raw = "";
  for (let i = 0; i < 6; i++) {
    raw += chars[bytes[i] % chars.length];
  }
  return `INV-${raw.slice(0, 3)}${raw.slice(3, 6)}`;
}

function normalizeUserCode(raw: unknown): string {
  const clean = String(raw || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.startsWith("INV") && clean.length === 9) {
    return `INV-${clean.slice(3)}`;
  }
  if (clean.length === 6) {
    return `INV-${clean}`;
  }
  return "";
}

function validateSafeReturnUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  const s = String(raw || "").trim();
  if (!s) return { ok: true, url: "" };
  try {
    const u = new URL(s);
    const isLocal = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(isLocal && u.protocol === "http:")) {
      return { ok: false, error: "returnUrl must use HTTPS." };
    }
    if (!isAllowedInnovaOrigin(u.origin)) {
      return { ok: false, error: "returnUrl origin is not an allowlisted Innova Ecosystem platform." };
    }
    u.searchParams.delete("rc_handoff");
    u.searchParams.delete("token");
    return { ok: true, url: u.toString() };
  } catch {
    return { ok: false, error: "Invalid returnUrl format." };
  }
}

function tryFirestore() {
  try {
    return getFirestore();
  } catch {
    if (process.env.NODE_ENV === "production") {
      throw new Error("CRITICAL: Firestore unavailable for Ring Comm activation.");
    }
    return null;
  }
}

async function saveRecord(rec: ActivationRecord): Promise<void> {
  const fsDb = tryFirestore();
  if (fsDb) {
    await fsDb.collection("ringcomm_activations").doc(rec.userCode).set(rec, { merge: true });
    return;
  }
  devActivations.set(rec.userCode, rec);
  if (rec.handoffNonceHash) {
    devNonceIndex.set(rec.handoffNonceHash, rec.userCode);
  }
}

async function loadRecord(userCode: string): Promise<ActivationRecord | null> {
  const fsDb = tryFirestore();
  if (fsDb) {
    const snap = await fsDb.collection("ringcomm_activations").doc(userCode).get();
    return snap.exists ? (snap.data() as ActivationRecord) : null;
  }
  return devActivations.get(userCode) || null;
}

// 1. POST /api/auth/activation/start
router.post("/start", async (req: Request, res: Response) => {
  const ip = getClientIp(req);
  if (!allowRate(`act_start:${ip}`, 25, 10 * 60 * 1000)) {
    res.status(429).json({ ok: false, error: "Too many activation requests. Please wait a few minutes." });
    return;
  }

  const platform = String(req.body?.platform || "kreation").trim().toLowerCase();
  if (!VALID_PLATFORMS.has(platform)) {
    res.status(400).json({ ok: false, error: "Unsupported Innova platform." });
    return;
  }

  const modeRaw = String(req.body?.mode || "web").trim().toLowerCase();
  const mode = (VALID_MODES.has(modeRaw) ? modeRaw : "web") as "web" | "tv" | "roku";

  const retCheck = validateSafeReturnUrl(req.body?.returnUrl);
  if (!retCheck.ok) {
    res.status(400).json({ ok: false, error: (retCheck as { ok: false; error: string }).error });
    return;
  }

  const deviceLabel = String(req.body?.deviceLabel || (mode === "web" ? "Web Browser" : "Living Room TV"))
    .trim()
    .slice(0, 64);

  const userCode = generateUserCode();
  const devicePollToken = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  const expiresAtMs = now + ACTIVATION_TTL_MS;

  const rec: ActivationRecord = {
    userCode,
    devicePollHash: sha256Hex(devicePollToken),
    platform,
    mode,
    deviceLabel,
    returnUrl: mode === "web" ? retCheck.url : "",
    status: "pending",
    createdAtMs: now,
    expiresAtMs,
  };

  try {
    await saveRecord(rec);
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Activation service unavailable." });
    return;
  }

  const verifyUrl = `${ACTIVATION_BASE_URL}?code=${encodeURIComponent(userCode)}&app=${encodeURIComponent(platform)}`;
  res.status(201).json({
    ok: true,
    userCode,
    devicePollToken,
    platform,
    mode,
    // Store-neutral activation URI (zero pricing, billing, or cross-app deep-link claims)
    verificationUri: ACTIVATION_BASE_URL,
    verificationUriComplete: verifyUrl,
    pollIntervalSec: 3,
    expiresInSec: Math.floor(ACTIVATION_TTL_MS / 1000),
    expiresAt: new Date(expiresAtMs).toISOString(),
  });
});

// 2. GET /api/auth/activation/status/:userCode (Safe status preview for innovaecosystems.com/activate)
router.get("/status/:userCode", async (req: Request, res: Response) => {
  const ip = getClientIp(req);
  if (!allowRate(`act_status:${ip}`, 180, 10 * 60 * 1000)) {
    res.status(429).json({ ok: false, error: "Rate limit exceeded." });
    return;
  }
  const code = normalizeUserCode(req.params.userCode);
  if (!code) {
    res.status(400).json({ ok: false, error: "Invalid activation code format." });
    return;
  }
  try {
    const rec = await loadRecord(code);
    if (!rec) {
      res.status(404).json({ ok: false, error: "Activation code not found." });
      return;
    }
    const expired = Date.now() > rec.expiresAtMs;
    res.json({
      ok: true,
      userCode: rec.userCode,
      platform: rec.platform,
      mode: rec.mode,
      deviceLabel: rec.deviceLabel,
      status: expired && rec.status === "pending" ? "expired" : rec.status,
      expiresAt: new Date(rec.expiresAtMs).toISOString(),
    });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Failed reading activation status." });
  }
});

// 3. POST /api/auth/activation/approve (Authenticated Ring Comm User on innovaecosystems.com/activate)
router.post("/approve", requireRingCommAuth, async (req: Request, res: Response) => {
  const ip = getClientIp(req);
  if (!allowRate(`act_approve:${ip}`, 25, 10 * 60 * 1000)) {
    res.status(429).json({ ok: false, error: "Too many approval attempts." });
    return;
  }
  const code = normalizeUserCode(req.body?.userCode || req.body?.code);
  if (!code) {
    res.status(400).json({ ok: false, error: "Valid activation code required (e.g. INV-7K4P9X)." });
    return;
  }

  try {
    const rec = await loadRecord(code);
    if (!rec) {
      res.status(404).json({ ok: false, error: "Activation code not found or already expired." });
      return;
    }
    if (Date.now() > rec.expiresAtMs) {
      res.status(410).json({ ok: false, error: "Activation code has expired. Request a fresh code on your device." });
      return;
    }
    if (rec.status !== "pending") {
      res.status(409).json({ ok: false, error: "Activation code has already been used." });
      return;
    }

    const auth = req.ringCommAuth!;
    const handoffNonce = crypto.randomBytes(32).toString("hex");
    const handoffNonceHash = sha256Hex(handoffNonce);
    const now = Date.now();

    const updated: ActivationRecord = {
      ...rec,
      status: "approved",
      approvedAtMs: now,
      approvedHandle: auth.sub,
      approvedCanon: auth.canon,
      approvedWallet: auth.wallet || "",
      approvedRole: auth.role,
      handoffNonceHash,
      handoffExpiresAtMs: now + HANDOFF_TTL_MS,
    };
    await saveRecord(updated);

    let redirectUrl = "";
    if (rec.mode === "web" && rec.returnUrl) {
      const u = new URL(rec.returnUrl);
      u.searchParams.set("rc_handoff", handoffNonce);
      redirectUrl = u.toString();
    }

    res.json({
      ok: true,
      userCode: rec.userCode,
      platform: rec.platform,
      mode: rec.mode,
      approvedHandle: auth.sub,
      handoffNonce: rec.mode === "web" ? handoffNonce : undefined,
      redirectUrl: redirectUrl || undefined,
    });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Failed approving activation." });
  }
});

// 4. POST /api/auth/activation/poll (TV / Second-Screen Auto-Update Polling — Replay-Proof)
router.post("/poll", async (req: Request, res: Response) => {
  const ip = getClientIp(req);
  if (!allowRate(`act_poll:${ip}`, 240, 10 * 60 * 1000)) {
    res.status(429).json({ ok: false, error: "Polling too fast. Respect pollIntervalSec." });
    return;
  }

  const code = normalizeUserCode(req.body?.userCode || req.body?.code);
  const pollToken = String(req.body?.devicePollToken || "").trim();
  if (!code || pollToken.length < 32) {
    res.status(400).json({ ok: false, error: "userCode and devicePollToken are required." });
    return;
  }

  const providedHash = sha256Hex(pollToken);
  const fsDb = tryFirestore();

  try {
    if (fsDb) {
      const docRef = fsDb.collection("ringcomm_activations").doc(code);
      const outcome = await fsDb.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) return { status: 404, body: { ok: false, error: "Activation not found." } };
        const rec = snap.data() as ActivationRecord;
        if (!safeHexEqual(providedHash, rec.devicePollHash)) {
          return { status: 403, body: { ok: false, error: "Invalid device poll token." } };
        }
        if (Date.now() > rec.expiresAtMs && rec.status === "pending") {
          return { status: 410, body: { ok: false, status: "expired", error: "Activation code expired." } };
        }
        if (rec.status === "consumed") {
          return { status: 410, body: { ok: false, status: "consumed", error: "Activation already redeemed." } };
        }
        if (rec.status === "pending") {
          return { status: 200, body: { ok: true, status: "pending", expiresAt: new Date(rec.expiresAtMs).toISOString() } };
        }

        // Approved! Atomically mark consumed & issue fresh signed Ring Comm JWT
        tx.update(docRef, { status: "consumed", handoffNonceHash: "", devicePollHash: "" });
        const issued = signRingCommToken({
          handle: rec.approvedHandle || "",
          wallet: rec.approvedWallet || undefined,
          role: rec.approvedRole || "creator",
        });
        return {
          status: 200,
          body: {
            ok: true,
            status: "approved",
            platform: rec.platform,
            handle: issued.session.sub,
            walletAddress: rec.approvedWallet || "",
            role: issued.session.role,
            sessionToken: issued.token,
            expiresAt: issued.expiresAt,
          },
        };
      });
      res.status(outcome.status).json(outcome.body);
      return;
    }

    // Dev fallback atomic consumption
    const rec = devActivations.get(code);
    if (!rec) {
      res.status(404).json({ ok: false, error: "Activation not found." });
      return;
    }
    if (!safeHexEqual(providedHash, rec.devicePollHash)) {
      res.status(403).json({ ok: false, error: "Invalid device poll token." });
      return;
    }
    if (Date.now() > rec.expiresAtMs && rec.status === "pending") {
      res.status(410).json({ ok: false, status: "expired", error: "Activation code expired." });
      return;
    }
    if (rec.status === "consumed") {
      res.status(410).json({ ok: false, status: "consumed", error: "Activation already redeemed." });
      return;
    }
    if (rec.status === "pending") {
      res.json({ ok: true, status: "pending", expiresAt: new Date(rec.expiresAtMs).toISOString() });
      return;
    }

    rec.status = "consumed";
    rec.handoffNonceHash = "";
    const issued = signRingCommToken({
      handle: rec.approvedHandle || "",
      wallet: rec.approvedWallet || undefined,
      role: rec.approvedRole || "creator",
    });
    res.json({
      ok: true,
      status: "approved",
      platform: rec.platform,
      handle: issued.session.sub,
      walletAddress: rec.approvedWallet || "",
      role: issued.session.role,
      sessionToken: issued.token,
      expiresAt: issued.expiresAt,
    });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Activation poll error." });
  }
});

// 5. POST /api/auth/activation/exchange (Web Browser Zero-Leak Return Handoff — Single-Use 60s Nonce)
router.post("/exchange", async (req: Request, res: Response) => {
  const ip = getClientIp(req);
  if (!allowRate(`act_exchange:${ip}`, 30, 10 * 60 * 1000)) {
    res.status(429).json({ ok: false, error: "Rate limit exceeded." });
    return;
  }

  const nonce = String(req.body?.handoffNonce || "").trim();
  const reqPlatform = String(req.body?.platform || "").trim().toLowerCase();
  if (nonce.length < 32) {
    res.status(400).json({ ok: false, error: "Valid handoffNonce required." });
    return;
  }
  const nonceHash = sha256Hex(nonce);
  const fsDb = tryFirestore();

  try {
    if (fsDb) {
      const qSnap = await fsDb
        .collection("ringcomm_activations")
        .where("handoffNonceHash", "==", nonceHash)
        .limit(1)
        .get();
      if (qSnap.empty) {
        res.status(410).json({ ok: false, error: "Handoff token invalid or already redeemed." });
        return;
      }
      const docRef = qSnap.docs[0].ref;
      const outcome = await fsDb.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const rec = snap.data() as ActivationRecord;
        if (!rec || rec.status !== "approved" || !safeHexEqual(nonceHash, rec.handoffNonceHash || "")) {
          return { status: 410, body: { ok: false, error: "Handoff token already redeemed." } };
        }
        if (rec.handoffExpiresAtMs && Date.now() > rec.handoffExpiresAtMs) {
          tx.update(docRef, { status: "consumed", handoffNonceHash: "" });
          return { status: 410, body: { ok: false, error: "Handoff token expired." } };
        }
        if (reqPlatform && rec.platform !== reqPlatform) {
          return { status: 403, body: { ok: false, error: "Platform mismatch for handoff token." } };
        }
        tx.update(docRef, { status: "consumed", handoffNonceHash: "", devicePollHash: "" });
        const issued = signRingCommToken({
          handle: rec.approvedHandle || "",
          wallet: rec.approvedWallet || undefined,
          role: rec.approvedRole || "creator",
        });
        return {
          status: 200,
          body: {
            ok: true,
            platform: rec.platform,
            handle: issued.session.sub,
            walletAddress: rec.approvedWallet || "",
            role: issued.session.role,
            sessionToken: issued.token,
            expiresAt: issued.expiresAt,
          },
        };
      });
      res.status(outcome.status).json(outcome.body);
      return;
    }

    // Dev fallback
    const code = devNonceIndex.get(nonceHash);
    if (!code) {
      res.status(410).json({ ok: false, error: "Handoff token invalid or already redeemed." });
      return;
    }
    const rec = devActivations.get(code);
    if (!rec || rec.status !== "approved" || !safeHexEqual(nonceHash, rec.handoffNonceHash || "")) {
      res.status(410).json({ ok: false, error: "Handoff token already redeemed." });
      return;
    }
    if (rec.handoffExpiresAtMs && Date.now() > rec.handoffExpiresAtMs) {
      rec.status = "consumed";
      devNonceIndex.delete(nonceHash);
      res.status(410).json({ ok: false, error: "Handoff token expired." });
      return;
    }
    if (reqPlatform && rec.platform !== reqPlatform) {
      res.status(403).json({ ok: false, error: "Platform mismatch for handoff token." });
      return;
    }

    rec.status = "consumed";
    rec.handoffNonceHash = "";
    devNonceIndex.delete(nonceHash);
    const issued = signRingCommToken({
      handle: rec.approvedHandle || "",
      wallet: rec.approvedWallet || undefined,
      role: rec.approvedRole || "creator",
    });
    res.json({
      ok: true,
      platform: rec.platform,
      handle: issued.session.sub,
      walletAddress: rec.approvedWallet || "",
      role: issued.session.role,
      sessionToken: issued.token,
      expiresAt: issued.expiresAt,
    });
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Handoff exchange failed." });
  }
});

export default router;
