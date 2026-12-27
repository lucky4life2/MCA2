// Static invariant tests for the MCA website. Run from the repo root:
//   node --test tests/static-checks.test.js
// These guard the platform pieces that are easy to regress silently:
// self-hosted fonts, no secret keys in served files, CSP basics,
// service-worker precache, error reporting, and CI/uptime workflows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = process.cwd();
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const rootFiles = fs.readdirSync(root).filter((f) => fs.statSync(path.join(root, f)).isFile());
const served = rootFiles.filter((f) => /\.(html|css|js)$/.test(f));

test('no Google Fonts domains in served files or _headers', () => {
  for (const f of [...served, '_headers']) {
    const text = read(f);
    assert.ok(!text.includes('fonts.googleapis.com'), `${f} references fonts.googleapis.com`);
    assert.ok(!text.includes('fonts.gstatic.com'), `${f} references fonts.gstatic.com`);
  }
});

test('no secret-key patterns in served files', () => {
  const patterns = [
    'sb_' + 'secret_',
    'sk_' + 'live_',
    'sk_' + 'test_',
    'whsec' + '_',
  ];
  for (const f of served) {
    const text = read(f);
    for (const p of patterns) {
      assert.ok(!text.includes(p), `${f} contains a secret-key pattern`);
    }
  }
});

test('every HTML page has a title and viewport meta', () => {
  for (const f of served.filter((x) => x.endsWith('.html'))) {
    const html = read(f);
    assert.match(html, /<title>[^<]+<\/title>/i, `${f} is missing a title`);
    assert.match(html, /<meta[^>]+name=["']viewport["']/i, `${f} is missing a viewport meta`);
  }
});

test('service worker precaches the self-hosted fonts', () => {
  const sw = read('sw.js');
  assert.match(sw, /mca-shell-v\d+/, 'sw.js cache name is not versioned');
  assert.ok(sw.includes('fonts/open-sans-latin.woff2'), 'sw.js does not precache the latin font');
  assert.ok(sw.includes('fonts/open-sans-latin-ext.woff2'), 'sw.js does not precache the latin-ext font');
  assert.ok(fs.existsSync(path.join(root, 'fonts/open-sans-latin.woff2')), 'latin font file missing');
  assert.ok(fs.existsSync(path.join(root, 'fonts/open-sans-latin-ext.woff2')), 'latin-ext font file missing');
});

test('_headers keeps fonts self-hosted and Supabase reachable', () => {
  const headers = read('_headers');
  assert.ok(headers.includes("font-src 'self'"), '_headers is missing font-src self');
  assert.ok(headers.includes('https://hjaywokvgdzhvsoygctc.supabase.co'), '_headers is missing the Supabase origin');
});

test('client error reporting is wired and backed by an RLS migration', () => {
  const nav = read('nav.js');
  assert.ok(nav.includes('client_error_reports'), 'nav.js does not report client errors');
  assert.ok(nav.includes('unhandledrejection'), 'nav.js does not catch unhandled rejections');
  const migration = read('supabase/migrations/20261202_client_error_reports.sql');
  assert.match(migration, /enable row level security/i, 'migration does not enable RLS');
  assert.match(migration, /for insert\s+to anon, authenticated/i, 'migration is missing the insert policy');
  assert.ok(!/grant select/i.test(migration), 'migration must not grant client select');
});

test('election prototype is test-only and makes no network calls', () => {
  const html = read('elections-test.html');
  const js = read('elections-test.page.js');
  assert.match(html, /name="robots" content="noindex, nofollow"/);
  assert.match(html, /does not record a real MCA vote/i);
  assert.ok(!/fetch\s*\(|XMLHttpRequest|supabase/i.test(js), 'election prototype must stay local-only');
});

test('CI and uptime workflows exist', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.ok(ci.includes('node --test tests/static-checks.test.js'), 'CI does not run the static tests');
  assert.ok(ci.includes('node tests/csp-check.js'), 'CI does not run the CSP check');
  const uptime = read('.github/workflows/uptime.yml');
  assert.ok(uptime.includes('minecraftclubofamerica.me'), 'uptime workflow does not check the site');
  assert.ok(uptime.includes('/auth/v1/health'), 'uptime workflow does not check Supabase health');
});

test('audit 2026-12-26: elections prototype not publicly served, AAL step-up wired', () => {
  const ignore = read('.assetsignore');
  assert.ok(ignore.includes('elections-test.html'), '.assetsignore must exclude elections-test.html');
  assert.ok(ignore.includes('elections-test.page.js'), '.assetsignore must exclude elections-test.page.js');
  for (const fn of ['create-checkout-session', 'create-billing-portal-session', 'submit-age-check', 'add-email-to-account', 'verify-email-code']) {
    const src = read(`supabase/functions/${fn}/index.ts`);
    assert.ok(src.includes('aal2Satisfied'), `${fn} missing AAL step-up`);
    assert.ok(src.includes('mfa_required'), `${fn} missing mfa_required response`);
  }
  const hook = read('supabase/migrations/20261226_auth_hook_email_revoke.sql');
  assert.ok(hook.includes('hook_custom_access_token'), 'auth hook migration missing');
  assert.ok(hook.includes('email_access_revoked'), 'auth hook must check email_access_revoked');
  const client = read('supabase.js');
  assert.ok(!/catch \(e\) \{\}\s*\n\s*return true;/.test(client), 'requireAal2 must not fail open');
});
