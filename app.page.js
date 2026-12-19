import { supabase, signOut } from './supabase.js';
import {
  fmtMarks, fmtDate, fmtShares, fmtPrice, escapeHtml, loadMyAccounts, loadMyCompanyRoles, loadMyHoldings,
  showError, showSuccess, clearMessages
} from './economy.js';

// "My MCA" home page. Read-only summary of what the site already shows on
// economy.html and account.html, plus a display-name editor and an Admin
// shortcut. Nothing here decides what anyone may do: the economy_* RPCs,
// RLS and user_has_permission() do. A hidden button is a convenience only.

// ── Install-only gate ────────────────────────────────────────
// This page is meant to be used as an installed Home Screen app. Opened any
// other way (a normal browser tab), it shows how to install it and stops;
// nothing below runs, so no data is loaded.
function isInstalledApp() {
  return window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
}

function showInstallGuide() {
  const ua = navigator.userAgent || '';
  const iOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  const shareIcon = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="M8 7l4-4 4 4"/><path d="M5 11v9h14v-9"/></svg>';
  let steps;
  if (iOS) {
    steps = [
      'Open this page in <strong>Safari</strong>. If you are in another browser, use its Share menu or copy the link into Safari.',
      'Tap the <strong>Share</strong> button ' + shareIcon + ' in the toolbar.',
      'Scroll down and tap <strong>Add to Home Screen</strong>.',
      'Tap <strong>Add</strong>, then open <strong>MCA Home</strong> from your Home Screen.'
    ];
  } else if (android) {
    steps = [
      'Open this page in <strong>Chrome</strong>.',
      'Tap the <strong>menu</strong> button (three dots) at the top right.',
      'Tap <strong>Add to Home screen</strong> (or <strong>Install app</strong>).',
      'Tap <strong>Add</strong>, then open <strong>MCA Home</strong> from your Home Screen.'
    ];
  } else {
    steps = [
      'Open this page on your phone.',
      'On iPhone, use Safari\u2019s <strong>Share</strong> button ' + shareIcon + ' then <strong>Add to Home Screen</strong>. On Android, use Chrome\u2019s menu then <strong>Add to Home screen</strong>.',
      'Open <strong>MCA Home</strong> from your Home Screen.'
    ];
  }
  // Steps are fixed text written above; nothing from the page URL or user data is inserted.
  document.getElementById('app-install-steps').innerHTML = steps.map(s => '<li><span>' + s + '</span></li>').join('');
  document.getElementById('app-install').style.display = '';
}

if (!isInstalledApp()) {
  showInstallGuide();
  await new Promise(() => {});
}

// member-gate.js shows the right message when this visitor may not use the
// page; in that case never resolve, so nothing below loads member-only data.
if (window._mcaMemberGate && !(await window._mcaMemberGate)) await new Promise(() => {});

const HISTORY_DAYS = 30;
const HISTORY_LIMIT = 200;

let _user = null;
let _profile = null;
let _accounts = [];

const { data: { session } } = await supabase.auth.getSession();
if (!session) {
  document.getElementById('app-signed-out').style.display = '';
} else {
  _user = session.user;
  document.getElementById('app-main').style.display = '';
  // Wire the buttons first so they work even if a data call is slow or fails.
  wireProfile();
  wireTabs();
  wireSignOut();
  await Promise.all([
    loadProfile().catch(e => console.error('profile load failed:', e)),
    loadMoney().catch(e => console.error('money load failed:', e)),
    showRole().catch(e => console.error('role load failed:', e)),
    loadCompanyInfo().catch(e => {
      console.error('company load failed:', e);
      const msg = '<div class="app-muted">Could not load companies.</div>';
      document.getElementById('app-companies').innerHTML = msg;
      document.getElementById('app-shares').innerHTML = msg;
    })
  ]);
}

// Plain label showing the member's highest role (no link). Roles come from
// the same user_roles/roles tables account.html reads.
async function showRole() {
  const { data, error } = await supabase
    .from('user_roles')
    .select('roles(name, label, level)')
    .eq('user_id', _user.id);
  if (error) { console.error('role load failed:', error.message); return; }
  const rows = (data || []).filter(r => r.roles);
  if (!rows.length) return;
  rows.sort((x, y) => (y.roles.level || 0) - (x.roles.level || 0));
  const el = document.getElementById('app-role');
  el.textContent = rows[0].roles.label || rows[0].roles.name;
  el.style.display = '';
}

