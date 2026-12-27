import { supabase } from './supabase.js';

// ── Onboarding wizard ───────────────────────────────────────────
// Step-by-step account creation: account first, then "how you play",
// then done. Minecraft verification is NOT part of this wizard — it
// unlocks on the account page only after the member has paid, and the
// MCA plugin's join gate is what keeps the server locked until
// then. Reuses the same server calls as login.html (signup-with-email,
// verify-signup-code, resend-signup-code), so the wizard is a new front
// door, not a second auth system.

const params = new URLSearchParams(window.location.search);

const PATH_KEY = 'mca_onboard_path';
const STEP_KEY = 'mca_onboard_step';

// Item 14: the path and step used to live in sessionStorage only
// (per-tab, gone on close), so a new tab after verification silently
// skipped the path picker. They now live in localStorage; sessionStorage
// is still read as a fallback for values stored before this change.
// The path is kept in browser storage only — there is no profiles column
// for it, so the account page reads it back from here to pre-fill the
// Java/Bedrock choice when the member links Minecraft after paying.
function storageGet(key) {
  try {
    const v = localStorage.getItem(key);
    if (v !== null) return v;
  } catch (e) {}
  try { return sessionStorage.getItem(key); } catch (e) { return null; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch (e) {}
}
const STEPS = ['account', 'path', 'done'];
const STEP_META = {
  account:   { title: 'Create your account', subtitle: 'This is your MCA login. One account works for the website, the shop, and the server.' },
  verify:    { title: 'Almost there', subtitle: 'Just confirming your email so we know it\'s really you.' },
  path:      { title: 'How do you play?', subtitle: "Pick the version of Minecraft you play — we'll tailor the rest of setup around it." },
  done:      { title: 'Welcome to MCA!', subtitle: "You're all set up. Here's what's next." },
};

let _path = null;          // 'java' | 'bedrock' | 'both'
let _pendingSignupEmail = null;
let _pendingSignupUserId = null;
let _user = null;

// Item 14: same pending-signup persistence as login.page.js — the
// verify panel is restored from localStorage when the member returns
// mid-verify, instead of dead-ending on a 409. See login.page.js for
// the full explanation; the helpers are duplicated here because the
// two pages do not share a module.
const PENDING_SIGNUP_KEY = 'mca_pending_signup';
const SIGNUP_CODE_TTL_MS = 15 * 60 * 1000; // matches signup-with-email
function savePendingSignup(userId, email) {
  try {
    localStorage.setItem(PENDING_SIGNUP_KEY, JSON.stringify({
      userId, email, expiresAt: Date.now() + SIGNUP_CODE_TTL_MS,
    }));
  } catch (e) {}
}
function loadPendingSignup() {
  try {
    const raw = localStorage.getItem(PENDING_SIGNUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.userId || !parsed.email || !parsed.expiresAt
      || Date.now() >= parsed.expiresAt) {
      localStorage.removeItem(PENDING_SIGNUP_KEY);
      return null;
    }
    return parsed;
  } catch (e) {
    try { localStorage.removeItem(PENDING_SIGNUP_KEY); } catch (_) {}
    return null;
  }
}
function clearPendingSignup() {
  try { localStorage.removeItem(PENDING_SIGNUP_KEY); } catch (e) {}
}

// ── Step navigation ─────────────────────────────────────────────
const titleEl = document.getElementById('onboard-title');
const subtitleEl = document.getElementById('onboard-subtitle');

function showStep(name, dir) {
  // 'verify' is a sub-state of the Account progress step.
  const progressName = name === 'verify' ? 'account' : name;
  document.querySelectorAll('.onboard-step').forEach(el => el.classList.remove('active', 'mca-dir-back'));
  const panel = document.getElementById('step-' + name);
  if (panel) {
    // Directional slide: forward enters from the right (default), back
    // enters from the left. Set the direction class before .active so the
    // panel's animation picks it up on this activation.
    if (dir === 'back') panel.classList.add('mca-dir-back');
    panel.classList.add('active');
  }
  const meta = STEP_META[name];
  if (meta) { titleEl.textContent = meta.title; subtitleEl.textContent = meta.subtitle; }
  document.querySelectorAll('.onboard-progress-step').forEach(el => {
    const key = el.dataset.step;
    const idx = STEPS.indexOf(key);
    const cur = STEPS.indexOf(progressName);
    el.classList.toggle('current', idx === cur);
    el.classList.toggle('done', idx < cur);
    const dot = el.querySelector('.onboard-progress-dot');
    if (dot) dot.textContent = idx < cur ? '✓' : String(idx + 1);
  });
  try { storageSet(STEP_KEY, name); } catch (e) {}
  window.scrollTo({ top: 0, behavior: 'smooth' });
  titleEl.focus({ preventScroll: true });
}

// ── Step 2: Pick your path ──────────────────────────────────────
const pathCards = document.querySelectorAll('.onboard-path-card');
const pathContinueBtn = document.getElementById('btn-path-continue');
function selectPath(p) {
  _path = p;
  pathCards.forEach(c => c.classList.toggle('selected', c.dataset.path === p));
  document.getElementById('path-error').style.display = 'none';
  pathContinueBtn.disabled = false;
  try { storageSet(PATH_KEY, p); } catch (e) {}
}
pathCards.forEach(c => c.addEventListener('click', () => selectPath(c.dataset.path)));
// "Back to sign in" lives on the account step now (step 1); the path
// step's way back is the account step.
document.getElementById('back-to-signin').addEventListener('click', () => {
  window.location.href = 'login.html';
});
document.getElementById('back-from-path').addEventListener('click', () => {
  showStep('account', 'back');
});
document.getElementById('btn-path-continue').addEventListener('click', () => {
  if (!_path) {
    const err = document.getElementById('path-error');
    err.style.display = 'block';
    window.mcaShakeField(document.querySelector('.onboard-paths'));
    return;
  }
  showStep('done');
});

// ── DOB selects: month + day + year (full date, same as login.html).
// The signup edge function expects a full DOB date; buildDob() returns
// '' for a blank or impossible combination (e.g. Feb 30) via the same
// round-trip check login.html uses, so the age band computes from an
// exact birthday instead of the first of the month.
// Year range covers the school-club age band (5–19): a 19-year-old can
// have been born in thisYear-20 (e.g. December), and a 5-year-old in
// thisYear-5. Under-13s land in coppa_restricted until a parent approves
// (see the account-page age gate); the year list has to include them or
// they cannot sign up at all. The youngest year (thisYear-5) is the
// elementary-school floor — raise it if MCA ever sets a minimum age.
const dobMonthEl = document.getElementById('signup-dob-month');
const dobDayEl = document.getElementById('signup-dob-day');
const dobYearEl = document.getElementById('signup-dob-year');
if (dobDayEl) {
  for (let d = 1; d <= 31; d++) {
    const v = String(d).padStart(2, '0');
    dobDayEl.insertAdjacentHTML('beforeend', `<option value="${v}">${d}</option>`);
  }
}
if (dobYearEl) {
  const thisYear = new Date().getFullYear();
  for (let y = thisYear - 5; y >= thisYear - 20; y--) {
    dobYearEl.insertAdjacentHTML('beforeend', `<option value="${y}">${y}</option>`);
  }
}
// Combines the three selects into "YYYY-MM-DD", or returns '' if any is
// blank or the combination isn't a real calendar date (e.g. Feb 30) —
// Date normalizes overflow instead of erroring, so round-tripping through
// it and comparing the parts back is what actually catches that.
function buildDob() {
  const m = dobMonthEl ? dobMonthEl.value : '';
  const d = dobDayEl ? dobDayEl.value : '';
  const y = dobYearEl ? dobYearEl.value : '';
  if (!m || !d || !y) return '';
  const iso = `${y}-${m}-${d}`;
  const dt = new Date(`${iso}T00:00:00Z`);
  if (dt.getUTCFullYear() !== Number(y) || dt.getUTCMonth() + 1 !== Number(m) || dt.getUTCDate() !== Number(d)) return '';
  return iso;
}
const todayIso = (() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })();

