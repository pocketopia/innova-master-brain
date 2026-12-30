import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";

export type RingCommRole = "god_mode" | "studio" | "creator" | "player";

export interface RingCommSession {
  sub: string;       // "@HANDLE"
  canon: string;     // "HANDLE" (uppercase alnum)
  role: RingCommRole;
  isMasterAdmin: boolean;
  wallet?: string;
  fp?: string;
  jti: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
}

declare global {
  namespace Express {
    interface Request {
      ringCommAuth?: RingCommSession;
      rawBody?: Buffer;
    }
  }
}

const ISSUER = "innova-master-brain";
const AUDIENCE = "innova-ecosystem";
const TOKEN_TTL_SEC = 60 * 60 * 12; // 12 hours

// Strict CORS origin allowlist (NO wildcard reflection with credentials)
const STATIC_ALLOWED_ORIGINS = new Set<string>([
  "https://kreation-platform.vercel.app",
  "capacitor://localhost",
  "https://localhost",
  "http://localhost",
  "https://innova-mvn.vercel.app",
  "https://innova-archaven.vercel.app",
  "https://innova-hektic-tv.vercel.app",
  "https://innova-streamshare.vercel.app",
  "https://innovaecosystems.com",
  "https://www.innovaecosystems.com",
  "https://innova-universal-dashboard.vercel.app",
  "https://archaven.vercel.app",
  "https://hektic-nation-network.vercel.app",
  "https://mvn-network.vercel.app",
  "https://streamshare.innovaecosystems.com",
]);

const ALLOWED_ORIGIN_PATTERNS: RegExp[] = [
  /^https:\/\/[a-z0-9-]+\.innovaecosystems\.com$/i,
  /^https:\/\/kreation-platform(?:-[a-z0-9-]+)?\.vercel\.app$/i,
  /^https:\/\/innova-universal-dashboard(?:-[a-z0-9-]+)?\.vercel\.app$/i,
  /^https:\/\/archaven(?:-[a-z0-9-]+)?\.vercel\.app$/i,
  /^https:\/\/hektic-nation-network(?:-[a-z0-9-]+)?\.vercel\.app$/i,
  /^https:\/\/mvn(?:-[a-z0-9-]+)?\.vercel\.app$/i,
  /^https:\/\/music-video-nation(?:-[a-z0-9-]+)?\.vercel\.app$/i,
  /^https:\/\/streamshare(?:-[a-z0-9-]+)?\.vercel\.app$/i,
  /^(?:capacitor|https):\/\/localhost(?::\d+)?$/i,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i,
];

let cachedSigningSecret: Buffer | null = null;

function getSigningSecret(): Buffer {
  if (cachedSigningSecret) return cachedSigningSecret;
  const explicit = (process.env.INNOVA_JWT_SECRET || process.env.JWT_SECRET || "").trim();
  if (explicit.length >= 32) {
    cachedSigningSecret = crypto.createHash("sha256").update(explicit).digest();
    return cachedSigningSecret;
  }
  const fbKey = (process.env.FIREBASE_PRIVATE_KEY || "").trim();
  if (fbKey.length >= 64) {
    // High-entropy HKDF-like derivation from existing Render Firebase private key until dedicated INNOVA_JWT_SECRET is added
    cachedSigningSecret = crypto
      .createHmac("sha256", "innova-ringcomm-jwt-hkdf-v1")
      .update(fbKey)
      .digest();
    console.warn("[RING-COMM-AUTH] Using derived signing key from FIREBASE_PRIVATE_KEY. Set a dedicated 64-char INNOVA_JWT_SECRET in Render env vars.");
    return cachedSigningSecret;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("FATAL SECURITY ERROR: INNOVA_JWT_SECRET must be configured in production.");
  }
  // Ephemeral random dev key (never hardcoded)
  cachedSigningSecret = crypto.randomBytes(32);
  return cachedSigningSecret;
}

export function normalizeHandleCanon(raw: unknown): string {
  return String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/[^a-zA-Z0-9._-]/g, "")
    .replace(/[._-]/g, "")
    .toUpperCase();
}

export function normalizeHandleDisplay(raw: unknown): string {
  const clean = String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "")
    .toUpperCase();
  return clean ? `@${clean}` : "";
}

export function isMasterAdminCanon(canon: string): boolean {
  return canon === "TICKER" || canon === "TICKERTWIZTED";
}

