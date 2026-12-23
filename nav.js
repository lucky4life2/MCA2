// Apply dark mode immediately to prevent flash. A stored choice wins;
// otherwise the operating system's preference is the default.
(function() {
  const stored = localStorage.getItem('mca_theme');
  if (stored === 'dark' || (!stored && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
})();

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// site_config is admin-editable, so its URLs are untrusted input. Anything but
// http(s) is dropped, and the result is attribute-escaped before it reaches an
// href in the nav/footer templates below.
function safeLinkUrl(url, fallback) {
  const u = String(url ?? '').trim();
  return escapeHtml(/^https?:\/\//i.test(u) ? u : fallback);
}



// Discord URL and site config — loaded from Supabase settings, falls back to hardcoded value
let DISCORD_URL = 'https://discord.gg/hZrt28vG29';
let YOUTUBE_URL = 'https://www.youtube.com/@MinecraftClubOfAmerica';
let INSTAGRAM_URL = '';
let TWITTER_URL = '';
let EMAIL_US = 'minecraftclubofamerica@gmail.com';
let SITE_CONFIG = {};
// Set right before a same-site navigation happens (link click / form
// submit), so the role-preview pagehide handler below can tell "moving to
// another page on the site" apart from "actually closing the tab" — both
// fire the same pagehide event.
let _mcaInternalNav = false;
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href]');
  if (a && a.href && a.origin === window.location.origin) _mcaInternalNav = true;
}, true);
document.addEventListener('submit', () => { _mcaInternalNav = true; }, true);
let _configResolve;
const _configReady = new Promise(r => { _configResolve = r; });

// site_config and site_lock used to be two separate settings queries on
// every page load (one here, one in the site-lock check below). They now
// share a single fetch, kicked off immediately so it runs in parallel with
// the system-lockdown check and neither gates first paint behind the other:
//
//   - site_lock is fetched fresh on every load and never cached, so a
//     lockdown still takes effect on the very next page view.
//   - site_config (social links, homepage stats) changes rarely, so it is
//     cached in sessionStorage for 5 minutes. While that cache is fresh the
//     shared fetch asks for site_lock only; once it expires, one combined
//     query (key=in.(site_config,site_lock)) refreshes both. If the fetch
//     fails, the stale cached config is used rather than the hardcoded
//     defaults. Either way it is one settings request per page load, not two.
const _SITE_CONFIG_CACHE_KEY = 'mca_site_config_cache';
const _SITE_CONFIG_TTL_MS = 5 * 60 * 1000;

function _readCachedSiteConfig() {
  try {
    const raw = sessionStorage.getItem(_SITE_CONFIG_CACHE_KEY);
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (!entry || typeof entry.value !== 'string' || typeof entry.ts !== 'number') return null;
    return entry;
  } catch(e) { return null; }
}

function _applySiteConfig(rawValue) {
  try { SITE_CONFIG = JSON.parse(rawValue); } catch(e) { return false; }
  if (!SITE_CONFIG || typeof SITE_CONFIG !== 'object') { SITE_CONFIG = {}; return false; }
  const withProtocol = (u) => u && !/^https?:\/\//i.test(u) ? 'https://' + u : u;
  if (SITE_CONFIG.discord_url) DISCORD_URL = withProtocol(SITE_CONFIG.discord_url);
  if (SITE_CONFIG.youtube_url) YOUTUBE_URL = withProtocol(SITE_CONFIG.youtube_url);
  if (SITE_CONFIG.instagram_url) INSTAGRAM_URL = withProtocol(SITE_CONFIG.instagram_url);
  if (SITE_CONFIG.twitter_url) TWITTER_URL = withProtocol(SITE_CONFIG.twitter_url);
  if (SITE_CONFIG.email_us) EMAIL_US = SITE_CONFIG.email_us;
  return true;
}

// Resolves to the site-lock row in the shape checkLock() below already
// expects ({ ok, rows } / { ok: false, rows: null, error? }), and applies
// site_config (cached or freshly fetched) before resolving _configReady.
const _siteLockRowFetch = (async function loadSettings() {
  const SUPABASE_URL_CFG  = 'https://hjaywokvgdzhvsoygctc.supabase.co';
  const SUPABASE_ANON_CFG = 'sb_publishable_4lPs4a1t0cOdDRZ1VTpMpQ_fC2dHV_T';
  const cached = _readCachedSiteConfig();
  const cacheAge = cached ? Date.now() - cached.ts : Infinity;
  // A cached value that no longer parses counts as expired, so the
  // combined query below refreshes it instead of serving defaults
  // until the TTL runs out.
  const configFresh = !!(cached && cacheAge >= 0 && cacheAge < _SITE_CONFIG_TTL_MS
    && _applySiteConfig(cached.value));
  if (configFresh) {
    // Config is already applied — do not make _configReady consumers
    // (homepage stats, footer links) wait on the site-lock fetch.
    window._siteConfig = SITE_CONFIG;
    window.EMAIL_US = EMAIL_US;
    _configResolve();
  }

  let lockResult;
  try {
    const keys = configFresh ? 'key=eq.site_lock' : 'key=in.(site_config,site_lock)';
    const res = await fetch(
      `${SUPABASE_URL_CFG}/rest/v1/settings?${keys}&select=key,value`,
      { headers: { 'apikey': SUPABASE_ANON_CFG, 'Authorization': `Bearer ${SUPABASE_ANON_CFG}` }, signal: AbortSignal.timeout(6000) }
    );
    if (!res.ok) {
      lockResult = { ok: false, rows: null };
    } else {
      const rows = await res.json();
      const byKey = {};
      for (const row of rows || []) byKey[row.key] = row.value;
      if (!configFresh && typeof byKey.site_config === 'string' && _applySiteConfig(byKey.site_config)) {
        try {
          sessionStorage.setItem(_SITE_CONFIG_CACHE_KEY, JSON.stringify({ ts: Date.now(), value: byKey.site_config }));
        } catch(e) {}
      }
      lockResult = { ok: true, rows: ('site_lock' in byKey) ? [{ value: byKey.site_lock }] : [] };
    }
  } catch(error) {
    lockResult = { ok: false, rows: null, error };
  }

  // Fetch failed (or the row vanished) and the cache was stale: the stale
  // config still beats the hardcoded defaults.
  if (!configFresh && !Object.keys(SITE_CONFIG).length && cached) _applySiteConfig(cached.value);
  window._siteConfig = SITE_CONFIG;
  _configResolve();
  window.EMAIL_US = EMAIL_US;
  return lockResult;
})();
window._configReady = _configReady;

const NAV_HTML = () => {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const wideLogo   = dark ? 'images/widelogo-dark.png'  : 'images/widelogo-light.png';
  const squareLogo = dark ? 'images/logo-dark.png'      : 'images/logo-light.png';
  return `
<nav>
  <a class="nav-logo" href="index.html">
    <img src="${wideLogo}" width="500" height="198" alt="Minecraft Club of America" class="nav-logo-img" id="nav-logo-img" decoding="async">
  </a>
  <ul class="nav-links" id="nav-links">
    <li><a href="index.html"      data-page="index">Home</a></li>
    <li class="nav-has-dropdown" id="nav-server-item">
      <a href="#" class="nav-dropdown-trigger" data-page="server-hub" aria-expanded="false">Server <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></a>
      <ul class="nav-dropdown" id="nav-server-dropdown">
        <li><a href="server.html"  data-page="server">Server</a></li>
        <li><a href="economy.html" data-page="economy">Economy</a></li>
        <li><a href="stocks.html"  data-page="stocks">Stock Exchange</a></li>
      </ul>
    </li>
    <li class="nav-has-dropdown" id="nav-community-item">
      <a href="#" class="nav-dropdown-trigger" data-page="community" aria-expanded="false">Community <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></a>
      <ul class="nav-dropdown" id="nav-community-dropdown">
        <li><a href="news.html"    data-page="news">News</a></li>
        <li><a href="nations.html" data-page="nations">Nations</a></li>
        <li><a href="congress.html" data-page="congress">Congress</a></li>
        <li><a href="court.html" data-page="court">World Court</a></li>
      </ul>
    </li>
    <li class="nav-has-dropdown" id="nav-about-item">
      <a href="#" class="nav-dropdown-trigger" data-page="about" aria-expanded="false">About <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></a>
      <ul class="nav-dropdown" id="nav-about-dropdown">
        <li><a href="leadership.html" data-page="leadership">Leadership</a></li>
        <li><a href="archive.html"    data-page="archive">Archive</a></li>
        <li><a href="history.html"    data-page="history">History</a></li>
      </ul>
    </li>
    <li><a href="search.html" data-page="search">Search</a></li>
    <li><a href="${safeLinkUrl(DISCORD_URL, 'https://discord.gg/hZrt28vG29')}" data-discord target="_blank" rel="noopener noreferrer" class="nav-discord">Discord</a></li>
    <li class="nav-theme-item nav-theme-item-mobile">
      <div class="nav-account nav-account-mobile" id="nav-account-mobile"></div>
      <button class="nav-theme-toggle nav-theme-toggle-mobile" aria-label="Toggle dark mode">
        <svg class="icon-moon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
        <svg class="icon-sun" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
      </button>
    </li>
  </ul>
  <div class="nav-right">
    <div class="nav-account nav-account-desktop" id="nav-account"></div>
    <button class="nav-theme-toggle" id="nav-theme-toggle" aria-label="Toggle dark mode">
      <svg class="icon-moon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
      <svg class="icon-sun" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
    </button>
    <button class="nav-hamburger" id="nav-hamburger" aria-label="Toggle menu">
      <span></span><span></span><span></span>
    </button>
  </div>
</nav>
`; }; // end NAV_HTML

const FOOTER_HTML = () => {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const squareLogo = dark ? 'images/logo-dark.png' : 'images/logo-light.png';
  return `
<footer>
  <div class="footer-inner">

    <div class="footer-brand">
      <div class="footer-logo">
        <img src="${squareLogo}" width="500" height="500" alt="Minecraft Club of America" class="footer-logo-img" id="footer-logo-img" loading="lazy" decoding="async">
        <span class="footer-logo-text">Minecraft Club of America</span>
      </div>
      <p class="footer-tagline">Trade · Build · Govern · Create</p>
      <span class="footer-copy">© <span id="year"></span> MCA Inc. · Ratified May 13, 2025</span>
    </div>

    <div class="footer-links">
      <div class="footer-col">
        <div class="footer-col-title">Navigate</div>
        <a href="index.html">Home</a>
        <a href="server.html">Server</a>
        <a href="leadership.html">Leadership</a>
        <a href="history.html">History</a>
        <a href="nations.html">Nations</a>
        <a href="news.html">News</a>
        <a href="archive.html">Archive</a>
        <a href="help.html">Help</a>
        <a href="search.html">Search</a>
      </div>

      <div class="footer-col">
        <div class="footer-col-title">Connect</div>
        <a href="${safeLinkUrl(DISCORD_URL, 'https://discord.gg/hZrt28vG29')}" data-discord target="_blank" rel="noopener noreferrer">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057c.002.022.015.043.03.057a19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03z"/></svg>
          Discord
        </a>
        <button type="button" class="footer-copy-btn" data-copy-invite>Copy invite link</button>
        <a href="${safeLinkUrl(YOUTUBE_URL, 'https://www.youtube.com/@MinecraftClubOfAmerica')}" data-youtube target="_blank" rel="noopener noreferrer">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>
          YouTube
        </a>
        <a href="${safeLinkUrl(INSTAGRAM_URL, '#')}" data-instagram target="_blank" rel="noopener noreferrer"${INSTAGRAM_URL ? '' : ' style="display:none"'}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="5" ry="5"/><path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"/><line x1="17.5" y1="6.5" x2="17.51" y2="6.5"/></svg>
          Instagram
        </a>
        <a href="${safeLinkUrl(TWITTER_URL, '#')}" data-twitter target="_blank" rel="noopener noreferrer"${TWITTER_URL ? '' : ' style="display:none"'}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z"/></svg>
          X (Twitter)
        </a>
        <a href="#" id="footer-email-btn" data-copy-email>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>
          Email Us
        </a>
      </div>

      <div class="footer-col">
        <div class="footer-col-title">Legal</div>
        <a href="privacy.html">Privacy Policy</a>
        <a href="terms.html">Terms of Service</a>
        <a href="accessibility.html">Accessibility</a>
        <a href="cookies.html">Cookie Policy</a>
        <a href="refund.html">Refund Policy</a>
        <a href="unsubscribe.html">Email Unsubscribe</a>
      </div>
    </div>

  </div>
  <div class="footer-disclaimer">
    Operated by MCA Inc., a volunteer-run North Dakota nonprofit.
    NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.
    Minecraft is a trademark of Mojang Studios.
    <span class="footer-version">v2.5.67</span>
  </div>
</footer>
`; }; // end FOOTER_HTML