// ── Club list + consent gate (same as login.html) ───────────────
supabase.from('club_presidents').select('id, club_name, region').order('club_name').then(({ data }) => {
  const sel = document.getElementById('signup-club');
  for (const c of data || []) sel.add(new Option(c.club_name + (c.region ? ' — ' + c.region : ''), c.id));
});

const signupConsent = document.getElementById('signup-consent');
const signupConsentError = document.getElementById('signup-consent-error');
function requireSignupConsent() {
  if (signupConsent.checked) {
    signupConsentError.style.display = 'none';
    try {
      const club = document.getElementById('signup-club').value;
      if (club) sessionStorage.setItem('mca_signup_club', club);
      else sessionStorage.removeItem('mca_signup_club');
    } catch (e) {}
    return true;
  }
  signupConsentError.style.display = 'block';
  return false;
}
signupConsent.addEventListener('change', () => {
  if (signupConsent.checked) signupConsentError.style.display = 'none';
});

// ── Email form toggle + Turnstile ────────────────────────────────
// The account step shows the sign-up choices first; the email form (and
// its Turnstile challenge) only appears when the member picks email. The
// challenge is rendered explicitly the first time the form opens —
// rendering it into a hidden container is unreliable, and loading it up
// front would show a challenge to members who never pick email.
const TURNSTILE_SITEKEY = '0x4AAAAAAEkQfLOaNciyMxZ5';
const TURNSTILE_LOAD_ERROR = "Verification couldn't load — try another browser or network, or go back and sign up with Google or Discord.";
let turnstileWidgetId = null;
let turnstileLoadFailed = false;
let turnstileErrored = false;
let turnstileWaiting = false;
let turnstileLoadTimer = null;
function showTurnstileLoadError() {
  if (turnstileWidgetId !== null) return;
  turnstileLoadFailed = true;
  turnstileWaiting = false;
  if (turnstileLoadTimer) { clearTimeout(turnstileLoadTimer); turnstileLoadTimer = null; }
  const errEl = document.getElementById('signup-error');
  errEl.textContent = TURNSTILE_LOAD_ERROR;
  errEl.style.display = 'block';
  // Offer a retry in place of the missing widget — a blocked script
  // (school network, ad-blocker) otherwise leaves no way forward.
  const container = document.getElementById('turnstile-container');
  if (container && !document.getElementById('btn-turnstile-retry')) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.id = 'btn-turnstile-retry';
    retryBtn.className = 'onboard-back-link';
    retryBtn.textContent = 'Retry verification';
    retryBtn.addEventListener('click', retryTurnstile);
    container.appendChild(retryBtn);
  }
}
function retryTurnstile() {
  turnstileLoadFailed = false;
  const container = document.getElementById('turnstile-container');
  if (container) container.innerHTML = '';
  document.getElementById('signup-error').style.display = 'none';
  if (window.turnstile) { ensureTurnstile(); return; }
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
  script.async = true;
  script.defer = true;
  script.addEventListener('load', ensureTurnstile, { once: true });
  script.addEventListener('error', showTurnstileLoadError, { once: true });
  document.head.appendChild(script);
  turnstileLoadTimer = setTimeout(() => {
    if (!window.turnstile) showTurnstileLoadError();
  }, 10000);
}
function ensureTurnstile() {
  if (turnstileWidgetId !== null) return;
  if (!window.turnstile) {
    if (turnstileWaiting || turnstileLoadFailed) return;
    // The Turnstile script loads async — render as soon as it arrives,
    // but surface a failure (blocked script, slow network) instead of
    // leaving Create Account to block on a widget that never appears.
    turnstileWaiting = true;
    const script = document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]');
    if (script) {
      script.addEventListener('load', ensureTurnstile, { once: true });
      script.addEventListener('error', showTurnstileLoadError, { once: true });
    }
    turnstileLoadTimer = setTimeout(() => {
      if (!window.turnstile) showTurnstileLoadError();
    }, 10000);
    return;
  }
  turnstileWaiting = false;
  if (turnstileLoadTimer) { clearTimeout(turnstileLoadTimer); turnstileLoadTimer = null; }
  try {
    turnstileWidgetId = window.turnstile.render('#turnstile-container', {
      sitekey: TURNSTILE_SITEKEY,
      theme: 'light',
      callback: () => {
        turnstileErrored = false;
        document.getElementById('signup-error').style.display = 'none';
      },
      'error-callback': () => {
        turnstileErrored = true;
        const errEl = document.getElementById('signup-error');
        errEl.textContent = TURNSTILE_LOAD_ERROR;
        errEl.style.display = 'block';
      },
    });
  } catch (e) {
    showTurnstileLoadError();
  }
}
function showEmailForm() {
  document.getElementById('onboard-auth-choice').style.display = 'none';
  document.getElementById('onboard-email-form').style.display = '';
  ensureTurnstile();
}
function showAuthChoice() {
  document.getElementById('onboard-email-form').style.display = 'none';
  document.getElementById('onboard-auth-choice').style.display = '';
}
// Gate on consent here, while the checkbox and its error are still on
// screen — checking only in the email submit handler unhid the error
// inside this now-hidden stage, so Create Account looked dead.
document.getElementById('btn-show-email-form').addEventListener('click', () => {
  if (requireSignupConsent()) showEmailForm();
});
document.getElementById('back-to-auth-choice').addEventListener('click', showAuthChoice);

