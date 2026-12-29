import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';

const TEST_ENV = {
  ...process.env,
  INNOVA_JWT_SECRET: 'playwright_engine_isolated_test_secret_64bytes_0123456789abcdef01',
};

function mintRoleJwt(handle: string, role: 'creator' | 'god_mode', wallet: string): string {
  const cmd = `npx tsx -e "import('./src/security/ringCommAuth.ts').then(m => console.log(m.signRingCommToken({ handle: '${handle}', role: '${role}', wallet: '${wallet}' }).token))"`;
  return execSync(cmd, { env: TEST_ENV, encoding: 'utf8' }).trim().split('\n').pop()!.trim();
}

test('Role Protection: Guest can read public catalog while protected mutations require Ring Comm JWT', async ({ request }) => {
  const pubRes = await request.get('/api/content?tenant=Kreation&public=true');
  expect(pubRes.status()).toBe(200);

  const payoutRes = await request.post('/api/wallet/payouts/request', {
    headers: { 'Idempotency-Key': 'pw_guest_payout_block_1' },
    data: { walletAddress: '0xguest', amountUsdCents: 3000 },
  });
  expect(payoutRes.status()).toBe(401);
});

test('Role Protection: Creator JWT accesses own ledger, blocked from Treasury Mint & raw ABA bank input', async ({ request }) => {
  const creatorJwt = mintRoleJwt('@PW_CREATOR', 'creator', '0xpwcreator');

  const balRes = await request.get('/api/wallet/balance/0xpwcreator', {
    headers: { Authorization: `Bearer ${creatorJwt}` },
  });
  expect(balRes.status()).toBe(200);

  const mintAttempt = await request.post('/api/wallet/mint', {
    headers: { Authorization: `Bearer ${creatorJwt}`, 'Idempotency-Key': 'pw_creator_mint_deny' },
    data: { walletAddress: '0xpwcreator', amount: 1000 },
  });
  expect(mintAttempt.status()).toBe(403);

  const rawBankAttempt = await request.post('/api/wallet/payouts/request', {
    headers: { Authorization: `Bearer ${creatorJwt}`, 'Idempotency-Key': 'pw_creator_raw_aba' },
    data: { walletAddress: '0xpwcreator', amountUsdCents: 3000, routingNumber: '021000021' },
  });
  expect(rawBankAttempt.status()).toBe(400);
});

test('Role Protection: Sovereign Master Admin (@TICKER) accesses ledger reconciliation cleanly', async ({ request }) => {
  const adminJwt = mintRoleJwt('@TICKER', 'god_mode', '0xticker');
  const recRes = await request.get('/api/wallet/reconcile', {
    headers: { Authorization: `Bearer ${adminJwt}` },
  });
  expect(recRes.status()).toBe(200);
  const body = await recRes.json();
  expect(body.hashChainValid).toBe(true);
  expect(body.zeroSumBalanced).toBe(true);
});