// ── Companies ────────────────────────────────────────────────
// Companies the member is an officer of, plus shares they hold. Wallet
// balances come from economy_my_accounts, so loadMoney() must finish first.
async function loadCompanyInfo() {
  const compEl = document.getElementById('app-companies');
  const shareEl = document.getElementById('app-shares');
  let accounts = [];
  try { accounts = await loadMyAccounts(); } catch (e) { /* shown by loadMoney */ }
  const [roles, holdings] = await Promise.all([
    loadMyCompanyRoles(),
    loadMyHoldings(accounts.map(a => a.id))
  ]);

  const mine = (roles || []).filter(r => r.economy_companies);
  if (!mine.length) {
    compEl.innerHTML = '<div class="app-muted">You are not an officer of any company yet.</div>';
  } else {
    // Company details (own wallet, shares, last price) are public company data.
    const ids = mine.map(r => r.economy_companies.id);
    const { data: details, error } = await supabase.from('economy_companies')
      .select('id,account_id,shares_issued,total_shares,last_trade_price,status').in('id', ids);
    if (error) console.error('company details failed:', error.message);
    const byId = new Map((details || []).map(d => [d.id, d]));
    compEl.innerHTML = mine.map(r => {
      const c = r.economy_companies;
      const d = byId.get(c.id) || {};
      const wallet = accounts.find(a => a.id === d.account_id);
      const bits = [];
      if (r.role) bits.push(String(r.role).replace(/_/g, ' '));
      bits.push(String(d.status || c.status || '').replace(/_/g, ' '));
      if (d.last_trade_price != null) bits.push('last trade ' + fmtMarks(d.last_trade_price));
      if (d.shares_issued != null) bits.push(fmtShares(d.shares_issued) + ' shares issued');
      return '<div class="app-item"><div>' +
        '<div class="app-item-main">' + escapeHtml(c.name) + (c.ticker ? ' (' + escapeHtml(c.ticker) + ')' : '') + '</div>' +
        '<div class="app-item-sub">' + escapeHtml(bits.filter(Boolean).join(' · ')) + '</div>' +
        '</div>' + (wallet ? '<div class="app-amt">' + escapeHtml(fmtMarks(wallet.balance)) + '</div>' : '') + '</div>';
    }).join('');
  }

  if (!holdings || !holdings.length) {
    shareEl.innerHTML = '<div class="app-muted">You do not own any shares yet.</div>';
  } else {
    shareEl.innerHTML = holdings.map(h => {
      const co = h.economy_companies || {};
      const qty = Number(h.shares || 0) + Number(h.reserved_shares || 0);
      const val = co.last_trade_price != null ? fmtMarks(qty * Number(co.last_trade_price)) : fmtPrice(null);
      return '<div class="app-item"><div>' +
        '<div class="app-item-main">' + escapeHtml(co.name || 'Company') + (co.ticker ? ' (' + escapeHtml(co.ticker) + ')' : '') + '</div>' +
        '<div class="app-item-sub">' + escapeHtml(fmtShares(qty) + ' shares') + '</div>' +
        '</div><div class="app-amt">' + escapeHtml(val) + '</div></div>';
    }).join('');
  }
}

// ── Tabs and refresh (all in-page; nothing navigates away) ─────
function wireTabs() {
  const tabs = Array.from(document.querySelectorAll('.app-tab'));
  function show(name) {
    tabs.forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
    document.querySelectorAll('.app-panel').forEach(p => { p.hidden = (p.id !== 'panel-' + name); });
    if (name === 'more') mountFooter();
    window.scrollTo(0, 0);
  }
  tabs.forEach(t => t.addEventListener('click', () => show(t.dataset.tab)));
  // Full reload: refreshes the data and also picks up a newer version of the page.
  document.getElementById('app-refresh').addEventListener('click', () => location.reload());
}

// nav.js adds the site footer (social and legal links) to the end of <body>.
// It stays hidden there; the More tab moves it into the app so the legal
// links are one tap away but never sit below the content.
function mountFooter() {
  const slot = document.getElementById('app-more-footer');
  if (slot.querySelector('footer')) return;
  const footer = document.querySelector('body > footer');
  if (footer) { slot.innerHTML = ''; slot.appendChild(footer); }
  else slot.innerHTML = '<div class="app-muted">Links are still loading. Try again in a moment.</div>';
}

// ── Sign out ─────────────────────────────────────────────────
// Uses the site's own signOut() (ends any role preview first), then reloads
// to the signed-out screen, where Sign In lets someone use another account.
function wireSignOut() {
  const btn = document.getElementById('app-sign-out');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await signOut(); }
    catch (e) { console.error('sign out failed:', e); }
    location.reload();
  });
}

// ── Profile ──────────────────────────────────────────────────
async function loadProfile() {
  let res = await supabase.from('profiles')
    .select('display_name, username, profile_version').eq('id', _user.id).maybeSingle();
  if (res.error) {
    // Older schema without profile_version: fall back to the plain columns.
    res = await supabase.from('profiles')
      .select('display_name, username').eq('id', _user.id).maybeSingle();
  }
  _profile = res.data || {};
  const name = _profile.display_name || _profile.username || '';
  document.getElementById('app-greeting').textContent = name ? 'Hi, ' + name : 'Welcome';
  document.getElementById('app-display-name').value = _profile.display_name || '';
}

