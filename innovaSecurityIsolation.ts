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

  app.use((req: any, res: any, next: any) => {
    // Ensure CORS preflight always permits x-user-name & x-tenant-id
    const reqHdrs = req.headers?.['access-control-request-headers'];
    if (reqHdrs) {
      res.header('Access-Control-Allow-Headers', reqHdrs);
    }

    const caller = normHandle(
      req.headers?.['x-user-name'] ||
        req.query?.handle ||
        req.query?.user ||
        req.query?.ownerHandle ||
        req.body?.ownerHandle ||
        req.body?.creatorHandle ||
        req.body?.handle
    );
    req.innovaCallerHandle = caller;
    const isMasterAdmin = caller === 'TICKER' || caller.replace(/[._-]/g, '') === 'TICKERTWIZTED';

    // Stamp new POST/PUT uploads with ownerHandle & prevent automatic Hektic TV duplicate cloning
    if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') && req.body && typeof req.body === 'object') {
      if (caller && !req.body.ownerHandle) req.body.ownerHandle = `@${caller}`;
      if (caller && !req.body.creatorHandle) req.body.creatorHandle = `@${caller}`;
      if (req.body.platform) req.body.platform = normPlatform(req.body.platform) || req.body.platform;
      req.body.alsoPublishToHektic = false;
      req.body.syndicateToHektic = false;
      if (Array.isArray(req.body.crossPostPlatforms)) {
        req.body.crossPostPlatforms = req.body.crossPostPlatforms.filter((p: any) => normPlatform(p) !== 'hektic');
      }

      const plat = normPlatform(req.body.tenant || req.body.platform || req.body.targetPlatform || req.body.network);
      const title = String(req.body.title || req.body.name || '').trim().toLowerCase();
      if (caller && title && /^\/api\/(content|media|vault|submissions|productions|uploads|videos|projects)/i.test(req.path || '')) {
        const last = recentUploads.get(`${caller}::${title}`);
        if (plat && plat !== 'hektic') {
          recentUploads.set(`${caller}::${title}`, { plat, ts: Date.now() });
        } else if (plat === 'hektic' && last && Date.now() - last.ts < 15000) {
          return res.json({ ok: true, suppressedDuplicateHekticClone: true });
        }
      }
    }

    const reqPath = String(req.path || '');
    const isFinanceRoute = /^\/api\/(bank|ach|payout|payouts|ledger|inva|wallet|balance|transactions)\b/i.test(reqPath);
    const isContentOrStudioRoute =
      /^\/api\/(content|media|vault|submissions|productions|projects|streamshare|studio|my-content|uploads)\b/i.test(reqPath);

    if (req.method === 'GET' && (isFinanceRoute || isContentOrStudioRoute)) {
      const origJson = res.json.bind(res);
      const reqPlat = normPlatform(
        req.query?.tenant || req.query?.platform || req.query?.network || req.query?.app || req.headers?.['x-tenant-id']
      );
      const origin = String(req.headers?.origin || req.headers?.referer || '').toLowerCase();
      const scopeParam = String(req.query?.scope || req.headers?.['x-admin-scope'] || '').trim().toLowerCase();
      const isExplicitPublic = req.query?.public === 'true' || scopeParam === 'public';
      const isCreatorDashboard =
        !isExplicitPublic &&
        (scopeParam === 'creator' ||
          (scopeParam === 'godmode' && !isMasterAdmin) ||
          (scopeParam !== 'godmode' &&
            (origin.includes('innovaecosystems.com') || origin.includes('innova-universal-dashboard'))));

      res.json = (payload: any) => {
        const responseTenant = normPlatform(payload?.tenant) || reqPlat;

        const cleanArr = (arr: any[]) => {
          const filtered = arr.filter((item) => {
            if (!item || typeof item !== 'object') return false;

            const itemPlat = detectItemPlatform(item);
            // Enforce platform boundary if item carries an explicit platform tag/ID prefix
            if (responseTenant && itemPlat && itemPlat !== responseTenant) return false;

            // 1. Finance & StreamShare routes are ALWAYS strictly isolated
            if (isFinanceRoute) {
              const owner = extractOwner(item);
              if (isMasterAdmin && !owner) return true;
              return Boolean(caller && owner === caller);
            }

            const isGodModeRequest = isMasterAdmin && scopeParam === 'godmode' && !isExplicitPublic;

            // 2. GOD MODE CONSOLE ONLY (@TICKER + scope=godmode): Full multi-tenant moderation queue visibility
            if (isGodModeRequest) {
              return true;
            }

            // 3. PERSONAL CREATOR DASHBOARDS (Universal Dashboard / scope=creator for ALL users including @TICKER): Strict private studio isolation!
            if (isCreatorDashboard) {
              return doesItemBelongToCaller(item, caller, responseTenant);
            }

            // 4. STREAMSHARE CONSUMER / TV VIEWER APP: Allow approved/delivered items for Friend Share Pass & @CLIENT vault unlocking (clientEmail stripped below)
            if (responseTenant === 'streamshare' || /^\/api\/streamshare\b/i.test(reqPath)) {
              const sst = String(item.status || 'approved').trim().toLowerCase();
              return ['approved', 'live', 'published', 'delivered'].includes(sst);
            }

            // 5. CONSUMER STREAMING & TV APPS (Kreation, MVN, ArcHaven, HekticTV): Strictly serve approved/live catalog ONLY (even when viewer sends x-user-name)
            const st = String(item.status || item.approvalStatus || '').trim().toLowerCase();
            return ['approved', 'live', 'published', 'syndicated', 'active'].includes(st);
          });

          // Deduplicate exact IDs & suppress auto-cloned Hektic copies when viewing non-Hektic tenants
          const seenIds = new Set<string>();
          const primaryTitles = new Set<string>();
          for (const item of filtered) {
            const p = detectItemPlatform(item) || responseTenant;
            const t = String(item.title || item.name || '').trim().toLowerCase();
            if (p && p !== 'hektic' && t) primaryTitles.add(t);
          }

          const outList: any[] = [];
          for (const item of filtered) {
            const idKey = String(item.id || item._id || '');
            if (idKey) {
              if (seenIds.has(idKey)) continue;
              seenIds.add(idKey);
            }
            const p = detectItemPlatform(item) || responseTenant;
            const t = String(item.title || item.name || '').trim().toLowerCase();
            if (p === 'hektic' && t && primaryTitles.has(t) && responseTenant !== 'hektic') continue;

            const safeItem = (!isCreatorDashboard && !(isMasterAdmin && scopeParam === 'godmode') && item.clientEmail)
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
        if (payload && typeof payload === 'object') {
          const out: Record<string, any> = { ...payload };
          for (const k of ['content', 'media', 'vault', 'submissions', 'productions', 'projects', 'files', 'assets', 'items', 'videos', 'tracks', 'episodes', 'films', 'games', 'series', 'transactions', 'entries', 'ledger']) {
            if (Array.isArray(out[k])) out[k] = cleanArr(out[k]);
          }
          if (isFinanceRoute) {
            const singleOwner = extractOwner(out);
            if (!caller || (singleOwner && singleOwner !== caller) || (!singleOwner && !isMasterAdmin)) {
              return origJson({
                ok: true,
                ownerHandle: caller ? `@${caller}` : '',
                balance: 0,
                invaBalance: 0,
                pendingPayout: 0,
                bankConnected: false,
                bankName: '',
                accountLast4: '',
                routingLast4: '',
                transactions: [],
                entries: [],
              });
            }
          }
          return origJson(out);
        }
        return origJson(payload);
      };
    }

    next();
  });

  // Ring Comm Security, Anti-Squatting & Legal Audit Endpoints
  app.post('/api/identity/sync', (req: any, res: any) => {
    const b = req.body || {};
    const handle = normHandle(b.handle || req.headers?.['x-user-name']);
    if (!handle || handle.length < 2) return res.status(400).json({ ok: false, error: 'Handle required' });
    const store = readStore(ID_FILE, {});
    const prev = store[handle] || {};
    if (RESERVED_STUDIOS[handle] && !prev.verifiedStudioOwner) {
      const proof = String(b.studioProofUrl || prev.studioProofUrl || '').trim();
      if (!/kelshad|itch\.io|steampowered\.com|github\.com/i.test(proof)) {
        return res.status(403).json({ ok: false, error: `@${handle} is protected for ${RESERVED_STUDIOS[handle]}.` });
      }
    }
    const pairedNodes = Array.isArray(prev.pairedNodes) ? [...prev.pairedNodes] : [];
    for (const fp of [b.ringCommFingerprint, b.bridgedCompanionNode]) {
      if (fp && !pairedNodes.includes(fp)) pairedNodes.push(fp);
    }
    store[handle] = {
      ...prev,
      handle: `@${handle}`,
      authenticatorType: b.authenticatorType || prev.authenticatorType || 'ringcomm_secure_chip',
      credentialId: b.credentialId || prev.credentialId || '',
      recoveryKeyHash: prev.recoveryKeyHash || b.recoveryKeyHash || '',
      studioProofUrl: b.studioProofUrl || prev.studioProofUrl || '',
      verifiedStudioOwner: Boolean(b.studioProofUrl || prev.verifiedStudioOwner),
      pairedNodes,
      updatedAt: new Date().toISOString(),
    };
    writeStore(ID_FILE, store);
    return res.json({ ok: true, handle: `@${handle}` });
  });

  app.post('/api/identity/verify-recovery', (req: any, res: any) => {
    const b = req.body || {};
    const handle = normHandle(b.handle);
    const hash = String(b.recoveryKeyHash || '').trim().toLowerCase();
    const store = readStore(ID_FILE, {});
    const rec = store[handle];
    if (!rec || !rec.recoveryKeyHash || rec.recoveryKeyHash.toLowerCase() !== hash) {
      return res.status(403).json({ ok: false, error: 'Invalid recovery key hash.' });
    }
    return res.json({ ok: true, handle: `@${handle}`, studioProofUrl: rec.studioProofUrl || '' });
  });

  app.post('/api/legal/accept', (req: any, res: any) => {
    const b = req.body || {};
    const handle = normHandle(b.handle || req.headers?.['x-user-name']) || 'ANONYMOUS';
    const audits = readStore(AUDIT_FILE, []);
    const receipt = {
      id: `CONSENT-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      handle: `@${handle}`,
      walletAddress: b.walletAddress || '',
      agreedUserAgreement: Boolean(b.agreedUserAgreement ?? true),
      agreedCreatorAgreement: Boolean(b.agreedCreatorAgreement ?? true),
      userAgreementVersion: b.userAgreementVersion || '2026-12-12',
      creatorAgreementVersion: b.creatorAgreementVersion || '2026-12-12',
      signedAt: b.signedAt || new Date().toISOString(),
      ip: req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown',
      userAgent: b.userAgent || req.headers?.['user-agent'] || 'unknown',
    };
    audits.unshift(receipt);
    writeStore(AUDIT_FILE, audits);
    return res.json({ ok: true, receiptId: receipt.id });
  });

  app.get('/api/legal/audit/:handle', (req: any, res: any) => {
    const handle = normHandle(req.params?.handle);
    const audits = readStore(AUDIT_FILE, []);
    const records = audits.filter((r: any) => normHandle(r.handle) === handle);
    return res.json({ ok: true, signed: records.length > 0, count: records.length, records });
  });
}
