# PROJECT CONTRACT — Innova Ecosystem Engineering Standard

1. **Modular File Architecture (`< 300` Lines):**
   - Place all new features, UI panels, and business logic in small, single-responsibility modules under `src/features/` or `src/components/` (`features/` or `components/` in root-layout apps).
   - Keep every new or edited module strictly under **300 lines**. Extract focused sub-components or service modules rather than expanding large legacy files.

2. **Playwright Login-Role & Core-Feature Protection (`tests/`):**
   - Every repository must maintain automated Playwright specs in `tests/` (`< 300` lines per spec) covering:
     - **Guest / Unauthenticated Role** (friction-free browsing on public surfaces; `HTTP 401` on protected mutations).
     - **Verified Ring Comm `@USER.NAME` Creator / Studio Role** (authenticated session persistence and tenant isolation).
     - **Store-Aware TV & Roku Modes** (neutral pairing on Smart TVs; zero external web steering in Roku mode).
     - **Sovereign `@TICKER` God Mode Isolation** (admin surfaces and treasury minting strictly restricted to `@TICKER`).
     - **Bundle & Edge Hygiene** (OWASP ASVS L2 headers in `vercel.json`, zero `.map` source maps in `dist/`, zero leaked secrets).

3. **Mandatory Pre-Deploy Verification Gate:**
   - Run `npm run ship:verify` after any edit and before any `npx vercel --prod` or production push.
   - Delivery aborts automatically if environment keys, forbidden mock tokens, `tsc --noEmit`, `vite build`, or Playwright (`Desktop-Chrome` + `iPhone-WebKit`) fail.

4. **Fintech & Security Invariants:**
   - Never accept, transmit, or store raw 9-digit ABA routing or bank account numbers; use tokenized **Stripe Connect Express** exclusively.
   - Maintain strict separation between closed-loop consumer `$INVA` credits (`$2,000/day` load cap, non-cashable by buyers) and creator USD ACH royalty payouts (`$25.00` minimum).