function showAccountError(message) {
  // The error lives in the email form, so make sure that form is showing —
  // otherwise an OAuth failure that sent the user back here with ?error=…
  // would write into a hidden panel and the member would never see it.
  showEmailForm();
  const errEl = document.getElementById('signup-error');
  window.mcaShowError(errEl, message);
}

// ── OAuth (redirects back here, then resumes at Done — or the path
// picker if the member was mid-wizard) ────────────────────────────
const oauthRedirect = window.location.origin + '/onboarding.html';
async function oauthLogin(provider) {
  const { error } = await supabase.auth.signInWithOAuth({
    provider,
    options: { redirectTo: oauthRedirect },
  });
  if (error) showAccountError('Could not start ' + provider + ' sign-in: ' + error.message);
}
document.getElementById('btn-discord-signup').addEventListener('click', () => {
  if (requireSignupConsent()) oauthLogin('discord');
});
document.getElementById('btn-google-signup').addEventListener('click', () => {
  if (requireSignupConsent()) googleLogin();
});
async function googleLogin() { await oauthLogin('google'); }

// Surface an OAuth failure that sent the user back here with ?error=…
(function showOAuthCallbackError() {
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const oauthError = params.get('error_description') || params.get('error')
    || hashParams.get('error_description') || hashParams.get('error');
  if (!oauthError) return;
  // URLSearchParams already decoded the value; decoding again throws
    // URIError on a literal '%' and kills the page script.
    const decoded = oauthError.replace(/\+/g, ' ');
  const errorCode = params.get('error_code') || hashParams.get('error_code') || '';
  // Item 8: same existing-email handling as login.page.js — a Google/
  // Discord sign-in with an email that already has a password account
  // errors here instead of creating a second account.
  if (errorCode === 'identity_already_exists'
    || /already (been )?registered|already exists|identity.*already|user already/i.test(decoded)) {
    showAccountError('An account with this email already exists — sign in with your password, then link Google/Discord from your account page.');
  } else {
    showAccountError(decoded);
  }
  history.replaceState(null, '', window.location.pathname + window.location.search.replace(/[?&](error|error_description|error_code)=[^&]*/g, '').replace(/^&/, '?'));
})();

