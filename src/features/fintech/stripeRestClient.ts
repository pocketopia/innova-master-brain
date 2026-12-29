import crypto from "crypto";

const STRIPE_API_BASE = "https://api.stripe.com/v1";

export interface StripeConnectAccountState {
  accountId: string;
  mode: "live_stripe" | "sandbox_ledger";
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  bankName: string;
  bankLast4: string;
}

export function getStripeSecretKey(): string {
  return String(process.env.STRIPE_SECRET_KEY || "").trim();
}

export function isStripeConfigured(): boolean {
  const k = getStripeSecretKey();
  return k.startsWith("sk_live_") || k.startsWith("sk_test_") || k.startsWith("rk_");
}

function isProd(): boolean {
  return process.env.NODE_ENV === "production";
}

async function stripePost(endpoint: string, fields: Record<string, string>, idemKey?: string) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${getStripeSecretKey()}`,
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (idemKey) headers["Idempotency-Key"] = idemKey;
  const resp = await fetch(`${STRIPE_API_BASE}${endpoint}`, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields),
  });
  const data: any = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data?.error?.message || `Stripe API error (${resp.status}) on ${endpoint}`);
  return data;
}

async function stripeGet(endpoint: string) {
  const resp = await fetch(`${STRIPE_API_BASE}${endpoint}`, {
    headers: { Authorization: `Bearer ${getStripeSecretKey()}` },
  });
  const data: any = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data?.error?.message || `Stripe API error (${resp.status}) on ${endpoint}`);
  return data;
}

export async function createOrResumeExpressAccount(params: {
  existingAccountId?: string;
  ownerHandle: string;
  walletAddress: string;
  email?: string;
  returnUrl: string;
  refreshUrl: string;
}): Promise<{ account: StripeConnectAccountState; onboardingUrl: string }> {
  if (!isStripeConfigured()) {
    if (isProd()) throw new Error("STRIPE_KEY_REQUIRED: Set STRIPE_SECRET_KEY in Render for live Stripe Connect Express.");
    const acctId =
      params.existingAccountId ||
      `acct_sandbox_${crypto.createHash("sha256").update(params.walletAddress).digest("hex").slice(0, 12)}`;
    return {
      account: {
        accountId: acctId,
        mode: "sandbox_ledger",
        chargesEnabled: true,
        payoutsEnabled: true,
        detailsSubmitted: true,
        bankName: "Stripe Connect Sandbox Bank",
        bankLast4: "6789",
      },
      onboardingUrl: `${params.returnUrl}${params.returnUrl.includes("?") ? "&" : "?"}stripe_connect=sandbox_verified&acct=${acctId}`,
    };
  }

  let accountId = params.existingAccountId || "";
  if (!accountId) {
    const created = await stripePost("/accounts", {
      type: "express",
      country: "US",
      ...(params.email ? { email: params.email } : {}),
      "capabilities[card_payments][requested]": "true",
      "capabilities[transfers][requested]": "true",
      "metadata[ownerHandle]": params.ownerHandle,
      "metadata[walletAddress]": params.walletAddress,
    });
    accountId = String(created.id);
  }

  const link = await stripePost("/account_links", {
    account: accountId,
    refresh_url: params.refreshUrl,
    return_url: params.returnUrl,
    type: "account_onboarding",
  });
  return { account: await retrieveExpressAccountStatus(accountId), onboardingUrl: String(link.url) };
}

export async function retrieveExpressAccountStatus(accountId: string): Promise<StripeConnectAccountState> {
  if (!isStripeConfigured()) {
    return {
      accountId,
      mode: "sandbox_ledger",
      chargesEnabled: true,
      payoutsEnabled: true,
      detailsSubmitted: true,
      bankName: "Stripe Connect Sandbox Bank",
      bankLast4: "6789",
    };
  }
  const acct = await stripeGet(`/accounts/${encodeURIComponent(accountId)}`);
  const ext = Array.isArray(acct?.external_accounts?.data) ? acct.external_accounts.data[0] : null;
  return {
    accountId: String(acct.id || accountId),
    mode: "live_stripe",
    chargesEnabled: Boolean(acct.charges_enabled),
    payoutsEnabled: Boolean(acct.payouts_enabled),
    detailsSubmitted: Boolean(acct.details_submitted),
    bankName: String(ext?.bank_name || (acct.payouts_enabled ? "Verified ACH Bank" : "")),
    bankLast4: String(ext?.last4 || ""),
  };
}

export async function createExpressDashboardLoginLink(accountId: string): Promise<string> {
  if (!isStripeConfigured()) {
    if (isProd()) throw new Error("STRIPE_KEY_REQUIRED: Set STRIPE_SECRET_KEY in Render for Express Dashboard.");
    return `https://innovaecosystems.com/?stripe_express_portal=sandbox&acct=${encodeURIComponent(accountId)}`;
  }
  const link = await stripePost(`/accounts/${encodeURIComponent(accountId)}/login_links`, {});
  return String(link.url);
}

export async function createStripeCheckoutSession(params: {
  amountCents: number;
  productName: string;
  description: string;
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
  idempotencyKey?: string;
}): Promise<{ sessionId: string; checkoutUrl: string; mode: "live_stripe" | "sandbox_ledger" }> {
  if (!isStripeConfigured()) {
    if (isProd()) throw new Error("STRIPE_KEY_REQUIRED: Set STRIPE_SECRET_KEY in Render for live Stripe Checkout.");
    const sid = `cs_sandbox_${crypto.randomBytes(8).toString("hex")}`;
    return {
      sessionId: sid,
      checkoutUrl: `${params.successUrl}${params.successUrl.includes("?") ? "&" : "?"}session_id=${sid}&sandbox=1`,
      mode: "sandbox_ledger",
    };
  }
  const fields: Record<string, string> = {
    mode: "payment",
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(params.amountCents),
    "line_items[0][price_data][product_data][name]": params.productName.slice(0, 120),
    "line_items[0][price_data][product_data][description]": params.description.slice(0, 240),
  };
  for (const [k, v] of Object.entries(params.metadata)) fields[`metadata[${k}]`] = String(v).slice(0, 200);
  const sess = await stripePost("/checkout/sessions", fields, params.idempotencyKey);
  return { sessionId: String(sess.id), checkoutUrl: String(sess.url), mode: "live_stripe" };
}

export async function dispatchConnectTransfer(params: {
  destinationAccountId: string;
  amountCents: number;
  transferGroup: string;
  idempotencyKey: string;
  description: string;
}): Promise<{ transferId: string; mode: "live_stripe" | "sandbox_ledger"; status: string }> {
  if (!isStripeConfigured()) {
    return {
      transferId: `tr_sandbox_${crypto.randomBytes(6).toString("hex")}`,
      mode: "sandbox_ledger",
      status: "queued_for_ach_settlement",
    };
  }
  const tr = await stripePost(
    "/transfers",
    {
      amount: String(params.amountCents),
      currency: "usd",
      destination: params.destinationAccountId,
      transfer_group: params.transferGroup,
      description: params.description.slice(0, 180),
    },
    params.idempotencyKey
  );
  return { transferId: String(tr.id), mode: "live_stripe", status: "transferred_to_connect_express" };
}
