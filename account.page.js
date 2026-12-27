import { supabase, signOut, signOutGlobal, createBillingPortalSession, optimizeImageFile, uploadFileResilient, cleanupUploadedPaths } from './supabase.js';

// ── Delegated actions (strict CSP) ────────────────────────────────
// Inline handler attributes are blocked by the strict script-src policy,
// so every button/row above is wired through these listeners instead.
// data-action names the action; data-id / data-index / data-label carry
// the values the old inline handler used to inline. Handlers run at click
// time, after this module has fully evaluated, so window-assigned page
// functions are available here exactly as they were to inline handlers.

const _ACTION_HANDLERS = {
  'toggle-my-thread-expand': (el, e) => window.toggleMyThreadExpand(el.dataset.id),
  'send-my-message-reply': (el, e) => window.sendMyMessageReply(el.dataset.id),
  'open-billing-portal': (el, e) => window.openBillingPortal(el),
};

document.addEventListener('click', (e) => {
  const actionEl = e.target.closest?.('[data-action]');
  if (!actionEl) return;
  // An inner element that asked to stop (e.g. a Sign In link inside a
  // clickable card) wins over the outer action: the click still follows
  // the inner element's own default, it just does not trigger the card.
  const stopEl = e.target.closest?.('[data-stop]');
  if (stopEl && stopEl !== actionEl && actionEl.contains(stopEl)) return;
  const handler = _ACTION_HANDLERS[actionEl.dataset.action];
  if (handler) handler(actionEl, e);
});

// Keyboard activation for role=button rows and cards: native buttons and
// links already fire click on Enter/Space, so only non-native controls
// need this. It replaces the old pattern where a keydown handler re-fired click.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const t = e.target;
  if (!t || !t.closest) return;
  if (['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return;
  const actionEl = t.closest('[data-action]');
  if (!actionEl) return;
  e.preventDefault();
  const handler = _ACTION_HANDLERS[actionEl.dataset.action];
  if (handler) handler(actionEl, e);
});


const elLoading      = document.getElementById('account-loading');
const elNotSignedIn  = document.getElementById('account-not-signed-in');
const elMain         = document.getElementById('account-main');

let _user = null;
let _profile = null;
let _verifyCode = null;
let _isRecoverySession = false;
let _deletionAutoCancelled = false;
let _pwTotpFactorId = null;

// ── Init ─────────────────────────────────────────────────────
async function init() {
  // Check if this is a password recovery link (token in URL hash)
  const hash = window.location.hash;
  const hashParams = new URLSearchParams(hash.replace('#', ''));
  const tokenType = hashParams.get('type');

  // linkIdentity() (Link Google/Discord below) redirects out to the provider
  // and back — a failure there (e.g. "Identity already linked to another
  // user") comes back as ?error=...&error_description=... on this page,
  // not as a JS exception we can catch. Previously nothing looked for it,
  // so a failed link attempt looked like the button just did nothing.
  (function showMembershipRequiredNotice() {
    const queryParams = new URLSearchParams(window.location.search);
    if (queryParams.get('membership_required') !== '1') return;
    alert('That page requires an active MCA membership ($12/yr). See the Membership section below to join.');
    const cleanSearch = window.location.search.replace(/[?&]membership_required=1/, '').replace(/^&/, '?');
    history.replaceState(null, '', window.location.pathname + cleanSearch + window.location.hash);
  })();

  (function showOAuthReturnError() {
    const queryParams = new URLSearchParams(window.location.search);
    const oauthError = queryParams.get('error_description') || queryParams.get('error')
      || hashParams.get('error_description') || hashParams.get('error');
    if (!oauthError) return;
    alert('Could not link account: ' + oauthError.replace(/\+/g, ' '));
    const cleanSearch = window.location.search.replace(/[?&](error|error_description|error_code)=[^&]*/g, '').replace(/^&/, '?');
    history.replaceState(null, '', window.location.pathname + cleanSearch + (tokenType ? hash : ''));
  })();

  if (tokenType === 'recovery') {
    _isRecoverySession = true;
    // Exchange the token in the URL for a real session
    const { data: { session }, error } = await supabase.auth.getSession();
    if (!session?.user) {
      // Session not yet established — wait for onAuthStateChange
      supabase.auth.onAuthStateChange(async (event, recoverySession) => {
        if (event === 'PASSWORD_RECOVERY' || event === 'SIGNED_IN') {
          _user = recoverySession.user;
          await loadProfile();
          await renderPage();
          elLoading.style.display = 'none';
          elMain.style.display = 'block';
          showRecoveryBanner();
        }
      });
      return;
    }
    _user = session.user;
    await loadProfile();
    await renderPage();
    elLoading.style.display = 'none';
    elMain.style.display = 'block';
    showRecoveryBanner();
    return;
  }

  // Normal load — use getUser() (server-verified) instead of getSession()
  // (storage read that can return stale/null before hydration and requires a
  // separate network call anyway to validate). One fewer round-trip = faster load.
  //
  // A single null result isn't proof the user is signed out — if the access
  // token had expired (e.g. the tab sat idle), the client needs an extra
  // round-trip to refresh it before getUser() can succeed. Give that refresh
  // a real chance (listen for the auth event + retry) before bouncing to
  // login, instead of redirecting on the very first null.
  let initialUser = null;
  {
    const { data } = await supabase.auth.getUser();
    initialUser = data?.user || null;
  }

  if (!initialUser) {
    initialUser = await new Promise(resolve => {
      let settled = false;
      const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
        if (settled) return;
        if (session?.user && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED')) {
          settled = true;
          sub?.subscription?.unsubscribe();
          resolve(session.user);
        }
      });

      setTimeout(async () => {
        if (settled) return;
        // Last resort: try getUser() again directly in case the token refresh
        // finished without an auth event firing.
        const { data } = await supabase.auth.getUser().catch(() => ({ data: { user: null } }));
        settled = true;
        sub?.subscription?.unsubscribe();
        resolve(data?.user || null);
      }, 8000);
    });
  }

  if (!initialUser) {
    window.location.replace('login.html?return=account.html');
    return;
  }
  _user = initialUser;

  // If MFA is enrolled but not yet satisfied for this session, redirect to login for challenge
  try {
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aal && aal.nextLevel === 'aal2' && aal.nextLevel !== aal.currentLevel) {
      // Do NOT sign out — the session must remain so login.html can issue the MFA challenge.
      window.location.replace('login.html?return=account.html&mfa=1');
      return;
    }
  } catch(e) {}

  await loadProfile();

  // Signing back in during the 7-day deletion grace period means the user
  // changed their mind — auto-cancel the pending deletion right here instead
  // of leaving it to a manual "Cancel Account Deletion" click, since a user
  // who came back to sign in has already told us they don't want to lose
  // the account. renderDeletionBanner() below shows a one-time confirmation
  // instead of the usual countdown when this fires.
  _deletionAutoCancelled = false;
  if (_profile.account_status === 'pending_deletion') {
    const { error: autoCancelErr } = await supabase.rpc('cancel_own_account_deletion');
    if (!autoCancelErr) {
      _profile.account_status = 'active';
      _profile.deletion_scheduled_at = null;
      _deletionAutoCancelled = true;
    }
  }

  // COPPA age gate. account_status drives this: 'age_unverified' means no
  // date of birth is on file yet (every OAuth signup starts here, since a
  // provider's own consent screen can't carry a custom DOB field);
  // 'coppa_restricted' means the DOB said under 13 and verifiable parental
  // consent isn't recorded yet. nav.js already redirects every other page
  // here for both statuses — this is where the gate UI itself lives.
  if (_profile.account_status === 'age_unverified' || _profile.account_status === 'coppa_restricted') {
    elLoading.style.display = 'none';
    await showAgeGate();
    return;
  }

  // Block frozen/terminated accounts, but let them file an appeal before
  // we sign them out — otherwise they have no way to reach an admin.
  if (_profile.account_status === 'frozen') {
    elLoading.style.display = 'none';
    elNotSignedIn.style.display = 'block';
    elNotSignedIn.querySelector('h2').textContent = 'Account Frozen';
    elNotSignedIn.querySelector('p').textContent = 'Your account has been frozen by an administrator. You can submit an appeal below.';
    elNotSignedIn.querySelector('a').style.display = 'none';
    initAppealForm('Account Frozen Appeal');
    return;
  }
  if (_profile.account_status === 'deactivated') {
    await signOut();
    window.location.replace('login.html?deactivated=1');
    return;
  }
  if (_profile.account_status === 'terminated') {
    elLoading.style.display = 'none';
    elNotSignedIn.style.display = 'block';
    elNotSignedIn.querySelector('h2').textContent = 'Account Terminated';
    elNotSignedIn.querySelector('p').textContent = 'This account has been terminated. You can submit an appeal below.';
    elNotSignedIn.querySelector('a').style.display = 'none';
    initAppealForm('Account Terminated Appeal');
    return;
  }

  await renderPage();
  elLoading.style.display = 'none';
  elMain.style.display = 'block';

  // Only handle sign-out via auth state change; avoid re-rendering on USER_UPDATED
  // because it races with unlink operations (causing infinite loading / stale state).
  // Email/unlink actions that need a fresh page do a hard reload themselves.
  supabase.auth.onAuthStateChange(async (event, updatedSession) => {
    if (event === 'SIGNED_OUT') {
      window.location.replace('login.html?return=account.html');
    }
  });
}

function initAppealForm(subjectPrefix) {
  const wrap    = document.getElementById('appeal-form-wrap');
  const bodyEl  = document.getElementById('appeal-body');
  const countEl = document.getElementById('appeal-char-count');
  const errEl   = document.getElementById('appeal-error');
  const succEl  = document.getElementById('appeal-success');
  const sendBtn = document.getElementById('btn-send-appeal');

  wrap.style.display = 'block';

  bodyEl.addEventListener('input', function() {
    countEl.textContent = `${this.value.length} / 2000`;
  });

  sendBtn.addEventListener('click', async () => {
    const body = bodyEl.value.trim();
    errEl.style.display = 'none';
    succEl.style.display = 'none';
    if (!body) { errEl.textContent = 'Please enter a message explaining your appeal.'; errEl.style.display = 'block'; return; }

    sendBtn.disabled = true;
    const { error } = await supabase.rpc('create_admin_message_thread', { p_subject: subjectPrefix, p_body: body });
    if (error) {
      errEl.textContent = error.message || 'Failed to send appeal. Please try again.';
      errEl.style.display = 'block';
      sendBtn.disabled = false;
      return;
    }

    succEl.textContent = 'Appeal sent. An administrator will review it and reach out.';
    succEl.style.display = 'block';
    bodyEl.disabled = true;
    sendBtn.style.display = 'none';
    await signOut();
  });
}

// ── COPPA age gate (16 CFR 312.5(a)) ─────────────────────────────
// The child cannot read minor_consent directly (no SELECT policy exists
// for it) — my_minor_consent_status() exposes only the coarse status word
// needed to pick which panel to show, nothing else on that record.
async function myMinorConsentStatus() {
  const { data } = await supabase.rpc('my_minor_consent_status');
  return data || null;
}