function wireProfile() {
  document.getElementById('app-save-profile').addEventListener('click', async () => {
    const btn = document.getElementById('app-save-profile');
    const errEl = document.getElementById('app-profile-error');
    const okEl = document.getElementById('app-profile-success');
    clearMessages(errEl, okEl);

    const display_name = document.getElementById('app-display-name').value.trim();
    if (Array.from(display_name).length > 40) {
      showError(errEl, { message: 'Display name must be 40 characters or fewer.' });
      return;
    }

    btn.disabled = true;
    // Same optimistic-concurrency save account.page.js uses: profile_version
    // is bumped by a DB trigger, so a stale page matches zero rows instead of
    // overwriting an edit made on another device.
    let q = supabase.from('profiles').update({ display_name }).eq('id', _user.id);
    if (_profile.profile_version != null) q = q.eq('profile_version', _profile.profile_version);
    const { data, error } = await q.select('id').maybeSingle();
    btn.disabled = false;

    if (error) { showError(errEl, error); return; }
    if (!data) {
      await loadProfile();
      showError(errEl, { message: 'Your profile changed somewhere else. It has been reloaded; try again.' });
      return;
    }
    await loadProfile();
    showSuccess(okEl, 'Saved.');
  });
}

// ── Money ────────────────────────────────────────────────────
async function loadMoney() {
  try {
    _accounts = await loadMyAccounts();
  } catch (e) {
    const msg = '<div class="app-muted">Could not load your wallets: ' + escapeHtml(e.message) + '</div>';
    document.getElementById('app-businesses').innerHTML = msg;
    document.getElementById('app-activity').innerHTML = msg;
    return;
  }

  const avail = _accounts.reduce((s, a) => s + Number(a.balance || 0), 0);
  const held = _accounts.reduce((s, a) => s + Number(a.reserved_balance || 0), 0);
  document.getElementById('app-available').textContent = fmtMarks(avail);
  document.getElementById('app-reserved').textContent = fmtMarks(held);
  document.getElementById('app-wallets-count').textContent = String(_accounts.length);

  const ids = _accounts.map(a => a.id);
  let rows = [];
  if (ids.length) {
    const since = new Date(Date.now() - HISTORY_DAYS * 86400000).toISOString();
    const list = ids.join(',');
    const { data, error } = await supabase
      .from('economy_transactions')
      .select('amount,type,memo,created_at,from_account_id,to_account_id')
      .or('from_account_id.in.(' + list + '),to_account_id.in.(' + list + ')')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(HISTORY_LIMIT);
    if (error) {
      console.error('app history failed:', error.message);
      document.getElementById('app-activity').innerHTML = '<div class="app-muted">Could not load recent activity.</div>';
      renderBusinesses(null);
      return;
    }
    rows = data || [];
  }
  renderBusinesses(rows);
  renderActivity(rows, ids);
}

function renderBusinesses(rows) {
  const el = document.getElementById('app-businesses');
  const biz = _accounts.filter(a => a.type === 'business');
  if (!biz.length) {
    el.innerHTML = '<div class="app-muted">No business wallets yet.</div>';
    return;
  }
  const capped = rows && rows.length >= HISTORY_LIMIT;
  el.innerHTML = biz.map(a => {
    let flow = '';
    if (rows) {
      let inn = 0, out = 0;
      for (const t of rows) {
        if (t.to_account_id === a.id) inn += Number(t.amount || 0);
        if (t.from_account_id === a.id) out += Number(t.amount || 0);
      }
      flow = 'In ' + fmtMarks(inn) + ' · Out ' + fmtMarks(out) +
        ' (last ' + (capped ? HISTORY_LIMIT + ' transactions' : HISTORY_DAYS + ' days') + ')';
    }
    const held = Number(a.reserved_balance || 0);
    return '<div class="app-item"><div>' +
      '<div class="app-item-main">' + escapeHtml(a.name) + '</div>' +
      '<div class="app-item-sub">' + escapeHtml(flow + (held > 0 ? (flow ? ' · ' : '') + fmtMarks(held) + ' reserved' : '') +
        (a.is_frozen ? ' · frozen' : '')) + '</div>' +
      '</div><div class="app-amt">' + escapeHtml(fmtMarks(a.balance)) + '</div></div>';
  }).join('');
}

function renderActivity(rows, ids) {
  const el = document.getElementById('app-activity');
  if (!rows.length) {
    el.innerHTML = '<div class="app-muted">No activity in the last ' + HISTORY_DAYS + ' days.</div>';
    return;
  }
  const mine = new Set(ids);
  el.innerHTML = rows.slice(0, 30).map(t => {
    const toMine = mine.has(t.to_account_id);
    const fromMine = mine.has(t.from_account_id);
    const internal = toMine && fromMine;
    const sign = internal ? '↔' : (toMine ? '+' : '−');
    const cls = internal ? '' : (toMine ? 'app-in' : 'app-out');
    const label = String(t.type || '').replace(/_/g, ' ');
    return '<div class="app-item"><div>' +
      '<div class="app-item-main">' + escapeHtml(label + (t.memo ? ' — ' + t.memo : '')) + '</div>' +
      '<div class="app-item-sub">' + escapeHtml(fmtDate(t.created_at)) + '</div>' +
      '</div><div class="app-amt ' + cls + '">' + escapeHtml(sign + ' ' + fmtMarks(t.amount)) + '</div></div>';
  }).join('');
}