// ── Email sign up (same validation + endpoint as login.html) ────
document.getElementById('btn-email-signup').addEventListener('click', async () => {
  const email = document.getElementById('signup-email').value.trim();
  const password = document.getElementById('signup-password').value;
  const dob = buildDob();
  const errEl = document.getElementById('signup-error');
  errEl.style.display = 'none';
  if (!requireSignupConsent()) {
    // The consent checkbox lives on the previous screen — say so here,
    // where the member can actually see it.
    window.mcaShowError(errEl, 'Please accept the Terms of Service and Privacy Policy — go back to sign-up options and check the box to continue.');
    return;
  }
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)) {
    window.mcaShowError(errEl, 'Please enter a valid email address.', document.getElementById('signup-email')); return;
  }
  if (!dob) {
    window.mcaShowError(errEl, 'Please enter your date of birth.', dobMonthEl); return;
  }
  if (dob > todayIso) {
    window.mcaShowError(errEl, 'Please enter a valid date of birth.', dobYearEl); return;
  }
  if (password.length < 8) {
    window.mcaShowError(errEl, 'Password must be at least 8 characters.', document.getElementById('signup-password')); return;
  }
  if (!/[A-Z]/.test(password)) {
    window.mcaShowError(errEl, 'Password must contain at least one uppercase letter.', document.getElementById('signup-password')); return;
  }
  if (!/[a-z]/.test(password)) {
    window.mcaShowError(errEl, 'Password must contain at least one lowercase letter.', document.getElementById('signup-password')); return;
  }
  const turnstileToken = (window.turnstile && turnstileWidgetId !== null)
    ? window.turnstile.getResponse(turnstileWidgetId)
    : '';
  if (!turnstileToken) {
    if (turnstileLoadFailed || turnstileErrored) {
      errEl.textContent = TURNSTILE_LOAD_ERROR;
    } else if (turnstileWidgetId === null) {
      ensureTurnstile();
      errEl.textContent = "Verification is still loading — wait a moment and try again. If it doesn't appear, try another browser or network, or go back and sign up with Google or Discord.";
    } else {
      errEl.textContent = 'Please complete the verification challenge.';
    }
    errEl.style.display = 'block'; return;
  }
  const btn = document.getElementById('btn-email-signup');
  btn.textContent = 'Sending…'; btn.disabled = true;
  const SUPABASE_URL = supabase.supabaseUrl;
  const ANON_KEY = supabase.supabaseKey;
  let res, json;
  try {
    res = await fetch(`${SUPABASE_URL}/functions/v1/signup-with-email`, {
      signal: AbortSignal.timeout(15000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': ANON_KEY },
      body: JSON.stringify({ email, password, turnstileToken, dateOfBirth: dob }),
    });
    json = await res.json();
  } catch (e) {
    btn.textContent = 'Create Account'; btn.disabled = false;
    if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
    errEl.textContent = 'Could not reach the server. Please try again.';
    errEl.style.display = 'block'; return;
  }
  btn.textContent = 'Create Account'; btn.disabled = false;
  if (!res.ok || json.error) {
    if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
    // The address already has an unconfirmed signup with a live code
    // (item 14): reopen the verify panel for it instead of a dead-end
    // "already exists" — the code in the inbox still works.
    if (json.needsVerification && json.userId) {
      _pendingSignupEmail = email;
      _pendingSignupUserId = json.userId;
      savePendingSignup(json.userId, email);
      document.getElementById('verify-email-display').textContent = email;
      document.getElementById('signup-code').value = '';
      document.getElementById('confirm-error').style.display = 'none';
      showStep('verify');
      return;
    }
    window.mcaShowError(errEl, json.error || 'Sign up failed.', document.getElementById('signup-email')); return;
  }
  _pendingSignupEmail = email;
  _pendingSignupUserId = json.userId;
  savePendingSignup(json.userId, email);
  document.getElementById('verify-email-display').textContent = email;
  document.getElementById('signup-code').value = '';
  document.getElementById('confirm-error').style.display = 'none';
  showStep('verify');
});