const TOAST_HTML = `<div class="toast" id="toast" role="status" aria-live="polite">Address copied to clipboard</div>`;

const PROGRESS_HTML = `<div class="scroll-progress" id="scroll-progress"></div>`;

// Informational only — we don't use advertising/analytics cookies, so there's
// nothing to gate behind an opt-in. This just discloses the strictly-necessary
// browser storage we do use (sign-in, theme, cart) and links the full policy.
const COOKIE_BANNER_HTML = `<div class="cookie-banner" id="cookie-banner" role="region" aria-label="Cookie notice" hidden>
  <p class="cookie-banner-text">We use strictly necessary browser storage to keep you signed in and remember your preferences — never for advertising or tracking. See our <a href="cookies.html">Cookie Policy</a>.</p>
  <button type="button" class="cookie-banner-dismiss" id="cookie-banner-dismiss">Got it</button>
</div>`;

// Declared here (before the site-lock IIFE below) because that IIFE can call
// injectNav() synchronously on some pages (e.g. admin.html),
// with no `await` in between — meaning it runs before the rest of this
// script's top-level code has executed. If _mcaAuthResolve were declared
// further down the file (as a `let`), that early synchronous call would hit
// it while still in the temporal dead zone and throw a ReferenceError,
// silently breaking the entire nav auth/account button on that page.
let _mcaAuthResolve;
window._mcaAuthReady = new Promise(r => { _mcaAuthResolve = r; });


/* ── SYSTEM LOCKDOWN (separate from the site lock below) ─────
   This is a second, independent kill switch. It has no bypass of any
   kind, and applies to every page including admin.html. There
   is no button or RPC anywhere in the app that can flip it — the
   `system_lockdown` table only accepts SELECT from anon/authenticated (see
   migration), so the only way to turn it on/off is to run SQL directly in
   the Supabase dashboard. If the check itself can't reach Supabase, it fails
   open (lets the page continue) rather than bricking the site on a network
   hiccup — the switch only blocks when it can positively confirm
   `locked = true`.

   Everything else in this file (including the admin.html fast-path below)
   awaits `_systemLockdownCheck` before doing anything else, so there is no
   timing window where a page can render before this resolves. */
(function() {
  document.documentElement.style.visibility = 'hidden';
})();

