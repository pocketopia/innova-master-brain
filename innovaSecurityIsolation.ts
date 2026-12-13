// TypeScript / ESM Multi-Tenant Isolation & Ring Comm Security Routes for Master Brain Engine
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

  // 1. Multi-Tenant Firewall Middleware (Isolates Band Wars, Productions, StreamShare, Creator Bank & $INVA Ledger per @HANDLE)
  app.use((req: any, res: any, next: any) => {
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
    const isTicker = caller === 'TICKER' || caller === 'TICKERTWIZTED';

    if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') && req.body && typeof req.body === 'object') {
      if (caller) {
        req.body.ownerHandle = `@${caller}`;
        req.body.creatorHandle = `@${caller}`;
      }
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
    const isPublic = req.query && (req.query.public === 'true' || req.query.scope === 'public');
    const isPrivateRoute =
      /^\/api\/(content|media|vault|submissions|productions|projects|streamshare|studio|my-content|uploads|bank|payout|payouts|ledger|wallet|balance|transactions)\b/i.test(reqPath) &&
      !isPublic;

    if (req.method === 'GET' && isPrivateRoute) {
      const origJson = res.json.bind(res);
      const reqPlat = normPlatform(req.query?.tenant || req.query?.platform || req.query?.network || req.query?.app);

      res.json = (payload: any) => {
        const cleanArr = (arr: any[]) => {
          const owned = arr.filter((item) => {
            if (!item || typeof item !== 'object') return false;
            const titleNorm = String(item.title || item.name || item.projectName || '').toLowerCase().replace(/[\s_-]+/g, '');
            if ((titleNorm.includes('bandwars') || titleNorm.includes('bandwar')) && !isTicker) return false;
            const owner = normHandle(
              item.ownerHandle || item.creatorHandle || item.handle || item.userHandle || item.uploadedBy || item.creator || item.user || item.owner
            );
            if (!caller || owner !== caller) return false;
            const itemPlat = normPlatform(item.tenant || item.tenant || item.platform || item.network || item.targetPlatform || item.channel);
            if (reqPlat && itemPlat && itemPlat !== reqPlat) return false;
            return true;
          });

          const primaryTitles = new Set<string>();
          for (const item of owned) {
            const p = normPlatform(item.tenant || item.platform || item.network || item.targetPlatform);
            const t = String(item.title || item.name || '').trim().toLowerCase();
            if (p && p !== 'hektic' && t) primaryTitles.add(t);
          }
          return owned.filter((item) => {
            const p = normPlatform(item.tenant || item.platform || item.network || item.targetPlatform);
            const t = String(item.title || item.name || '').trim().toLowerCase();
            if (p === 'hektic' && t && primaryTitles.has(t) && reqPlat !== 'hektic') return false;
            return true;
          });
        };

        if (Array.isArray(payload)) return origJson(cleanArr(payload));
        if (payload && typeof payload === 'object') {
          const out: Record<string, any> = { ...payload };
          for (const k of ['content', 'media', 'vault', 'submissions', 'productions', 'projects', 'files', 'assets', 'items', 'videos', 'tracks', 'episodes', 'films', 'games', 'series', 'transactions', 'entries', 'ledger']) {
            if (Array.isArray(out[k])) out[k] = cleanArr(out[k]);
          }
          if (/^\/api\/(bank|payout|payouts|ledger|wallet|balance)\b/i.test(reqPath)) {
            const singleOwner = normHandle(out.ownerHandle || out.creatorHandle || out.handle || out.owner);
            if (!caller || (singleOwner && singleOwner !== caller) || (!singleOwner && !isTicker)) {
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

  // 2. Ring Comm Hardware Chip Identity, Cross-Laptop Recovery & Legal Consent Audit Endpoints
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
