import { getFirestore } from "firebase-admin/firestore";
import { signRingCommToken, hashRecoveryProof, verifyRecoveryProof, normalizeHandleCanon, isMasterAdminCanon } from "./src/security/ringCommAuth";
// Sovereign Master Admin + Multi-Tenant Creator Isolation & Ring Comm Security Routes
import fs from 'fs';
import path from 'path';

function normHandle(raw: any): string {
  return String(raw || '').trim().replace(/^@+/, '').replace(/\s+/g, '_').toUpperCase();
}

function normPlatform(raw: any): string {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return '';
  if (v.includes('archaven') || v.includes('arc-haven') || v.includes('arc_haven')) return 'archaven';
  if (v === 'mvn' || v.includes('music')) return 'mvn';
  if (v.includes('kreation')) return 'kreation';
  if (v.includes('hektic') || v.includes('hectic')) return 'hektic';
  if (v.includes('streamshare') || v.includes('stream-share') || v.includes('stream_share')) return 'streamshare';
  return v;
}

function canonHandle(raw: any): string {
  return normHandle(raw).replace(/[._-]/g, '');
}

function isTickerCanon(c: string): boolean {
  return c === 'TICKER' || c === 'TICKERTWIZTED';
}

function isBryanCanon(c: string): boolean {
  return c === 'BRYANBACH' || c === 'BRYAN';
}

function isYakCanon(c: string): boolean {
  return c === 'YAKNASTYTHATNILLA' || c === 'YAKNASTY' || c === 'YAK';
}

function doesItemBelongToCaller(item: any, callerRaw: string, responseTenant: string): boolean {
  const callerC = canonHandle(callerRaw);
  if (!callerC) return false;

  const explicitHandleRaw =
    item?.ownerHandle ||
    item?.creatorHandle ||
    item?.submittedBy ||
    item?.uploaderHandle ||
    item?.handle ||
    item?.userHandle ||
    item?.uploadedBy ||
    '';

  const fallbackOwnerRaw =
    explicitHandleRaw ||
    item?.developerHandle ||
    item?.username ||
    item?.authorHandle ||
    item?.creator ||
    item?.developer ||
    item?.user ||
    item?.owner ||
    '';

  const ownerC = canonHandle(fallbackOwnerRaw);

  if (ownerC && ownerC === callerC) return true;
  if (isTickerCanon(callerC) && isTickerCanon(ownerC)) return true;
  if (!explicitHandleRaw && isTickerCanon(callerC) && (ownerC === 'CRYPTAMNESIA' || canonHandle(item?.title) === 'FOLIEADEUX')) return true;

  if (isBryanCanon(callerC) && (isBryanCanon(ownerC) || (!explicitHandleRaw && isBryanLegacyMvnUpload(item, callerRaw)))) return true;
  if (isYakCanon(callerC) && isYakCanon(ownerC)) return true;

  if (responseTenant === 'streamshare' && item?.clientHandle) {
    const clientC = canonHandle(item.clientHandle);
    if (clientC && (clientC === callerC || (isTickerCanon(callerC) && isTickerCanon(clientC)))) return true;
  }

  return false;
}

function extractOwner(item: any): string {
  if (!item || typeof item !== 'object') return '';
  return normHandle(
    item.ownerHandle ||
      item.creatorHandle ||
      item.submittedBy ||
      item.uploaderHandle ||
      item.handle ||
      item.userHandle ||
      item.uploadedBy ||
      item.username ||
      item.authorHandle ||
      item.creator ||
      item.user ||
      item.owner ||
      ''
  );
}

function detectItemPlatform(item: any): string {
  if (!item || typeof item !== 'object') return '';
  const rawId = String(item.id || '').toUpperCase();
  if (rawId.startsWith('MVN-')) return 'mvn';
  if (rawId.startsWith('ARC-') || rawId.startsWith('AH-')) return 'archaven';
  if (rawId.startsWith('HTV-') || rawId.startsWith('HEK-')) return 'hektic';
  if (rawId.startsWith('KRE-') || rawId.startsWith('KG-')) return 'kreation';
  if (rawId.startsWith('SS-') || rawId.startsWith('STR-')) return 'streamshare';
  return normPlatform(item.tenant || item.platform || item.network || item.targetPlatform || item.channel);
}