// `fetch` rejects on a *failed* connection but not on a stalled one — a
// captive portal, blackholed DNS or a hanging Supabase can leave it pending
// for minutes. Both gate checks below run before the page is made visible
// again, so without an explicit timeout a stalled connection meant a blank
// white page site-wide, not the documented fail-open.
function _fetchWithTimeout(url, opts, ms = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

// Last-resort failsafe: whatever happens above, the page must never stay
// invisible. The two gate fetches run in sequence at 6s each, so 14s sits
// past their combined worst case — this only fires if something entirely
// unforeseen stalls the chain.
const _visibilityFailsafe = setTimeout(() => {
  document.documentElement.style.visibility = '';
}, 14000);

// Clear the early-hide.js failsafe: this module is evaluating, so the
// page-visibility lifecycle is now owned here (including the 14s last-resort
// failsafe above).
if (window._mcaVisibilityFailsafe) clearTimeout(window._mcaVisibilityFailsafe);

const _systemLockdownCheck = (async function checkSystemLockdown() {
  const SUPABASE_URL  = 'https://hjaywokvgdzhvsoygctc.supabase.co';
  const SUPABASE_ANON = 'sb_publishable_4lPs4a1t0cOdDRZ1VTpMpQ_fC2dHV_T';
  try {
    const res = await _fetchWithTimeout(
      `${SUPABASE_URL}/rest/v1/system_lockdown?select=locked,message&id=eq.1`,
      { headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` } }
    );
    if (res.ok) {
      const rows = await res.json();
      if (rows?.[0]?.locked === true) {
        if (window.stop) window.stop();
        clearTimeout(_visibilityFailsafe);
        document.documentElement.style.visibility = '';
        document.documentElement.innerHTML = `<head><meta charset="utf-8"><title>Unavailable</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#05070f;font-family:'Open Sans',sans-serif;padding:2rem;text-align:center;">
          <div>
            <h1 style="color:#fff;font-size:1.6rem;font-weight:700;margin:0 0 0.75rem;">Site Unavailable</h1>
            <p style="color:#94a3b8;font-size:0.95rem;max-width:420px;line-height:1.6;margin:0 auto;">${escapeHtml(rows[0].message || 'This site is temporarily unavailable. Please check back later.')}</p>
          </div>
        </body>`;
        return { locked: true };
      }
    }
  } catch (e) {
    // Can't reach the table — fail open.
  }
  return { locked: false };
})();


const SUPABASE_URL    = 'https://hjaywokvgdzhvsoygctc.supabase.co';
const SUPABASE_ANON   = 'sb_publishable_4lPs4a1t0cOdDRZ1VTpMpQ_fC2dHV_T';

// The site-lock row comes from _siteLockRowFetch, the shared settings
// fetch kicked off at the top of this file (combined site_config +
// site_lock query, site_lock always fresh). It starts immediately, in
// parallel with _systemLockdownCheck above, rather than only after that
// check resolves — the page stays visibility:hidden until both are
// accounted for, so running them back-to-back would double the time
// before first paint on every page load. checkLock() below just awaits
// that pre-started promise.

let _siteLocked = false;
let _lockCheckResolve;
const _lockCheckDone = new Promise(r => { _lockCheckResolve = r; });

// Hide page until lock check completes.
(function() {
  document.documentElement.style.visibility = 'hidden';
})();

(async function checkLock() {
  // Wait on the independent system lockdown check first — if it's active,
  // it has already replaced the page and halted everything; nothing below
  // (including the admin.html fast-path) should run.
  const lockdownState = await _systemLockdownCheck;
  if (lockdownState.locked) { return; }

  // Admin pages are never locked — admins need access to turn the lock off
  // Cloudflare Pages strips .html extensions, so /admin.html is served at /admin
  const currentPage = window.location.pathname.split('/').pop() || 'index.html';
  if (currentPage === 'admin.html' || currentPage === 'admin') {
    document.documentElement.style.visibility = '';
    _lockCheckResolve();
    injectNav();
    return;
  }

  try {
    // Site-lock row was already fetched in parallel with the lockdown check
    // above (see _siteLockRowFetch, itself timeout-protected via
    // _fetchWithTimeout) — reuse that in-flight request instead of firing a
    // second, sequential one now.
    const { ok, rows, error } = await _siteLockRowFetch;
    if (error) throw error;

    if (!ok) { document.documentElement.style.visibility = ''; _lockCheckResolve(); injectNav(); return; }

    if (!rows.length) { document.documentElement.style.visibility = ''; _lockCheckResolve(); injectNav(); return; }

    let cfg = {};
    try { cfg = JSON.parse(rows[0].value); } catch(e) { cfg = {}; }

    if (cfg.locked !== true) {
      document.documentElement.style.visibility = '';
      _lockCheckResolve();
      injectNav();
      return;
    }

    // Check if the current user is an admin — admins bypass the lock.
    // The whole check is raced against a hard timeout so a stuck network
    // call (or a stuck/deadlocked auth client) can never leave the page
    // hidden forever — it will always fall back to the lock screen instead.
    let isAdminBypass = false;
    try {
      isAdminBypass = await Promise.race([
        (async () => {
          const { supabase: _sb } = await import('./supabase.js');
          const { data: { session } } = await _sb.auth.getSession();
          const token = session?.access_token;
          if (!token) return false;

          // Check via the server-side role/permission system (user_roles +
          // roles.permissions) exclusively. profiles.role is legacy and must
          // never be used for an access decision — it goes stale the moment
          // a role is granted/revoked from the admin panel (assign_role_to_user
          // only ever writes to user_roles), and a raw select on the table
          // also bypasses the AAL2 (2FA) gate that user_has_permission()
          // enforces server-side, so checking it here could let a
          // since-demoted or MFA-unverified admin still bypass the site lock.
          const rpcRes = await fetch(
            `${SUPABASE_URL}/rest/v1/rpc/user_has_permission`,
            {
              method: 'POST',
              headers: {
                'apikey': SUPABASE_ANON,
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ perm: 'can_view_admin' }),
            }
          );
          if (rpcRes.ok) {
            const hasAccess = await rpcRes.json();
            if (hasAccess === true) return true;
          }

          return false;
        })(),
        new Promise(resolve => setTimeout(() => resolve(false), 15000)),
      ]);
    } catch(e) {
      isAdminBypass = false;
    }

    if (isAdminBypass) {
      document.documentElement.style.visibility = '';
      _lockCheckResolve();
      injectNav();
      return;
    }

    // Site is locked and user is not an admin (or the admin check timed out)
    _siteLocked = true;
    _lockCheckResolve();

    // Show lock screen
    document.addEventListener('DOMContentLoaded', () => showLockScreen(cfg));
    if (document.readyState !== 'loading') showLockScreen(cfg);
  } catch(e) {
    // Can't reach Supabase — show an outage notice instead of the lock screen
    _siteLocked = true;
    _lockCheckResolve();
    const showOutage = () => {
      document.documentElement.style.visibility = '';
      document.body.innerHTML = `
        <div style="min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0a0f1e;font-family:'Open Sans',sans-serif;padding:2rem;text-align:center;">
          <img src="images/logo.png" alt="MCA" width="72" height="72" decoding="async" style="width:72px;height:72px;border-radius:12px;margin-bottom:1.5rem;">
          <h1 style="color:#fff;font-size:1.6rem;font-weight:700;margin:0 0 0.5rem;">Site Temporarily Unavailable</h1>
          <p style="color:#94a3b8;font-size:0.95rem;max-width:420px;line-height:1.6;margin:0 0 1.5rem;">
            We're unable to load the site right now because Supabase — the service we use for our database — appears to be unreachable. This is likely due to an ongoing outage.
          </p>
          <button type="button" data-nav-reload style="display:inline-block;background:#3ecf8e;color:#0a0f1e;font-weight:700;font-size:0.9rem;padding:10px 20px;border-radius:6px;border:none;cursor:pointer;margin:0 0.5rem 1rem 0;">Try Again</button>
          <a href="https://status.supabase.com" target="_blank" rel="noopener" style="display:inline-block;background:#3ecf8e;color:#0a0f1e;font-weight:700;font-size:0.9rem;padding:10px 20px;border-radius:6px;text-decoration:none;margin-bottom:1rem;">Check Supabase Status</a>
          <p style="color:#475569;font-size:0.8rem;margin:0;">Please try again once the outage is resolved.</p>
        </div>
      `;
    };
    document.addEventListener('DOMContentLoaded', showOutage);
    if (document.readyState !== 'loading') showOutage();
  }
})();

function showLockScreen(cfg) {
  document.documentElement.style.visibility = '';
  document.body.innerHTML = `
    <div style="
      min-height:100vh;
      display:flex;
      flex-direction:column;
      align-items:center;
      justify-content:center;
      background:#f5f6f8;
      font-family:'Open Sans',sans-serif;
      padding:2rem;
      text-align:center;
    ">
      <img src="/images/logo-light.png" alt="MCA Logo" id="lock-logo-img" width="72" height="72" decoding="async" style="width:72px;height:72px;object-fit:contain;margin-bottom:1.5rem;">
      <div id="lock-eyebrow" style="
        font-size:11px;
        font-weight:700;
        letter-spacing:2px;
        text-transform:uppercase;
        color:#18489e;
        margin-bottom:0.75rem;
      ">Site Locked</div>
      <h1 style="
        font-family:'Times New Roman',serif;
        font-size:clamp(1.6rem,4vw,2.4rem);
        color:#1a1a2e;
        margin:0 0 1.25rem;
        font-weight:normal;
        max-width:560px;
        line-height:1.3;
      ">The MCA Website is<br>Temporarily Unavailable</h1>
      ${cfg.reason ? `<p style="font-size:15px;color:#555;max-width:480px;line-height:1.6;margin:0 0 1rem;">${escapeHtml(cfg.reason)}</p>` : ''}
      ${cfg.return_time ? `
      <div style="
        display:inline-block;
        margin-top:0.75rem;
        padding:10px 20px;
        background:#fff;
        border:1px solid #dde1ea;
        border-radius:6px;
        font-size:13px;
        color:#18489e;
        font-weight:600;
      ">Expected return: ${escapeHtml(cfg.return_time)}</div>` : ''}
      <p style="margin-top:3rem;font-size:11px;color:#aaa;letter-spacing:0.5px;" id="lock-footer-text">
        MINECRAFT CLUB OF AMERICA
      </p>
      <button id="lock-admin-login-btn" style="margin-top:1.25rem;background:none;border:none;color:#18489e;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;text-decoration:underline;">Admin Login</button>
    </div>
    <div id="lock-login-portal" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(4px);z-index:999;align-items:center;justify-content:center;">
      <div style="background:#fff;border-radius:10px;padding:2rem;width:100%;max-width:360px;margin:1rem;box-shadow:0 20px 60px rgba(0,0,0,0.3);">
        <div style="font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#18489e;margin-bottom:0.5rem;">Admin Access</div>
        <h2 style="font-family:'Times New Roman',serif;font-size:1.4rem;font-weight:normal;margin:0 0 1.25rem;color:#1a1a2e;">Sign in to continue</h2>
        <input id="lock-email" type="email" placeholder="Email" style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #dde1ea;border-radius:5px;font-size:14px;margin-bottom:10px;outline:none;font-family:inherit;">
        <input id="lock-password" type="password" placeholder="Password" style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #dde1ea;border-radius:5px;font-size:14px;margin-bottom:14px;outline:none;font-family:inherit;">
        <div id="lock-login-error" style="font-size:12px;color:#c0392b;margin-bottom:10px;display:none;"></div>
        <div style="display:flex;gap:8px;">
          <button id="lock-login-cancel" style="flex:1;padding:10px;border:1px solid #dde1ea;border-radius:5px;background:transparent;color:#666;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;">Cancel</button>
          <button id="lock-login-submit" style="flex:2;padding:10px;border:none;border-radius:5px;background:#18489e;color:#fff;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;">Sign In</button>
        </div>
      </div>
    </div>`;

  // Hidden sequence: logo ×3 → footer text ×2 → eyebrow label ×1 (in order, must complete within 20s each step)
  let _seq = 0;
  let _seqTimer = null;
  const _steps = [
    { id: 'lock-logo-img',    needed: 3 },
    { id: 'lock-footer-text', needed: 2 },
    { id: 'lock-eyebrow',     needed: 1 },
  ];
  let _stepCount = 0;

  function resetSeq() { _seq = 0; _stepCount = 0; clearTimeout(_seqTimer); }
  function bumpTimer() { clearTimeout(_seqTimer); _seqTimer = setTimeout(resetSeq, 20000); }

  function attachStep(stepIndex) {
    const el = document.getElementById(_steps[stepIndex].id);
    if (!el) return;
    el.style.cursor = 'default';
    el.addEventListener('click', () => {
      if (_seq !== stepIndex) { resetSeq(); return; }
      _stepCount++;
      bumpTimer();
      if (_stepCount >= _steps[stepIndex].needed) {
        _seq++;
        _stepCount = 0;
        if (_seq >= _steps.length) {
          clearTimeout(_seqTimer);
          showLockLogin();
        }
      }
    });
  }
  _steps.forEach((_, i) => attachStep(i));

  document.getElementById('lock-admin-login-btn').addEventListener('click', () => {
    resetSeq();
    showLockLogin();
  });

  function showLockLogin() {
    const portal = document.getElementById('lock-login-portal');
    portal.style.display = 'flex';
    document.getElementById('lock-email').focus();
  }

  document.getElementById('lock-login-cancel').addEventListener('click', () => {
    document.getElementById('lock-login-portal').style.display = 'none';
    resetSeq();
  });

  document.getElementById('lock-login-submit').addEventListener('click', async () => {
    const email = document.getElementById('lock-email').value.trim();
    const password = document.getElementById('lock-password').value;
    const errEl = document.getElementById('lock-login-error');
    errEl.style.display = 'none';
    if (!email || !password) { errEl.textContent = 'Please enter your email and password.'; errEl.style.display = 'block'; return; }
    const btn = document.getElementById('lock-login-submit');
    btn.textContent = 'Signing in…'; btn.disabled = true;
    try {
      const res = await fetch('https://hjaywokvgdzhvsoygctc.supabase.co/functions/v1/sign-in-with-email', {
        signal: AbortSignal.timeout(15000),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Sign in failed.');
      // Pinned to the same exact version as supabase.js — esm.sh silently
      // serves whatever the newest 2.x release is for an unpinned "@2" tag,
      // which is unreviewed supply-chain drift on every page load.
      const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2.112.4');
      const _sb = createClient(SUPABASE_URL, 'sb_publishable_4lPs4a1t0cOdDRZ1VTpMpQ_fC2dHV_T');
      const { error: sessionErr } = await _sb.auth.setSession({
        access_token: json.access_token,
        refresh_token: json.refresh_token,
      });
      if (sessionErr) throw sessionErr;
      // Verify they're actually an admin via the server-side permission
      // system exclusively — never profiles.role, which is legacy, can be
      // stale relative to a user's real current roles, and would bypass the
      // AAL2 (2FA) gate that user_has_permission() enforces server-side.
      const { data: hasAccess } = await _sb.rpc('user_has_permission', { perm: 'can_view_admin' });
      const verifiedAdmin = hasAccess === true;
      if (!verifiedAdmin) {
        await _sb.auth.signOut();
        throw new Error('Sorry, this site is for admins only right now.');
      }
      window.location.reload();
    } catch(err) {
      errEl.textContent = err.message || 'Sign in failed.';
      errEl.style.display = 'block';
      btn.textContent = 'Sign In'; btn.disabled = false;
    }
  });

  document.getElementById('lock-password').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('lock-login-submit').click();
  });
}


// _mcaAuthReady / _mcaAuthResolve are declared near the top of this file
// (before the site-lock IIFE) — see the comment there for why.

async function injectNav() {
  if (document.readyState === 'loading') {
    await new Promise(r => document.addEventListener('DOMContentLoaded', r, { once: true }));
  }

  // Inject nav immediately without waiting for config.
  document.body.insertAdjacentHTML('afterbegin', NAV_HTML());

  // Accessibility: add a "skip to main content" link as the very first
  // focusable element on the page, so keyboard/screen-reader users don't
  // have to tab through the full nav (including the Community/About
  // dropdowns) on every single page. Targets whatever element follows
  // the injected <nav> in the DOM, since page layouts vary.
  (function addSkipLink() {
    const navEl = document.querySelector('body > nav');
    const mainEl = navEl && navEl.nextElementSibling;
    if (!mainEl) return;
    if (!mainEl.id) mainEl.id = 'mca-main-content';
    if (!mainEl.hasAttribute('tabindex')) mainEl.setAttribute('tabindex', '-1');
    document.body.insertAdjacentHTML('afterbegin', `<a href="#${mainEl.id}" class="skip-link">Skip to main content</a>`);
  })();

  // Init nav auth immediately (must run after nav is in DOM).
  initNavAuth(_mcaAuthResolve);

  // Site-wide offline banner + orphaned-upload sweep (stress-test 17/4).
  initOfflineBanner();
  sweepOrphanUploadsOnce();

  // Update Discord/YouTube links once config resolves in the background.
  Promise.race([_configReady, new Promise(r => setTimeout(r, 1500))]).then(() => {
    document.querySelectorAll('a[data-discord]').forEach(a => { a.href = DISCORD_URL; });
    document.querySelectorAll('a[data-youtube]').forEach(a => { a.href = YOUTUBE_URL; });
    document.querySelectorAll('a[data-instagram]').forEach(a => {
      if (INSTAGRAM_URL) { a.href = INSTAGRAM_URL; a.style.display = ''; }
      else { a.style.display = 'none'; }
    });
    document.querySelectorAll('a[data-twitter]').forEach(a => {
      if (TWITTER_URL) { a.href = TWITTER_URL; a.style.display = ''; }
      else { a.style.display = 'none'; }
    });
  });

  // Inject footer + toast
  document.body.insertAdjacentHTML('beforeend', FOOTER_HTML() + TOAST_HTML);

  // Cookie notice — shown once until dismissed, never on the Cookie Policy
  // page itself (no point disclosing the page you're already reading).
  if (!localStorage.getItem('mca_cookie_notice_dismissed') && !/\/cookies(\.html)?$/.test(window.location.pathname)) {
    document.body.insertAdjacentHTML('beforeend', COOKIE_BANNER_HTML);
    const banner = document.getElementById('cookie-banner');
    banner.hidden = false;
    // Publish the banner's real height (it wraps to two lines on narrow
    // screens) so fixed bottom-anchored widgets — the shop's floating cart
    // button, toasts — can sit above it instead of underneath.
    const syncBannerHeight = () =>
      document.documentElement.style.setProperty('--cookie-banner-h', banner.offsetHeight + 'px');
    syncBannerHeight();
    window.addEventListener('resize', syncBannerHeight);
    document.getElementById('cookie-banner-dismiss').addEventListener('click', () => {
      localStorage.setItem('mca_cookie_notice_dismissed', '1');
      window.removeEventListener('resize', syncBannerHeight);
      document.documentElement.style.removeProperty('--cookie-banner-h');
      banner.remove();
    });
  }

  // Inject scroll progress bar
  document.body.insertAdjacentHTML('afterbegin', PROGRESS_HTML);

  // Drive the progress bar on scroll
  const bar = document.getElementById('scroll-progress');
  function updateProgress() {
    const scrollTop = window.scrollY;
    const docHeight = document.documentElement.scrollHeight - window.innerHeight;
    bar.style.width = docHeight > 0 ? (scrollTop / docHeight * 100) + '%' : '0%';
  }
  window.addEventListener('scroll', updateProgress, { passive: true });
  updateProgress();

  // Auto-update year in footer
  const yearEl = document.getElementById('year');
  if (yearEl) yearEl.textContent = new Date().getFullYear();

  // Logo swap helper
  function applyLogoTheme(dark) {
    const navLogo    = document.getElementById('nav-logo-img');
    const footerLogo = document.getElementById('footer-logo-img');
    if (navLogo)    navLogo.src    = dark ? 'images/widelogo-dark.png'  : 'images/widelogo-light.png';
    if (footerLogo) footerLogo.src = dark ? 'images/logo-dark.png'      : 'images/logo-light.png';
  }

  // Set logos on initial load
  applyLogoTheme(document.documentElement.getAttribute('data-theme') === 'dark');

  // Dark mode toggle — handles both desktop (#nav-theme-toggle) and mobile (.nav-theme-toggle-mobile)
  document.querySelectorAll('#nav-theme-toggle, .nav-theme-toggle-mobile').forEach(btn => {
    btn.addEventListener('click', () => {
      // Kill transitions for the instant of the switch (forced reflow
      // between adding the class and flipping the theme), so no element's
      // color/background transition plays and the theme changes cleanly.
      const root = document.documentElement;
      root.classList.add('mca-no-transition');
      void root.offsetWidth; // force reflow so the class takes effect first
      const isDark = root.getAttribute('data-theme') === 'dark';
      if (isDark) {
        root.removeAttribute('data-theme');
        localStorage.setItem('mca_theme', 'light');
        applyLogoTheme(false);
      } else {
        root.setAttribute('data-theme', 'dark');
        localStorage.setItem('mca_theme', 'dark');
        applyLogoTheme(true);
      }
      requestAnimationFrame(() => root.classList.remove('mca-no-transition'));
    });
  });

  // Highlight active nav link
  const current = window.location.pathname.split('/').pop() || 'index.html';
  const page = current.replace('.html', '') || 'index';
  const activeLink = document.querySelector(`.nav-links a[data-page="${page}"]`);
  if (activeLink) {
    activeLink.classList.add('active');
    const parentDropdown = activeLink.closest('.nav-has-dropdown');
    if (parentDropdown) parentDropdown.querySelector('.nav-dropdown-trigger').classList.add('active');
  }

  // Nav dropdown toggles (Server, Community, About) — only one open at a time
  function closeDropdown(item) {
    item.classList.remove('open');
    const t = item.querySelector('.nav-dropdown-trigger');
    if (t) t.setAttribute('aria-expanded', 'false');
  }
  document.querySelectorAll('.nav-has-dropdown').forEach(item => {
    const trigger = item.querySelector('.nav-dropdown-trigger');
    if (!trigger) return;
    trigger.addEventListener('click', e => {
      e.stopPropagation();
      e.preventDefault();
      const wasOpen = item.classList.contains('open');
      document.querySelectorAll('.nav-has-dropdown').forEach(closeDropdown);
      if (!wasOpen) {
        item.classList.add('open');
        trigger.setAttribute('aria-expanded', 'true');
      }
    });
  });
  document.addEventListener('click', e => {
    document.querySelectorAll('.nav-has-dropdown').forEach(item => {
      if (!item.contains(e.target)) closeDropdown(item);
    });
  });
  // Escape closes every nav/account dropdown and returns focus to the
  // trigger that owned the focused item (WCAG 2.1.1 keyboard access).
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const owner = document.activeElement?.closest('.nav-has-dropdown, .nav-account-submenu, .nav-account-dropdown');
    document.querySelectorAll('.nav-has-dropdown').forEach(closeDropdown);
    document.querySelectorAll('.nav-account-dropdown, .nav-account-submenu').forEach(d => d.classList.remove('open'));
    const trigger = owner?.matches('.nav-account-dropdown')
      ? owner.previousElementSibling
      : owner?.querySelector('.nav-dropdown-trigger, #nav-staff-trigger');
    trigger?.focus();
  });

  // Hamburger menu toggle
  const hamburger = document.getElementById('nav-hamburger');
  const navLinks  = document.getElementById('nav-links');
  if (hamburger && navLinks) {
    hamburger.addEventListener('click', () => {
      hamburger.classList.toggle('open');
      navLinks.classList.toggle('open');
    });
    // Close menu when a non-dropdown link is clicked
    navLinks.querySelectorAll('a:not(.nav-dropdown-trigger)').forEach(a => {
      a.addEventListener('click', () => {
        hamburger.classList.remove('open');
        navLinks.classList.remove('open');
      });
    });
    document.addEventListener('click', e => {
      if (!hamburger.contains(e.target) && !navLinks.contains(e.target)) {
        hamburger.classList.remove('open');
        navLinks.classList.remove('open');
      }
    });
  }

  // Join button interaction (index.html)
  const joinBtn = document.getElementById('joinBtn');
  if (joinBtn) {
    joinBtn.addEventListener('click', () => {
      window.open(DISCORD_URL, '_blank');
      const original = joinBtn.textContent;
      joinBtn.textContent = "You're In!";
      joinBtn.classList.add('btn-joined');
      setTimeout(() => {
        joinBtn.textContent = original;
        joinBtn.classList.remove('btn-joined');
      }, 2000);
    });
  }
}

// Copy-to-clipboard helper (server.html)
function copyAddress() {
  const el = document.getElementById('server-addr');
  if (!el) return;
  navigator.clipboard.writeText(el.textContent).catch(() => {});
  const t = document.getElementById('toast');
  if (!t) return;
  t.classList.add('show');
  if (window.mcaPausableToast) window.mcaPausableToast(t, 2000, () => t.classList.remove('show'));
  else setTimeout(() => t.classList.remove('show'), 2000);
}
window.copyAddress = copyAddress;

// Copy email address helper (footer)
function copyEmail(el) {
  navigator.clipboard.writeText(EMAIL_US).catch(() => {});
  const orig = el.innerHTML;
  el.textContent = 'Copied!';
  setTimeout(() => { el.innerHTML = orig; }, 2000);
}
window.copyEmail = copyEmail;
// Delegated so no inline onclick is needed (inline handlers are blocked by
// the strict CSP in _headers). Any element with data-copy-email works.
document.addEventListener('click', e => {
  const el = e.target.closest?.('[data-copy-email]');
  if (!el) return;
  e.preventDefault();
  copyEmail(el);
});

// Same delegation pattern for the outage page's Try Again button, which is
// injected via innerHTML (so it cannot use an inline onclick under the
// strict CSP).
document.addEventListener('click', e => {
  const el = e.target.closest?.('[data-nav-reload]');
  if (!el) return;
  location.reload();
});

// ── Nav auth + cart ───────────────────────────────────────────
async function initNavAuth(_authReadyResolve) {
  if (!document.getElementById('nav-account') && !document.getElementById('nav-account-mobile')) return;

  // Always re-query elements so stale closure refs never cause silent no-ops
  // ── Active viewers (Supabase Realtime Presence) ────────────────
  // Disabled — was getting stuck / not loading. Commented out (not deleted)
  // so it can be re-enabled later if wanted.
  /*
  let _presenceChannel = null;
  async function trackPresence(payload) {
    try {
      const { supabase: _sb } = await import('./supabase.js');
      let sid = sessionStorage.getItem('mca_presence_id');
      if (!sid) { sid = crypto.randomUUID(); sessionStorage.setItem('mca_presence_id', sid); }
      const page = window.location.pathname.split('/').pop() || 'index.html';
      const track = () => _presenceChannel.track({ ...payload, page, since: Date.now() });
      if (_presenceChannel) { track(); return; }
      _presenceChannel = _sb.channel('site-presence', { config: { presence: { key: sid } } });
      window._mcaPresenceChannel = _presenceChannel;
      _presenceChannel.subscribe(status => {
        if (status === 'SUBSCRIBED') {
          track();
          if (!window._mcaPresenceHeartbeat) {
            window._mcaPresenceHeartbeat = setInterval(track, 20000);
          }
        }
      });
    } catch(e) {}
  }
  */

  function getAccountEls() {
    return {
      el:       document.getElementById('nav-account'),
      elMobile: document.getElementById('nav-account-mobile'),
    };
  }

  // Render the button immediately so it appears without any async wait.
  setSignedOut();

  function setSignedOut() {
    // trackPresence({ name: null }); // disabled — see commented block above
    const { el: accountEl, elMobile: accountElMobile } = getAccountEls();
    const returnPage = encodeURIComponent(window.location.pathname.split('/').pop() || 'index.html');
    const html = `
      <div class="nav-account-wrap" id="nav-account-wrap">
        <button class="nav-account-btn nav-account-user" id="nav-account-user-btn">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          Account
        </button>
        <div class="nav-account-dropdown" id="nav-account-dropdown">
          <a class="nav-account-dropdown-item" href="shop.html">Shop</a>
          <a class="nav-account-dropdown-item" href="help.html">Help</a>
          <div class="nav-account-dropdown-divider"></div>
          <a class="nav-account-dropdown-item" href="login.html?return=${returnPage}">Sign In</a>
          <a class="nav-account-dropdown-item" href="onboarding.html">Create Account</a>
        </div>
      </div>`;

    if (accountEl) accountEl.innerHTML = html;
    if (accountElMobile) accountElMobile.innerHTML = html;

    // Attach listeners to whichever buttons are present
    document.querySelectorAll('#nav-account-user-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        // Toggle the dropdown nearest to this button
        btn.nextElementSibling?.classList.toggle('open');
      });
    });
    document.addEventListener('click', () => {
      document.querySelectorAll('.nav-account-dropdown').forEach(d => d.classList.remove('open'));
      document.querySelectorAll('.nav-account-submenu').forEach(s => s.classList.remove('open'));
    });
  }

  async function setSignedIn(user) {
    let label = user.email?.split('@')[0] || 'Account';
    let isAdmin = false;
    let canPublishNews = false;
    let canManageArchive = false;
    let canAccessTasks = false;
    let isPreviewing = false;
    // undefined = not resolved yet (banner fetches it itself); null/object
    // = resolved here and handed to initRolePreviewBanner so it does not
    // repeat the getMyRolePreview round trip.
    let preview;

    // Resolve role BEFORE the first render so other page scripts awaiting
    // _mcaAuthReady get the correct isAdmin status immediately, instead of
    // each page having to make its own duplicate (slow) profiles query.
    try {
      const mod0 = await import('./supabase.js');

      // Sitewide 2FA (AAL2) enforcement. Previously the AAL2 check was
      // opt-in per page (account.html's own inline check, and requireAal2()
      // on the four staff pages) — every other page skipped it entirely.
      // OAuth sign-in (Discord/Google) redirects straight from the provider
      // to the destination page, never back through login.html's own
      // post-password AAL2 check, so an MFA-enrolled user landed fully
      // "signed in" on an AAL1-only session and could browse freely until
      // they happened to hit one of the few pages that checked. This runs
      // in the one auth path every page executes, so the challenge is
      // issued immediately after sign-in regardless of how the session was
      // established or which page it lands on. login.html is excluded
      // because it already drives its own MFA panel in place.
      const currentPageForMfa = window.location.pathname.split('/').pop() || 'index.html';
      if (currentPageForMfa !== 'login.html') {
        const { data: aal } = await mod0.supabase.auth.mfa.getAuthenticatorAssuranceLevel();
        if (aal && aal.nextLevel === 'aal2' && aal.nextLevel !== aal.currentLevel) {
          window.location.replace(`login.html?return=${encodeURIComponent(currentPageForMfa)}&mfa=1`);
          return { isAdmin: false, canPublishNews: false };
        }
      }

      // Everything the nav renders — profile fields, the role preview, and
      // the six staff permissions — in ONE bootstrap RPC
      // (20261223_perf_bootstrap_rpc.sql). This replaces 11 round trips:
      // profile + preview + can_view_admin + a discarded
      // can_bypass_membership check, a second preview fetch for the banner,
      // can_publish_news and can_manage_archive sequentially, then the
      // three task permissions. Permissions still resolve server-side
      // through user_has_permission(), so the AAL2 gate and preview
      // substitution are unchanged.
      let roleData = null;
      let perms = null;
      try {
        const { data, error } = await mod0.supabase.rpc('get_nav_bootstrap');
        if (!error && data && typeof data === 'object') {
          roleData = data.profile || null;
          preview = data.preview || null;
          perms = data.permissions || {};
        }
      } catch(e) {}
      if (!perms) {
        // Fallback for before the migration is deployed (or if the RPC
        // errors for any other reason): the old queries, minus the
        // discarded check and the banner's duplicate preview fetch, and
        // with the staff permissions in parallel instead of sequential.
        // Staff checks keep their old 1s cap so a hung permission call
        // cannot hold the nav (or _mcaAuthReady) hostage.
        const staffPerm = (name) => Promise.race([
          mod0.hasPermission(name).catch(() => false),
          new Promise(r => setTimeout(() => r(false), 1000))
        ]);
        const [profileResult, previewResult, canViewAdmin, canPublish, canArchive,
               canManageTasks, canTestTasks, canCheckOffTasks] = await Promise.all([
          mod0.supabase.from('profiles').select('display_name, username, account_status, membership_status, membership_current_period_end').eq('id', user.id).single(),
          mod0.getMyRolePreview().catch(() => null),
          mod0.hasPermission('can_view_admin').catch(() => false),
          staffPerm('can_publish_news'),
          staffPerm('can_manage_archive'),
          staffPerm('can_manage_tasks'),
          staffPerm('can_test_tasks'),
          staffPerm('can_check_off_tasks')
        ]);
        roleData = profileResult?.data || null;
        preview = previewResult || null;
        perms = {
          can_view_admin: canViewAdmin,
          can_publish_news: canPublish,
          can_manage_archive: canArchive,
          can_manage_tasks: canManageTasks,
          can_test_tasks: canTestTasks,
          can_check_off_tasks: canCheckOffTasks
        };
      }
      if (roleData) {
        label = roleData.display_name || roleData.username || label;
      }

      // Sitewide COPPA age gate: an account that hasn't answered the age
      // question yet, or is a restricted under-13 account still awaiting
      // (or missing) verifiable parental consent, must not be able to use
      // any page other than the gate itself and a short list of pages it
      // needs to get there (sign in/out, legal text, help). This runs here
      // — not just on account.html — because nav.js is the one script every
      // page loads, so it's the only reliable sitewide enforcement point on
      // the client. The real enforcement is server-side (RLS); this is only
      // what keeps a restricted member from landing on a page that will
      // just show them empty/broken content.
      const restrictedStatuses = ['age_unverified', 'coppa_restricted'];
      if (roleData && restrictedStatuses.includes(roleData.account_status)) {
        const gateAllowedPages = ['account.html', 'login.html', 'privacy.html', 'terms.html', 'help.html'];
        const currentPage = window.location.pathname.split('/').pop() || 'index.html';
        if (!gateAllowedPages.includes(currentPage)) {
          window.location.replace('account.html');
          return { isAdmin: false, canPublishNews: false };
        }
      }

      // Membership gating for member-only pages lives in member-gate.js (loaded
      // in each gated page's <head>) so content never flashes before the check.
      // isAdmin comes exclusively from the server-side role/permission
      // system (user_roles + roles.permissions) via the can_view_admin
      // permission — never from the legacy profiles.role column.
      // assign_role_to_user only ever inserts into user_roles, so
      // profiles.role goes stale the moment a role is granted from the
      // admin panel and never reflects who's actually an admin/owner,
      // which was hiding the Admin/Tasks links after a fresh grant.
      // user_has_permission('can_view_admin') is preview-aware (it checks
      // role_previews before the user's real roles), so this is also
      // correct while a "view as" preview is active.
      isAdmin = !!perms.can_view_admin;
      isPreviewing = !!preview;
      canPublishNews = !!perms.can_publish_news;
      canManageArchive = !!perms.can_manage_archive;
      canAccessTasks = !!(perms.can_manage_tasks || perms.can_test_tasks || perms.can_check_off_tasks);
      // While previewing a role, the staff flags above already came from
      // the preview-aware permission checks — don't let a real
      // admin/owner's actual role override them back to true.
      if (isAdmin && !isPreviewing) { canPublishNews = true; canManageArchive = true; canAccessTasks = true; }
    } catch(e) {}

    // trackPresence({ name: label }); // disabled — see commented block above

    // Render immediately with what we have so the nav never disappears during async fetches
    function render() {
      const { el: accountEl, elMobile: accountElMobile } = getAccountEls();
      const hasStaffAccess = isAdmin || canAccessTasks || canPublishNews || canManageArchive;
      const html = `
      <div class="nav-account-wrap" id="nav-account-wrap">
        <button class="nav-account-btn nav-account-user" id="nav-account-user-btn">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          ${escapeHtml(label)}
        </button>
        <div class="nav-account-dropdown" id="nav-account-dropdown">
          ${hasStaffAccess ? `
          <div class="nav-account-submenu" id="nav-staff-submenu">
            <button class="nav-account-dropdown-item nav-account-submenu-trigger" id="nav-staff-trigger">
              Staff
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>
            </button>
            <div class="nav-account-submenu-panel" id="nav-staff-panel">
              ${isAdmin ? `<a class="nav-account-dropdown-item" href="admin.html">Admin</a>` : ''}
              ${canAccessTasks ? `<a class="nav-account-dropdown-item" href="tasks.html">Tasks</a>` : ''}
              ${canPublishNews ? `<a class="nav-account-dropdown-item" href="news-publish.html">Publish News</a>` : ''}
              ${canManageArchive ? `<a class="nav-account-dropdown-item" href="archive-publish.html">Manage Archive</a>` : ''}
            </div>
          </div>
          <div class="nav-account-dropdown-divider"></div>
          ` : ''}
          <a class="nav-account-dropdown-item" href="account.html">Account</a>
          <a class="nav-account-dropdown-item" href="help.html">Help</a>
          <a class="nav-account-dropdown-item" href="shop.html">Shop</a>
          <div class="nav-account-dropdown-divider"></div>
          <button class="nav-account-dropdown-item" id="nav-signout-btn">Sign Out</button>
        </div>
      </div>`;

      if (accountEl) accountEl.innerHTML = html;
      if (accountElMobile) accountElMobile.innerHTML = html;

      document.querySelectorAll('#nav-account-user-btn').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          btn.nextElementSibling?.classList.toggle('open');
        });
      });
      document.querySelectorAll('#nav-staff-trigger').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          btn.closest('.nav-account-submenu')?.classList.toggle('open');
        });
      });
      document.addEventListener('click', () => {
        document.querySelectorAll('.nav-account-dropdown').forEach(d => d.classList.remove('open'));
        document.querySelectorAll('.nav-account-submenu').forEach(s => s.classList.remove('open'));
      });
      document.querySelectorAll('#nav-signout-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          try {
            const mod = await import('./supabase.js');
            await mod.signOut();
          } catch(e) {}
          window.location.href = 'login.html';
        });
      });
    }

    render(); // one render, with the full staff state already resolved

    watchMyRoleChanges(user.id);
    initRolePreviewBanner(preview); // fire-and-forget; shows/hides the "Previewing as" bar
    claimSignupClub(); // fire-and-forget; sends the club picked on login.html's signup form

    return { isAdmin, canPublishNews, canManageArchive, canAccessTasks };
  }

  // If someone else changes this user's roles (or an admin/owner revokes/adds
  // one) while they're on the site, force a full reload so every permission
  // check re-runs from scratch. This closes the loop where an admin who just
  // got demoted could otherwise use still-cached permissions in memory to
  // re-grant themselves a role before the page ever refreshes.
  let _roleWatchStarted = false;
  function watchMyRoleChanges(userId) {
    if (_roleWatchStarted) return;
    _roleWatchStarted = true;
    (async () => {
      try {
        const { supabase: _sb } = await import('./supabase.js');
        const reload = () => window.location.reload();
        const onProfileChange = (payload) => {
          const before = payload.old || {};
          const after  = payload.new || {};
          if (before.role !== after.role || before.account_status !== after.account_status) reload();
        };
        _sb.channel(`role-watch-${userId}`)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'user_roles', filter: `user_id=eq.${userId}` }, reload)
          .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'profiles', filter: `id=eq.${userId}` }, onProfileChange)
          .subscribe();
      } catch(e) {}
    })();
  }

  let mod;
  try {
    mod = await import('./supabase.js');

    // Register onAuthStateChange BEFORE getUser() so we never miss INITIAL_SESSION.
    // Supabase fires INITIAL_SESSION synchronously on the first listener registration
    // when a cached session exists — if we awaited getUser() first, that event would
    // already be gone by the time we subscribed.
    let _lastSignedIn = false;
    let _authStateHandled = false;
    mod.supabase.auth.onAuthStateChange(async (event, session) => {
      if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED' || event === 'EMAIL_CHANGE') {
        if (session?.user) {
          _lastSignedIn = true; _authStateHandled = true;
          const { isAdmin, canPublishNews } = await setSignedIn(session.user);
          if (_authReadyResolve) { _authReadyResolve({ user: session.user, session, isAdmin, canPublishNews }); _authReadyResolve = null; }
        } else if (event === 'INITIAL_SESSION') {
          // INITIAL_SESSION with null session means the token may be expired and
          // TOKEN_REFRESHED is on its way. Mark handled but don't resolve yet —
          // the fallback getUser() below will settle things if TOKEN_REFRESHED
          // never arrives (truly no session).
          _authStateHandled = true;
        } else {
          _lastSignedIn = false;
          if (_authReadyResolve) { _authReadyResolve({ user: null, session: null, isAdmin: false, canPublishNews: false }); _authReadyResolve = null; }
          setSignedOut();
        }
      } else if (event === 'SIGNED_OUT') {
        // TOKEN_REFRESHED can emit a transient SIGNED_OUT before SIGNED_IN —
        // wait one tick and only sign out if still no active session.
        const wasSignedIn = _lastSignedIn;
        if (wasSignedIn) {
          await new Promise(r => setTimeout(r, 200));
          const { data: { session: check } } = await mod.supabase.auth.getSession().catch(() => ({ data: { session: null } }));
          if (check) return; // session restored — ignore the transient event
        }
        _lastSignedIn = false;
        if (_authReadyResolve) { _authReadyResolve({ user: null, session: null, isAdmin: false, canPublishNews: false }); _authReadyResolve = null; }
        setSignedOut();
      }
    });

    // Fallback: resolve auth state via getUser() if _authReadyResolve is still
    // pending. This handles two cases:
    // 1. No cached session at all (INITIAL_SESSION never fired).
    // 2. INITIAL_SESSION fired with null session (expired token, TOKEN_REFRESHED
    //    incoming) — we still need to settle _authReadyReady if it hasn't yet.
    //
    // getUser() hits the network to validate the token with the auth server.
    // After a long break (device/browser asleep, tab suspended, etc.) the
    // network stack can take a while to come back up — DNS/TLS reconnects
    // from cold. A short timeout here was previously treating that slow-but-
    // fine reconnect as "not signed in" and forcing a manual sign-in even
    // though the session was still perfectly valid. We now give it more room,
    // and if it does time out we fall back to the locally cached session
    // (getSession()) instead of assuming the worst — only truly signing the
    // user out if there is no session at all.
    if (_authReadyResolve) {
      try {
        const { data: { user } } = await Promise.race([
          mod.supabase.auth.getUser(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('auth timeout')), 15000))
        ]);
        if (user) {
          const { isAdmin, canPublishNews } = await setSignedIn(user);
          if (_authReadyResolve) { _authReadyResolve({ user, session: null, isAdmin, canPublishNews }); _authReadyResolve = null; }
        } else {
          if (_authReadyResolve) { _authReadyResolve({ user: null, session: null, isAdmin: false, canPublishNews: false }); _authReadyResolve = null; }
          setSignedOut();
        }
      } catch(e) {
        // getUser() timed out or errored (likely a slow/cold network after a
        // long break). Don't give up yet — check the locally cached session
        // before deciding the user is signed out.
        try {
          const { data: { session: cachedSession } } = await mod.supabase.auth.getSession();
          if (cachedSession?.user) {
            const { isAdmin, canPublishNews } = await setSignedIn(cachedSession.user);
            if (_authReadyResolve) { _authReadyResolve({ user: cachedSession.user, session: cachedSession, isAdmin, canPublishNews }); _authReadyResolve = null; }
            return;
          }
        } catch(e2) {}
        if (_authReadyResolve) { _authReadyResolve({ user: null, session: null, isAdmin: false, canPublishNews: false }); _authReadyResolve = null; }
        setSignedOut();
      }
    }
  } catch(e) {
    if (_authReadyResolve) { _authReadyResolve({ user: null, session: null, isAdmin: false, canPublishNews: false }); _authReadyResolve = null; }
    setSignedOut();
  }
}

// ── Club picked at signup ──────────────────────────────────────────
// login.html stores the choice before any signup path (email or OAuth
// redirect). It's kept until the request succeeds, since an OAuth account
// can't join until it finishes the age check on account.html.
let _claimSignupClubInFlight = false;
async function claimSignupClub() {
  // setSignedIn can run more than once per page load (INITIAL_SESSION,
  // then SIGNED_IN / token refresh); without this guard each run fired
  // its own club_request_join RPC for the same signup pick.
  if (_claimSignupClubInFlight) return;
  let clubId;
  try { clubId = sessionStorage.getItem('mca_signup_club'); } catch(e) { return; }
  if (!clubId) return;
  _claimSignupClubInFlight = true;
  try {
    const { supabase } = await import('./supabase.js');
    const { error } = await supabase.rpc('club_request_join', { p_club_id: clubId });
    if (!error) sessionStorage.removeItem('mca_signup_club');
  } catch(e) {} finally {
    _claimSignupClubInFlight = false;
  }
}

// ── "Previewing as: <role>" banner ────────────────────────────────
// Shown on every page (not just admin.html) whenever the signed-in user
// has an active role_previews row, since a real "view as" needs to be
// visible everywhere the simulated permissions actually change what
// loads — not just in the admin panel where it was started.
let _rolePreviewChecked = false;
// setSignedIn passes the preview it already resolved (null = none), so
// this does not repeat the getMyRolePreview round trip. Only when the
// caller could not resolve it (undefined — e.g. its bootstrap and
// fallback both failed) does the banner fetch it itself.
async function initRolePreviewBanner(resolvedPreview) {
  if (_rolePreviewChecked) return; // one check per page load is enough
  _rolePreviewChecked = true;
  try {
    const mod = await import('./supabase.js');
    const preview = resolvedPreview === undefined
      ? await mod.getMyRolePreview()
      : resolvedPreview;
    if (preview) renderRolePreviewBanner(preview, mod);
  } catch(e) {}
}

function renderRolePreviewBanner(preview, mod) {
  if (document.getElementById('role-preview-banner')) return;

  if (!document.getElementById('role-preview-banner-style')) {
    const style = document.createElement('style');
    style.id = 'role-preview-banner-style';
    style.textContent = `
      #role-preview-banner {
        position: fixed; top: 0; left: 0; right: 0; z-index: 10000;
        display: flex; align-items: center; justify-content: center; gap: 12px;
        flex-wrap: wrap;
        padding: 8px 16px;
        font-size: 13px; font-weight: 600;
        color: #fff;
        background: var(--role-preview-color, #7a3cf0);
      }
      #role-preview-banner .rpb-exit {
        background: rgba(255,255,255,.18);
        border: 1px solid rgba(255,255,255,.5);
        color: #fff; border-radius: 4px;
        font-size: 12px; font-weight: 700;
        padding: 4px 10px; cursor: pointer;
      }
      @media (hover: hover) {
        #role-preview-banner .rpb-exit:hover { background: rgba(255,255,255,.3); }
      }
    `;
    document.head.appendChild(style);
  }

  const banner = document.createElement('div');
  banner.id = 'role-preview-banner';
  banner.style.setProperty('--role-preview-color', preview.color || '#7a3cf0');
  banner.innerHTML = `
    <span>👁 Previewing the site as: <strong>${escapeHtml(preview.label)}</strong> — you're seeing exactly what this role can see, real data included.</span>
    <button class="rpb-exit" id="role-preview-exit-btn">Exit preview</button>
  `;
  document.body.prepend(banner);

  // Nav (and everything else anchored to its 58px height: .page-wrap,
  // .scroll-progress, and the mobile .nav-links / .nav-account-dropdown
  // overlays, which are fixed independently of the nav element itself)
  // all ignore document flow, so they'd otherwise render underneath —
  // and get hidden by — this banner. Push them all down directly via
  // inline styles (highest-precedence, no stylesheet-cascade guesswork)
  // instead of just the nav element, since several of these only need
  // it once a mobile menu is actually open.
  function applyOffset() {
    const px = banner.offsetHeight + 'px';
    document.querySelectorAll('nav').forEach(el => el.style.setProperty('top', px, 'important'));
    document.querySelectorAll('.page-wrap').forEach(el =>
      el.style.setProperty('padding-top', `calc(58px + ${px})`, 'important'));
    document.querySelectorAll('.scroll-progress, .nav-links, .nav-account-dropdown').forEach(el =>
      el.style.setProperty('top', `calc(58px + ${px})`, 'important'));
  }
  applyOffset();
  // Banner height can change (text wraps to 2 lines on narrow screens,
  // or the viewport is resized across that breakpoint), so keep the
  // offset in sync with the actual rendered height rather than a
  // one-time snapshot.
  window.addEventListener('resize', applyOffset);

  window.addEventListener('pagehide', () => {
    if (_mcaInternalNav) {
      // Just navigating to another page on the site — the preview row
      // in role_previews has no expiry now, so it's still active when
      // the next page's initRolePreviewBanner() checks it. Nothing to do.
      _mcaInternalNav = false;
      return;
    }
    // Tab/window actually closing (or navigating off-site) — end it for real.
    mod.endRolePreviewBeacon();
  });

  document.getElementById('role-preview-exit-btn').addEventListener('click', async () => {
    banner.querySelector('.rpb-exit').textContent = 'Exiting…';
    try { await mod.endRolePreview(); } catch(e) {}
    window.location.reload();
  });
}

// Register the PWA service worker (installable, offline-capable app shell —
// see sw.js for the cache strategy). nav.js loads on every page, so this
// runs site-wide without needing to touch each page individually.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// ── Offline banner (stress-test item 17) ──────────────────────────
// There was zero offline detection anywhere: going offline mid-session
// produced no message at all — pages just spun or rendered empty lists
// while the service worker served a stale shell with no explanation.
// This banner is site-wide (nav.js loads on every page): it shows the
// moment the browser reports offline, hides on reconnect, and offers a
// reload. Fixed to the bottom so it never shifts the nav or page layout,
// and stacked above the cookie banner via --cookie-banner-h when that
// banner is visible.
function initOfflineBanner() {
  if (document.getElementById('mca-offline-banner')) return;

  if (!document.getElementById('mca-offline-banner-style')) {
    const style = document.createElement('style');
    style.id = 'mca-offline-banner-style';
    style.textContent = `
      #mca-offline-banner {
        position: fixed; left: 0; right: 0; bottom: var(--cookie-banner-h, 0px); z-index: 10001;
        display: none; align-items: center; justify-content: center; gap: 12px;
        flex-wrap: wrap;
        padding: 10px 16px;
        font-size: 13px; font-weight: 600;
        color: #fff;
        background: #7c4a03;
      }
      #mca-offline-banner .mob-retry {
        background: rgba(255,255,255,.18);
        border: 1px solid rgba(255,255,255,.5);
        color: #fff; border-radius: 4px;
        font-size: 12px; font-weight: 700;
        padding: 4px 10px; cursor: pointer;
      }
      @media (hover: hover) {
        #mca-offline-banner .mob-retry:hover { background: rgba(255,255,255,.3); }
      }
    `;
    document.head.appendChild(style);
  }

  const banner = document.createElement('div');
  banner.id = 'mca-offline-banner';
  banner.setAttribute('role', 'status');
  banner.innerHTML = `
    <span>You’re offline — pages may show old or missing content, and changes won’t save until you’re back online.</span>
    <button type="button" class="mob-retry" id="mca-offline-retry">Retry</button>
  `;
  document.body.appendChild(banner);

  const sync = () => { banner.style.display = navigator.onLine ? 'none' : 'flex'; };
  window.addEventListener('online', sync);
  window.addEventListener('offline', sync);
  sync();

  document.getElementById('mca-offline-retry').addEventListener('click', () => {
    window.location.reload();
  });
}

// Orphaned-upload sweep (stress-test item 4): a failed upload can leave
// an object in storage with no row pointing at it. The queue lives in
// localStorage (see recordOrphanUpload / sweepRecordedOrphans in
// supabase.js); retry the removals once per signed-in page load. Private
// buckets need auth for remove, so this only runs with a session — and
// it never throws, so a sweep failure can't break page load.
function sweepOrphanUploadsOnce() {
  if (typeof window === 'undefined' || !window._mcaAuthReady) return;
  window._mcaAuthReady.then(async ({ user }) => {
    if (!user) return;
    try {
      const mod = await import('./supabase.js');
      await mod.sweepRecordedOrphans();
    } catch (e) {}
  });
}

// ── Curated features pass (2026-11-03) ──────────────────────────────────
// Site-wide helpers: back-to-top button, password visibility toggles,
// accessible confirmation modal, footer Discord-invite copy. nav.js loads
// before every page script, so window.mcaConfirm is available to them.

// ── Shake-on-error + error display (UI animation hack 3) ──────────────
// nav.js loads before every page script, so these are available to the
// login/onboarding forms. mcaShowError writes the message, shows the
// element, and shakes the field at fault (validation / credential / code
// errors only — network or server-availability failures show the message
// with no shake, since no field is wrong). Callers that pass no field get
// the first input in the error's panel. The shake class is removed on
// animationend so the same field can shake again on the next bad submit.
window.mcaShakeField = function (el) {
  if (!el || !el.classList) return;
  el.classList.remove('mca-shake');
  void el.offsetWidth; // restart the animation even if it just played
  el.classList.add('mca-shake');
  el.addEventListener('animationend', () => el.classList.remove('mca-shake'), { once: true });
};
window.mcaShowError = function (errEl, message, inputEl) {
  if (!errEl) return;
  errEl.textContent = message;
  errEl.style.display = 'block';
  const field = inputEl
    || errEl.closest('.login-panel, .onboard-step, form')?.querySelector('input, select')
    || errEl.parentElement?.querySelector('input, select');
  if (field && field.setAttribute) {
    field.dataset.mcaTouched = '1';
    field.setAttribute('aria-invalid', 'true');
    field._mcaErrorEl = errEl;
    field._mcaErrorMessage = message;
    if (errEl.id) {
      const describedBy = (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
      if (!describedBy.includes(errEl.id)) field.setAttribute('aria-describedby', [...describedBy, errEl.id].join(' '));
    }
  }
  window.mcaShakeField(field);
};

function mcaFieldLooksFixed(field, message) {
  const value = String(field.value || '').trim();
  const msg = String(message || '');
  if (/email/i.test(msg) || field.type === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (/code/i.test(msg) || /code/i.test(field.id || '')) return /^\d{6}$/.test(value);
  if (/password/i.test(msg) || field.type === 'password') {
    if (value.length < 8) return false;
    if (/uppercase/i.test(msg) && !/[A-Z]/.test(value)) return false;
    if (/lowercase/i.test(msg) && !/[a-z]/.test(value)) return false;
    return true;
  }
  if (/please enter|enter your|enter the|required|pick|choose|select/i.test(msg)) return value.length > 0;
  return field.checkValidity ? field.checkValidity() : value.length > 0;
}

function mcaClearFieldError(field) {
  field.removeAttribute('aria-invalid');
  if (field._mcaErrorEl && field._mcaErrorEl.textContent === field._mcaErrorMessage) {
    field._mcaErrorEl.style.display = 'none';
  }
  field._mcaErrorEl = null;
  field._mcaErrorMessage = '';
}

document.addEventListener('focusout', (e) => {
  const field = e.target;
  if (field && field.matches && field.matches('input, select, textarea')) field.dataset.mcaTouched = '1';
}, true);

document.addEventListener('input', (e) => {
  const field = e.target;
  if (!field || !field.dataset || field.dataset.mcaTouched !== '1' || field.getAttribute('aria-invalid') !== 'true') return;
  if (mcaFieldLooksFixed(field, field._mcaErrorMessage || '')) mcaClearFieldError(field);
}, true);

// Toast timers pause while the reader is hovering/focused on the toast or
// while the tab is hidden, then resume with the remaining time.
window.mcaPausableToast = function (el, duration, onHide) {
  if (!el) return;
  const state = el._mcaToastState || (el._mcaToastState = {
    timer: null,
    remaining: duration,
    startedAt: 0,
    onHide: null,
    hovered: false,
    bound: false,
  });
  state.remaining = duration;
  state.onHide = onHide;
  const clear = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
  };
  const schedule = () => {
    clear();
    if (state.hovered || document.hidden) return;
    state.startedAt = Date.now();
    state.timer = setTimeout(() => {
      state.timer = null;
      if (state.onHide) state.onHide();
    }, state.remaining);
  };
  const pause = () => {
    if (!state.timer) return;
    state.remaining = Math.max(0, state.remaining - (Date.now() - state.startedAt));
    clear();
  };
  if (!state.bound) {
    state.bound = true;
    el.addEventListener('mouseenter', () => { state.hovered = true; pause(); });
    el.addEventListener('mouseleave', () => { state.hovered = false; schedule(); });
    el.addEventListener('focusin', () => { state.hovered = true; pause(); });
    el.addEventListener('focusout', () => { state.hovered = false; schedule(); });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) pause();
      else schedule();
    });
  }
  schedule();
};

// Enter in a text-like field submits the nearby primary action. Existing
// field-specific Enter handlers still win: they click first, and the
// timestamp check below keeps this from clicking the same button twice.
(function installEnterSubmit() {
  const textTypes = new Set(['text', 'search', 'email', 'password', 'number', 'tel', 'url', 'date', 'time', 'month', 'week', 'datetime-local']);
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('button');
    if (btn) btn._mcaLastClickAt = Date.now();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.defaultPrevented || e.isComposing) return;
    const input = e.target;
    if (!input || input.tagName !== 'INPUT' || !textTypes.has((input.type || 'text').toLowerCase())) return;
    if (input.disabled || input.readOnly || input.dataset.noEnterSubmit) return;
    if (input.closest('form')) return;
    const scope = input.closest('.modal-overlay, .modal, .mca-modal, .login-card, .login-panel, .onboard-card, .onboard-step, .account-section, .card, .form-card, .econ-modal, .shop-modal, .detail-modal, .cart-drawer, .np-panel, .admin-modal, .modal-content') || input.parentElement;
    if (!scope) return;
    const visible = (b) => !b.disabled && b.getClientRects().length > 0;
    const bad = /cancel|close|back|delete|remove|clear|dismiss|toggle|menu|theme|show|hide|copy|share|view|edit|manage|new/i;
    const good = /save|submit|sign in|log in|login|verify|continue|send|post|checkout|confirm|create|update|apply|approve|decline|revoke|schedule|certify|search/i;
    const pick = (buttons) => buttons.find((b) => b.dataset.enterSubmit !== undefined)
      || buttons.find((b) => (b.classList.contains('btn-primary') || b.classList.contains('btn-checkout')) && !bad.test(b.textContent || ''))
      || buttons.find((b) => good.test(b.textContent || '') && !bad.test(b.textContent || ''));
    const localButtons = input.parentElement ? Array.from(input.parentElement.querySelectorAll('button')).filter(visible) : [];
    const candidate = pick(localButtons) || pick(Array.from(scope.querySelectorAll('button')).filter(visible));
    if (!candidate) return;
    if (candidate._mcaLastClickAt && Date.now() - candidate._mcaLastClickAt < 200) return;
    e.preventDefault();
    candidate.click();
  });
})();

// Dynamic button labels: measure the old and new widths so a label
// change (Copy -> Copied!, Save -> Saving…) resizes smoothly instead
// of shoving neighboring controls sideways.
window.mcaSetButtonLabel = function (btn, label) {
  if (!btn) return;
  const next = String(label);
  if (btn.textContent === next) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced || !btn.isConnected || btn.querySelector('svg, img')) {
    btn.textContent = next;
    return;
  }
  btn.classList.add('mca-dynamic-button');
  const start = btn.offsetWidth;
  btn.style.width = start + 'px';
  btn.textContent = next;
  btn.style.width = 'auto';
  const end = btn.offsetWidth;
  btn.style.width = start + 'px';
  void btn.offsetWidth;
  btn.style.width = end + 'px';
  window.setTimeout(() => {
    if (btn.textContent === next) btn.style.width = '';
  }, 280);
};

// Scroll fade edges for long lists: fade height follows how much
// content is hidden above/below, and disappears at either end.
(function installScrollFadeLists() {
  const update = (el) => {
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const top = Math.min(36, Math.max(0, el.scrollTop));
    const bottom = Math.min(36, Math.max(0, maxScroll - el.scrollTop));
    el.style.setProperty('--fade-top', top + 'px');
    el.style.setProperty('--fade-bottom', bottom + 'px');
  };
  const enhance = (el) => {
    if (!el || el.dataset.mcaScrollFade) return;
    el.dataset.mcaScrollFade = '1';
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => update(el));
    };
    el.addEventListener('scroll', schedule, { passive: true });
    if (window.ResizeObserver) new ResizeObserver(schedule).observe(el);
    update(el);
  };
  const scan = () => document.querySelectorAll('[data-scroll-fade]').forEach(enhance);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  else scan();
})();

// Magnetic drop zones: while a file drag is near, the zone leans a
// few pixels toward the pointer and settles when the drag ends. The
// zone's own drop handling is unchanged.
window.mcaEnhanceMagneticDropzone = function (el) {
  if (!el || el.dataset.mcaMagnetic) return;
  el.dataset.mcaMagnetic = '1';
  el.classList.add('mca-magnetic-dropzone');
  const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const isFileDrag = (dt) => !!dt && Array.from(dt.types || []).includes('Files');
  const reset = () => {
    el.style.transform = '';
    delete el.dataset.dragNear;
    delete el.dataset.dragOver;
  };
  window.addEventListener('dragover', (e) => {
    if (!isFileDrag(e.dataTransfer)) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const edgeX = Math.max(Math.abs(e.clientX - centerX) - rect.width / 2, 0);
    const edgeY = Math.max(Math.abs(e.clientY - centerY) - rect.height / 2, 0);
    const distance = Math.hypot(edgeX, edgeY);
    const proximity = Math.max(0, 1 - distance / 180);
    if (proximity === 0) { reset(); return; }
    const over = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
    const dx = e.clientX - centerX;
    const dy = e.clientY - centerY;
    const pointerDistance = Math.max(Math.hypot(dx, dy), 1);
    const offset = over ? 0 : proximity * 10;
    el.dataset.dragNear = 'true';
    el.dataset.dragOver = String(over);
    el.style.transform = reduced() ? '' : `translate3d(${(dx / pointerDistance) * offset}px, ${(dy / pointerDistance) * offset}px, 0) scale(${over ? 1.015 : 1.007})`;
  });
  window.addEventListener('dragend', reset);
  window.addEventListener('drop', reset);
};

// Action buttons disable and relabel while their click is in flight. If a
// page handler already owns the disabled state, this only supplies the
// busy label and restores it when the handler re-enables the button.
(function installBusyButtonGuard() {
  const actionRe = /save|publish|submit|send|sign in|log in|verify|confirm|checkout|delete|remove|post|create|update|apply|approve|decline|revoke|schedule|certify|add|join|leave|unlink|link|reset|deactivate|mark|done|check off/i;
  const excludeRe = /cancel|close|back|toggle|menu|theme|show|hide|copy|share|view|edit|manage|new|filter|search|tab|list|grid|drafts|tags|project|task/i;
  const busyLabel = (text) => {
    const t = text.trim().toLowerCase();
    if (/save/.test(t)) return 'Saving…';
    if (/publish/.test(t)) return 'Publishing…';
    if (/send/.test(t)) return 'Sending…';
    if (/sign in|log in/.test(t)) return 'Signing in…';
    if (/verify/.test(t)) return 'Verifying…';
    if (/delete|remove/.test(t)) return 'Deleting…';
    if (/checkout/.test(t)) return 'Opening checkout…';
    if (/post/.test(t)) return 'Posting…';
    if (/create/.test(t)) return 'Creating…';
    if (/update/.test(t)) return 'Updating…';
    if (/submit/.test(t)) return 'Submitting…';
    return 'Working…';
  };
  const isActionButton = (btn) => {
    if (!btn || btn.disabled || btn.dataset.noBusyGuard || btn.classList.contains('mca-hold-confirm')) return false;
    const text = (btn.textContent || '').trim();
    if (!text) return false;
    if (excludeRe.test(text) && !/cancel deletion/i.test(text)) return false;
    return btn.classList.contains('btn-primary') || btn.classList.contains('btn-danger') || btn.classList.contains('btn-checkout') || actionRe.test(text);
  };
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('button');
    if (!btn) return;
    if (btn._mcaBusyGuard) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (!isActionButton(btn)) return;
    const originalText = btn.textContent;
    const plainText = !btn.querySelector('svg, img');
    setTimeout(() => {
      if (!btn.isConnected || btn._mcaBusyGuard) return;
      const handlerOwnsDisabled = btn.disabled;
      const label = busyLabel(originalText);
      btn._mcaBusyGuard = true;
      btn.setAttribute('aria-busy', 'true');
      btn.classList.add('is-busy');
      if (plainText && btn.textContent === originalText) window.mcaSetButtonLabel(btn, label);
      if (!handlerOwnsDisabled) btn.disabled = true;
      let timer = null;
      const restore = () => {
        btn._mcaBusyGuard = false;
        btn.removeAttribute('aria-busy');
        btn.classList.remove('is-busy');
        if (plainText && btn.textContent === label) window.mcaSetButtonLabel(btn, originalText);
        if (!handlerOwnsDisabled && btn.disabled) btn.disabled = false;
        observer.disconnect();
        if (timer) clearTimeout(timer);
      };
      const observer = new MutationObserver(() => {
        if (handlerOwnsDisabled && !btn.disabled) restore();
      });
      observer.observe(btn, { attributes: true, attributeFilter: ['disabled'] });
      timer = setTimeout(restore, handlerOwnsDisabled ? 15000 : 2500);
    }, 0);
  }, true);
})();

// Loading placeholders and load failures always end with a way to retry.
(function installLoadRetryWatchdog() {
  const loadingSelectors = '#loading, #admin-loading, #account-loading, #shop-loading, #search-loading, #news-loading, #archive-loading, #article-loading, #document-loading, #faq-loading, .admin-loading, .shop-loading, .news-loading, .search-loading, .account-loading, .np-loading, .ap-loading, .verify-empty, .econ-muted, .t-empty, .loading-msg';
  const errorSelectors = '.news-error, .faq-error, .t-empty, .orders-empty, .verify-empty, .econ-muted, .loading-msg, #news-error, #archive-error, #document-error, #article-error, #faq-error, #nations-grid p, #history-servers-tbody td';
  const visible = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const addRetry = (el, message) => {
    if (!el || el.querySelector('.mca-load-retry')) return;
    const wrap = document.createElement('div');
    wrap.className = 'mca-load-retry';
    if (message) {
      const p = document.createElement('p');
      p.textContent = message;
      wrap.appendChild(p);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-outline btn-sm';
    btn.textContent = 'Try again';
    btn.addEventListener('click', () => location.reload());
    wrap.appendChild(btn);
    el.appendChild(wrap);
  };
  const scanLoading = () => {
    document.querySelectorAll(loadingSelectors).forEach((el) => {
      if (visible(el) && /loading/i.test(el.textContent || '')) addRetry(el, 'This is taking longer than expected.');
    });
  };
  const scanErrors = () => {
    document.querySelectorAll(errorSelectors).forEach((el) => {
      if (!visible(el)) return;
      const text = el.textContent || '';
      if (/(could not load|couldn't load|failed to load|network error|taking longer)/i.test(text) && !el.querySelector('button, a')) addRetry(el, '');
    });
  };
  setTimeout(scanLoading, 12000);
  setTimeout(scanLoading, 20000);
  let scheduled = false;
  const scheduleScan = () => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; scanErrors(); }, 250);
  };
  if (document.body) new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true, characterData: true });
  scanErrors();
})();

// Back-to-top: appears after scrolling, keyboard-focusable, honors
// reduced motion, and sits clear of the cookie banner.
(function initBackToTop() {
  const run = () => {
    if (document.getElementById('mca-back-to-top')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'mca-back-to-top';
    btn.className = 'mca-back-to-top';
    btn.setAttribute('aria-label', 'Back to top');
    btn.textContent = '↑ Top';
    btn.addEventListener('click', () => {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
    });
    document.body.appendChild(btn);
    const onScroll = () => btn.classList.toggle('show', window.scrollY > 600);
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();

// Password visibility toggles: one small Show/Hide button per password
// field, present in the markup. The visible state is never persisted and
// values are never logged; toggling only flips the input's type.
function enhancePasswordToggles() {
  document.querySelectorAll('input[type="password"]').forEach(input => {
    if (input.dataset.mcaPwEnhanced) return;
    input.dataset.mcaPwEnhanced = '1';
    const wrap = document.createElement('span');
    wrap.className = 'mca-pw-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mca-pw-toggle';
    btn.textContent = 'Show';
    btn.setAttribute('aria-label', 'Show password');
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'Hide' : 'Show';
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
      input.focus();
    });
    wrap.appendChild(btn);
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enhancePasswordToggles);
else enhancePasswordToggles();

// Accessible confirmation modal for destructive actions. Resolves true
// only on an explicit Confirm click. It replaces native confirm() on
// delete paths so the dialog is keyboard accessible; the underlying
// action's checks are unchanged. Message text is set via textContent,
// never innerHTML, so names and other data cannot inject markup.
let _mcaModalEls = null;

function _mcaModalBuild() {
  const overlay = document.createElement('div');
  overlay.className = 'mca-modal-overlay';
  overlay.style.display = 'none';
  const dialog = document.createElement('div');
  dialog.className = 'mca-modal';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'mca-modal-title');
  dialog.setAttribute('aria-describedby', 'mca-modal-message');
  const title = document.createElement('h2');
  title.className = 'mca-modal-title';
  title.id = 'mca-modal-title';
  const message = document.createElement('p');
  message.className = 'mca-modal-message';
  message.id = 'mca-modal-message';
  const hint = document.createElement('p');
  hint.className = 'mca-hold-hint';
  hint.id = 'mca-modal-hold-hint';
  hint.hidden = true;
  hint.textContent = 'Press and hold to confirm. Release to cancel.';
  const actions = document.createElement('div');
  actions.className = 'mca-modal-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-outline';
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'btn btn-danger';
  actions.appendChild(cancel);
  actions.appendChild(confirm);
  dialog.appendChild(title);
  dialog.appendChild(message);
  dialog.appendChild(hint);
  dialog.appendChild(actions);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  return { overlay, dialog, title, message, hint, cancel, confirm };
}

function mcaConfirm({ title = 'Are you sure?', message = '', confirmText = 'Delete', cancelText = 'Cancel', danger = false } = {}) {
  return new Promise((resolve) => {
    if (!_mcaModalEls) _mcaModalEls = _mcaModalBuild();
    const els = _mcaModalEls;
    const useHold = danger === true || /delete|remove/i.test(confirmText);
    els.title.textContent = title;
    els.message.textContent = message;
    els.cancel.textContent = cancelText;
    els.hint.hidden = !useHold;
    els.dialog.setAttribute('aria-describedby', useHold ? 'mca-modal-message mca-modal-hold-hint' : 'mca-modal-message');
    els.confirm.classList.toggle('mca-hold-confirm', useHold);
    els.confirm.style.setProperty('--hold-progress', '0');
    els.confirm.removeAttribute('aria-busy');
    els.confirm.textContent = useHold ? `Hold to ${confirmText}` : confirmText;
    const opener = document.activeElement;
    let done = false;
    let holding = false;
    let holdTimer = null;
    let holdFrame = 0;
    let holdStart = 0;
    const HOLD_MS = 1200;
    const setHoldProgress = (p) => {
      els.confirm.style.setProperty('--hold-progress', String(Math.max(0, Math.min(1, p))));
    };
    const cancelHold = () => {
      if (!holding) return;
      holding = false;
      clearTimeout(holdTimer);
      cancelAnimationFrame(holdFrame);
      setHoldProgress(0);
      els.confirm.removeAttribute('aria-busy');
    };
    const tickHold = () => {
      if (!holding) return;
      setHoldProgress((performance.now() - holdStart) / HOLD_MS);
      holdFrame = requestAnimationFrame(tickHold);
    };
    const startHold = (e) => {
      if (done || holding) return;
      e.preventDefault();
      holding = true;
      holdStart = performance.now();
      els.confirm.setAttribute('aria-busy', 'true');
      tickHold();
      holdTimer = setTimeout(() => {
        holding = false;
        setHoldProgress(1);
        close(true);
      }, HOLD_MS);
    };
    const endHold = (e) => {
      if (holding) e.preventDefault();
      cancelHold();
    };
    const onPointerDown = (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      try { els.confirm.setPointerCapture(e.pointerId); } catch (err) { /* pointer capture is best-effort */ }
      startHold(e);
    };
    const onHoldKeyDown = (e) => {
      if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
      startHold(e);
    };
    const onHoldKeyUp = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      endHold(e);
    };
    const cleanupHold = () => {
      cancelHold();
      els.confirm.removeEventListener('pointerdown', onPointerDown);
      els.confirm.removeEventListener('pointerup', endHold);
      els.confirm.removeEventListener('pointercancel', endHold);
      els.confirm.removeEventListener('lostpointercapture', endHold);
      els.confirm.removeEventListener('blur', endHold);
      els.confirm.removeEventListener('keydown', onHoldKeyDown);
      els.confirm.removeEventListener('keyup', onHoldKeyUp);
      setHoldProgress(0);
    };
    const close = (value) => {
      if (done) return;
      done = true;
      cleanupHold();
      els.overlay.style.display = 'none';
      document.removeEventListener('keydown', onKey);
      if (opener && opener.focus) opener.focus();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(false); return; }
      if (e.key === 'Tab') {
        const items = [els.cancel, els.confirm];
        if (e.shiftKey && document.activeElement === items[0]) { e.preventDefault(); items[1].focus(); }
        else if (!e.shiftKey && document.activeElement === items[1]) { e.preventDefault(); items[0].focus(); }
      }
    };
    els.cancel.onclick = () => close(false);
    if (useHold) {
      els.confirm.onclick = (e) => e.preventDefault();
      els.confirm.addEventListener('pointerdown', onPointerDown);
      els.confirm.addEventListener('pointerup', endHold);
      els.confirm.addEventListener('pointercancel', endHold);
      els.confirm.addEventListener('lostpointercapture', endHold);
      els.confirm.addEventListener('blur', endHold);
      els.confirm.addEventListener('keydown', onHoldKeyDown);
      els.confirm.addEventListener('keyup', onHoldKeyUp);
    } else {
      els.confirm.onclick = () => close(true);
    }
    els.overlay.onclick = (e) => { if (e.target === els.overlay) close(false); };
    document.addEventListener('keydown', onKey);
    els.overlay.style.display = 'flex';
    // Focus Cancel by default so Enter never confirms a destructive action.
    els.cancel.focus();
  });
}
window.mcaConfirm = mcaConfirm;

// Footer Discord-invite copy (delegated, mirroring the footer email copy).
// Shows "Copied!" only on a real success; silent failure keeps the label.
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('[data-copy-invite]');
  if (!btn) return;
  e.preventDefault();
  const anchor = document.querySelector('[data-discord]');
  const url = (anchor && anchor.getAttribute('href')) || DISCORD_URL || 'https://discord.gg/hZrt28vG29';
  const done = () => {
    const orig = btn.textContent;
    window.mcaSetButtonLabel(btn, 'Copied!');
    setTimeout(() => { window.mcaSetButtonLabel(btn, orig); }, 2000);
  };
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { if (document.execCommand('copy')) done(); } catch (err) { /* keep label */ }
    document.body.removeChild(ta);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(done).catch(fallback);
  } else {
    fallback();
  }
});

// ── Scroll position restore on back/forward ─────────────────────────
// List pages (news, tasks, archive) render from Supabase after load, so
// the browser's own back-button scroll restore often lands at the top
// before the list exists. Save the scroll offset per page and restore
// it on back/forward navigation, retrying until the page is tall
// enough. Fresh visits are untouched.
(function () {
  try {
    var KEY = 'mca-scroll:' + location.pathname + location.search;
    var nav = (performance.getEntriesByType && performance.getEntriesByType('navigation')[0]) || {};
    if (nav.type === 'back_forward') {
      var saved = parseInt(sessionStorage.getItem(KEY) || '', 10);
      if (saved > 0) {
        var tries = 0;
        var restore = function () {
          if (document.documentElement.scrollHeight >= saved || tries > 30) {
            window.scrollTo(0, saved);
          } else {
            tries++;
            setTimeout(restore, 100);
          }
        };
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', restore);
        } else {
          restore();
        }
      }
    }
    var ticking = false;
    window.addEventListener('scroll', function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () {
        ticking = false;
        try { sessionStorage.setItem(KEY, String(window.scrollY)); } catch (e) {}
      });
    }, { passive: true });
    window.addEventListener('pagehide', function () {
      try { sessionStorage.setItem(KEY, String(window.scrollY)); } catch (e) {}
    });
  } catch (e) { /* scroll restore is best-effort */ }
})();

// ── Client error reporting ──────────────────────────────────────────
// First-party error tracking: uncaught errors and unhandled promise
// rejections send a small report to Supabase (page path, message,
// source location, truncated stack, user agent). No account IDs,
// query strings, or form contents. Capped at 5 reports per page load
// and deduped by message+source so an error loop cannot flood the
// table. Failures are silent — reporting must never break the page.
(function () {
  try {
    var REPORT_URL = 'https://hjaywokvgdzhvsoygctc.supabase.co/rest/v1/client_error_reports';
    var REPORT_KEY = 'sb_publishable_4lPs4a1t0cOdDRZ1VTpMpQ_fC2dHV_T';
    var sent = 0;
    var seen = {};
    function clean(v, n) { return String(v == null ? '' : v).slice(0, n); }
    function report(message, source, line, col, stack) {
      if (sent >= 5) return;
      var msg = clean(message, 500);
      if (!msg || /ResizeObserver loop/.test(msg)) return;
      var key = msg + '|' + clean(source, 200) + '|' + line;
      if (seen[key]) return;
      seen[key] = 1;
      sent++;
      var payload = {
        page_path: clean(location.pathname, 200),
        message: msg,
        source: clean(source, 200) || null,
        line_no: Number.isFinite(line) ? line : null,
        col_no: Number.isFinite(col) ? col : null,
        stack: clean(stack, 2000) || null,
        user_agent: clean(navigator.userAgent, 300) || null
      };
      fetch(REPORT_URL, {
        method: 'POST',
        headers: {
          apikey: REPORT_KEY,
          Authorization: 'Bearer ' + REPORT_KEY,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(function () {});
    }
    window.addEventListener('error', function (e) {
      report(e.message || (e.error && e.error.message), e.filename, e.lineno, e.colno, e.error && e.error.stack);
    });
    window.addEventListener('unhandledrejection', function (e) {
      var r = e.reason;
      report(r && r.message ? r.message : String(r), '', null, null, r && r.stack);
    });
  } catch (e) { /* error reporting is best-effort */ }
})();