async function submitAgeCheck(payload) {
  const { data: { session } } = await supabase.auth.getSession();
  try {
    const res = await fetch(`${supabase.supabaseUrl}/functions/v1/submit-age-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, json };
  } catch (e) {
    return { ok: false, json: { error: 'Network error. Please try again.' } };
  }
}

let _agegateWired = false;
async function showAgeGate() {
  const wrap = document.getElementById('account-age-gate');
  wrap.style.display = 'block';
  ['agegate-dob', 'agegate-parent', 'agegate-pending', 'agegate-declined'].forEach(id => {
    document.getElementById(id).style.display = 'none';
  });

  if (!_profile.age_band) {
    // Never answered the age question yet (every OAuth signup lands here,
    // since a provider's consent screen can't carry a custom DOB field).
    // age_band, not date_of_birth, is the signal: the raw DOB is not
    // readable by the client at all, and it is cleared for under-13
    // accounts once their band is recorded — reading it here re-asked
    // those accounts for a birthday they had already given.
    document.getElementById('agegate-dob').style.display = 'block';
  } else if (_profile.age_band === 'under_13') {
    const status = await myMinorConsentStatus();
    if (status === 'pending') {
      document.getElementById('agegate-pending').style.display = 'block';
    } else if (status === 'declined' || status === 'revoked') {
      const text = document.getElementById('agegate-declined-text');
      text.textContent = status === 'revoked'
        ? 'A parent or guardian revoked consent for this account, so it can’t be used. If you think this is a mistake, please contact us at minecraftclubofamerica@gmail.com.'
        : 'A parent or guardian declined to approve this account, so it can’t be used. If you think this is a mistake, please contact us at minecraftclubofamerica@gmail.com.';
      document.getElementById('agegate-declined').style.display = 'block';
    } else {
      // DOB is on file but no consent request has been sent yet.
      document.getElementById('agegate-parent').style.display = 'block';
    }
  }

  if (_agegateWired) return;
  _agegateWired = true;

  // Month/day/year selects (not a native date picker — inconsistent across
  // browsers and awkward on mobile), each starting blank. Day/year options
  // are built here instead of hardcoded so the year list never goes stale.
  const dobMonthEl = document.getElementById('agegate-dob-month');
  const dobDayEl   = document.getElementById('agegate-dob-day');
  const dobYearEl  = document.getElementById('agegate-dob-year');
  for (let d = 1; d <= 31; d++) {
    const v = String(d).padStart(2, '0');
    dobDayEl.insertAdjacentHTML('beforeend', `<option value="${v}">${d}</option>`);
  }
  const thisYear = new Date().getFullYear();
  for (let y = thisYear; y >= thisYear - 100; y--) {
    dobYearEl.insertAdjacentHTML('beforeend', `<option value="${y}">${y}</option>`);
  }
  function buildAgegateDob() {
    const m = dobMonthEl.value, d = dobDayEl.value, y = dobYearEl.value;
    if (!m || !d || !y) return '';
    const iso = `${y}-${m}-${d}`;
    const dt = new Date(`${iso}T00:00:00Z`);
    if (dt.getUTCFullYear() !== Number(y) || dt.getUTCMonth() + 1 !== Number(m) || dt.getUTCDate() !== Number(d)) return '';
    return iso;
  }

  document.getElementById('btn-agegate-dob-submit').addEventListener('click', async (e) => {
    const errEl = document.getElementById('agegate-dob-error');
    errEl.style.display = 'none';
    const today = (() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })();
    const dob = buildAgegateDob();
    if (!dob) {
      errEl.textContent = 'Please enter your date of birth.';
      errEl.style.display = 'block';
      return;
    }
    if (dob > today) {
      errEl.textContent = 'Please enter a valid date of birth.';
      errEl.style.display = 'block';
      return;
    }
    const btn = e.target; btn.disabled = true;
    const { ok, json } = await submitAgeCheck({ dateOfBirth: dob });
    if (!ok) {
      errEl.textContent = json.error || 'Something went wrong. Please try again.';
      errEl.style.display = 'block';
      btn.disabled = false;
      return;
    }
    window.location.reload();
  });

  document.getElementById('btn-agegate-send').addEventListener('click', async (e) => {
    const email = document.getElementById('agegate-parent-email').value.trim();
    const errEl = document.getElementById('agegate-parent-error');
    errEl.style.display = 'none';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errEl.textContent = 'Please enter a valid email address.';
      errEl.style.display = 'block';
      return;
    }
    const btn = e.target; btn.disabled = true; btn.textContent = 'Sending…';
    const { ok, json } = await submitAgeCheck({ parentEmail: email });
    btn.disabled = false; btn.textContent = 'Send Consent Request';
    if (!ok) {
      errEl.textContent = json.error || 'Something went wrong. Please try again.';
      errEl.style.display = 'block';
      return;
    }
    document.getElementById('agegate-parent').style.display = 'none';
    document.getElementById('agegate-pending').style.display = 'block';
  });

  const doSignOut = async () => { await signOut(); window.location.replace('login.html?return=account.html'); };
  document.getElementById('btn-agegate-signout').addEventListener('click', doSignOut);
  document.getElementById('btn-agegate-signout2').addEventListener('click', doSignOut);
}

function showRecoveryBanner() {
  const el = document.getElementById('section-password');
  if (!el) return;
  el.style.display = '';
  setTimeout(() => {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const existing = el.querySelector('.recovery-banner');
    if (!existing) {
      const banner = document.createElement('div');
      banner.className = 'recovery-banner';
      banner.style.cssText = 'background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;padding:12px 16px;font-size:13px;color:#1e40af;margin-bottom:1rem;';
      banner.textContent = 'Enter your new password below to complete the reset.';
      el.querySelector('.account-section-body')?.prepend(banner);
    }
  }, 300);
}

// Every column this page reads, listed explicitly. `select('*')` used to
// stand here, but profiles no longer carries a table-wide SELECT grant —
// only a per-column allowlist (date_of_birth and the credential/token
// columns are deliberately off it). Postgres rejects `SELECT *` outright
// in that situation ("permission denied for table profiles"), so the query
// failed for every signed-in user and _profile silently fell back to {} —
// which is why the membership section always read "Not a Member", even for
// an admin-granted member.
const PROFILE_COLUMNS_LIST = [
  'id', 'display_name', 'username', 'email', 'role', 'account_status',
  'age_band', 'deletion_scheduled_at', 'discord_id', 'google_id',
  'minecraft_username', 'minecraft_verified',
  'minecraft_bedrock_username', 'minecraft_bedrock_verified',
  'news_email_opt_in',
  'task_email_opt_in', 'public_listing_opt_in',
  'membership_status', 'membership_source', 'membership_current_period_end',
  // Item 19: optimistic-concurrency counter, bumped by a DB trigger on
  // every profiles update. Read here, matched on save — never written
  // by the client (see the profile_version rule in
  // private.profiles_guard_columns()).
  'profile_version',
];
const PROFILE_COLUMNS = PROFILE_COLUMNS_LIST.join(', ');
// Pre-migration fallback (see loadProfile): the profile_version column
// arrives with migration 20261123_auth_lifecycle.sql. Until it lands,
// loads and saves run without it so the page keeps working; the
// concurrency check activates itself once the migration is applied.
const PROFILE_COLUMNS_WITHOUT_VERSION = PROFILE_COLUMNS_LIST.filter(c => c !== 'profile_version').join(', ');

async function loadProfile() {
  let { data, error } = await supabase
    .from('profiles')
    .select(PROFILE_COLUMNS)
    .eq('id', _user.id)
    .single();
  if (error && /profile_version/i.test(error.message || '')) {
    // The profile_version column does not exist yet — the migration has
    // not landed. Retry without it: the page works, optimistic
    // concurrency simply stays off until the migration is applied.
    ({ data, error } = await supabase
      .from('profiles')
      .select(PROFILE_COLUMNS_WITHOUT_VERSION)
      .eq('id', _user.id)
      .single());
  }
  if (error) console.error('Could not load your profile:', error.message);
  _profile = data || {};
}

// Role colours come from the roles table and land inside style="" attributes,
// where a crafted value could close the attribute or inject extra CSS.
function safeColor(c) {
  const v = String(c ?? '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : '#888888';
}

// Attachment URLs are stored with the message row, and any member can
// submit one — so a URL is trusted only when it points at the site's
// own storage origin: this site's own host, or a *.supabase.co host
// (the message-attachments bucket lives on the project's Supabase
// host). Anything else — any other https host, any other scheme, any
// unparseable value — is rejected, so a third-party URL can never be
// presented as a trusted attachment or auto-loaded in the inbox.
// Audit fix storage:stored-html-svg-inbox-link.
function safeAttachmentUrl(u) {
  try {
    const parsed = new URL(String(u ?? ''));
    if (parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase();
    const ownHost = window.location.hostname.toLowerCase();
    if (host === ownHost || host.endsWith('.supabase.co')) return parsed.href;
    return '';
  } catch {
    return '';
  }
}

// Regex escaper (not textContent/innerHTML) so quotes are escaped too — this
// is used inside attribute values, where an unescaped " breaks out.
function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// `_` is legal in both site and Minecraft usernames and is also LIKE's
// single-character wildcard, so an unescaped ilike "is this taken?" check
// matched unrelated accounts — wrongly rejecting a free username, or (when
// the wildcard matched 2+ rows) making maybeSingle() return null and letting
// a genuine duplicate through.
function likeEscape(value) {
  return String(value == null ? '' : value).replace(/([\\%_])/g, '\\$1');
}

// ── Membership ───────────────────────────────────────────────
// ── Club ──────────────────────────────────────────────────────
// One club per member; the club's president approves join requests.
// All writes are RPCs that check permissions server-side.
let _clubBusy = false; // one join/leave RPC at a time — no double-click duplicates

async function renderClub() {
  const [{ data: clubs }, { data: mine }] = await Promise.all([
    supabase.from('club_presidents').select('id, club_name, region, president_user_id').order('club_name'),
    supabase.from('club_members').select('club_id, status').eq('user_id', _user.id).maybeSingle(),
  ]);
  const all = clubs || [];
  paintClub(mine, all);

  const led = all.find(c => c.president_user_id === _user.id);
  document.getElementById('section-club-manage').style.display = led ? '' : 'none';
  if (led) renderClubManage(led.id);
}

// Paints badge + body from local state only (no queries), so join/leave
// can update optimistically and roll back by repainting the prior state
// instead of refetching clubs + membership (2 queries) after every click.
function paintClub(mine, all) {
  const badge = document.getElementById('club-badge');
  const body  = document.getElementById('club-body');
  const club = mine && all.find(c => c.id === mine.club_id);

  if (club) {
    const approved = mine.status === 'approved';
    badge.textContent = approved ? 'Member' : 'Pending';
    badge.className = 'account-section-badge ' + (approved ? 'badge-verified' : 'badge-pending');
    body.innerHTML = `
      <p style="font-size:14px;margin-bottom:1rem;">${approved
        ? `You're a member of <strong>${escapeHtml(club.club_name)}</strong>.`
        : `Your request to join <strong>${escapeHtml(club.club_name)}</strong> is waiting for the club president's approval.`}</p>
      <div class="form-error" id="club-error" role="alert"></div>
      <button class="btn btn-danger" id="btn-club-leave">${approved ? 'Leave Club' : 'Cancel Request'}</button>`;
    document.getElementById('btn-club-leave').addEventListener('click', async (e) => {
      if (_clubBusy) return;
      if (!confirm(approved ? `Leave ${club.club_name}?` : 'Cancel your join request?')) return;
      _clubBusy = true;
      const _btn = e.currentTarget; _btn.disabled = true;
      paintClub(null, all); // optimistic: back to the picker right away
      const { error } = await supabase.rpc('club_leave');
      _clubBusy = false;
      if (error) { paintClub(mine, all); return showErr('club-error', error.message); }
    });
  } else {
    badge.textContent = 'None';
    badge.className = 'account-section-badge badge-unlinked';
    body.innerHTML = all.length ? `
      <div class="form-group">
        <label class="form-label" for="club-pick">Choose your club</label>
        <select id="club-pick" class="form-input">
          <option value="">Select a club…</option>
          ${all.map(c => `<option value="${c.id}">${escapeHtml(c.club_name)}${c.region ? ' — ' + escapeHtml(c.region) : ''}</option>`).join('')}
        </select>
        <div class="form-hint">Your club's president will approve your request.</div>
      </div>
      <div class="form-error" id="club-error" role="alert"></div>
      <button class="btn btn-primary" id="btn-club-join">Request to Join</button>`
      : '<p style="font-size:14px;color:var(--muted);">No clubs are set up yet.</p>';
    document.getElementById('btn-club-join')?.addEventListener('click', async (e) => {
      if (_clubBusy) return;
      const id = document.getElementById('club-pick').value;
      if (!id) return showErr('club-error', 'Choose a club first.');
      _clubBusy = true;
      const _btn = e.currentTarget; _btn.disabled = true;
      document.getElementById('club-pick').disabled = true;
      paintClub({ club_id: id, status: 'pending' }, all); // optimistic pending state
      const { error } = await supabase.rpc('club_request_join', { p_club_id: id });
      _clubBusy = false;
      if (error) {
        paintClub(null, all);
        document.getElementById('club-pick').value = id;
        return showErr('club-error', error.message);
      }
    });
  }
}

function showErr(id, msg) {
  const el = document.getElementById(id);
  el.textContent = msg; el.style.display = 'block';
}

async function renderClubManage(clubId) {
  const { data: c } = await supabase.from('club_presidents')
    .select('club_name, region, description, meeting_info').eq('id', clubId).single();
  document.getElementById('club-edit-name').value    = c?.club_name || '';
  document.getElementById('club-edit-region').value  = c?.region || '';
  document.getElementById('club-edit-meeting').value = c?.meeting_info || '';
  document.getElementById('club-edit-desc').value    = c?.description || '';
  document.getElementById('btn-save-club').onclick = async () => {
    const errEl = document.getElementById('club-edit-error'), okEl = document.getElementById('club-edit-success');
    errEl.style.display = okEl.style.display = 'none';
    const { error } = await supabase.rpc('club_update_profile', {
      p_club_id: clubId,
      p_club_name:    document.getElementById('club-edit-name').value,
      p_region:       document.getElementById('club-edit-region').value,
      p_description:  document.getElementById('club-edit-desc').value,
      p_meeting_info: document.getElementById('club-edit-meeting').value,
    });
    if (error) return showErr('club-edit-error', error.message);
    okEl.textContent = 'Club saved.'; okEl.style.display = 'block';
  };

  const list = document.getElementById('club-members-list');
  const { data: members, error } = await supabase.rpc('club_list_members', { p_club_id: clubId });
  if (error) { list.innerHTML = `<p class="form-hint">${escapeHtml(error.message)}</p>`; return; }
  let memberRows = members || [];
  const paintMembers = () => {
    list.innerHTML = memberRows.length ? memberRows.map(m => `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid var(--border);">
      <div>
        <div style="font-weight:600;font-size:14px;">${escapeHtml(m.display_name || m.username || 'Member')}${m.username ? ` <span class="form-hint">@${escapeHtml(m.username)}</span>` : ''}</div>
        <div class="form-hint">${m.status === 'pending' ? 'Requested ' + new Date(m.requested_at).toLocaleDateString() : 'Member'}</div>
      </div>
      <div style="display:flex;gap:8px;">
        ${m.status === 'pending' ? `<button class="btn btn-primary" data-club-approve="${m.user_id}">Approve</button>` : ''}
        <button class="btn btn-danger" data-club-remove="${m.user_id}" data-pending="${m.status === 'pending'}">${m.status === 'pending' ? 'Decline' : 'Remove'}</button>
      </div>
    </div>`).join('')
    : '<p class="form-hint">No members or requests yet.</p>';
  };
  paintMembers();
  list.onclick = async e => {
    const approve = e.target.dataset.clubApprove, remove = e.target.dataset.clubRemove;
    if (!approve && !remove) return;
    if (e.target.disabled) return;
    if (remove && e.target.dataset.pending !== 'true' && !confirm('Remove this member from the club?')) return;
    // Optimistic: approve flips the row to Member, decline/remove drops
    // it; a failed RPC restores the exact previous list. This replaces a
    // full renderClubManage refetch (club profile + member list).
    const prevRows = memberRows;
    memberRows = approve
      ? memberRows.map(m => m.user_id === approve ? { ...m, status: 'approved' } : m)
      : memberRows.filter(m => m.user_id !== remove);
    paintMembers();
    const { error } = await supabase.rpc('club_review_member', { p_user_id: approve || remove, p_approve: !!approve });
    if (error) { memberRows = prevRows; paintMembers(); alert(error.message); }
  };
}

// Membership gate for the Minecraft section. Same rule as
// renderMembership() above and the server's private.membership_state():
// any non-'none' membership whose period end is still in the future
// counts as paid — active, trialing, past-due, and cancelled-with-time-
// remaining all keep server access (that's also what the MCA plugin join
// gate allows). A never-paid or expired membership does not. The
// Minecraft name entry and verify-code generation only exist behind
// this gate; before payment the section shows a locked message with a
// link to the shop instead.
function hasPaidMembership() {
  const status = _profile.membership_status || 'none';
  const rawPeriodEnd = _profile.membership_current_period_end ? new Date(_profile.membership_current_period_end) : null;
  const periodEnd = rawPeriodEnd && !isNaN(rawPeriodEnd.getTime()) ? rawPeriodEnd : null;
  return status !== 'none' && !!periodEnd && periodEnd.getTime() > Date.now();
}

function renderMembership() {
  const badge = document.getElementById('membership-badge');
  const body = document.getElementById('membership-body');
  if (!badge || !body) return;

  const status = _profile.membership_status || 'none';
  const rawPeriodEnd = _profile.membership_current_period_end ? new Date(_profile.membership_current_period_end) : null;
  // Only trust the date if it actually parsed — an unparseable value used to
  // make NaN > now false.
  const periodEnd = rawPeriodEnd && !isNaN(rawPeriodEnd.getTime()) ? rawPeriodEnd : null;
  // Membership state follows the Stripe-synced status, not the date: a null or
  // briefly-stale period end (webhook lag right after a renewal) used to drop
  // a paying member into the "Not a Member — Join Now" branch, from where they
  // could buy a second subscription.
  const isActive = status === 'active' || status === 'trialing';

  // Same rule as the server's private.membership_state(): any non-'none'
  // membership whose period end has passed is expired, whatever its status.
  if (status !== 'none' && (!periodEnd || periodEnd.getTime() <= Date.now())) {
    badge.textContent = 'Expired';
    badge.className = 'account-section-badge badge-unlinked';
    body.innerHTML = `
      <p style="font-size:13.5px;color:var(--mid);line-height:1.6;margin-bottom:1rem;">
        ${periodEnd ? `Your membership expired on <strong>${escapeHtml(periodEnd.toLocaleDateString())}</strong>.` : 'Your membership has expired.'}
        Renew to restore member-only pages. The server is free to play right now.
      </p>
      <a class="btn btn-primary" href="shop.html" style="text-decoration:none;display:inline-block;">Renew membership</a>`;
    return;
  }

  if (isActive) {
    // A comped membership has no Stripe customer behind it, so it has no
    // renewal date and nothing to manage — saying it "renews" on a date a
    // century out, next to a billing button that can only error, is worse
    // than saying plainly that it was granted.
    const comped = _profile.membership_source === 'admin_grant';
    const isTestCheckout = _profile.membership_source === 'test_checkout';
    // One-time membership (membership_source 'stripe_onetime'): a single
    // $12 payment for one year, no Stripe subscription behind it, so no
    // billing portal and nothing to cancel. Gating is on the source
    // value rather than the subscription id because the id is not
    // client-readable (see PROFILE_COLUMNS); the source is.
    const isOneTime = _profile.membership_source === 'stripe_onetime';
    badge.textContent = comped ? 'Complimentary' : isTestCheckout ? 'Active (Test)' : 'Active';
    badge.className = 'account-section-badge badge-verified';
    body.innerHTML = comped
      ? `
      <p style="font-size:13.5px;color:var(--mid);line-height:1.6;margin-bottom:1rem;">
        An admin granted you a complimentary membership — there's nothing to pay and nothing to renew. This unlocks the Minecraft server and the member-only pages of the site.
      </p>`
      : isTestCheckout
      ? `
      <p style="font-size:13.5px;color:var(--mid);line-height:1.6;margin-bottom:1rem;">
        This membership came from a TEST_CHECKOUT_MODE checkout (no real payment, no Stripe account behind it) — it expires on <strong>${periodEnd ? escapeHtml(periodEnd.toLocaleDateString()) : 'n/a'}</strong> for testing purposes. This unlocks the Minecraft server and the member-only pages of the site.
      </p>`
      : isOneTime
      ? `
      <p style="font-size:13.5px;color:var(--mid);line-height:1.6;margin-bottom:1rem;">
        Your membership expires on <strong>${periodEnd ? escapeHtml(periodEnd.toLocaleDateString()) : 'n/a'}</strong>. It does not renew automatically — buy it again in the shop when it ends. This unlocks the Minecraft server and the member-only pages of the site.
      </p>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <a class="btn btn-outline" href="shop.html" style="text-decoration:none;display:inline-block;">Manage in Shop</a>
      </div>`
      : `
      <p style="font-size:13.5px;color:var(--mid);line-height:1.6;margin-bottom:1rem;">
        ${periodEnd ? `Your membership renews on <strong>${escapeHtml(periodEnd.toLocaleDateString())}</strong> at $12/year. ` : ''}This unlocks the Minecraft server and the member-only pages of the site.
      </p>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button class="btn btn-outline" type="button" data-action="open-billing-portal">Manage Billing</button>
        <a class="btn btn-outline" href="shop.html" style="text-decoration:none;display:inline-block;">Manage in Shop</a>
        <button type="button" class="btn btn-outline" id="btn-cancel-membership">Request Cancellation</button>
      </div>
      <p style="font-size:12px;color:var(--muted);margin-top:0.75rem;">Cancelling stops future renewal charges — you keep access through the end of the period you already paid for. See our <a href="refund.html">Refund &amp; Cancellation Policy</a>.</p>`;
    wireCancelMembershipButton();
  } else if (status === 'past_due') {
    badge.textContent = 'Payment Issue';
    badge.className = 'account-section-badge badge-pending';
    body.innerHTML = `
      <p style="font-size:13.5px;color:var(--mid);line-height:1.6;margin-bottom:1rem;">
        We couldn't process your last membership payment. You keep access until <strong>${periodEnd ? escapeHtml(periodEnd.toLocaleDateString()) : 'the end of your current period'}</strong> while we retry. Update your payment method so it doesn't lapse.
      </p>
      <button class="btn btn-primary" type="button" data-action="open-billing-portal">Update Payment</button>`;
  } else {
    badge.textContent = status === 'canceled' ? 'Canceled' : 'Not a Member';
    badge.className = 'account-section-badge badge-unlinked';
    // A just-cancelled member keeps access to the end of the period they paid
    // for — saying nothing here read as though it had been cut off immediately.
    const stillCovered = status === 'canceled' && periodEnd && periodEnd.getTime() > Date.now();
    body.innerHTML = `
      ${stillCovered ? `<p style="font-size:13.5px;color:var(--mid);line-height:1.6;margin-bottom:1rem;">
        Your membership is cancelled and won't renew, but you keep access until <strong>${escapeHtml(periodEnd.toLocaleDateString())}</strong>.
      </p>` : ''}
      <p style="font-size:13.5px;color:var(--mid);line-height:1.6;margin-bottom:1rem;">
        Membership is $12 for a full year and covers member-only pages. The server is free to play right now; membership will be part of playing later on.
      </p>
      <a class="btn btn-primary" href="shop.html" style="text-decoration:none;display:inline-block;">Join Now — $12/yr</a>`;
  }
}

// Cancelling, changing a card or fetching an invoice all happen in the
// Stripe-hosted billing portal — the site never handles card details. Until
// this existed there was no self-serve way to cancel a subscription at all.
window.openBillingPortal = async (btn) => {
  const prev = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Opening…'; }
  // Clear any previous portal error.
  document.querySelectorAll('.portal-error').forEach(function (e) { e.remove(); });
  try {
    window.location.href = await createBillingPortalSession('account.html');
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = prev; }
    // Inline error instead of alert(): e.g. an active membership record
    // with no Stripe customer behind it (admin grants, test checkouts).
    var msg = document.createElement('p');
    msg.className = 'portal-error';
    msg.style.cssText = 'color:#c0392b;font-size:13px;margin-top:8px;';
    msg.textContent = err.message || 'Could not open the billing portal.';
    if (btn && btn.parentNode) btn.parentNode.insertBefore(msg, btn.nextSibling);
    else document.body.appendChild(msg);
  }
};

// ── Order history ────────────────────────────────────────────
async function loadOrderHistory() {
  const body = document.getElementById('order-history-body');
  if (!body) return;
  const { data, error } = await supabase
    .from('orders')
    .select('id, kind, amount_total, currency, status, created_at')
    .eq('user_id', _user.id)
    .order('created_at', { ascending: false })
    .limit(25);

  // An RLS or network failure used to render as "No orders yet", telling a
  // paying member their order history was empty.
  if (error) {
    body.innerHTML = '<div class="orders-empty"><div class="orders-empty-icon">⚠️</div><p>Could not load your orders just now. Please refresh to try again.</p></div>';
    return;
  }
  if (!data || !data.length) {
    body.innerHTML = '<div class="orders-empty"><div class="orders-empty-icon">📦</div><p>No orders yet.</p></div>';
    return;
  }

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:2px;">
      ${data.map(o => `
        <div class="connected-row">
          <div class="connected-provider-info">
            <div class="connected-provider-name">${o.kind === 'membership' ? 'MCA Membership' : 'Shop Order'}</div>
            <div class="connected-provider-detail">${escapeHtml(new Date(o.created_at).toLocaleDateString())} &middot; ${escapeHtml((o.status || '').replace(/^./, c => c.toUpperCase()))}</div>
          </div>
          <div style="font-size:13px;font-weight:600;color:var(--black);">$${Number(o.amount_total || 0).toFixed(2)}</div>
        </div>
      `).join('')}
    </div>`;
}

async function loadMyRoles() {
  const body = document.getElementById('my-roles-body');
  if (!body) return;
  body.innerHTML = '<div style="padding:0.5rem 0;color:var(--muted);font-size:13px;">Loading...</div>';

  const { data, error } = await supabase
    .from('user_roles')
    .select('granted_at, roles(name, label, color, level)')
    .eq('user_id', _user.id)
    .order('granted_at', { ascending: true });

  if (error) {
    body.innerHTML = `<div style="padding:0.5rem 0;color:var(--muted);font-size:13px;">Couldn't load roles: ${escapeHtml(error.message)}</div>`;
    return;
  }

  const rows = (data || []).filter(r => r.roles);
  if (!rows.length) {
    body.innerHTML = '<div style="padding:0.5rem 0;color:var(--muted);font-size:13px;">No roles assigned.</div>';
    return;
  }

  rows.sort((a, b) => (b.roles.level || 0) - (a.roles.level || 0));

  const heroSub = document.getElementById('account-hero-sub');
  if (heroSub) heroSub.textContent = rows[0].roles.label || rows[0].roles.name;

  body.innerHTML = `
    <div style="display:flex;flex-wrap:wrap;gap:8px;">
      ${rows.map(r => `
        <span style="display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:20px;font-size:12px;font-weight:600;background:${safeColor(r.roles.color)}1a;color:${safeColor(r.roles.color)};border:1px solid ${safeColor(r.roles.color)}55;">
          <span style="width:8px;height:8px;border-radius:50%;background:${safeColor(r.roles.color)};flex-shrink:0;"></span>
          ${escapeHtml(r.roles.label || r.roles.name)}
        </span>
      `).join('')}
    </div>
  `;
}

// ── Render ───────────────────────────────────────────────────
async function renderPage() {
  // Hero
  const name = _profile.display_name || _profile.username || _user.email?.split('@')[0] || 'Account';
  document.getElementById('account-hero-name').textContent = name;
  document.getElementById('account-hero-sub').textContent = 'Member';

  // Profile fields
  document.getElementById('field-display-name').value = _profile.display_name || '';
  document.getElementById('field-username').value = _profile.username || '';
  document.getElementById('field-directory-opt-in').checked = !!_profile.public_listing_opt_in;
  document.getElementById('field-news-opt-in').checked = !!_profile.news_email_opt_in;
  // Task assignment emails default to on, so treat a missing value as opted in.
  document.getElementById('field-task-opt-in').checked = _profile.task_email_opt_in !== false;
  revealTaskEmailPref();

  // Membership
  renderMembership();
  renderClub();
  loadOrderHistory();

  // Connected accounts
  await renderConnectedAccounts();

  // My roles
  loadMyRoles();

  // Admin messages
  loadMyMessages();

  // Minecraft
  renderMinecraft();

  // 2FA section
  await render2FA();

  // Password section — show if user has an email identity, OR if this is a recovery session
  const identitiesForPw = _user.identities || [];
  const hasEmailIdentity = identitiesForPw.some(i => i.provider === 'email') || _isRecoverySession;
  document.getElementById('section-password').style.display = hasEmailIdentity ? '' : 'none';

  // Current-password confirmation only applies when the user already knows their
  // password (a normal in-session change) — in a recovery session they got here
  // precisely because they don't have it, so that field is hidden there.
  const curPassGroup = document.getElementById('current-password-group');
  curPassGroup.style.display = (_isRecoverySession) ? 'none' : '';

  // If the account has TOTP 2FA enrolled, require a fresh code on top of the
  // password confirmation, in both the normal and recovery-session flows.
  _pwTotpFactorId = null;
  try {
    const { data } = await supabase.auth.mfa.listFactors();
    const verified = (data?.totp || []).filter(f => f.status === 'verified');
    if (verified.length) _pwTotpFactorId = verified[0].id;
  } catch(e) {}
  document.getElementById('password-2fa-group').style.display = _pwTotpFactorId ? '' : 'none';

  // Pending-deletion banner
  renderDeletionBanner();
}

function renderDeletionBanner() {
  const wrap = document.getElementById('deletion-banner-wrap');
  if (_deletionAutoCancelled) {
    wrap.innerHTML = `
      <div class="deletion-banner deletion-banner-success">
        <div class="deletion-banner-title">Account Deletion Cancelled</div>
        <div class="deletion-banner-text">
          Your account was scheduled for deletion, but signing back in cancelled it automatically. Your account is safe.
        </div>
      </div>`;
    _deletionAutoCancelled = false; // one-time confirmation, not shown again on re-render
    return;
  }
  if (_profile.account_status !== 'pending_deletion' || !_profile.deletion_scheduled_at) {
    wrap.innerHTML = '';
    return;
  }
  const scheduledAt = new Date(_profile.deletion_scheduled_at);
  const deleteAt = new Date(scheduledAt.getTime() + 7 * 24 * 60 * 60 * 1000);
  // Item 14: a corrupt timestamp used to render "NaN days left" /
  // "Invalid Date" (Math.max(0, NaN) is NaN). Guard it like the
  // membership dates above: unknown date, no day count.
  const validDate = !isNaN(scheduledAt.getTime()) && !isNaN(deleteAt.getTime());
  const msLeft = deleteAt.getTime() - Date.now();
  const daysLeft = Math.max(0, Math.ceil(msLeft / (24 * 60 * 60 * 1000)));
  const dateStr = validDate
    ? deleteAt.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
    : 'an unknown date';
  const daysText = validDate ? ` (${daysLeft} day${daysLeft === 1 ? '' : 's'} left)` : '';

  wrap.innerHTML = `
    <div class="deletion-banner">
      <div class="deletion-banner-title">Account Scheduled for Deletion</div>
      <div class="deletion-banner-text">
        Your account and all its data will be <strong>permanently deleted on ${dateStr}</strong>${daysText}. Cancel anytime before then to keep your account.
      </div>
      <div class="form-error" id="cancel-del-error" style="display:none;"></div>
      <div>
        <button class="btn btn-primary" id="btn-cancel-deletion" style="width:auto;">Cancel Account Deletion</button>
      </div>
    </div>`;

  document.getElementById('btn-cancel-deletion').addEventListener('click', async () => {
    const btn = document.getElementById('btn-cancel-deletion');
    const errEl = document.getElementById('cancel-del-error');
    errEl.style.display = 'none';
    btn.disabled = true; btn.textContent = 'Cancelling...';
    const { error } = await supabase.rpc('cancel_own_account_deletion');
    if (error) {
      errEl.textContent = error.message || 'Could not cancel deletion.';
      errEl.style.display = 'block';
      btn.disabled = false; btn.textContent = 'Cancel Account Deletion';
      return;
    }
    _profile.account_status = 'active';
    _profile.deletion_scheduled_at = null;
    renderDeletionBanner();
  });
}

// Forces a fresh TOTP verification before a sensitive action (linking a new
// login provider), instead of trusting the session's current AAL — that AAL
// can already be elevated from earlier in the session (e.g. from login),
// which would otherwise let Link Google/Discord succeed with no 2FA prompt.
async function requireFreshMfa() {
  const { data } = await supabase.auth.mfa.listFactors();
  const factor = (data?.totp || []).find(f => f.status === 'verified');
  if (!factor) return true; // no 2FA enrolled — nothing to step up
  const code = prompt('Enter your 6-digit authenticator code to continue:');
  if (!code || !/^\d{6}$/.test(code.trim())) return false;
  try {
    const { data: challenge, error: chErr } = await supabase.auth.mfa.challenge({ factorId: factor.id });
    if (chErr) return false;
    const { error: verErr } = await supabase.auth.mfa.verify({ factorId: factor.id, challengeId: challenge.id, code: code.trim() });
    return !verErr;
  } catch(e) { return false; }
}

async function renderConnectedAccounts(skipFetch = false) {
  // Fetch fresh user unless the caller just updated _user optimistically
  if (!skipFetch) {
    const { data: { user: fresh } } = await supabase.auth.getUser();
    if (fresh) _user = fresh;
  }
  const el = document.getElementById('connected-accounts-body');
  const identities = _user.identities || [];
  const hasDiscord = identities.some(i => i.provider === 'discord') || !!_profile.discord_id;
  const hasGoogle  = identities.some(i => i.provider === 'google') || !!_profile.google_id;
  const hasEmail   = identities.some(i => i.provider === 'email');

  // If auth.users still has an email but no email identity exists, Discord/Google OAuth
  // re-synced the email on session refresh. Clean it up silently.
  if (!hasEmail && _user.email) {
    await supabase.rpc('clear_user_email');
    _user = { ..._user, email: null };
    _profile = { ..._profile, email: null };
  }
  // Only allow unlink if user has more than one login method
  const linkedCount = [hasEmail, hasDiscord, hasGoogle].filter(Boolean).length;
  const canUnlinkDiscord = hasDiscord && linkedCount > 1;
  const canUnlinkGoogle  = hasGoogle && linkedCount > 1;
  const canUnlinkEmail   = hasEmail && linkedCount > 1;

  el.innerHTML = `
    <div class="connected-row">
      <div class="connected-provider">
        <div class="connected-provider-icon icon-email">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 7L2 7"/></svg>
        </div>
        <div class="connected-provider-info">
          <div class="connected-provider-name">Email</div>
          <div class="connected-provider-detail">${hasEmail ? escapeHtml(_user.email) : 'Not connected'}</div>
        </div>
      </div>
      ${!hasEmail
        ? `<button class="btn btn-outline" id="btn-add-email">Add Email</button>`
        : canUnlinkEmail
          ? `<button class="btn btn-danger" id="btn-unlink-email">Unlink</button>`
          : `<span class="account-section-badge badge-linked">Connected</span>`
      }
    </div>
    <div class="connected-row">
      <div class="connected-provider">
        <div class="connected-provider-icon icon-discord">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057c.002.022.015.043.03.057a19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03z"/></svg>
        </div>
        <div class="connected-provider-info">
          <div class="connected-provider-name">Discord</div>
          <div class="connected-provider-detail">${hasDiscord ? (_profile.discord_id ? `ID: ${escapeHtml(_profile.discord_id)}` : 'Connected') : 'Not connected'}</div>
        </div>
      </div>
      ${!hasDiscord
        ? `<button class="btn btn-discord" id="btn-link-discord"><svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057c.002.022.015.043.03.057a19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.030z"/></svg> Link Discord</button>`
        : canUnlinkDiscord
          ? `<button class="btn btn-danger" id="btn-unlink-discord">Unlink</button>`
          : `<span class="account-section-badge badge-linked">Connected</span>`
      }
    </div>
    <div class="connected-row">
      <div class="connected-provider">
        <div class="connected-provider-icon icon-google">
          <svg width="15" height="15" viewBox="0 0 24 24"><path fill="#4285F4" d="M23.52 12.27c0-.85-.08-1.67-.22-2.45H12v4.64h6.47c-.28 1.5-1.13 2.78-2.4 3.63v3.02h3.88c2.27-2.09 3.57-5.17 3.57-8.84z"/><path fill="#34A853" d="M12 24c3.24 0 5.96-1.08 7.95-2.9l-3.88-3.02c-1.08.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.27v3.12A11.998 11.998 0 0 0 12 24z"/><path fill="#FBBC05" d="M5.27 14.27a7.2 7.2 0 0 1-.38-2.27c0-.79.14-1.56.38-2.27V6.61H1.27A11.998 11.998 0 0 0 0 12c0 1.94.46 3.77 1.27 5.39l4-3.12z"/><path fill="#EA4335" d="M12 4.77c1.77 0 3.35.61 4.6 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.69 1.27 6.61l4 3.12C6.22 6.88 8.87 4.77 12 4.77z"/></svg>
        </div>
        <div class="connected-provider-info">
          <div class="connected-provider-name">Google</div>
          <div class="connected-provider-detail">${hasGoogle ? (_profile.google_id ? `ID: ${escapeHtml(_profile.google_id)}` : 'Connected') : 'Not connected'}</div>
        </div>
      </div>
      ${!hasGoogle
        ? `<button class="btn btn-google" id="btn-link-google"><svg width="13" height="13" viewBox="0 0 24 24"><path fill="#4285F4" d="M23.52 12.27c0-.85-.08-1.67-.22-2.45H12v4.64h6.47c-.28 1.5-1.13 2.78-2.4 3.63v3.02h3.88c2.27-2.09 3.57-5.17 3.57-8.84z"/><path fill="#34A853" d="M12 24c3.24 0 5.96-1.08 7.95-2.9l-3.88-3.02c-1.08.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.27v3.12A11.998 11.998 0 0 0 12 24z"/><path fill="#FBBC05" d="M5.27 14.27a7.2 7.2 0 0 1-.38-2.27c0-.79.14-1.56.38-2.27V6.61H1.27A11.998 11.998 0 0 0 0 12c0 1.94.46 3.77 1.27 5.39l4-3.12z"/><path fill="#EA4335" d="M12 4.77c1.77 0 3.35.61 4.6 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.69 1.27 6.61l4 3.12C6.22 6.88 8.87 4.77 12 4.77z"/></svg> Link Google</button>`
        : canUnlinkGoogle
          ? `<button class="btn btn-danger" id="btn-unlink-google">Unlink</button>`
          : `<span class="account-section-badge badge-linked">Connected</span>`
      }
    </div>`;

  if (!hasDiscord) {
    document.getElementById('btn-link-discord')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-link-discord');
      if (btn) { btn.disabled = true; btn.textContent = 'Verifying…'; }
      if (!(await requireFreshMfa())) {
        alert('Incorrect or missing authenticator code.');
        if (btn) { btn.disabled = false; btn.textContent = 'Link Discord'; }
        return;
      }
      if (btn) btn.textContent = 'Redirecting…';
      // Use linkIdentity (not signInWithOAuth) so Discord is attached to the
      // currently signed-in account instead of starting a fresh sign-in flow.
      // signInWithOAuth ignores the existing session and, when the Discord
      // account's email differs from the signed-in user's email, Supabase
      // creates/signs into a brand-new user instead of linking.
      const { error } = await supabase.auth.linkIdentity({
        provider: 'discord',
        options: { redirectTo: window.location.origin + '/account.html' }
      });
      if (error) {
        alert('Could not link Discord: ' + error.message);
        if (btn) { btn.disabled = false; btn.textContent = 'Link Discord'; }
      }
    });
  }
  if (canUnlinkDiscord) {
    document.getElementById('btn-unlink-discord')?.addEventListener('click', async () => {
      if (!confirm('Unlink Discord from your account? You will still be able to sign in with your other connected method.')) return;
      const btn = document.getElementById('btn-unlink-discord');
      if (btn) { btn.disabled = true; btn.textContent = 'Unlinking…'; }
      // Always fetch fresh user so we get the real identity objects, not cached ones
      const { data: { user: freshUser }, error: fetchErr } = await supabase.auth.getUser();
      if (fetchErr || !freshUser) { alert('Could not fetch user data. Please refresh and try again.'); if (btn) { btn.disabled = false; btn.textContent = 'Unlink'; } return; }
      _user = freshUser;
      const discordIdentity = (_user.identities || []).find(i => i.provider === 'discord');
      if (!discordIdentity) {
        // Identity not in Supabase auth (linked via discord_id only) — just clear the profile field
        await supabase.from('profiles').update({ discord_id: null }).eq('id', _user.id);
        _profile.discord_id = null;
        await renderConnectedAccounts(true);
        return;
      }
      const { error } = await supabase.auth.unlinkIdentity(discordIdentity);
      if (error) { alert('Could not unlink Discord: ' + error.message); if (btn) { btn.disabled = false; btn.textContent = 'Unlink'; } return; }
      await supabase.from('profiles').update({ discord_id: null }).eq('id', _user.id);
      _profile.discord_id = null;
      // Strip _user BEFORE re-rendering so the stale getUser() fetch doesn't overwrite.
      _user = {
        ..._user,
        identities: (_user.identities || []).filter(i => i.provider !== 'discord'),
      };
      await renderConnectedAccounts(true);
    });
  }
  if (!hasGoogle) {
    document.getElementById('btn-link-google')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-link-google');
      if (btn) { btn.disabled = true; btn.textContent = 'Verifying…'; }
      if (!(await requireFreshMfa())) {
        alert('Incorrect or missing authenticator code.');
        if (btn) { btn.disabled = false; btn.textContent = 'Link Google'; }
        return;
      }
      if (btn) btn.textContent = 'Redirecting…';
      // Use linkIdentity (not signInWithOAuth) so Google is attached to the
      // currently signed-in account instead of starting a fresh sign-in flow.
      const { error } = await supabase.auth.linkIdentity({
        provider: 'google',
        options: { redirectTo: window.location.origin + '/account.html' }
      });
      if (error) {
        alert('Could not link Google: ' + error.message);
        if (btn) { btn.disabled = false; btn.textContent = 'Link Google'; }
      }
    });
  }
  if (canUnlinkGoogle) {
    document.getElementById('btn-unlink-google')?.addEventListener('click', async () => {
      if (!confirm('Unlink Google from your account? You will still be able to sign in with your other methods.')) return;
      const btn = document.getElementById('btn-unlink-google');
      if (btn) { btn.disabled = true; btn.textContent = 'Unlinking…'; }
      // Always fetch fresh user so we get the real identity objects, not cached ones
      const { data: { user: freshUser }, error: fetchErr } = await supabase.auth.getUser();
      if (fetchErr || !freshUser) { alert('Could not fetch user data. Please refresh and try again.'); if (btn) { btn.disabled = false; btn.textContent = 'Unlink'; } return; }
      _user = freshUser;
      const googleIdentity = (_user.identities || []).find(i => i.provider === 'google');
      if (!googleIdentity) {
        // Identity not in Supabase auth (linked via google_id only) — just clear the profile field
        await supabase.from('profiles').update({ google_id: null }).eq('id', _user.id);
        _profile.google_id = null;
        await renderConnectedAccounts(true);
        return;
      }
      const { error } = await supabase.auth.unlinkIdentity(googleIdentity);
      if (error) { alert('Could not unlink Google: ' + error.message); if (btn) { btn.disabled = false; btn.textContent = 'Unlink'; } return; }
      await supabase.from('profiles').update({ google_id: null }).eq('id', _user.id);
      _profile.google_id = null;
      // Strip _user BEFORE re-rendering so the stale getUser() fetch doesn't overwrite.
      _user = {
        ..._user,
        identities: (_user.identities || []).filter(i => i.provider !== 'google'),
      };
      await renderConnectedAccounts(true);
    });
  }
  if (canUnlinkEmail) {
    document.getElementById('btn-unlink-email')?.addEventListener('click', async () => {
      if (!confirm('Unlink email/password from your account? You will only be able to sign in with your other connected method.')) return;
      const btn = document.getElementById('btn-unlink-email');
      if (btn) { btn.disabled = true; btn.textContent = 'Unlinking…'; }
      // Always fetch fresh user so we get the real identity objects, not cached ones
      const { data: { user: freshUser }, error: fetchErr } = await supabase.auth.getUser();
      if (fetchErr || !freshUser) { alert('Could not fetch user data. Please refresh and try again.'); if (btn) { btn.disabled = false; btn.textContent = 'Unlink'; } return; }
      _user = freshUser;
      const emailIdentity = (_user.identities || []).find(i => i.provider === 'email');
      if (!emailIdentity) { alert('Email identity not found. Please refresh and try again.'); if (btn) { btn.disabled = false; btn.textContent = 'Unlink'; } return; }
      const { error } = await supabase.auth.unlinkIdentity(emailIdentity);
      if (error) { alert('Could not unlink email: ' + error.message); if (btn) { btn.disabled = false; btn.textContent = 'Unlink'; } return; }
      // Clear email from auth.users and profiles table
      const { error: cleanupError } = await supabase.rpc('clear_user_email');
      if (cleanupError) console.warn('Email cleanup warning:', cleanupError.message);
      // Force a fresh access token to be issued and persisted BEFORE reloading.
      // Reloading immediately (as before) raced the still-propagating identity
      // change: the freshly loaded page could read a stale/not-yet-flushed
      // session, which either made init() hang waiting for an auth event
      // (the "loads forever" bug) or made the reloaded page still show the
      // email as linked (requiring a second click of Unlink to actually take).
      try { await supabase.auth.refreshSession(); } catch (e) {}
      if (btn) btn.textContent = 'Unlinked — reloading…';
      // Small delay (matches the add-email flow below) so the refreshed
      // session has time to settle before the reload/re-render.
      setTimeout(() => { window.location.reload(); }, 1000);
    });
  }
  if (!hasEmail) {
    document.getElementById('btn-add-email')?.addEventListener('click', () => {
      // Replace the button with an inline form to add email + set a password
      const btn = document.getElementById('btn-add-email');
      const container = btn.parentElement;
      btn.remove();
      const formHtml = `
        <div id="add-email-form" style="margin-top:1rem;width:100%;">
          <div class="form-group" style="margin-bottom:10px;">
            <label class="form-label" for="add-email-input">Email Address</label>
            <input type="email" id="add-email-input" class="form-input" placeholder="you@example.com" autocomplete="email">
          </div>
          <div class="form-group" style="margin-bottom:10px;">
            <label class="form-label" for="add-email-password">Set a Password</label>
            <input type="password" id="add-email-password" class="form-input" placeholder="8+ characters" autocomplete="new-password">
            <div class="form-hint">Must be 8+ characters with at least one uppercase and one lowercase letter.</div>
          </div>
          <div class="form-group" id="add-email-code-group" style="display:none;margin-bottom:10px;">
            <label class="form-label" for="add-email-code">Verification Code</label>
            <input type="text" id="add-email-code" class="form-input" placeholder="6-digit code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code">
            <div class="form-hint">Enter the 6-digit code we emailed to that address. It expires in 15 minutes.</div>
          </div>
          <div class="form-error" id="add-email-error" style="display:none;margin-bottom:10px;"></div>
          <div class="form-success" id="add-email-success" style="display:none;margin-bottom:10px;"></div>
          <div style="display:flex;gap:8px;" id="add-email-buttons">
            <button class="btn btn-primary" id="btn-add-email-save">Send Code</button>
            <button class="btn btn-outline" id="btn-add-email-cancel">Cancel</button>
          </div>
        </div>`;
      container.insertAdjacentHTML('beforeend', formHtml);

      document.getElementById('btn-add-email-cancel').addEventListener('click', async () => {
        await renderConnectedAccounts();
      });

      let pendingEmail = null;
      let awaitingCode = false;
      // Held in memory for the few seconds between requesting a code and
      // entering it, then submitted with the code. It used to be sent in
      // step 1 and parked in profiles.pending_email_password as plaintext —
      // where it also survived indefinitely if the user never finished.
      let pendingPassword = null;

      document.getElementById('btn-add-email-save').addEventListener('click', async () => {
        const emailInput = document.getElementById('add-email-input');
        const pwInput    = document.getElementById('add-email-password');
        const codeInput  = document.getElementById('add-email-code');
        const codeGroup  = document.getElementById('add-email-code-group');
        const saveBtn    = document.getElementById('btn-add-email-save');
        const errEl      = document.getElementById('add-email-error');
        const succEl     = document.getElementById('add-email-success');
        errEl.style.display = 'none'; succEl.style.display = 'none';

        const { data: { session } } = await supabase.auth.getSession();
        if (!session) { errEl.textContent = 'You are not logged in.'; errEl.style.display = 'block'; return; }

        if (!awaitingCode) {
          // Step 1: validate + request a verification code
          const email    = emailInput.value.trim();
          const password = pwInput.value;

          if (!email) { errEl.textContent = 'Please enter an email address.'; errEl.style.display = 'block'; return; }
          if (password.length < 8) { errEl.textContent = 'Password must be at least 8 characters.'; errEl.style.display = 'block'; return; }
          if (!/[A-Z]/.test(password)) { errEl.textContent = 'Password must contain at least one uppercase letter.'; errEl.style.display = 'block'; return; }
          if (!/[a-z]/.test(password)) { errEl.textContent = 'Password must contain at least one lowercase letter.'; errEl.style.display = 'block'; return; }

          saveBtn.disabled = true;
          const res = await fetch('https://hjaywokvgdzhvsoygctc.supabase.co/functions/v1/add-email-to-account', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
            body: JSON.stringify({ email }),
          });
          const json = await res.json();
          saveBtn.disabled = false;
          if (!res.ok) { errEl.textContent = json.error || 'Unknown error'; errEl.style.display = 'block'; return; }

          if (json.confirmed) {
            succEl.textContent = 'Email linked successfully. You can now sign in with email and password.';
            succEl.style.display = 'block';
            saveBtn.disabled = true;
            setTimeout(() => { window.location.reload(); }, 1200);
            return;
          }

          // Step 2: switch the form into "enter the code" mode
          pendingEmail = email;
          pendingPassword = password;
          awaitingCode = true;
          emailInput.disabled = true;
          pwInput.disabled = true;
          codeGroup.style.display = '';
          saveBtn.textContent = 'Verify Code';
          succEl.textContent = 'Code sent — check the inbox for ' + email + '.';
          succEl.style.display = 'block';
          codeInput.focus();
          return;
        }

        // Step 2: verify the code
        const code = codeInput.value.trim();
        if (!/^\d{6}$/.test(code)) { errEl.textContent = 'Enter the 6-digit code from your email.'; errEl.style.display = 'block'; return; }

        saveBtn.disabled = true;
        const res = await fetch('https://hjaywokvgdzhvsoygctc.supabase.co/functions/v1/verify-email-code', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
          body: JSON.stringify({ code, password: pendingPassword }),
        });
        const json = await res.json();
        saveBtn.disabled = false;
        if (!res.ok) { errEl.textContent = json.error || 'Unknown error'; errEl.style.display = 'block'; return; }

        pendingPassword = null;
        succEl.textContent = 'Email linked successfully. You can now sign in with email and password.';
        succEl.style.display = 'block';
        saveBtn.disabled = true;
        setTimeout(() => { window.location.reload(); }, 1200);
      });
    });
  }
}

function renderMinecraft() {
  const badge = document.getElementById('mc-badge');
  const body  = document.getElementById('mc-body');

  // Minecraft verification only exists after payment. Before that the
  // server is locked and there is nothing to link yet, so the section
  // shows the locked message (with a link to the shop) instead of the
  // name entry or the verify code. A member whose membership lapsed
  // keeps their linked name on the profile, but the section stays locked
  // until they renew — the join gate blocks them either way.
  if (!hasPaidMembership()) {
    const linked = !!(_profile.minecraft_username || _profile.minecraft_bedrock_username);
    badge.textContent = 'Locked';
    badge.className = 'account-section-badge badge-unlinked';
    body.innerHTML = linked
      ? `<p class="mc-unverified-note">Your Minecraft account is linked. The server is free to play right now; renew when membership returns to keep member access.</p>
         <a class="btn btn-primary" href="shop.html" style="text-decoration:none;display:inline-block;">Renew membership — $12/yr</a>`
      : `<p class="mc-unverified-note">Minecraft verification returns with membership. The server is free to play right now — no verification needed. When membership returns, come back here to link your Minecraft name and get your in-game verify code.</p>
         <a class="btn btn-primary" href="shop.html" style="text-decoration:none;display:inline-block;">Join Now — $12/yr</a>`;
    return;
  }

  const javaVerified = _profile.minecraft_verified && _profile.minecraft_username;
  const bedrockLinked = !!_profile.minecraft_bedrock_username;
  const bedrockVerified = bedrockLinked && _profile.minecraft_bedrock_verified;

  if (javaVerified && (!bedrockLinked || bedrockVerified)) {
    badge.textContent = 'Verified';
    badge.className = 'account-section-badge badge-verified';
    body.innerHTML = `
      <div class="mc-status-row">
        <div class="connected-provider-icon icon-minecraft" style="width:32px;height:32px;border-radius:6px;">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="18" height="18" rx="2"/></svg>
        </div>
        <div class="mc-username-display">${escapeHtml(_profile.minecraft_username)}</div>
      </div>
      ${bedrockLinked ? `<div class="mc-status-row" style="margin-top:6px;">
        <div class="connected-provider-icon icon-minecraft" style="width:32px;height:32px;border-radius:6px;">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="18" height="18" rx="2"/></svg>
        </div>
        <div class="mc-username-display">${escapeHtml(_profile.minecraft_bedrock_username)}</div>
      </div>` : ''}
      <p class="form-hint">Your Minecraft account is verified.</p>
      <button class="btn btn-danger" id="btn-remove-mc" style="margin-top:8px;">Remove Verification</button>
      <div class="form-error" id="mc-remove-error" style="margin-top:8px;"></div>`;
    document.getElementById('btn-remove-mc').addEventListener('click', async () => {
      if (!(await mcaConfirm({ title: 'Remove verification?', message: 'Remove your Minecraft verification? You will need to re-verify in-game.', confirmText: 'Remove', danger: true }))) return;
      const errEl = document.getElementById('mc-remove-error');
      // Same unlink_minecraft() RPC as the pending-state button: a direct
      // profiles update is rejected by the guard trigger and cannot clear
      // the UUID columns (VER-M3).
      const { error } = await supabase.rpc('unlink_minecraft');
      if (error) { errEl.textContent = 'Error: ' + error.message; errEl.style.display = 'block'; return; }
      _profile.minecraft_username = null;
      _profile.minecraft_verified = false;
      _profile.minecraft_bedrock_username = null;
      _profile.minecraft_bedrock_verified = false;
      _profile.minecraft_uuid = null;
      _profile.minecraft_bedrock_uuid = null;
      _verifyCode = null;
      renderMinecraft();
    });
    return;
  }

  // Java is verified but Bedrock is linked and still pending: the member
  // can already play on Java, and needs a code to finish Bedrock in-game.
  if (javaVerified && bedrockLinked && !bedrockVerified) {
    badge.textContent = 'Pending';
    badge.className = 'account-section-badge badge-pending';
    body.innerHTML = `
      <p class="mc-unverified-note">Java <strong>${escapeHtml(_profile.minecraft_username)}</strong> is verified. Bedrock <strong>${escapeHtml(_profile.minecraft_bedrock_username)}</strong> is pending verification.</p>
      ${renderVerifyCodeSection()}`;
    bindCodeButtons(body);
    return;
  }

  if (_profile.minecraft_username && !_profile.minecraft_verified) {
    badge.textContent = 'Pending';
    badge.className = 'account-section-badge badge-pending';
    body.innerHTML = `
      <p class="mc-unverified-note">Username <strong>${escapeHtml(_profile.minecraft_username)}</strong> is pending verification.</p>
      ${renderVerifyCodeSection()}`;
    bindCodeButtons(body);
    return;
  }

  badge.textContent = 'Unlinked';
  badge.className = 'account-section-badge badge-unlinked';
  body.innerHTML = `
    <p class="mc-unverified-note">Link your Minecraft account to prove membership on the MCA server.</p>
    <div class="form-group">
      <label class="form-label" for="field-mc-username">Minecraft Username</label>
      <input type="text" id="field-mc-username" class="form-input" placeholder="YourMinecraftName">
      <div class="form-hint">This field is case-sensitive.</div>
    </div>
    <div class="form-group">
      <label class="form-label">Which version do you play?</label>
      <label style="display:block;font-weight:400;margin:6px 0;"><input type="checkbox" id="field-mc-java"> Java Edition</label>
      <label style="display:block;font-weight:400;margin:6px 0;"><input type="checkbox" id="field-mc-bedrock"> Bedrock Edition <span style="color:#666">(Console, Mobile, PC)</span></label>
    </div>
    <div class="form-group" id="mc-bedrock-name-row" style="display:none;">
      <label class="form-label" for="field-mc-bedrock-username">Bedrock Username</label>
      <input type="text" id="field-mc-bedrock-username" class="form-input" placeholder="YourMinecraftName">
      <div class="form-hint">Same as your Java name? Just leave it as is. Different? Type your Bedrock name here. We add the <strong>.</strong> for you.</div>
    </div>
    <div class="form-error" id="mc-error"></div>
    <button class="btn btn-primary" id="btn-submit-mc">Continue to Verification</button>`;

  // Keep the Bedrock box in sync with the Java name until the user edits
  // it themselves (meaning it's a different name).
  let mcBedrockEdited = false;
  const mcUsernameEl = document.getElementById('field-mc-username');
  const mcJavaEl = document.getElementById('field-mc-java');
  const mcBedrockEl = document.getElementById('field-mc-bedrock');
  const mcBedrockRow = document.getElementById('mc-bedrock-name-row');
  const mcBedrockNameEl = document.getElementById('field-mc-bedrock-username');
  const mcSyncBedrock = () => {
    const both = mcJavaEl.checked && mcBedrockEl.checked;
    mcBedrockRow.style.display = both ? '' : 'none';
    if (!both) { mcBedrockEdited = false; mcBedrockNameEl.value = ''; return; }
    if (!mcBedrockEdited) mcBedrockNameEl.value = mcUsernameEl.value.trim();
  };
  mcBedrockNameEl.addEventListener('input', () => { mcBedrockEdited = true; });
  [mcUsernameEl, mcJavaEl, mcBedrockEl].forEach(el => {
    el.addEventListener('input', mcSyncBedrock);
    el.addEventListener('change', mcSyncBedrock);
  });

  // Pre-check the versions from the How-you-play path picked during
  // onboarding (localStorage now — sessionStorage is only a fallback
  // for paths saved before item 14 moved it), if there is one. The
  // member can still change the boxes here; this just saves them
  // re-picking. No path saved means both start unchecked and the member
  // picks.
  let savedPath = null;
  try { savedPath = localStorage.getItem('mca_onboard_path') || sessionStorage.getItem('mca_onboard_path'); } catch (e) {}
  if (savedPath === 'java' || savedPath === 'both') mcJavaEl.checked = true;
  if (savedPath === 'bedrock' || savedPath === 'both') mcBedrockEl.checked = true;
  mcSyncBedrock();

  document.getElementById('btn-submit-mc').addEventListener('click', async () => {
    const username = mcUsernameEl.value.trim();
    const javaChecked = mcJavaEl.checked;
    const bedrockChecked = mcBedrockEl.checked;
    const errEl = document.getElementById('mc-error');
    errEl.style.display = 'none';
    if (!username) { errEl.textContent = 'Enter your Minecraft username.'; errEl.style.display = 'block'; return; }
    if (!javaChecked && !bedrockChecked) { errEl.textContent = 'Pick at least one version (Java and/or Bedrock).'; errEl.style.display = 'block'; return; }

    // Primary username stored on the profile: the Java name when Java is
    // picked, otherwise the Bedrock name with the Floodgate dot prefix
    // added automatically (Bedrock players show up in-game as ".Name").
    // When both are picked, the Bedrock name is stored separately.
    const bedrockName = bedrockChecked
      ? (javaChecked ? mcBedrockNameEl.value.trim() : username)
      : '';
    if (bedrockChecked && !bedrockName) { errEl.textContent = 'Enter your Bedrock username.'; errEl.style.display = 'block'; return; }
    const primaryUsername = javaChecked ? username : '.' + bedrockName;
    const bedrockUsername = bedrockChecked ? '.' + bedrockName : null;

    // Check if either username is already linked to another account.
    // (Client-side convenience only — the database unique indexes are the
    // real enforcement, so a direct API call can't bypass this.)
    const { data: existing } = await supabase
      .from('profiles')
      .select('id')
      .ilike('minecraft_username', likeEscape(primaryUsername))
      .neq('id', _user.id)
      .maybeSingle();
    if (existing) {
      errEl.textContent = `"${primaryUsername}" is already linked to another account. If this is your username, contact an admin.`;
      errEl.style.display = 'block';
      return;
    }
    if (bedrockUsername) {
      const { data: existingBedrock } = await supabase
        .from('profiles')
        .select('id')
        .ilike('minecraft_bedrock_username', likeEscape(bedrockUsername))
        .neq('id', _user.id)
        .maybeSingle();
      if (existingBedrock) {
        errEl.textContent = `"${bedrockUsername}" is already linked to another account. If this is your username, contact an admin.`;
        errEl.style.display = 'block';
        return;
      }
    }

    const { error } = await supabase.from('profiles').update({
      minecraft_username: primaryUsername,
      minecraft_bedrock_username: bedrockUsername,
    }).eq('id', _user.id);
    if (error) {
    errEl.textContent = /profiles_display_name_length_check/i.test(error.message || '')
      ? 'Display name must be 40 characters or fewer.'
      : error.message;
    errEl.style.display = 'block'; return;
  }
    _profile.minecraft_username = primaryUsername;
    _profile.minecraft_bedrock_username = bedrockUsername;
    renderMinecraft();
  });
}

function renderVerifyCodeSection() {
  if (!_verifyCode) _verifyCode = generateCode();
  return `
    <div style="border-top:1px solid var(--border);padding-top:1.25rem;margin-top:0.25rem;">
      <p class="mc-unverified-note">Your Minecraft verification code — run this command in-game on the MCA server to verify your account:</p>
      <div class="mc-code-box">
        <code class="mc-code-command" style="margin:0;flex:1;">/mcaverify ${_verifyCode}</code>
        <button class="btn-copy" id="btn-copy-code">Copy</button>
      </div>
      <p class="form-hint">The code expires after 10 minutes. If it expires, refresh the page to generate a new one.</p>
      <div style="margin-top:1rem;display:flex;gap:10px;flex-wrap:wrap;">
        <button class="btn btn-primary" id="btn-check-mc">Check Verification Status</button>
        <button class="btn btn-outline" id="btn-regen-code">Generate New Code</button>
        <button class="btn btn-danger" id="btn-unlink-mc">Unlink Username</button>
      </div>
      <div class="form-error" id="mc-verify-error" style="margin-top:8px;"></div>
      <div class="form-success" id="mc-verify-success" style="margin-top:8px;"></div>
    </div>`;
}

function bindCodeButtons(body) {
  body.querySelector('#btn-copy-code')?.addEventListener('click', function() {
    navigator.clipboard.writeText(`/mcaverify ${_verifyCode}`).catch(() => {});
    window.mcaSetButtonLabel?.(this, 'Copied!');
    this.classList.add('copied');
    setTimeout(() => { window.mcaSetButtonLabel?.(this, 'Copy'); this.classList.remove('copied'); }, 2000);
  });
  body.querySelector('#btn-regen-code')?.addEventListener('click', () => {
    _verifyCode = generateCode();
    renderMinecraft();
  });
  body.querySelector('#btn-check-mc')?.addEventListener('click', async () => {
    const successEl = document.getElementById('mc-verify-success');
    const errorEl = document.getElementById('mc-verify-error');
    successEl.style.display = 'none';
    errorEl.style.display = 'none';
    await loadProfile();
    if (_profile.minecraft_verified) {
      _verifyCode = null;
      renderMinecraft();
      return;
    }
    errorEl.textContent = 'Not verified yet. Run the command in-game, then check again.';
    errorEl.style.display = 'block';
  });
  body.querySelector('#btn-unlink-mc')?.addEventListener('click', async () => {
    if (!(await mcaConfirm({ title: 'Remove username?', message: 'Remove your Minecraft username? You will need to re-verify.', confirmText: 'Remove', danger: true }))) return;
    const errorEl = document.getElementById('mc-verify-error');
    // Unlink through the unlink_minecraft() RPC, not a direct profiles
    // update: the UUID columns have no client UPDATE grant and
    // profiles_guard_columns() rejects client-path UUID writes, so a
    // direct update cannot clear them (VER-M3). The RPC nulls both
    // usernames, both verified flags, both UUIDs, and the verify code.
    const { error } = await supabase.rpc('unlink_minecraft');
    if (error) {
      if (errorEl) {
        errorEl.textContent = 'Could not unlink: ' + error.message;
        errorEl.style.display = 'block';
      }
      return;
    }
    _profile.minecraft_username = null;
    _profile.minecraft_verified = false;
    _profile.minecraft_bedrock_username = null;
    _profile.minecraft_bedrock_verified = false;
    _profile.minecraft_uuid = null;
    _profile.minecraft_bedrock_uuid = null;
    _verifyCode = null;
    renderMinecraft();
  });
}

function generateCode() {
  // This code is what proves to the in-game plugin that the person running
  // /mcaverify owns this website account, so it needs a real CSPRNG —
  // Math.random() is an xorshift128+ stream whose future output can be
  // recovered from a few observed values. The alphabet is 32 characters and
  // 256 is a multiple of 32, so masking a random byte stays unbiased.
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[bytes[i] % chars.length];
  // Stored through set_mc_verify_code(): the server checks the format and
  // uniqueness and sets the 10-minute expiry itself (a direct profiles write of
  // these columns is refused).
  supabase.rpc('set_mc_verify_code', { p_code: code }).then(({ error }) => {
    if (error) console.warn('Could not store verify code:', error.message);
  });
  return code;
}

// ── Two-Factor Authentication ─────────────────────────────────
async function render2FA() {
  const badge = document.getElementById('twofa-badge');
  const body  = document.getElementById('twofa-body');
  if (!badge || !body) return;

  let factors = [];
  try {
    const { data } = await supabase.auth.mfa.listFactors();
    factors = (data?.totp || []).filter(f => f.status === 'verified');
  } catch(e) {}

  const isEnabled = factors.length > 0;

  if (isEnabled) {
    badge.textContent = 'Enabled';
    badge.className = 'account-section-badge badge-verified';
    body.innerHTML = `
      <div class="twofa-status-row">
        <div class="twofa-status-icon twofa-enabled-icon">🔒</div>
        <div>
          <div class="twofa-status-label">Authenticator app active</div>
          <div class="twofa-status-sub">Your account is protected with a time-based one-time password.</div>
        </div>
      </div>
      <div class="form-error" id="twofa-disable-error" style="display:none;margin-bottom:8px;"></div>
      <button class="btn btn-danger" id="btn-disable-2fa">Remove 2FA</button>`;

    document.getElementById('btn-disable-2fa').addEventListener('click', async () => {
      if (!confirm('Remove two-factor authentication? Your account will only be protected by your password.')) return;
      const btn = document.getElementById('btn-disable-2fa');
      const errEl = document.getElementById('twofa-disable-error');
      btn.disabled = true; btn.textContent = 'Removing…';
      try {
        for (const f of factors) {
          const { error } = await supabase.auth.mfa.unenroll({ factorId: f.id });
          if (error) throw error;
        }
        await render2FA();
      } catch(e) {
        errEl.textContent = e.message || 'Could not remove 2FA.';
        errEl.style.display = 'block';
        btn.disabled = false; btn.textContent = 'Remove 2FA';
      }
    });
  } else {
    badge.textContent = 'Disabled';
    badge.className = 'account-section-badge badge-unlinked';
    body.innerHTML = `
      <div class="twofa-status-row">
        <div class="twofa-status-icon twofa-disabled-icon">🔓</div>
        <div>
          <div class="twofa-status-label">Not enabled</div>
          <div class="twofa-status-sub">Add an authenticator app for extra account security.</div>
        </div>
      </div>
      <div class="form-error" id="twofa-setup-error" style="display:none;margin-bottom:8px;"></div>
      <div id="twofa-setup-area"></div>
      <button class="btn btn-primary" id="btn-enable-2fa">Set Up Authenticator</button>`;

    document.getElementById('btn-enable-2fa').addEventListener('click', async () => {
      const btn = document.getElementById('btn-enable-2fa');
      const errEl = document.getElementById('twofa-setup-error');
      const setupArea = document.getElementById('twofa-setup-area');
      btn.disabled = true; btn.textContent = 'Loading…';
      errEl.style.display = 'none';

      try {
        const { data: userData } = await supabase.auth.getUser();
        const accountName = userData?.user?.user_metadata?.full_name || userData?.user?.user_metadata?.custom_username || userData?.user?.email || userData?.user?.id || 'MCA Account';
        const { data, error } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Authenticator App', issuer: 'Minecraft Club of America', accountName });
        if (error) throw error;

        const { id: factorId, totp } = data;
        btn.style.display = 'none';

        setupArea.innerHTML = `
          <div class="twofa-setup-steps">
            <ol>
              <li>Open your authenticator app (Google Authenticator, Authy, etc.).</li>
              <li>Scan the QR code below, or enter the key manually.</li>
              <li>Enter the 6-digit code your app shows to confirm setup.</li>
            </ol>
          </div>
          <div class="twofa-qr-wrap">
            <canvas id="twofa-qr-canvas" style="border:1px solid var(--border);border-radius:4px;width:180px;height:180px;"></canvas>
          </div>
          <div style="font-size:11px;color:var(--muted);text-align:center;margin-bottom:8px;">Or enter manually:</div>
          <div class="twofa-secret-box">${totp.secret}</div>
          <div class="form-group">
            <label class="form-label" for="twofa-verify-code">Verification Code</label>
            <input type="text" id="twofa-verify-code" class="form-input" placeholder="123456" inputmode="numeric" maxlength="6" autocomplete="one-time-code">
            <div class="form-hint">Enter the 6-digit code from your authenticator app.</div>
          </div>
          <div class="form-error" id="twofa-verify-error" style="display:none;margin-bottom:8px;"></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-primary" id="btn-verify-2fa">Verify & Enable</button>
            <button class="btn btn-outline" id="btn-cancel-2fa">Cancel</button>
          </div>`;
        // Generate QR code client-side from the TOTP URI
        QRCode.toCanvas(document.getElementById('twofa-qr-canvas'), totp.uri, { width: 180, margin: 1 }, () => {});

        document.getElementById('btn-verify-2fa').addEventListener('click', async () => {
          const code = document.getElementById('twofa-verify-code').value.trim();
          const vErrEl = document.getElementById('twofa-verify-error');
          const vBtn = document.getElementById('btn-verify-2fa');
          vErrEl.style.display = 'none';
          if (!/^\d{6}$/.test(code)) {
            vErrEl.textContent = 'Enter the 6-digit code from your app.';
            vErrEl.style.display = 'block'; return;
          }
          vBtn.disabled = true; vBtn.textContent = 'Verifying…';
          const { data: challengeData, error: challengeErr } = await supabase.auth.mfa.challenge({ factorId });
          if (challengeErr) {
            vErrEl.textContent = challengeErr.message || 'Challenge failed.';
            vErrEl.style.display = 'block';
            vBtn.disabled = false; vBtn.textContent = 'Verify & Enable'; return;
          }
          const { error: verifyErr } = await supabase.auth.mfa.verify({ factorId, challengeId: challengeData.id, code });
          if (verifyErr) {
            vErrEl.textContent = verifyErr.message || 'Invalid code. Try again.';
            vErrEl.style.display = 'block';
            vBtn.disabled = false; vBtn.textContent = 'Verify & Enable'; return;
          }
          await render2FA();
        });

        document.getElementById('btn-cancel-2fa').addEventListener('click', async () => {
          await supabase.auth.mfa.unenroll({ factorId }).catch(() => {});
          await render2FA();
        });

        document.getElementById('twofa-verify-code').addEventListener('keydown', e => {
          if (e.key === 'Enter') document.getElementById('btn-verify-2fa').click();
        });

      } catch(e) {
        errEl.textContent = e.message || e.error_description || e.msg || (typeof e === 'object' ? JSON.stringify(e) : String(e)) || 'Could not start 2FA setup.';
        errEl.style.display = 'block';
        btn.disabled = false; btn.textContent = 'Set Up Authenticator';
      }
    });
  }
}


document.getElementById('field-news-opt-in').addEventListener('change', async (e) => {
  const checkbox = e.target;
  const errEl = document.getElementById('news-opt-in-error');
  errEl.style.display = 'none';
  const newVal = checkbox.checked;
  checkbox.disabled = true;
  const { error } = await supabase
    .from('profiles')
    .update({ news_email_opt_in: newVal })
    .eq('id', _user.id);
  checkbox.disabled = false;
  if (error) {
    checkbox.checked = !newVal; // revert
    errEl.textContent = 'Failed to save preference: ' + error.message;
    errEl.style.display = 'block';
  } else {
    _profile.news_email_opt_in = newVal;
  }
});

// Task assignment emails only mean something to people who can reach the
// Tasks board, so the toggle stays hidden for everyone else. Mirrors
// resolveAccess() in tasks.html: any task permission (admin/owner already
// carry can_manage_tasks via roles.permissions, so no separate check needed).
async function revealTaskEmailPref() {
  let allowed = false;
  try {
    const [{ data: manage }, { data: checkoff }, { data: test }] = await Promise.all([
      supabase.rpc('user_has_permission', { perm: 'can_manage_tasks' }),
      supabase.rpc('user_has_permission', { perm: 'can_check_off_tasks' }),
      supabase.rpc('user_has_permission', { perm: 'can_test_tasks' }),
    ]);
    allowed = manage === true || checkoff === true || test === true;
  } catch {}
  document.getElementById('pref-task').style.display = allowed ? '' : 'none';
}

document.getElementById('field-task-opt-in').addEventListener('change', async (e) => {
  const checkbox = e.target;
  const errEl = document.getElementById('task-opt-in-error');
  errEl.style.display = 'none';
  const newVal = checkbox.checked;
  checkbox.disabled = true;
  const { error } = await supabase
    .from('profiles')
    .update({ task_email_opt_in: newVal })
    .eq('id', _user.id);
  checkbox.disabled = false;
  if (error) {
    checkbox.checked = !newVal; // revert
    errEl.textContent = 'Failed to save preference: ' + error.message;
    errEl.style.display = 'block';
  } else {
    _profile.task_email_opt_in = newVal;
  }
});

document.getElementById('btn-save-profile').addEventListener('click', async () => {
  const display_name = document.getElementById('field-display-name').value.trim();
  const username     = document.getElementById('field-username').value.trim();
  const errEl  = document.getElementById('profile-error');
  const succEl = document.getElementById('profile-success');
  errEl.style.display = 'none'; succEl.style.display = 'none';

  if (Array.from(display_name).length > 40) {
    errEl.textContent = 'Display name must be 40 characters or fewer.';
    errEl.style.display = 'block'; return;
  }

  // Validate username format
  if (username && !/^[a-zA-Z0-9_]{3,32}$/.test(username)) {
    errEl.textContent = 'Username must be 3–32 characters and can only contain letters, numbers, and underscores.';
    errEl.style.display = 'block'; return;
  }

  // Check for duplicate username (only if changed)
  if (username && username !== _profile.username) {
    const { data: existing } = await supabase
      .from('profiles').select('id').ilike('username', likeEscape(username)).neq('id', _user.id).maybeSingle();
    if (existing) {
      errEl.textContent = `"${username}" is already taken. Please choose a different username.`;
      errEl.style.display = 'block'; return;
    }
  }

  const directoryOptIn = document.getElementById('field-directory-opt-in').checked;
  // Item 19: optimistic concurrency — profile_version is bumped by a DB
  // trigger on every profiles update, so saving with a stale version
  // matches zero rows instead of silently overwriting another device's
  // edit. The client never writes profile_version itself; maybeSingle()
  // (not single()) is what makes zero rows a clean no-error null.
  const saveProfile = async (version) => {
    // Pre-migration fallback: no profile_version column yet (version is
    // null when loadProfile fell back) — plain update with no concurrency
    // match; the check activates itself once the migration lands.
    if (version == null) {
      return supabase.from('profiles')
        .update({ display_name, username, public_listing_opt_in: directoryOptIn })
        .eq('id', _user.id)
        .select('id')
        .maybeSingle();
    }
    return supabase.from('profiles')
      .update({ display_name, username, public_listing_opt_in: directoryOptIn })
      .eq('id', _user.id)
      .eq('profile_version', version ?? 0)
      .select('profile_version')
      .maybeSingle();
  };
  let { data: saved, error } = await saveProfile(_profile.profile_version);
  if (!error && !saved) {
    // Zero rows: the profile changed since this page loaded. Reload and
    // compare — if only the version moved (e.g. an email toggle or an
    // unlink on this same page bumped it), the fields being saved are
    // untouched and one retry with the fresh version is safe. If the
    // fields themselves changed, stop and show the current values.
    await loadProfile();
    if ((_profile.display_name || '') === display_name
      && (_profile.username || '') === username
      && !!_profile.public_listing_opt_in === directoryOptIn) {
      ({ data: saved, error } = await saveProfile(_profile.profile_version));
    }
    if (!error && !saved) {
      document.getElementById('field-display-name').value = _profile.display_name || '';
      document.getElementById('field-username').value = _profile.username || '';
      document.getElementById('field-directory-opt-in').checked = !!_profile.public_listing_opt_in;
      document.getElementById('account-hero-name').textContent = _profile.display_name || _profile.username || _user.email?.split('@')[0];
      errEl.textContent = 'This profile was changed on another device. The current values are shown above — review them and save again if you still want your changes.';
      errEl.style.display = 'block'; return;
    }
  }
  if (error) { errEl.textContent = error.message; errEl.style.display = 'block'; return; }
  _profile.display_name = display_name;
  _profile.username = username;
  _profile.public_listing_opt_in = directoryOptIn;
  if (saved && saved.profile_version != null) _profile.profile_version = saved.profile_version;
  document.getElementById('account-hero-name').textContent = display_name || username || _user.email?.split('@')[0];
  succEl.textContent = 'Saved.'; succEl.style.display = 'block';
  setTimeout(() => succEl.style.display = 'none', 3000);
});

// ── Sign out of all devices (item 19) ───────────────────────────
// Global sign-out revokes every refresh token on every device, not
// just this browser. Confirm first — it signs the member out of their
// phone and any other session too — then back to the login page.
document.getElementById('btn-sign-out-all').addEventListener('click', async () => {
  if (!confirm('Sign out of all devices? This will sign you out everywhere, including your phone and any other browser.')) return;
  await signOutGlobal();
  window.location.replace('login.html');
});

// ── Password change ───────────────────────────────────────────
document.getElementById('btn-change-password').addEventListener('click', async () => {
  const curPass  = document.getElementById('field-current-password').value;
  const newPass  = document.getElementById('field-new-password').value;
  const confPass = document.getElementById('field-confirm-password').value;
  const twofaCode = document.getElementById('field-password-2fa').value.trim();
  const errEl    = document.getElementById('password-error');
  const succEl   = document.getElementById('password-success');
  const submitBtn = document.getElementById('btn-change-password');
  errEl.style.display = 'none'; succEl.style.display = 'none';

  // Current password is required for a normal in-session change. During a
  // recovery session the user doesn't have it (that's why they're here), so
  // this check is skipped — see the display toggle in renderPage().
  const requireCurrentPassword = document.getElementById('current-password-group').style.display !== 'none';
  if (requireCurrentPassword && !curPass) {
    errEl.textContent = 'Enter your current password.'; errEl.style.display = 'block'; return;
  }

  if (newPass.length < 8) {
    errEl.textContent = 'Password must be at least 8 characters.'; errEl.style.display = 'block'; return;
  }
  if (!/[A-Z]/.test(newPass)) {
    errEl.textContent = 'Password must contain at least one uppercase letter.'; errEl.style.display = 'block'; return;
  }
  if (!/[a-z]/.test(newPass)) {
    errEl.textContent = 'Password must contain at least one lowercase letter.'; errEl.style.display = 'block'; return;
  }
  if (newPass !== confPass) {
    errEl.textContent = 'Passwords do not match.'; errEl.style.display = 'block'; return;
  }
  if (_pwTotpFactorId && !/^\d{6}$/.test(twofaCode)) {
    errEl.textContent = 'Enter your 6-digit authenticator code.'; errEl.style.display = 'block'; return;
  }

  submitBtn.disabled = true; submitBtn.textContent = 'Verifying...';

  // Re-verify the current password before touching anything.
  if (requireCurrentPassword) {
    const { error: pwErr } = await supabase.auth.signInWithPassword({ email: _user.email, password: curPass });
    if (pwErr) {
      submitBtn.disabled = false; submitBtn.textContent = 'Update Password';
      errEl.textContent = 'Current password is incorrect.'; errEl.style.display = 'block'; return;
    }
  }

  // Re-verify a fresh 2FA code before touching anything, same as the delete-account flow.
  if (_pwTotpFactorId) {
    try {
      const { data: challenge, error: chErr } = await supabase.auth.mfa.challenge({ factorId: _pwTotpFactorId });
      if (chErr) throw chErr;
      const { error: verErr } = await supabase.auth.mfa.verify({ factorId: _pwTotpFactorId, challengeId: challenge.id, code: twofaCode });
      if (verErr) throw verErr;
    } catch(e) {
      submitBtn.disabled = false; submitBtn.textContent = 'Update Password';
      errEl.textContent = 'Invalid or expired authenticator code. Enter the current code from your app and try again.'; errEl.style.display = 'block'; return;
    }
  }

  const { error } = await supabase.auth.updateUser({ password: newPass });
  submitBtn.disabled = false; submitBtn.textContent = 'Update Password';
  if (error) { errEl.textContent = error.message; errEl.style.display = 'block'; return; }
  document.getElementById('field-current-password').value = '';
  document.getElementById('field-new-password').value = '';
  document.getElementById('field-confirm-password').value = '';
  document.getElementById('field-password-2fa').value = '';
  // Clear recovery token from URL
  if (_isRecoverySession) {
    history.replaceState(null, '', window.location.pathname);
    _isRecoverySession = false;
    document.querySelector('.recovery-banner')?.remove();
  }
  succEl.textContent = 'Password updated successfully.';
  succEl.style.display = 'block';
  setTimeout(() => succEl.style.display = 'none', 4000);
});

// ── Password reset ────────────────────────────────────────────
let _awaitingResetCode = false;
document.getElementById('btn-reset-password').addEventListener('click', async () => {
  const errEl     = document.getElementById('password-error');
  const succEl    = document.getElementById('password-success');
  const codeGroup = document.getElementById('reset-code-group');
  const codeInput = document.getElementById('reset-code-input');
  const resetBtn  = document.getElementById('btn-reset-password');
  errEl.style.display = 'none'; succEl.style.display = 'none';

  if (!_awaitingResetCode) {
    if (!_user.email) { errEl.textContent = 'No email address on this account.'; errEl.style.display = 'block'; return; }
    const res = await fetch(`${supabase.supabaseUrl}/functions/v1/request-password-reset`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'apikey': supabase.supabaseKey }, body: JSON.stringify({ email: _user.email }) });
    const json = await res.json();
    if (!res.ok || json.error) { errEl.textContent = json.error || 'Could not send code.'; errEl.style.display = 'block'; return; }
    _awaitingResetCode = true;
    codeGroup.style.display = '';
    resetBtn.textContent = 'Verify Code';
    succEl.textContent = 'Code sent — check the inbox for ' + _user.email + '.';
    succEl.style.display = 'block';
    codeInput.focus();
    return;
  }

  const code = codeInput.value.trim();
  if (!/^\d{6}$/.test(code)) { errEl.textContent = 'Enter the 6-digit code from your email.'; errEl.style.display = 'block'; return; }
  const vRes = await fetch(`${supabase.supabaseUrl}/functions/v1/verify-reset-code`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'apikey': supabase.supabaseKey }, body: JSON.stringify({ email: _user.email, code }) });
  const vJson = await vRes.json();
  if (!vRes.ok || vJson.error) { errEl.textContent = vJson.error || 'Invalid or expired code.'; errEl.style.display = 'block'; return; }
  if (vJson.access_token && vJson.refresh_token) await supabase.auth.setSession({ access_token: vJson.access_token, refresh_token: vJson.refresh_token });

  // Identity has now been proven via the emailed code, so the current-password
  // field (which the user may not remember) is no longer required.
  document.getElementById('current-password-group').style.display = 'none';

  succEl.textContent = 'Code verified — enter your new password above and click Update Password.';
  succEl.style.display = 'block';
  codeGroup.style.display = 'none';
  codeInput.value = '';
  resetBtn.textContent = 'Send Reset Email Instead';
  _awaitingResetCode = false;
});

// ── Sign out ──────────────────────────────────────────────────
document.getElementById('btn-sign-out').addEventListener('click', async () => {
  await signOut();
  window.location.replace('login.html');
});

// ── Delete account (scheduled, multi-factor re-verification, step-by-step) ──
// Steps are shown and verified ONE AT A TIME. Each one (password, 2FA,
// email code) is checked the moment "Continue" is clicked on that step,
// rather than being cached until a final submit — so a TOTP code doesn't
// sit around going stale while the person fills out the other fields.
let _delHasPassword = false;
let _delTotpFactorId = null;
let _delEmailCodeSent = false;
let _delSteps = [];
let _delStepIndex = 0;

const DEL_STEP_IDS = ['password', '2fa', 'email', 'confirm'];

function resetDeleteModal() {
  document.getElementById('del-password').value = '';
  document.getElementById('del-2fa-code').value = '';
  document.getElementById('del-email-code').value = '';
  document.getElementById('del-confirm-text').value = '';
  document.getElementById('del-error').style.display = 'none';
  document.getElementById('del-success').style.display = 'none';
  document.getElementById('del-email-code-wrap').style.display = 'none';
  document.getElementById('del-email-send-wrap').style.display = '';
  document.getElementById('del-submit').disabled = false;
  document.getElementById('del-submit').style.display = '';
  document.getElementById('del-back').style.display = 'none';
  document.getElementById('del-cancel').textContent = 'Cancel';
  _delEmailCodeSent = false;
  _delStepIndex = 0;
}

async function openDeleteModal() {
  resetDeleteModal();

  const identities = _user.identities || [];
  _delHasPassword = identities.some(i => i.provider === 'email');

  _delTotpFactorId = null;
  try {
    const { data } = await supabase.auth.mfa.listFactors();
    const verified = (data?.totp || []).filter(f => f.status === 'verified');
    if (verified.length) _delTotpFactorId = verified[0].id;
  } catch(e) {}

  // Only include the steps that apply to this account, in order.
  _delSteps = [];
  if (_delHasPassword) _delSteps.push('password');
  if (_delTotpFactorId) _delSteps.push('2fa');
  if (_user.email) _delSteps.push('email');
  _delSteps.push('confirm');

  document.getElementById('delete-modal').classList.remove('hidden');
  renderDeleteStep();
}

function renderDeleteStep() {
  document.getElementById('del-error').style.display = 'none';
  DEL_STEP_IDS.forEach(s => { document.getElementById('del-step-' + s).style.display = 'none'; });

  const stepId = _delSteps[_delStepIndex];
  document.getElementById('del-step-' + stepId).style.display = '';
  document.getElementById('del-step-progress').textContent = `Step ${_delStepIndex + 1} of ${_delSteps.length}`;
  document.getElementById('del-back').style.display = _delStepIndex > 0 ? '' : 'none';
  document.getElementById('del-submit').textContent = (stepId === 'confirm') ? 'Schedule Deletion' : 'Continue';

  if (stepId === 'password') document.getElementById('del-password').focus();
  else if (stepId === '2fa') document.getElementById('del-2fa-code').focus();
  else if (stepId === 'confirm') document.getElementById('del-confirm-text').focus();
}

function closeDeleteModal() {
  document.getElementById('delete-modal').classList.add('hidden');
}

document.getElementById('btn-delete-account').addEventListener('click', openDeleteModal);

document.getElementById('btn-deactivate-account').addEventListener('click', async () => {
  if (!(await mcaConfirm({ title: 'Deactivate account?', message: 'Deactivate your account? You\'ll be signed out, and signing back in reactivates it.', confirmText: 'Deactivate', danger: true }))) return;
  const btn = document.getElementById('btn-deactivate-account');
  btn.disabled = true; btn.textContent = 'Deactivating...';
  const { error } = await supabase.rpc('deactivate_own_account');
  if (error) {
    alert(error.message || 'Could not deactivate account.');
    btn.disabled = false; btn.textContent = 'Deactivate My Account';
    return;
  }
  await signOut();
  window.location.replace('login.html?deactivated=1');
});
document.getElementById('delete-modal-close').addEventListener('click', closeDeleteModal);
document.getElementById('del-cancel').addEventListener('click', closeDeleteModal);
document.getElementById('delete-modal').addEventListener('click', e => {
  if (e.target === document.getElementById('delete-modal')) closeDeleteModal();
});

document.getElementById('del-back').addEventListener('click', () => {
  if (_delStepIndex > 0) {
    _delStepIndex--;
    renderDeleteStep();
  }
});

document.getElementById('del-send-code').addEventListener('click', async () => {
  const btn = document.getElementById('del-send-code');
  const errEl = document.getElementById('del-error');
  errEl.style.display = 'none';
  btn.disabled = true; btn.textContent = 'Sending...';
  const res = await fetch(`${supabase.supabaseUrl}/functions/v1/request-password-reset`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'apikey': supabase.supabaseKey }, body: JSON.stringify({ email: _user.email }) });
  const json = await res.json();
  if (!res.ok || json.error) {
    errEl.textContent = json.error || 'Could not send code.';
    errEl.style.display = 'block';
    btn.disabled = false; btn.textContent = 'Send Code to My Email';
    return;
  }
  _delEmailCodeSent = true;
  document.getElementById('del-email-send-wrap').style.display = 'none';
  document.getElementById('del-email-code-wrap').style.display = '';
  document.getElementById('del-email-sent-hint').textContent = 'Code sent to ' + _user.email + ' — check your inbox.';
  document.getElementById('del-email-code').focus();
});

document.getElementById('del-submit').addEventListener('click', async () => {
  const errEl = document.getElementById('del-error');
  const succEl = document.getElementById('del-success');
  const submitBtn = document.getElementById('del-submit');
  errEl.style.display = 'none'; succEl.style.display = 'none';

  const stepId = _delSteps[_delStepIndex];

  // Step: password — verified immediately, right after it's typed.
  if (stepId === 'password') {
    const pw = document.getElementById('del-password').value;
    if (!pw) {
      errEl.textContent = 'Enter your password.'; errEl.style.display = 'block'; return;
    }
    submitBtn.disabled = true; submitBtn.textContent = 'Verifying...';
    const { error: pwErr } = await supabase.auth.signInWithPassword({ email: _user.email, password: pw });
    submitBtn.disabled = false; submitBtn.textContent = 'Continue';
    if (pwErr) {
      errEl.textContent = 'Incorrect password.'; errEl.style.display = 'block'; return;
    }
    _delStepIndex++; renderDeleteStep(); return;
  }

  // Step: 2FA — verified the instant Continue is clicked, so the code
  // that's on screen right now is the one actually checked.
  if (stepId === '2fa') {
    const code = document.getElementById('del-2fa-code').value.trim();
    if (!/^\d{6}$/.test(code)) {
      errEl.textContent = 'Enter your 6-digit authenticator code.'; errEl.style.display = 'block'; return;
    }
    submitBtn.disabled = true; submitBtn.textContent = 'Verifying...';
    try {
      const { data: challenge, error: chErr } = await supabase.auth.mfa.challenge({ factorId: _delTotpFactorId });
      if (chErr) throw chErr;
      const { error: verErr } = await supabase.auth.mfa.verify({ factorId: _delTotpFactorId, challengeId: challenge.id, code });
      if (verErr) throw verErr;
    } catch(e) {
      submitBtn.disabled = false; submitBtn.textContent = 'Continue';
      errEl.textContent = 'Invalid or expired authenticator code. Enter the current code from your app and try again.'; errEl.style.display = 'block'; return;
    }
    submitBtn.disabled = false; submitBtn.textContent = 'Continue';
    _delStepIndex++; renderDeleteStep(); return;
  }

  // Step: email code — verified right after entry, on its own step.
  if (stepId === 'email') {
    if (!_delEmailCodeSent) {
      errEl.textContent = 'Click "Send Code to My Email" and enter the code first.'; errEl.style.display = 'block'; return;
    }
    const emailCode = document.getElementById('del-email-code').value.trim();
    if (!/^\d{6}$/.test(emailCode)) {
      errEl.textContent = 'Enter the 6-digit code from your email.'; errEl.style.display = 'block'; return;
    }
    submitBtn.disabled = true; submitBtn.textContent = 'Verifying...';
    const vRes = await fetch(`${supabase.supabaseUrl}/functions/v1/verify-reset-code`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'apikey': supabase.supabaseKey }, body: JSON.stringify({ email: _user.email, code: emailCode }) });
    const vJson = await vRes.json();
    submitBtn.disabled = false; submitBtn.textContent = 'Continue';
    if (!vRes.ok || vJson.error) {
      errEl.textContent = 'Invalid or expired email code.'; errEl.style.display = 'block'; return;
    }
    _delStepIndex++; renderDeleteStep(); return;
  }

  // Final step: all prior factors already verified — just confirm + schedule.
  if (stepId === 'confirm') {
    const confirmText = document.getElementById('del-confirm-text').value.trim();
    if (confirmText !== 'DELETE') {
      errEl.textContent = 'Type DELETE (all caps) to confirm.'; errEl.style.display = 'block'; return;
    }

    submitBtn.disabled = true; submitBtn.textContent = 'Scheduling...';
    const { data: deleteAt, error } = await supabase.rpc('schedule_own_account_deletion');
    if (error) {
      errEl.textContent = error.message || 'Could not schedule deletion.'; errEl.style.display = 'block';
      submitBtn.disabled = false; submitBtn.textContent = 'Schedule Deletion'; return;
    }

    const dateStr = new Date(new Date(deleteAt).getTime()).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
    succEl.textContent = `Your account is scheduled for permanent deletion on ${dateStr}. You can cancel anytime before then by signing back in. Signing out now...`;
    succEl.style.display = 'block';
    submitBtn.style.display = 'none';
    document.getElementById('del-back').style.display = 'none';
    document.getElementById('del-cancel').textContent = 'Close';

    setTimeout(async () => {
      await signOut();
      window.location.replace('login.html?deletion_scheduled=1');
    }, 3500);
  }
});

// ── Contact Administrator ─────────────────────────────────────
let _myItems = {}; // thread_id -> [items]

function renderMsgAttachments(attachments) {
  // Same guard as the staff inbox: a malformed attachments value must not
  // throw and kill the whole message list.
  // Audit fix storage:stored-html-svg-inbox-link: attachment URLs are
  // rendered as TEXT LINKS ONLY, never auto-loaded as <img> — a
  // third-party URL that slipped past the allowlist (or a future
  // allowlist change) must not trigger a fetch, tracking pixel, or IP
  // leak just because staff opened the inbox. The URL itself is still
  // allowlisted by safeAttachmentUrl, so only the site's own storage
  // origin ever reaches an href.
  if (!Array.isArray(attachments) || !attachments.length) return '';
  return `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">
    ${attachments.filter(a => a && typeof a === 'object').map(a => {
      const url = safeAttachmentUrl(a.url);
      if (!url) return '';
      return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(a.name || 'attachment')}</a>`;
    }).join('')}
  </div>`;
}

async function uploadMsgAttachments(files) {
  // Images are optimized before upload (resized, converted, EXIF stripped);
  // non-images pass through unchanged.
  const optimizedFiles = [];
  for (const file of files) optimizedFiles.push(await optimizeImageFile(file));
  const uploaded = [];
  const uploadedPaths = [];
  for (const file of optimizedFiles) {
    const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
    // Stress-test 4: resilient upload — 30s timeout + one retry on network
    // errors. On failure, retract files uploaded earlier in this batch:
    // the message is never sent after this throws, so they would be orphaned.
    const makePath = () => `${_user.id}/${Date.now()}-${Math.random().toString(36).slice(2,8)}.${ext}`;
    let path;
    try {
      ({ path } = await uploadFileResilient('message-attachments', makePath, file));
    } catch (err) {
      await cleanupUploadedPaths('message-attachments', uploadedPaths);
      throw err;
    }
    uploadedPaths.push(path);
    const { data } = supabase.storage.from('message-attachments').getPublicUrl(path);
    uploaded.push({ url: data.publicUrl, name: file.name, size: file.size });
  }
  return uploaded;
}

// Renders local thumbnail previews of just-selected files (before upload),
// so the sender can confirm it's the right photo. Reused for the new-thread
// modal and, via event delegation, for the per-thread reply forms below.
function renderFilePreview(fileInput, previewEl) {
  if (!previewEl) return;
  previewEl.innerHTML = '';
  [...(fileInput.files || [])].forEach(f => {
    const url = URL.createObjectURL(f);
    previewEl.insertAdjacentHTML('beforeend', `<img src="${url}" alt="${escapeHtml(f.name)}" width="56" height="56" decoding="async" style="width:56px;height:56px;object-fit:cover;border-radius:5px;border:1px solid var(--border);">`);
  });
}
document.getElementById('contact-files').addEventListener('change', function() {
  renderFilePreview(this, document.getElementById('contact-files-preview'));
});

let _myMessages = [];
let _myExpandedThreads = new Set();

async function loadMyMessages() {
  const listEl = document.getElementById('my-messages-list');
  if (!listEl) return;
  const { data, error } = await supabase
    .from('admin_messages')
    .select('*')
    .eq('user_id', _user.id)
    .order('last_message_at', { ascending: false });
  if (error || !data || !data.length) { listEl.innerHTML = ''; return; }
  _myMessages = data;

  const threadIds = data.map(m => m.id);
  const { data: itemRows } = await supabase
    .from('admin_message_items')
    .select('*')
    .in('thread_id', threadIds)
    .order('created_at', { ascending: true });
  _myItems = {};
  (itemRows || []).forEach(it => { (_myItems[it.thread_id] ||= []).push(it); });

  renderMyMessages();

  const unreadThreadIds = data.filter(m => (_myItems[m.id] || []).some(it => it.sender_type === 'admin' && !it.read_by_user)).map(m => m.id);
  if (unreadThreadIds.length) {
    // One batch RPC instead of one serial round-trip per unread thread
    // (mark_threads_read_by_user, migration 20261223_perf_indexes.sql).
    // Until that migration is applied the RPC does not exist, so fall
    // back to the per-thread RPC with capped parallelism. Marking read
    // is best-effort either way: the list already rendered above.
    const { error: batchError } = await supabase.rpc('mark_threads_read_by_user', { p_thread_ids: unreadThreadIds });
    if (batchError) {
      const queue = [...unreadThreadIds];
      await Promise.all(Array.from({ length: Math.min(5, queue.length) }, async () => {
        while (queue.length) await supabase.rpc('mark_thread_read_by_user', { p_thread_id: queue.shift() });
      }));
    }
  }
}

window.toggleMyThreadExpand = (id) => {
  if (_myExpandedThreads.has(id)) _myExpandedThreads.delete(id);
  else _myExpandedThreads.add(id);
  renderMyMessages();
};
document.getElementById('my-messages-list')?.addEventListener('change', (e) => {
  if (e.target.matches('input[type="file"]')) {
    const id = e.target.id.replace('my-reply-file-', '');
    renderFilePreview(e.target, document.getElementById(`my-reply-preview-${id}`));
  }
});

function renderMyMessages() {
  const listEl = document.getElementById('my-messages-list');
  if (!listEl) return;
  listEl.innerHTML = _myMessages.map(m => { try {
    const items = _myItems[m.id] || [];
    const expanded = _myExpandedThreads.has(m.id);
    const lastItem = items[items.length - 1];
    const lastPreview = lastItem ? lastItem.body.slice(0, 80) + (lastItem.body.length > 80 ? '…' : '') : '';
    const lastTime = lastItem ? new Date(lastItem.created_at).toLocaleDateString(undefined, { month:'short', day:'numeric' }) : '';
    const itemsHtml = items.map(it => {
      const t = new Date(it.created_at).toLocaleDateString(undefined, { month:'short', day:'numeric', year:'numeric' });
      const adminLabel = it.sender_display_name ? `Admin Reply · ${it.sender_display_name}` : 'Admin Reply';
      return it.sender_type === 'admin' ? `
      <div style="margin-top:8px;padding:10px 12px;background:var(--bg);border-left:3px solid var(--blue);border-radius:4px;">
        <div style="font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--blue);margin-bottom:4px;">${escapeHtml(adminLabel)} · ${escapeHtml(t)}</div>
        <div style="font-size:13px;white-space:pre-wrap;">${escapeHtml(it.body)}</div>
        ${renderMsgAttachments(it.attachments)}
      </div>` : `
      <div style="margin-top:8px;font-size:13px;color:var(--mid);white-space:pre-wrap;">
        <div style="font-size:11px;color:var(--muted);margin-bottom:2px;">${escapeHtml(t)}</div>
        ${escapeHtml(it.body)}
        ${renderMsgAttachments(it.attachments)}
      </div>`;
    }).join('');
    const hasReply = items.some(it => it.sender_type === 'admin');
    return `<div style="border:1px solid var(--border);border-radius:6px;padding:12px 14px;margin-bottom:10px;">
      <div style="font-size:13px;font-weight:600;display:flex;align-items:center;gap:8px;cursor:pointer;" data-action="toggle-my-thread-expand" data-id="${m.id}" role="button" tabindex="0" aria-expanded="${expanded ? 'true' : 'false'}">
        <span style="flex:1;">${escapeHtml(m.subject)}</span>
        <span style="font-size:11px;color:var(--muted);font-weight:400;">${expanded ? '▲' : '▼'}</span>
      </div>
      ${expanded ? '' : `<div style="font-size:12px;color:var(--muted);margin-top:4px;cursor:pointer;" data-action="toggle-my-thread-expand" data-id="${m.id}" role="button" tabindex="0">${escapeHtml(lastPreview)} ${lastPreview ? '· ' + escapeHtml(lastTime) : ''}</div>`}
      ${expanded ? `
      ${itemsHtml}
      ${hasReply ? '' : '<div style="font-size:12px;color:var(--muted);margin-top:6px;font-style:italic;">Awaiting reply...</div>'}
      <div style="margin-top:10px;">
        <textarea class="form-input" id="my-reply-input-${m.id}" rows="2" placeholder="Add another message..." style="resize:vertical;min-height:50px;width:100%;box-sizing:border-box;font-size:13px;"></textarea>
        <input type="file" id="my-reply-file-${m.id}" accept="image/*" multiple style="font-size:11px;max-width:200px;margin-top:6px;display:block;">
        <div style="font-size:10px;color:var(--muted);margin-top:2px;">Photos up to 10 MB total. Photos are optimized on upload.</div>
        <div id="my-reply-preview-${m.id}" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;"></div>
        <button class="btn btn-outline btn-sm" style="margin-top:6px;" data-action="send-my-message-reply" data-id="${m.id}">Send</button>
      </div>` : ''}
    </div>`;
  } catch (err) {
    console.error('renderMyMessages: could not render thread', m && m.id, err);
    return `<div style="border:1px solid var(--border);border-radius:6px;padding:12px 14px;margin-bottom:10px;">This thread could not be displayed.</div>`;
  }
  }).join('');
}

window.sendMyMessageReply = async (id) => {
  const input = document.getElementById(`my-reply-input-${id}`);
  const fileInput = document.getElementById(`my-reply-file-${id}`);
  const body = input?.value.trim();
  const files = fileInput?.files ? [...fileInput.files] : [];
  if (!body && !files.length) return;
  const btn = input.parentElement.querySelector('.btn-outline');
  if (btn) { btn.disabled = true; btn.textContent = 'Sending...'; }

  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  if (totalBytes > 10 * 1024 * 1024) {
    alert('Attached photos exceed 10 MB total. Please remove some and try again.');
    if (btn) { btn.disabled = false; btn.textContent = 'Send'; }
    return;
  }
  let attachments = [];
  try {
    attachments = await uploadMsgAttachments(files);
  } catch (err) {
    alert('Photo upload failed: ' + err.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Send'; }
    return;
  }

  const { error } = await supabase.from('admin_message_items').insert({
    thread_id: id,
    sender_type: 'user',
    sender_id: _user.id,
    body,
    attachments,
  });
  if (error) {
    alert(error.message || 'Failed to send message.');
    if (btn) { btn.disabled = false; btn.textContent = 'Send'; }
    return;
  }
  loadMyMessages();
};

document.getElementById('btn-contact-admin').addEventListener('click', () => {
  document.getElementById('contact-modal').classList.remove('hidden');
  document.getElementById('contact-subject').focus();
});

// "Request Cancellation" opens the same staff-message form used for support
// requests, pre-filled so cancelling takes one click to send rather than
// requiring the member to know who to contact or what to say. This is a
// staff-handled request, not an instant cancellation: true self-serve
// cancellation lives in the Stripe billing portal ("Manage Billing"), and
// only if the portal configuration allows subscription cancellation.
function wireCancelMembershipButton() {
  const btn = document.getElementById('btn-cancel-membership');
  if (!btn) return;
  btn.addEventListener('click', () => {
    document.getElementById('contact-modal').classList.remove('hidden');
    document.getElementById('contact-subject').value = 'Cancel my membership';
    document.getElementById('contact-body').value = 'Please cancel my MCA membership so it does not renew. I understand I will keep access through the end of the period I already paid for.';
    document.getElementById('contact-char-count').textContent = document.getElementById('contact-body').value.length + ' / 2000';
    document.getElementById('contact-send').focus();
  });
}
function closeContactModal() {
  document.getElementById('contact-modal').classList.add('hidden');
  document.getElementById('contact-error').style.display = 'none';
  document.getElementById('contact-success').style.display = 'none';
  document.getElementById('contact-subject').value = '';
  document.getElementById('contact-body').value = '';
  document.getElementById('contact-files').value = '';
  document.getElementById('contact-files-preview').innerHTML = '';
  document.getElementById('contact-char-count').textContent = '0 / 2000';
  document.getElementById('contact-send').disabled = false;
}
document.getElementById('contact-modal-close').addEventListener('click', closeContactModal);
document.getElementById('contact-cancel').addEventListener('click', closeContactModal);
document.getElementById('contact-modal').addEventListener('click', e => {
  if (e.target === document.getElementById('contact-modal')) closeContactModal();
});
document.getElementById('contact-body').addEventListener('input', function() {
  document.getElementById('contact-char-count').textContent = `${this.value.length} / 2000`;
});
document.getElementById('contact-send').addEventListener('click', async () => {
  const subject = document.getElementById('contact-subject').value.trim();
  const body    = document.getElementById('contact-body').value.trim();
  const errEl   = document.getElementById('contact-error');
  const succEl  = document.getElementById('contact-success');
  errEl.style.display = 'none'; succEl.style.display = 'none';
  if (!subject) { errEl.textContent = 'Please enter a subject.'; errEl.style.display = 'block'; return; }
  const filesForCheck = [...(document.getElementById('contact-files').files || [])];
  if (!body && !filesForCheck.length) { errEl.textContent = 'Please enter a message or attach a photo.'; errEl.style.display = 'block'; return; }
  document.getElementById('contact-send').disabled = true;
  const files = filesForCheck;
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  if (totalBytes > 10 * 1024 * 1024) {
    errEl.textContent = 'Attached photos exceed 10 MB total. Please remove some and try again.';
    errEl.style.display = 'block';
    document.getElementById('contact-send').disabled = false;
    return;
  }
  let attachments = [];
  try {
    attachments = await uploadMsgAttachments(files);
  } catch (err) {
    errEl.textContent = 'Photo upload failed: ' + err.message;
    errEl.style.display = 'block';
    document.getElementById('contact-send').disabled = false;
    return;
  }
  const { error } = await supabase.rpc('create_admin_message_thread', { p_subject: subject, p_body: body, p_attachments: attachments });
  if (error) {
    errEl.textContent = error.message || 'Failed to send message.';
    errEl.style.display = 'block';
    document.getElementById('contact-send').disabled = false;
    return;
  }
  succEl.textContent = 'Message sent. An administrator will review it shortly.';
  succEl.style.display = 'block';
  document.getElementById('contact-subject').value = '';
  document.getElementById('contact-body').value = '';
  document.getElementById('contact-files').value = '';
  document.getElementById('contact-files-preview').innerHTML = '';
  loadMyMessages();
  setTimeout(closeContactModal, 2200);
});

init();
