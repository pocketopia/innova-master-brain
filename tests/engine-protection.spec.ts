import { test, expect } from '@playwright/test';
import fs from 'node:fs';

test('Master Brain Engine health & Firestore rules lock check', async ({ request }) => {
  const health = await request.get('/api/health');
  expect(health.status()).toBe(200);

  expect(fs.existsSync('./firestore.rules')).toBeTruthy();
  const rules = fs.readFileSync('./firestore.rules', 'utf8');
  expect(rules).toContain('ringcomm_identities');
  expect(rules).toContain('ringcomm_activations');
  expect(rules).toContain('ledger_accounts');
});

test('Master Brain CORS & Zero-Trust auth boundary blocks', async ({ request }) => {
  const corsEvil = await request.fetch('/api/content', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://evil.example',
      'Access-Control-Request-Method': 'POST',
    },
  });
  expect(corsEvil.status()).toBe(403);
  expect(corsEvil.headers()['access-control-allow-origin'] || '').toBe('');

  const spoofGod = await request.get('/api/content?tenant=Kreation&scope=godmode', {
    headers: { 'x-user-name': '@TICKER', 'x-admin-scope': 'godmode' },
  });
  expect(spoofGod.status()).toBe(401);

  const unauthMint = await request.post('/api/wallet/mint', {
    data: { walletAddress: '0xattacker', amount: 50000 },
  });
  expect(unauthMint.status()).toBe(401);

  const unauthZip = await request.post('/api/media/extract-kreation-zip', {
    data: { zipUrl: 'https://evil.example/bomb.zip' },
  });
  expect(unauthZip.status()).toBe(401);

  const forgedStripe = await request.post('/api/wallet/stripe-webhook', {
    headers: { 'stripe-signature': 't=1700000000,v1=deadbeef' },
    data: { id: 'evt_fake', type: 'checkout.session.completed' },
  });
  expect(forgedStripe.status()).toBe(400);
});

test('Ring Comm Activation open-redirect block & 5-platform pairing issue', async ({ request }) => {
  const evilRedirect = await request.post('/api/auth/activation/start', {
    data: { platform: 'kreation', mode: 'web', returnUrl: 'https://evil.example/phish' },
  });
  expect(evilRedirect.status()).toBe(400);

  for (const platform of ['kreation', 'mvn', 'archaven', 'hektic', 'streamshare']) {
    const startRes = await request.post('/api/auth/activation/start', {
      data: { platform, mode: 'tv', deviceLabel: 'Playwright Store QA TV' },
    });
    expect(startRes.status()).toBe(201);
    const body = await startRes.json();
    expect(body.userCode).toMatch(/^INV-[A-Z0-9]{6}$/);
    expect(body.verificationUri).toBe('https://innovaecosystems.com/activate');
  }
});