function b64urlEncode(buf: Buffer | string): string {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function b64urlDecode(str: string): Buffer {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + pad;
  return Buffer.from(b64, "base64");
}

export function signRingCommToken(params: {
  handle: string;
  wallet?: string;
  fp?: string;
  role?: RingCommRole;
  ttlSec?: number;
}): { token: string; expiresAt: string; session: RingCommSession } {
  const display = normalizeHandleDisplay(params.handle);
  const canon = normalizeHandleCanon(display);
  const master = isMasterAdminCanon(canon);
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (params.ttlSec || TOKEN_TTL_SEC);

  const session: RingCommSession = {
    sub: display,
    canon,
    role: master ? "god_mode" : (params.role || "creator"),
    isMasterAdmin: master,
    wallet: params.wallet ? String(params.wallet).toLowerCase() : undefined,
    fp: params.fp ? String(params.fp).slice(0, 128) : undefined,
    jti: crypto.randomUUID(),
    iss: ISSUER,
    aud: AUDIENCE,
    iat: now,
    exp,
  };

  const headerPart = b64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadPart = b64urlEncode(JSON.stringify(session));
  const signingInput = `${headerPart}.${payloadPart}`;
  const sig = crypto.createHmac("sha256", getSigningSecret()).update(signingInput).digest();
  const token = `${signingInput}.${b64urlEncode(sig)}`;
  return { token, expiresAt: new Date(exp * 1000).toISOString(), session };
}

export function verifyRingCommToken(token: string): RingCommSession | null {
  try {
    if (!token || typeof token !== "string") return null;
    const parts = token.trim().split(".");
    if (parts.length !== 3) return null;
    const [headerPart, payloadPart, sigPart] = parts;
    const header = JSON.parse(b64urlDecode(headerPart).toString("utf8"));
    if (header?.alg !== "HS256" || header?.typ !== "JWT") return null;

    const expectedSig = crypto
      .createHmac("sha256", getSigningSecret())
      .update(`${headerPart}.${payloadPart}`)
      .digest();
    const providedSig = b64urlDecode(sigPart);
    if (providedSig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(providedSig, expectedSig)) return null;

    const payload = JSON.parse(b64urlDecode(payloadPart).toString("utf8")) as RingCommSession;
    const now = Math.floor(Date.now() / 1000);
    if (!payload?.sub || !payload?.canon) return null;
    if (payload.iss !== ISSUER || payload.aud !== AUDIENCE) return null;
    if (typeof payload.exp !== "number" || payload.exp <= now) return null;

    payload.isMasterAdmin = isMasterAdminCanon(payload.canon) && payload.role === "god_mode";
    return payload;
  } catch {
    return null;
  }
}

export function extractBearerToken(req: Request): string {
  const authHeader = String(req.headers.authorization || "").trim();
  if (/^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }
  const cookieHeader = String(req.headers.cookie || "");
  const m = cookieHeader.match(/(?:^|;\s*)innova_rc_jwt=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

export function attachRingCommAuth(req: Request, _res: Response, next: NextFunction) {
  const token = extractBearerToken(req);
  if (token) {
    const verified = verifyRingCommToken(token);
    if (verified) {
      req.ringCommAuth = verified;
    }
  }
  next();
}

export function requireRingCommAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.ringCommAuth) {
    res.status(401).json({
      ok: false,
      error: "Unauthorized",
      message: "Valid signed Ring Comm session token required.",
    });
    return;
  }
  next();
}

export function requireMasterAdminAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.ringCommAuth) {
    res.status(401).json({
      ok: false,
      error: "Unauthorized",
      message: "Signed Sovereign Master Admin Ring Comm token required.",
    });
    return;
  }
  if (!req.ringCommAuth.isMasterAdmin) {
    res.status(403).json({
      ok: false,
      error: "Forbidden",
      message: "Sovereign Master Admin (@TICKER) cryptographic role required.",
    });
    return;
  }
  next();
}

// Salted scrypt hashing + constant-time verification for 24-char Sovereign Recovery Keys
export function hashRecoveryProof(rawHashOrKey: string): string {
  const normalized = String(rawHashOrKey || "").trim().toLowerCase();
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(normalized, salt, 32).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyRecoveryProof(inputRaw: string, storedRecord: string): boolean {
  const candidate = String(inputRaw || "").trim().toLowerCase();
  const stored = String(storedRecord || "").trim();
  if (!candidate || !stored) return false;

  if (stored.startsWith("scrypt$")) {
    const parts = stored.split("$");
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    const derived = crypto.scryptSync(candidate, salt, 32);
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }

  // Legacy SHA-256 hex compatibility (upgraded to scrypt on next verification) — still constant-time
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(stored.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Real cryptographic Ed25519 signature verification (zero demo bypasses)
export function verifyEd25519Signature(publicKeyInput: string, signatureHexOrB64: string, message: string): boolean {
  try {
    if (!publicKeyInput || !signatureHexOrB64 || !message) return false;
    let keyObj: crypto.KeyObject;

    if (publicKeyInput.includes("BEGIN PUBLIC KEY")) {
      keyObj = crypto.createPublicKey(publicKeyInput);
    } else {
      const cleanKey = publicKeyInput.replace(/^0x/i, "").trim();
      const rawKey = /^[0-9a-fA-F]{64}$/.test(cleanKey)
        ? Buffer.from(cleanKey, "hex")
        : Buffer.from(cleanKey, "base64");
      if (rawKey.length !== 32) return false;
      // ASN.1 SPKI prefix for 32-byte Ed25519 public key (RFC 8410)
      const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
      keyObj = crypto.createPublicKey({
        key: Buffer.concat([spkiPrefix, rawKey]),
        format: "der",
        type: "spki",
      });
    }

    const cleanSig = signatureHexOrB64.replace(/^0x/i, "").trim();
    const sigBuf = /^[0-9a-fA-F]{128}$/.test(cleanSig)
      ? Buffer.from(cleanSig, "hex")
      : Buffer.from(cleanSig, "base64");
    if (sigBuf.length !== 64) return false;

    return crypto.verify(null, Buffer.from(message, "utf8"), keyObj, sigBuf);
  } catch {
    return false;
  }
}

export function isAllowedInnovaOrigin(origin?: string): boolean {
  if (!origin) return true; // Non-browser curl/server calls (auth still enforced per route)
  const clean = origin.trim();
  if (STATIC_ALLOWED_ORIGINS.has(clean)) return true;

  const envList = String(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (envList.includes(clean)) return true;

  return ALLOWED_ORIGIN_PATTERNS.some((rx) => rx.test(clean));
}

export function innovaStrictCorsMiddleware(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  res.setHeader("Vary", "Origin");

  if (origin) {
    if (!isAllowedInnovaOrigin(origin)) {
      if (req.method === "OPTIONS") {
        res.status(403).json({ ok: false, error: "CORS origin not allowed" });
        return;
      }
      // Do NOT set Access-Control-Allow-Origin or Access-Control-Allow-Credentials
      next();
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Idempotency-Key, x-tenant-id, x-user-name, x-hardware-signature, x-wallet-address, x-admin-scope"
    );
  }

  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
}
