import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';

const TEST_ENV = {
  ...process.env,
  INNOVA_JWT_SECRET: 'playwright_engine_isolated_test_secret_64bytes_0123456789abcdef01',
};
const WEBHOOK_SECRET = 'whsec_playwright_engine_test_secret_987654321';

function mintJwt(handle: string, role: 'creator' | 'god_mode', wallet: string): string {
  const cmd = `npx tsx -e "import('./src/security/ringCommAuth.ts').then(m => console.log(m.signRingCommToken({ handle: '${handle}', role: '${role}', wallet: '${wallet}' }).token))"`;
  return execSync(cmd, { env: TEST_ENV, encoding: 'utf8' }).trim().split('\n').pop()!.trim();
}

function signWebhook(rawPayload: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawPayload}`, 'utf8').digest('hex');
  return `t=${ts},v1=${sig}`;
}

test('Fintech E2E: Stripe Connect Express blocks raw ABA & completes tokenized onboarding', async ({ request }) => {
  const creatorJwt = mintJwt('@FIN_STUDIO', 'creator', '0xfinstudio');

  const rawReject = await request.post('/api/wallet/connect/onboard', {
    headers: { Authorization: `Bearer ${creatorJwt}` },
    data: { walletAddress: '0xfinstudio', routingNumber: '021000021', accountNumber: '1234567890' },
  });
  expect(rawReject.status()).toBe(400);

  const onboard = await request.post('/api/wallet/connect/onboard', {
    headers: { Authorization: `Bearer ${creatorJwt}` },
    data: { walletAddress: '0xfinstudio' },
  });
  expect(onboard.status()).toBe(200);
  const obBody = await onboard.json();
  expect(obBody.accountId).toMatch(/^acct_/);
  expect(obBody.payoutsEnabled).toBe(true);

  const status = await request.get('/api/wallet/connect/status?walletAddress=0xfinstudio', {
    headers: { Authorization: `Bearer ${creatorJwt}` },
  });
  expect(status.status()).toBe(200);
  expect((await status.json()).connected).toBe(true);
});

test('Fintech E2E: $INVA & USD 80/20 Game Sales -> ACH Transfer -> 1099-K CSV -> Zero-Sum Audit', async ({ request }) => {
  const buyerJwt = mintJwt('@FIN_PLAYER', 'creator', '0xfinplayer');
  const creatorJwt = mintJwt('@FIN_CREATOR', 'creator', '0xfincreator');
  const adminJwt = mintJwt('@TICKER', 'god_mode', '0xticker');

  expect((await request.post('/api/wallet/connect/onboard', {
    headers: { Authorization: `Bearer ${creatorJwt}` },
    data: { walletAddress: '0xfincreator' },
  })).status()).toBe(200);

  // FinCEN $2,000/day (200,000 $INVA) cap check
  expect((await request.post('/api/wallet/checkout/create-session', {
    headers: { Authorization: `Bearer ${buyerJwt}` },
    data: { rail: 'inva_topup', walletAddress: '0xfinplayer', amountCents: 250000 },
  })).status()).toBe(400);

  expect((await request.post('/api/wallet/checkout/create-session', {
    headers: { Authorization: `Bearer ${buyerJwt}` },
    data: { rail: 'inva_topup', walletAddress: '0xfinplayer', amountCents: 2000 },
  })).status()).toBe(200);

  // Signed webhook credits buyer 2,000 $INVA ($20.00)
  const topUpEvt = JSON.stringify({
    id: 'evt_fin_inva_load_1',
    type: 'checkout.session.completed',
    data: { object: { amount_total: 2000, metadata: { rail: 'inva_topup', walletAddress: '0xfinplayer', ownerHandle: '@FIN_PLAYER' } } },
  });
  expect((await request.post('/api/wallet/stripe-webhook', {
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signWebhook(topUpEvt) },
    data: topUpEvt,
  })).status()).toBe(200);

  // $INVA game purchase ($20.00 -> creator gets 80% = $16.00 / 1600 cents)
  const spendGame = await request.post('/api/wallet/spend', {
    headers: { Authorization: `Bearer ${buyerJwt}`, 'Idempotency-Key': 'fin_inva_game_buy_1' },
    data: {
      walletAddress: '0xfinplayer', txType: 'game_purchase', amount: 2000,
      gameId: 'kreation-indie-1', creatorWallet: '0xfincreator', creatorHandle: '@FIN_CREATOR', creatorSplitPct: 80,
    },
  });
  expect(spendGame.status()).toBe(200);
  const spendBody = await spendGame.json();
  expect(spendBody.newBalance).toBe(0);
  expect(spendBody.creatorRoyalty.creatorNetCents).toBe(1600);
  expect(spendBody.creatorRoyalty.platformFeeCents).toBe(400);

  // Direct USD Stripe Checkout game purchase ($30.00 -> creator gets 80% = $24.00 / 2400 cents)
  const usdGameEvt = JSON.stringify({
    id: 'evt_fin_usd_game_1',
    type: 'checkout.session.completed',
    data: {
      object: {
        amount_total: 3000,
        metadata: { rail: 'game_purchase_usd', gameId: 'kreation-indie-2', creatorWallet: '0xfincreator', creatorHandle: '@FIN_CREATOR', creatorSplitPct: '80' },
      },
    },
  });
  expect((await request.post('/api/wallet/stripe-webhook', {
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signWebhook(usdGameEvt) },
    data: usdGameEvt,
  })).status()).toBe(200);

  // Creator holds $16 + $24 = $40.00 (4000 cents) -> withdraws $30.00 (3000 cents) via Stripe Connect Transfer
  const cBal = await request.get('/api/wallet/balance/0xfincreator', { headers: { Authorization: `Bearer ${creatorJwt}` } });
  expect((await cBal.json()).usdAvailableCents).toBe(4000);

  const payout = await request.post('/api/wallet/payouts/request', {
    headers: { Authorization: `Bearer ${creatorJwt}`, 'Idempotency-Key': 'fin_creator_payout_1' },
    data: { walletAddress: '0xfincreator', amountUsdCents: 3000 },
  });
  expect(payout.status()).toBe(200);
  const payBody = await payout.json();
  expect(payBody.usdAvailableCents).toBe(1000);
  expect(payBody.usdPendingCents).toBe(3000);
  expect(payBody.stripeTransferId).toMatch(/^tr_/);

  // 1099-K CSV reconciliation: $50.00 gross, $10.00 platform fee, $40.00 net
  const taxCsv = await request.get('/api/wallet/tax/1099k-export?walletAddress=0xfincreator&format=csv', {
    headers: { Authorization: `Bearer ${creatorJwt}` },
  });
  expect(taxCsv.status()).toBe(200);
  const csvTxt = await taxCsv.text();
  expect(csvTxt).toContain('TOTAL_RECONCILIATION');
  expect(csvTxt).toContain('50.00,10.00,40.00');

  // Double-entry hash-chain & zero-sum balance check
  const rec = await request.get('/api/wallet/reconcile', { headers: { Authorization: `Bearer ${adminJwt}` } });
  const recBody = await rec.json();
  expect(recBody.hashChainValid).toBe(true);
  expect(recBody.zeroSumBalanced).toBe(true);
});