function isBryanLegacyMvnUpload(item: any, caller: string): boolean {
  if (!caller.startsWith('BRYAN')) return false;
  const hay = `${item?.title || ''} ${item?.name || ''} ${item?.artist || ''} ${item?.artistName || ''} ${item?.creatorName || ''} ${item?.creator || ''}`
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  return hay.includes('keelhauled') || hay.includes('nobuffer') || hay.includes('bryanbach') || hay.includes('chasingghosts');
}

const recentUploads = new Map<string, { plat: string; ts: number }>();
const DATA_DIR = path.resolve(process.cwd(), 'data');
const ID_FILE = path.join(DATA_DIR, 'ringcomm_identities.json');
const AUDIT_FILE = path.join(DATA_DIR, 'legal_consents_audit.json');
const RESERVED_STUDIOS: Record<string, string> = {
  KELSHAD: 'Kelshad Games',
  KELSHAD_GAMES: 'Kelshad Games',
  KELSHADGAMES: 'Kelshad Games',
};

function readStore(file: string, fallback: any) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(fallback, null, 2), 'utf8');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeStore(file: string, val: any) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(val, null, 2), 'utf8');
  } catch {}
}

export function mountInnovaSecurityAndTenantIsolation(app: any) {
  if (!app || app._innovaSecurityAndIsolationMounted) return;
  app._innovaSecurityAndIsolationMounted = true;

  const recoveryRateMap = new Map<string, number[]>();
  const checkRecoveryRate = (key: string): boolean => {
    const now = Date.now();
    const recent = (recoveryRateMap.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
    if (recent.length >= 5) return false;
    recent.push(now);
    recoveryRateMap.set(key, recent);
    return true;
  };

  async function loadIdentityRecord(handleKey: string): Promise<any | null> {
    try {
      const doc = await getFirestore().collection("ringcomm_identities").doc(handleKey).get();
      if (doc.exists) return doc.data();
    } catch {}
    const store = readStore(ID_FILE, {});
    return store[handleKey] || null;
  }

  async function saveIdentityRecord(handleKey: string, rec: any): Promise<void> {
    try {
      await getFirestore().collection("ringcomm_identities").doc(handleKey).set(rec, { merge: true });
    } catch {}
    try {
      const store = readStore(ID_FILE, {});
      store[handleKey] = rec;
      writeStore(ID_FILE, store);
    } catch {}
  }

  app.use((req: any, res: any, next: any) => {
    // ZERO-TRUST: Verified caller identity comes ONLY from cryptographically verified Ring Comm JWT!
    const verified = req.ringCommAuth || null;
    const caller = verified ? verified.canon : "";
    const isMasterAdmin = Boolean(verified?.isMasterAdmin);
    req.innovaCallerHandle = caller;

    const reqPath = String(req.path || "");
    const scopeParam = String(req.query?.scope || req.headers?.["x-admin-scope"] || "").trim().toLowerCase();
    const isExplicitPublic = req.query?.public === "true" || scopeParam === "public";

    // Block unauthenticated or non-admin spoofing of God Mode or private creator/finance scopes
    if (scopeParam === "godmode" && !isMasterAdmin) {
      return res.status(verified ? 403 : 401).json({
        ok: false,
        error: verified ? "Forbidden: God Mode requires verified Sovereign Master Admin (@TICKER) token" : "Unauthorized: Signed Ring Comm token required for God Mode",
      });
    }

    if (scopeParam === "creator" && !verified && /^\/api\/(content|media|vault|submissions|productions|projects|studio|my-content|uploads)\b/i.test(reqPath)) {
      return res.status(401).json({
        ok: false,
        error: "Unauthorized: Signed Ring Comm session token required for private creator studio data.",
      });
    }

    // Stamp new POST/PUT uploads strictly from verified JWT handle & suppress auto-cloned Hektic copies
    if ((req.method === "POST" || req.method === "PUT" || req.method === "PATCH") && req.body && typeof req.body === "object") {
      if (caller) {
        req.body.ownerHandle = `@${caller}`;
        req.body.creatorHandle = `@${caller}`;
      }
      if (req.body.platform) req.body.platform = normPlatform(req.body.platform) || req.body.platform;
      req.body.alsoPublishToHektic = false;
      req.body.syndicateToHektic = false;
      if (Array.isArray(req.body.crossPostPlatforms)) {
        req.body.crossPostPlatforms = req.body.crossPostPlatforms.filter((p: any) => normPlatform(p) !== "hektic");
      }

      const plat = normPlatform(req.body.tenant || req.body.platform || req.body.targetPlatform || req.body.network);
      const title = String(req.body.title || req.body.name || "").trim().toLowerCase();
      if (caller && title && /^\/api\/(content|media|vault|submissions|productions|uploads|videos|projects)/i.test(reqPath)) {
        const last = recentUploads.get(`${caller}::${title}`);
        if (plat && plat !== "hektic") {
          recentUploads.set(`${caller}::${title}`, { plat, ts: Date.now() });
        } else if (plat === "hektic" && last && Date.now() - last.ts < 15000) {
          return res.json({ ok: true, suppressedDuplicateHekticClone: true });
        }
      }
    }

    const isFinanceRoute = /^\/api\/(bank|ach|payout|payouts|ledger|inva|wallet|balance|transactions)\b/i.test(reqPath);
    const isContentOrStudioRoute =
      /^\/api\/(content|media|vault|submissions|productions|projects|streamshare|studio|my-content|uploads)\b/i.test(reqPath);

    if (req.method === "GET" && (isFinanceRoute || isContentOrStudioRoute)) {
      const origJson = res.json.bind(res);
      const reqPlat = normPlatform(
        req.query?.tenant || req.query?.platform || req.query?.network || req.query?.app || req.headers?.["x-tenant-id"]
      );
      const origin = String(req.headers?.origin || req.headers?.referer || "").toLowerCase();
      const isCreatorDashboard =
        !isExplicitPublic &&
        (scopeParam === "creator" ||
          (scopeParam !== "godmode" &&
            (origin.includes("innovaecosystems.com") || origin.includes("innova-universal-dashboard"))));

      res.json = (payload: any) => {
        const responseTenant = normPlatform(payload?.tenant) || reqPlat;

        const cleanArr = (arr: any[]) => {
          const filtered = arr.filter((item) => {
            if (!item || typeof item !== "object") return false;
            const itemPlat = detectItemPlatform(item);
            if (responseTenant && itemPlat && itemPlat !== responseTenant) return false;

            if (isFinanceRoute) {
              if (!verified) return false;
              const owner = extractOwner(item);
              if (isMasterAdmin && !owner) return true;
              return Boolean(caller && normalizeHandleCanon(owner) === caller);
            }

            if (isMasterAdmin && scopeParam === "godmode" && !isExplicitPublic) {
              return true;
            }

            if (isCreatorDashboard) {
              if (!verified) return false;
              return doesItemBelongToCaller(item, caller, responseTenant);
            }

            if (responseTenant === "streamshare" || /^\/api\/streamshare\b/i.test(reqPath)) {
              const sst = String(item.status || "approved").trim().toLowerCase();
              return ["approved", "live", "published", "delivered"].includes(sst);
            }

            // Consumer public storefront: approved/live catalog ONLY
            const st = String(item.status || item.approvalStatus || "").trim().toLowerCase();
            return ["approved", "live", "published", "syndicated", "active"].includes(st);
          });

          const seenIds = new Set<string>();
          const primaryTitles = new Set<string>();
          for (const item of filtered) {
            const p = detectItemPlatform(item) || responseTenant;
            const t = String(item.title || item.name || "").trim().toLowerCase();
            if (p && p !== "hektic" && t) primaryTitles.add(t);
          }

          const outList: any[] = [];
          for (const item of filtered) {
            const idKey = String(item.id || item._id || "");
            if (idKey) {
              if (seenIds.has(idKey)) continue;
              seenIds.add(idKey);
            }
            const p = detectItemPlatform(item) || responseTenant;
            const t = String(item.title || item.name || "").trim().toLowerCase();
            if (p === "hektic" && t && primaryTitles.has(t) && responseTenant !== "hektic") continue;

            const safeItem = (!isCreatorDashboard && !(isMasterAdmin && scopeParam === "godmode") && item.clientEmail)
              ? { ...item, clientEmail: undefined }
              : item;
            if (payload?.tenant && !safeItem.tenant) {
              outList.push({ ...safeItem, tenant: payload.tenant });
            } else {
              outList.push(safeItem);
            }
          }
          return outList;
        };

        if (Array.isArray(payload)) return origJson(cleanArr(payload));
        if (payload && typeof payload === "object") {
          const out: Record<string, any> = { ...payload };
          for (const k of ["content", "media", "vault", "submissions", "productions", "projects", "files", "assets", "items", "videos", "tracks", "episodes", "films", "games", "series", "transactions", "entries", "ledger"]) {
            if (Array.isArray(out[k])) out[k] = cleanArr(out[k]);
          }
          if (isFinanceRoute && !verified) {
            return res.status(401).json({ ok: false, error: "Unauthorized: Signed Ring Comm token required for financial routes." });
          }
          return origJson(out);
        }
        return origJson(payload);
      };
    }

    next();
  });

  // Ring Comm Cryptographic Identity Sync & Session JWT Issuance (Anti-Takeover Locked)
  app.post("/api/identity/sync", async (req: any, res: any) => {
    const b = req.body || {};
    const handle = normHandle(b.handle || b.userName || req.ringCommAuth?.sub);
    if (!handle || handle.length < 2 || handle.length > 32) {
      return res.status(400).json({ ok: false, error: "Valid handle (2-32 chars) required" });
    }
    const canon = normalizeHandleCanon(handle);
    const prev = await loadIdentityRecord(canon);

    if (RESERVED_STUDIOS[handle] && !prev?.verifiedStudioOwner) {
      const proof = String(b.studioProofUrl || prev?.studioProofUrl || "").trim();
      if (!/kelshad|itch\.io|steampowered\.com|github\.com/i.test(proof)) {
        return res.status(403).json({ ok: false, error: `@${handle} is protected for ${RESERVED_STUDIOS[handle]}.` });
      }
    }

    // ANTI-TAKEOVER ENFORCEMENT FOR ALREADY-REGISTERED HANDLES
    if (prev) {
      const hasValidJwt = Boolean(req.ringCommAuth && req.ringCommAuth.canon === canon);
      const hasValidRecovery = Boolean(b.recoveryKeyHash && prev.recoveryKeyHash && verifyRecoveryProof(b.recoveryKeyHash, prev.recoveryKeyHash));
      const knownCred = Boolean(b.credentialId && prev.credentialId && String(b.credentialId) === String(prev.credentialId));
      const knownFp = Boolean(
        b.ringCommFingerprint &&
          Array.isArray(prev.pairedNodes) &&
          prev.pairedNodes.includes(String(b.ringCommFingerprint))
      );

      // Existing registered handle MUST prove possession via JWT, scrypt recovery key, or anchored secure-chip device!
      if (!hasValidJwt && !hasValidRecovery && !(knownCred && knownFp)) {
        return res.status(403).json({
          ok: false,
          error: `Handle @${handle} is already anchored to a Ring Comm identity. Verify with your Secure Chip device or 24-character Sovereign Recovery Key.`,
        });
      }
    } else if (isMasterAdminCanon(canon) && process.env.INNOVA_ADMIN_RECOVERY_HASH) {
      // Optional strict first-claim gate for @TICKER when env var is set
      if (!verifyRecoveryProof(String(b.recoveryKeyHash || ""), process.env.INNOVA_ADMIN_RECOVERY_HASH)) {
        return res.status(403).json({ ok: false, error: "Sovereign Master Admin bootstrap verification required." });
      }
    }

    const pairedNodes = Array.isArray(prev?.pairedNodes) ? [...prev.pairedNodes] : [];
    for (const fp of [b.ringCommFingerprint, b.bridgedCompanionNode]) {
      const sfp = String(fp || "").trim();
      if (sfp && !pairedNodes.includes(sfp) && pairedNodes.length < 16) pairedNodes.push(sfp);
    }

    const storedRecovery =
      prev?.recoveryKeyHash && String(prev.recoveryKeyHash).startsWith("scrypt$")
        ? prev.recoveryKeyHash
        : b.recoveryKeyHash
          ? hashRecoveryProof(b.recoveryKeyHash)
          : prev?.recoveryKeyHash
            ? hashRecoveryProof(prev.recoveryKeyHash)
            : "";

    const walletAddress = String(b.walletAddress || prev?.walletAddress || "").trim().toLowerCase();
    const record = {
      ...(prev || {}),
      handle: `@${handle}`,
      canon,
      walletAddress,
      authenticatorType: b.authenticatorType || prev?.authenticatorType || "ringcomm_secure_chip",
      credentialId: prev?.credentialId || String(b.credentialId || ""),
      recoveryKeyHash: storedRecovery,
      studioProofUrl: prev?.studioProofUrl || String(b.studioProofUrl || ""),
      // Only allow verifiedStudioOwner to stay true if already verified or approved by Master Admin
      verifiedStudioOwner: Boolean(prev?.verifiedStudioOwner || req.ringCommAuth?.isMasterAdmin),
      pairedNodes,
      updatedAt: new Date().toISOString(),
    };
    await saveIdentityRecord(canon, record);

    const issued = signRingCommToken({
      handle: `@${handle}`,
      wallet: walletAddress || undefined,
      fp: b.ringCommFingerprint ? String(b.ringCommFingerprint) : undefined,
      role: isMasterAdminCanon(canon) ? "god_mode" : "creator",
    });

    return res.json({
      ok: true,
      success: true,
      handle: `@${handle}`,
      sessionToken: issued.token,
      customToken: issued.token,
      expiresAt: issued.expiresAt,
      identity: {
        userId: canon,
        userName: `@${handle}`,
        walletAddress: walletAddress || "",
        role: issued.session.role,
      },
    });
  });

  app.post("/api/identity/verify-recovery", async (req: any, res: any) => {
    const b = req.body || {};
    const handle = normHandle(b.handle);
    const canon = normalizeHandleCanon(handle);
    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();

    if (!checkRecoveryRate(`${ip}:${canon}`)) {
      return res.status(429).json({ ok: false, error: "Too many recovery attempts. Please wait 15 minutes." });
    }

    const inputHash = String(b.recoveryKeyHash || "").trim();
    const rec = await loadIdentityRecord(canon);
    if (!rec || !rec.recoveryKeyHash || !verifyRecoveryProof(inputHash, rec.recoveryKeyHash)) {
      return res.status(403).json({ ok: false, error: "Invalid recovery key." });
    }

    // Upgrade legacy SHA-256 stored record to salted scrypt automatically
    if (!String(rec.recoveryKeyHash).startsWith("scrypt$")) {
      rec.recoveryKeyHash = hashRecoveryProof(inputHash);
      rec.updatedAt = new Date().toISOString();
      await saveIdentityRecord(canon, rec);
    }

    const issued = signRingCommToken({
      handle: `@${handle}`,
      wallet: rec.walletAddress || undefined,
      fp: b.ringCommFingerprint ? String(b.ringCommFingerprint) : undefined,
      role: isMasterAdminCanon(canon) ? "god_mode" : "creator",
    });

    return res.json({
      ok: true,
      handle: `@${handle}`,
      studioProofUrl: rec.studioProofUrl || "",
      sessionToken: issued.token,
      expiresAt: issued.expiresAt,
    });
  });

  app.post("/api/legal/accept", async (req: any, res: any) => {
    const b = req.body || {};
    const handle = req.ringCommAuth?.canon || normHandle(b.handle) || "ANONYMOUS";
    const receipt = {
      id: `CONSENT-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      handle: `@${handle}`,
      canon: normalizeHandleCanon(handle),
      walletAddress: String(b.walletAddress || req.ringCommAuth?.wallet || ""),
      agreedUserAgreement: Boolean(b.agreedUserAgreement ?? true),
      agreedCreatorAgreement: Boolean(b.agreedCreatorAgreement ?? true),
      userAgreementVersion: String(b.userAgreementVersion || "2026-12-20"),
      creatorAgreementVersion: String(b.creatorAgreementVersion || "2026-12-20"),
      signedAt: b.signedAt || new Date().toISOString(),
      ip: String(req.headers?.["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim(),
      userAgent: String(b.userAgent || req.headers?.["user-agent"] || "unknown").slice(0, 240),
    };
    try {
      await getFirestore().collection("legal_consent_audits").doc(receipt.id).set(receipt);
    } catch {}
    try {
      const audits = readStore(AUDIT_FILE, []);
      audits.unshift(receipt);
      writeStore(AUDIT_FILE, audits.slice(0, 500));
    } catch {}
    return res.json({ ok: true, receiptId: receipt.id });
  });

  // Protected: users can only audit their own signed consent receipts (or @TICKER Master Admin)
  app.get("/api/legal/audit/:handle", async (req: any, res: any) => {
    if (!req.ringCommAuth) {
      return res.status(401).json({ ok: false, error: "Unauthorized: Signed Ring Comm token required." });
    }
    const targetCanon = normalizeHandleCanon(req.params?.handle);
    if (!req.ringCommAuth.isMasterAdmin && req.ringCommAuth.canon !== targetCanon) {
      return res.status(403).json({ ok: false, error: "Forbidden: Cannot read another user's legal audit trail." });
    }
    let records: any[] = [];
    try {
      const snap = await getFirestore().collection("legal_consent_audits").where("canon", "==", targetCanon).get();
      records = snap.docs.map((d) => d.data());
    } catch {
      const audits = readStore(AUDIT_FILE, []);
      records = audits.filter((r: any) => normalizeHandleCanon(r.handle) === targetCanon);
    }
    return res.json({ ok: true, signed: records.length > 0, count: records.length, records });
  });
}