// ── Verify email code (same endpoint as login.html) ─────────────
document.getElementById('btn-verify-signup').addEventListener('click', async () => {
  const code = document.getElementById('signup-code').value.trim();
  const errEl = document.getElementById('confirm-error');
  const btn = document.getElementById('btn-verify-signup');
  errEl.style.display = 'none';
  if (!code) {
    window.mcaShowError(errEl, 'Enter the code from your email.', document.getElementById('signup-code')); return;
  }
  btn.textContent = 'Verifying…'; btn.disabled = true;
  const SUPABASE_URL = supabase.supabaseUrl;
  const ANON_KEY = supabase.supabaseKey;
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/verify-signup-code`, {
      signal: AbortSignal.timeout(15000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': ANON_KEY },
      body: JSON.stringify({ userId: _pendingSignupUserId, code }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error) {
      window.mcaShowError(errEl, json.error || 'Invalid or expired code.', document.getElementById('signup-code'));
      btn.textContent = 'Verify & Continue'; btn.disabled = false;
      return;
    }
    if (!json.access_token || !json.refresh_token) {
      errEl.textContent = 'Could not complete sign-in. Please try again.';
      errEl.style.display = 'block';
      btn.textContent = 'Verify & Continue'; btn.disabled = false;
      return;
    }
    await supabase.auth.setSession({ access_token: json.access_token, refresh_token: json.refresh_token });
    clearPendingSignup(); // verified — the pending signup is done
    await backfillUsername();
    const { data: { user } } = await supabase.auth.getUser();
    _user = user;
    btn.textContent = 'Verify & Continue'; btn.disabled = false;
    showStep('path');
  } catch (e) {
    errEl.textContent = 'Could not reach the server. Please try again.';
    errEl.style.display = 'block';
    btn.textContent = 'Verify & Continue'; btn.disabled = false;
  }
});
document.getElementById('signup-code').addEventListener('keydown', e => {
  if (e.key === 'Enter') document.getElementById('btn-verify-signup').click();
});
document.getElementById('confirm-resend').addEventListener('click', async e => {
  e.preventDefault();
  const link = document.getElementById('confirm-resend');
  const errEl = document.getElementById('confirm-error');
  errEl.style.display = 'none';
  if (!_pendingSignupUserId) return;
  const originalText = link.textContent;
  link.textContent = 'Sending…';
  try {
    const SUPABASE_URL = supabase.supabaseUrl;
    const ANON_KEY = supabase.supabaseKey;
    const res = await fetch(`${SUPABASE_URL}/functions/v1/resend-signup-code`, {
      signal: AbortSignal.timeout(15000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': ANON_KEY },
      body: JSON.stringify({ userId: _pendingSignupUserId }),
    });
    const json = await res.json();
    if (!res.ok) {
      errEl.style.color = '';
      errEl.textContent = json.error || 'Failed to resend the code.';
      errEl.style.display = 'block';
    } else {
      document.getElementById('signup-code').value = '';
      errEl.style.color = '#2e7d32';
      errEl.textContent = 'A new code has been sent to your email.';
      errEl.style.display = 'block';
    }
  } catch {
    errEl.textContent = 'Failed to resend the code. Please check your connection and try again.';
    errEl.style.display = 'block';
  } finally {
    link.textContent = originalText;
  }
});

// Backfill a username from the email prefix if signup didn't set one
// (same as login.html — keeps the account page from showing an email fragment).
async function backfillUsername() {
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    const { data: prof } = await supabase.from('profiles').select('username').eq('id', user.id).single();
    if (prof && !prof.username) {
      const base = (user.email || '').split('@')[0].split('+')[0].replace(/[^a-zA-Z0-9_]/g, '').slice(0, 24) || 'member';
      // One query for every candidate (base, base1..base99) instead of up
      // to 100 serial probes. If all are taken, base100 is used unchecked,
      // matching the old loop's cap. A failed lookup leaves `taken` empty
      // and picks base, also as before; the unique index is the backstop.
      const candidates = [base, ...Array.from({ length: 99 }, (_, i) => `${base}${i + 1}`)];
      const { data: takenRows } = await supabase.from('profiles').select('username').in('username', candidates);
      const taken = new Set((takenRows || []).map(r => r.username));
      const candidate = candidates.find(c => !taken.has(c)) || `${base}100`;
      await supabase.from('profiles').update({ username: candidate }).eq('id', user.id);
    }
  } catch (e) { /* non-fatal */ }
}


// ── Back links ──────────────────────────────────────────────────
document.getElementById('back-from-verify').addEventListener('click', () => {
  _pendingSignupEmail = null;
  _pendingSignupUserId = null;
  clearPendingSignup(); // deliberately abandoning the pending signup
  showStep('account', 'back');
});

// ── Done ────────────────────────────────────────────────────────
document.getElementById('btn-done-account').addEventListener('click', () => {
  window.location.href = 'account.html';
});

// ── Resume / entry ──────────────────────────────────────────────
(async function init() {
  try { _path = storageGet(PATH_KEY); } catch (e) {}
  if (_path) selectPath(_path);

  const { data: { session } } = await supabase.auth.getSession();
  if (session) {
    clearPendingSignup(); // signed in means verified — no pending signup left
    const { data: { user } } = await supabase.auth.getUser();
    _user = user;
    // Signed in means the account already exists, so the wizard is
    // effectively done — except when they were mid-way through the path
    // picker (e.g. they verified their email and then refreshed). Let
    // them finish picking how they play, then Done.
    let step = 'done';
    try { step = storageGet(STEP_KEY) || 'done'; } catch (e) {}
    if (step === 'path') { showStep('path'); return; }
    showStep('done');
    return;
  }
  // Fresh visit: a stored pending signup (item 14) means the member left
  // mid-verify — reopen the verify panel for it instead of forcing a
  // fresh signup that would 409. Otherwise start at the account step. A
  // stored step from an earlier visit only matters if it's the account
  // step itself (the email form); anything else funnels back to account,
  // since the account has to exist before the path picker means anything.
  const pending = loadPendingSignup();
  if (pending) {
    _pendingSignupUserId = pending.userId;
    _pendingSignupEmail = pending.email;
    document.getElementById('verify-email-display').textContent = pending.email;
    document.getElementById('signup-code').value = '';
    document.getElementById('confirm-error').style.display = 'none';
    showStep('verify');
    return;
  }
  let step = 'account';
  try { step = storageGet(STEP_KEY) || 'account'; } catch (e) {}
  if (step !== 'account') step = 'account';
  showStep(step);
})();
