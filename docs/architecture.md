# MCA Website Architecture

How minecraftclubofamerica.me is put together, and where each platform
responsibility lives. Keep this current when a piece changes.

## Shape

- **Frontend:** static HTML/CSS/vanilla JS in this repo root. Pages load
  per-page scripts (`*.page.js`) plus shared `nav.js`, `style.css`, and
  `supabase.js`. No build step; what is in the repo is what is served.
- **Hosting/CDN:** Cloudflare (Workers static assets, see
  `wrangler.jsonc`). `_headers` sets CSP and caching; `sw.js` precaches
  the app shell and self-hosted Open Sans fonts for repeat visits.
- **Backend:** Supabase project `hjaywokvgdzhvsoygctc` — Postgres,
  Auth (PKCE), Storage buckets, and Edge Functions for checkout/webhook
  and notification work. The browser uses the publishable key only;
  secret keys never ship to the client.
- **Data rules:** row-level security on every public table, permission
  checks through `user_has_permission(...)`, and storage policies per
  bucket. Schema changes land as files in `supabase/migrations/`.

## Auth and permissions

Supabase Auth issues the session; `public_profiles`, roles, and
permission JSONBs decide what an account may do. RLS is the enforcement
layer — the UI hides what RLS would deny, never the other way around.
Under-13 accounts stay restricted until parental consent is recorded.

## Payments

Checkout and webhook Edge Functions exist, with server-side prices and
purchase caps. The real money path stays unproven until Stripe secrets
are configured and a live checkout-to-membership test passes; treat
payment status as configuration-dependent, not assumed.

## CI and testing

- `.github/workflows/ci.yml` runs on pushes and PRs to `main`:
  JavaScript syntax checks, `tests/csp-check.js`, and
  `tests/static-checks.test.js` (fonts self-hosted, no secret patterns
  in served files, page basics, error-reporting wiring).
- SQL suites in `tests/` cover backend rules; see `tests/README.md`
  for what has actually been executed versus only reviewed.
- Browser-level behavior still needs a real browser pass; static
  checks do not prove interactive flows.

## Monitoring and error tracking

- `.github/workflows/uptime.yml` checks the homepage, key pages, and
  Supabase Auth health every 30 minutes; a failed run is the alert.
- A daily deep check (outside this repo) covers the same pages plus
  project health and stays quiet unless something breaks.
- Browser errors report to `public.client_error_reports`
  (insert-only for clients; review via the Supabase dashboard).
  Reports carry page path, message, source location, a truncated
  stack, and user agent — no account IDs, query strings, or form data.

## Scaling posture

Static assets scale through Cloudflare; the database is the bottleneck
to watch. Current posture: indexed lookups for hot paths, list pages
fetch bounded result sets, and heavy work (checkout, webhooks) runs in
Edge Functions. Known next steps before real load: apply and verify
the draft indexes in `docs/pass3-index-drafts.sql`, add pagination to
any unbounded list query, and load-test the join/membership path.
Scaling is architecturally reasonable but not yet load-proven.

## Change flow

Website changes go through a branch and PR; `main` is what deploys.
Supabase changes are applied deliberately and recorded as migrations
so the repo can rebuild the schema. DNS changes need the site owner's
explicit say-so.
