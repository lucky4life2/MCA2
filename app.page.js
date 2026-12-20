import { supabase, signOut } from './supabase.js';
import {
  fmtMarks, fmtDate, fmtShares, fmtPrice, escapeHtml, likeEscape, loadMyAccounts, loadMyCompanyRoles, loadMyHoldings,
  showError, showSuccess, clearMessages, newToken
} from './economy.js';

// "MyMCA" home page. Read-only summary of what the site already shows on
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

  // Apple and Android cover every phone; the one you are on is listed first.
  const sections = {
    iphone: { title: 'iPhone and iPad (Apple)', steps: [
      'Open this page in <strong>Safari</strong>.',
      'Tap the <strong>Share</strong> button ' + shareIcon + ' at the bottom (or top) of the screen.',
      'Scroll down and tap <strong>Add to Home Screen</strong>.',
      'Tap <strong>Add</strong>. Then open <strong>MyMCA</strong> from your Home Screen.'
    ] },
    android: { title: 'Android (Chrome and other browsers)', steps: [
      'Open this page in <strong>Chrome</strong> or your phone\u2019s browser.',
      'Tap the <strong>menu</strong> (three dots, or three lines) in the corner of the screen.',
      'Tap <strong>Add to Home screen</strong> or <strong>Install app</strong>. On Samsung Internet, tap <strong>Add page to</strong>, then <strong>Home screen</strong>.',
      'Tap <strong>Add</strong> or <strong>Install</strong>. Then open <strong>MyMCA</strong> from your Home screen.'
    ] }
  };
  const order = android ? ['android', 'iphone'] : ['iphone', 'android'];
  const intro = (iOS || android)
    ? 'Follow the steps for your phone.'
    : 'MyMCA is made for phones. Open minecraftclubofamerica.me/app on your phone, then follow the steps for it.';

  document.getElementById('app-steps-intro').textContent = intro;
  document.getElementById('app-install-after').textContent = 'Always open MyMCA from your phone\u2019s Home Screen.';
  // Everything below is fixed text written above; nothing from the page URL or user data is inserted.
  document.getElementById('app-install-sections').innerHTML = order.map(k =>
    '<h3 class="app-steps-sub">' + sections[k].title + '</h3>' +
    '<ol class="app-steps">' + sections[k].steps.map(s => '<li><span>' + s + '</span></li>').join('') + '</ol>'
  ).join('');
  document.getElementById('app-install').style.display = '';
}

if (!isInstalledApp()) {
  showInstallGuide();
  await new Promise(() => {});
}

// member-gate.js shows the right message when this visitor may not use the
// page; in that case never resolve, so nothing below loads member-only data.
if (window._mcaMemberGate && !(await window._mcaMemberGate)) await new Promise(() => {});

// Declared before the top-level await below, which runs the loaders.
const OFFICER_FLAGS = [
  ['can_edit_profile', 'Edit company profile'], ['can_set_share_price', 'Set share price'],
  ['can_view_funds', 'View funds'], ['can_move_funds', 'Move funds'], ['can_dissolve', 'Dissolve company'],
  ['can_add_officers', 'Add officers'], ['can_remove_officers', 'Remove officers'],
  ['can_open_offering', 'Open an offering'], ['can_close_offering', 'Close an offering'],
  ['can_propose_dividend', 'Propose a dividend'], ['can_pay_dividend', 'Pay a dividend'], ['can_cancel_dividend', 'Cancel a dividend'],
  ['can_publish_reports', 'Publish reports']
];

// Which permissions each role may have. Picking a role shows only these and
// ticks the ones you hold yourself. The server still enforces every rule.
const ROLE_FLAGS = {
  officer: ['can_view_funds', 'can_publish_reports'],
  manager: ['can_edit_profile', 'can_set_share_price', 'can_view_funds', 'can_move_funds',
            'can_propose_dividend', 'can_pay_dividend', 'can_cancel_dividend', 'can_publish_reports'],
  co_owner: OFFICER_FLAGS.map(f => f[0])
};

function applyRolePreset(box) {
  const allowed = ROLE_FLAGS[box.querySelector('.app-off-role').value] || [];
  box.querySelectorAll('input[data-flag]').forEach(i => {
    const ok = allowed.includes(i.dataset.flag);
    i.closest('label').style.display = ok ? '' : 'none';
    i.checked = ok && !i.disabled;
  });
}

// Declared up here because the signed-in code below runs before the rest of
// this file has been evaluated.
const TAB_NAMES = ['home', 'activity', 'transfer', 'profile', 'more'];
const PENDING_KEY = 'mymcaPendingTabs';
let _currentTab = 'home';
let _pending = {};
const SEEN_KEY = 'mymcaSeenNotifs';
let _absorbing = null;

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
  wireTheme();
  wireNotifications().catch(e => console.error('notifications setup failed:', e));
  wireTransfer();
  await Promise.all([
    loadProfile().catch(e => console.error('profile load failed:', e)),
    loadMoney().catch(e => console.error('money load failed:', e)),
    showRole().catch(e => console.error('role load failed:', e)),
    loadAbout().catch(e => {
      console.error('about load failed:', e);
      document.getElementById('app-about').innerHTML = '<div class="app-muted">Could not load your details.</div>';
    }),
    loadNews().catch(e => {
      console.error('news load failed:', e);
      document.getElementById('app-news').innerHTML = '<div class="app-muted">Could not load the news.</div>';
    }),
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
      return '<details class="app-biz" data-company="' + escapeHtml(c.id) + '">' +
        '<summary><div class="app-item-main">' + escapeHtml(c.name) + (c.ticker ? ' (' + escapeHtml(c.ticker) + ')' : '') + '</div>' +
        (wallet ? '<div class="app-amt" style="margin-left:auto;">' + escapeHtml(fmtMarks(wallet.balance)) + '</div>' : '') + '</summary>' +
        '<div class="app-biz-body">' +
        kv('Your role', String(r.role || '—').replace(/_/g, ' ')) +
        kv('Status', String(d.status || c.status || '—').replace(/_/g, ' ')) +
        (d.last_trade_price != null ? kv('Last trade', fmtMarks(d.last_trade_price)) : '') +
        (d.shares_issued != null ? kv('Shares issued', fmtShares(d.shares_issued)) : '') +
        '<div class="app-sub-title">Officers</div>' +
        '<div class="app-officers" data-can-remove="' + (r.can_remove_officers ? '1' : '') + '"><div class="app-muted">Open to load…</div></div>' +
        (r.can_add_officers ? addOfficerFormHtml(r) : '') +
        '</div></details>';
    }).join('');
    compEl.addEventListener('toggle', onCompanyToggle, true);
    compEl.addEventListener('click', onCompanyClick);
    compEl.addEventListener('change', onRoleChange);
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

// ── Company officers (list + add) ────────────────────────────
// Same server action the Stocks page uses (economy_add_company_member). The
// server decides who may add officers and caps the permissions a caller can
// hand out to the ones they hold themselves; this UI mirrors that but is
// never the check. Remove uses economy_remove_company_member; ranks are
// owner > co-owner > manager > officer and you can only remove people below you.
function addOfficerFormHtml(r) {
  const boxes = OFFICER_FLAGS.map(([k, label]) => {
    const has = !!r[k];
    return '<label class="app-check' + (has ? '' : ' app-check-off') + '"><input type="checkbox" data-flag="' + k + '"' + (has ? '' : ' disabled') + '> ' + escapeHtml(label) + '</label>';
  }).join('');
  return '<div class="app-sub-title">Add an officer</div>' +
    '<div class="app-add-officer">' +
    '<div class="form-group"><label class="form-label">Username</label><input type="text" class="form-input app-off-username" placeholder="username" autocapitalize="none" autocomplete="off"></div>' +
    '<div class="form-group"><label class="form-label">Role</label><select class="form-input app-off-role"><option value="officer">Officer</option><option value="manager">Manager</option><option value="co_owner">Co-owner</option></select></div>' +
    '<div class="form-group"><label class="form-label">Permissions</label>' + boxes +
    '<div class="form-hint">You can only give permissions you have yourself. They apply to this company only.</div></div>' +
    '<div class="form-error app-off-err"></div><div class="form-success app-off-ok"></div>' +
    '<div class="app-off-confirm" style="display:none;"></div>' +
    '<button class="btn btn-primary app-off-add" type="button">Add officer</button>' +
    '</div>';
}

async function onCompanyToggle(ev) {
  const d = ev.target;
  if (!d.classList || !d.classList.contains('app-biz') || !d.dataset.company || !d.open || d.dataset.loaded) return;
  d.dataset.loaded = '1';
  const addBox = d.querySelector('.app-add-officer');
  if (addBox) applyRolePreset(addBox);
  await loadOfficers(d);
}

function onRoleChange(ev) {
  const sel = ev.target;
  if (!sel.classList || !sel.classList.contains('app-off-role')) return;
  const box = sel.closest('.app-add-officer');
  if (box) applyRolePreset(box);
}

async function loadOfficers(d) {
  const slot = d.querySelector('.app-officers');
  slot.innerHTML = '<div class="app-muted">Loading…</div>';
  try {
    const { data: members, error } = await supabase.from('economy_company_members')
      .select('*').eq('company_id', d.dataset.company);
    if (error) throw error;
    if (!members || !members.length) { slot.innerHTML = '<div class="app-muted">No officers listed.</div>'; return; }
    const ids = Array.from(new Set(members.map(m => m.user_id).filter(Boolean)));
    const { data: profs } = await supabase.from('public_profiles').select('id,username,display_name').in('id', ids);
    const byId = new Map((profs || []).map(p => [p.id, p]));
    slot.innerHTML = members.map(m => {
      const p = byId.get(m.user_id) || {};
      const name = (p.display_name || p.username || 'Member') + (m.user_id === _user.id ? ' (you)' : '');
      const perms = OFFICER_FLAGS.filter(([k]) => m[k]).map(([, l]) => l.toLowerCase());
      return '<div class="app-item"><div>' +
        '<div class="app-item-main">' + escapeHtml(name) + '</div>' +
        '<div class="app-item-sub">' + escapeHtml(String(m.role || '').replace(/_/g, ' ') + ' · ' + (perms.join(', ') || 'no permissions')) + '</div>' +
        '</div>' +
        (m.role !== 'founder' && m.user_id !== _user.id && slot.dataset.canRemove
          ? '<button class="btn app-btn-out app-off-remove" type="button" data-user="' + escapeHtml(m.user_id) + '">Remove</button>' : '') +
        '</div>';
    }).join('');
  } catch (e) {
    console.error('officers load failed:', e);
    d.dataset.loaded = '';
    slot.innerHTML = '<div class="app-muted">Could not load officers.</div>';
  }
}

// Two steps: "Add officer" shows a summary to confirm, then Confirm saves.
async function onCompanyClick(ev) {
  const btn = ev.target.closest && ev.target.closest('button');
  if (!btn) return;
  const d = btn.closest('details.app-biz');
  if (!d || !d.dataset.company) return;

  // Remove: first tap asks, second tap removes.
  if (btn.classList.contains('app-off-remove')) {
    if (!btn.dataset.sure) { btn.dataset.sure = '1'; btn.textContent = 'Tap again to remove'; return; }
    btn.disabled = true;
    const rmErr = d.querySelector('.app-off-err');
    const rmOk = d.querySelector('.app-off-ok');
    if (rmErr) clearMessages(rmErr, rmOk);
    const { error } = await supabase.rpc('economy_remove_company_member', { p_company_id: d.dataset.company, p_user_id: btn.dataset.user });
    if (error) { btn.disabled = false; btn.dataset.sure = ''; btn.textContent = 'Remove'; if (rmErr) showError(rmErr, error); return; }
    if (rmOk) showSuccess(rmOk, 'Removed.');
    d.dataset.loaded = '1';
    await loadOfficers(d);
    return;
  }

  const box = d.querySelector('.app-add-officer');
  if (!box) return;
  const errEl = box.querySelector('.app-off-err');
  const okEl = box.querySelector('.app-off-ok');
  const conf = box.querySelector('.app-off-confirm');
  const addBtn = box.querySelector('.app-off-add');

  if (btn.classList.contains('app-off-cancel')) { conf.style.display = 'none'; conf.innerHTML = ''; addBtn.style.display = ''; return; }

  if (btn.classList.contains('app-off-add')) {
    clearMessages(errEl, okEl);
    const username = box.querySelector('.app-off-username').value.trim();
    if (!username) { showError(errEl, { message: 'Enter a username.' }); return; }
    const role = box.querySelector('.app-off-role').value;
    const flags = Array.from(box.querySelectorAll('input[data-flag]:checked')).map(i => i.dataset.flag);
    const labels = OFFICER_FLAGS.filter(([k]) => flags.includes(k)).map(([, l]) => l.toLowerCase());
    conf.innerHTML = '<div class="app-muted" style="margin:6px 0 10px;">Add <strong>' + escapeHtml(username) + '</strong> as ' + escapeHtml(role) +
      ' with ' + escapeHtml(labels.join(', ') || 'no permissions') + '?</div>' +
      '<button class="btn btn-primary app-off-confirm-btn" type="button">Confirm</button> ' +
      '<button class="btn app-btn-out app-off-cancel" type="button">Cancel</button>';
    conf.style.display = '';
    addBtn.style.display = 'none';
    return;
  }

  if (btn.classList.contains('app-off-confirm-btn')) {
    clearMessages(errEl, okEl);
    btn.disabled = true;
    const username = box.querySelector('.app-off-username').value.trim();
    const role = box.querySelector('.app-off-role').value;
    const has = k => !!box.querySelector('input[data-flag="' + k + '"]:checked');
    const done = () => { btn.disabled = false; conf.style.display = 'none'; conf.innerHTML = ''; addBtn.style.display = ''; };
    try {
      const { data: profile } = await supabase.from('public_profiles')
        .select('id,username').ilike('username', likeEscape(username)).limit(1).maybeSingle();
      // Exact-match guard: never grant officer powers to the wrong account.
      if (!profile || String(profile.username || '').toLowerCase() !== username.toLowerCase()) {
        done(); showError(errEl, { message: 'No player called "' + username + '".' }); return;
      }
      const { error } = await supabase.rpc('economy_add_company_member', {
        p_company_id: d.dataset.company, p_user_id: profile.id, p_role: role,
        p_can_edit_profile: has('can_edit_profile'),
        p_can_set_share_price: has('can_set_share_price'),
        p_can_view_funds: has('can_view_funds'),
        p_can_move_funds: has('can_move_funds'),
        p_can_dissolve: has('can_dissolve'),
        p_can_add_officers: has('can_add_officers'),
        p_can_remove_officers: has('can_remove_officers'),
        p_can_open_offering: has('can_open_offering'),
        p_can_close_offering: has('can_close_offering'),
        p_can_propose_dividend: has('can_propose_dividend'),
        p_can_pay_dividend: has('can_pay_dividend'),
        p_can_cancel_dividend: has('can_cancel_dividend'),
        p_can_publish_reports: has('can_publish_reports')
      });
      done();
      if (error) { showError(errEl, error); return; }
      showSuccess(okEl, 'Added ' + username + '.');
      box.querySelector('.app-off-username').value = '';
      d.dataset.loaded = '1';
      await loadOfficers(d);
    } catch (e) {
      done(); showError(errEl, { message: e.message || 'Could not add officer.' });
    }
  }
}

// ── Transfer ─────────────────────────────────────────────────
// Same server action and steps as the Send Marks form on economy.html:
// economy_transfer from one of your wallets to another of your wallets or to
// a player's personal wallet, with a review step first. The server decides
// whether a transfer is allowed; this form never moves anything by itself.
let _xferToken = null;

function wireTransfer() {
  const from = document.getElementById('xfer-from');
  const to = document.getElementById('xfer-to');
  const who = document.getElementById('xfer-who');
  const review = document.getElementById('xfer-review');
  const confirmBox = document.getElementById('xfer-confirm');
  const errEl = document.getElementById('xfer-error');
  const okEl = document.getElementById('xfer-success');

  from.addEventListener('focus', fillTransferOptions);
  from.addEventListener('change', () => { fillTransferOptions(); closeConfirm(); });
  to.addEventListener('change', () => { who.parentElement.style.display = to.value === '__player' ? '' : 'none'; closeConfirm(); });
  ['xfer-amount', 'xfer-memo', 'xfer-who'].forEach(id => document.getElementById(id).addEventListener('input', closeConfirm));

  function closeConfirm() { confirmBox.style.display = 'none'; confirmBox.innerHTML = ''; review.style.display = ''; _xferToken = null; }

  review.addEventListener('click', async () => {
    clearMessages(errEl, okEl);
    const fromId = from.value;
    const amount = Number(document.getElementById('xfer-amount').value);
    const memo = document.getElementById('xfer-memo').value.trim() || null;
    if (!fromId) { showError(errEl, { message: 'Pick a wallet to send from.' }); return; }
    if (!to.value) { showError(errEl, { message: 'Pick where to send it.' }); return; }
    if (!(amount > 0)) { showError(errEl, { message: 'Enter an amount greater than zero.' }); return; }

    let toAccountId = null, toLabel = '';
    review.disabled = true;
    try {
      if (to.value === '__player') {
        const username = who.value.trim();
        if (!username) { showError(errEl, { message: 'Enter the player\u2019s username.' }); return; }
        const { data: profile } = await supabase.from('public_profiles').select('id,username,display_name')
          .ilike('username', likeEscape(username)).limit(1).maybeSingle();
        // This moves Marks irreversibly: only act on an exact username match.
        if (!profile || String(profile.username || '').toLowerCase() !== username.toLowerCase()) {
          showError(errEl, { message: 'No player called "' + username + '".' }); return;
        }
        const { data: acctId } = await supabase.rpc('economy_get_personal_account_id', { p_target_user_id: profile.id });
        if (!acctId) { showError(errEl, { message: 'That player does not have a wallet yet.' }); return; }
        toAccountId = acctId;
        toLabel = profile.display_name ? profile.username + ' (' + profile.display_name + ')' : profile.username;
      } else {
        const own = _accounts.find(a => a.id === to.value);
        if (!own || own.id === fromId) { showError(errEl, { message: 'Pick a different wallet to send to.' }); return; }
        toAccountId = own.id; toLabel = own.name;
      }
    } finally { review.disabled = false; }

    const src = _accounts.find(a => a.id === fromId);
    // One token per intent: a retry of this same review reuses it so the server can de-duplicate.
    _xferToken = newToken();
    confirmBox.innerHTML =
      '<div class="app-card-title" style="margin-top:6px;">Review</div>' +
      kv('From', src ? src.name : 'wallet') + kv('To', toLabel) + kv('Amount', fmtMarks(amount)) + kv('Memo', memo || '\u2014') +
      '<p class="app-muted" style="margin:10px 0;">Transfers are final. They move Marks between wallets and never create new ones.</p>' +
      '<button class="btn btn-primary" id="xfer-send" type="button">Send</button> ' +
      '<button class="btn app-btn-out" id="xfer-cancel" type="button">Cancel</button>';
    confirmBox.style.display = '';
    review.style.display = 'none';

    document.getElementById('xfer-cancel').addEventListener('click', closeConfirm);
    document.getElementById('xfer-send').addEventListener('click', async ev => {
      const sendBtn = ev.currentTarget;
      sendBtn.disabled = true;
      const { error } = await supabase.rpc('economy_transfer', {
        p_from: fromId, p_to: toAccountId, p_amount: amount, p_memo: memo, p_client_token: _xferToken
      });
      if (error) { sendBtn.disabled = false; showError(errEl, error); return; }
      closeConfirm();
      showSuccess(okEl, 'Sent ' + fmtMarks(amount) + ' to ' + toLabel + '.');
      document.getElementById('xfer-amount').value = '';
      document.getElementById('xfer-memo').value = '';
      who.value = '';
      await loadMoney().catch(e => console.error('refresh after transfer failed:', e));
      fillTransferOptions();
    });
  });

  fillTransferOptions();
}

// Fill both pickers from the wallets loaded so far, keeping the current choices.
function fillTransferOptions() {
  const from = document.getElementById('xfer-from');
  const to = document.getElementById('xfer-to');
  if (!from || !to) return;
  const keepFrom = from.value, keepTo = to.value;
  const label = a => (a.name || 'Wallet') + ' \u2014 ' + fmtMarks(a.balance);
  const opt = (v, t) => '<option value="' + escapeHtml(v) + '">' + escapeHtml(t) + '</option>';
  from.innerHTML = _accounts.length ? _accounts.map(a => opt(a.id, label(a))).join('') : opt('', 'No wallets');
  if (keepFrom && _accounts.some(a => a.id === keepFrom)) from.value = keepFrom;
  const others = _accounts.filter(a => a.id !== from.value);
  to.innerHTML = opt('', 'Choose\u2026') +
    (others.length ? '<optgroup label="My wallets">' + others.map(a => opt(a.id, a.name || 'Wallet')).join('') + '</optgroup>' : '') +
    '<optgroup label="Someone else"><option value="__player">Another player\u2026</option></optgroup>';
  if (keepTo && (keepTo === '__player' || others.some(a => a.id === keepTo))) to.value = keepTo;
}

// ── Tabs and refresh (all in-page; nothing navigates away) ─────

function loadPending() {
  try { _pending = JSON.parse(localStorage.getItem(PENDING_KEY) || '{}') || {}; } catch (e) { _pending = {}; }
}
function renderDots() {
  document.querySelectorAll('.app-tab').forEach(t => {
    const n = _pending[t.dataset.tab] || 0;
    const ico = t.querySelector('.app-tab-ico');
    let dot = t.querySelector('.app-tab-dot');
    if (!n) { if (dot) dot.remove(); return; }
    if (!dot && ico && ico.parentNode) { dot = document.createElement('span'); dot.className = 'app-tab-dot'; ico.parentNode.insertBefore(dot, ico.nextSibling); }
    if (dot) dot.textContent = String(n);
  });
}
function savePending() {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(_pending)); } catch (e) { /* per-device nicety */ }
  renderDots();
  applyUnread();
}

// What a waiting notification points at is darkened until you clear it:
// Activity darkens the newest rows (one per waiting notification), Home darkens
// the Shares I Own card. Each darkened row has a Clear button, and a bar at the
// top of the tab has Clear all. Clearing takes the same amount off the tab number.
function applyUnread() {
  const act = _pending.activity || 0;
  let left = act;
  document.querySelectorAll('#app-activity .app-item').forEach(r => {
    const on = !r.classList.contains('app-cleared') && left > 0;
    if (on) left--;
    r.classList.toggle('app-unread', on);
    const btn = r.querySelector('.app-clear');
    if (on && !btn) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'app-clear'; b.textContent = 'Clear';
      r.appendChild(b);
    } else if (!on && btn) btn.remove();
  });
  const shares = document.getElementById('app-shares');
  if (shares && shares.parentElement) shares.parentElement.classList.toggle('app-unread', (_pending.home || 0) > 0);
  ['activity', 'home'].forEach(tab => {
    const panel = document.getElementById('panel-' + tab);
    if (!panel) return;
    let bar = panel.querySelector('.app-unread-bar');
    const n = _pending[tab] || 0;
    if (!n) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'app-unread-bar';
      bar.innerHTML = '<span></span><button type="button" class="app-clear app-clear-all" data-tab="' + tab + '">Clear all</button>';
      panel.insertBefore(bar, panel.firstChild);
    }
    bar.firstChild.textContent = n + ' new';
  });
}
function onUnreadTap(ev) {
  const btn = ev.target.closest && ev.target.closest('.app-clear');
  if (!btn) return;
  if (btn.classList.contains('app-clear-all')) delete _pending[btn.dataset.tab];
  else _pending.activity = Math.max(0, (_pending.activity || 0) - 1);
  // Remember which row was cleared so the darkening stays on the others.
  const row = btn.closest('.app-item');
  if (row && !btn.classList.contains('app-clear-all')) row.classList.add('app-cleared');
  savePending();
}

// Notifications waiting on the lock screen become small numbers on the tabs
// they belong to; then the icon badge and the lock-screen copies are cleared.
// Runs one at a time and remembers which notifications it already counted, so
// opening the app twice (or the phone keeping a copy on the lock screen) never
// counts the same one again. Does nothing where unsupported.
function absorbNotifications() {
  if (!_absorbing) _absorbing = doAbsorb().finally(() => { _absorbing = null; });
  return _absorbing;
}
async function doAbsorb() {
  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        let seen = [];
        try { seen = JSON.parse(localStorage.getItem(SEEN_KEY) || '[]') || []; } catch (e) { seen = []; }
        for (const n of await reg.getNotifications()) {
          const id = String(n.timestamp) + '|' + String(n.body || '').slice(0, 40);
          let tab = '';
          try { tab = new URL(n.data && n.data.url, location.origin).searchParams.get('tab') || ''; } catch (e) { tab = ''; }
          if (TAB_NAMES.includes(tab) && !seen.includes(id)) { _pending[tab] = (_pending[tab] || 0) + 1; seen.push(id); }
          n.close();
        }
        try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen.slice(-60))); } catch (e) { /* nicety */ }
      }
    }
    if (navigator.clearAppBadge) await navigator.clearAppBadge();
  } catch (e) { /* badges are a nicety */ }
  savePending();
}

function wireTabs() {
  const tabs = Array.from(document.querySelectorAll('.app-tab'));
  function show(name) {
    _currentTab = name;
    tabs.forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
    document.querySelectorAll('.app-panel').forEach(p => { p.hidden = (p.id !== 'panel-' + name); });
    if (name === 'more') mountFooter();
    window.scrollTo(0, 0);
  }
  tabs.forEach(t => t.addEventListener('click', () => show(t.dataset.tab)));
  loadPending();
  // A tapped banner opens the tab it is about (?tab=...), then cleans the address.
  try {
    const want = new URLSearchParams(location.search).get('tab');
    if (want && TAB_NAMES.includes(want)) {
      show(want); history.replaceState(null, '', '/app.html');
      // The tapped banner was already removed, so count it here.
      _pending[want] = (_pending[want] || 0) + 1;
    }
  } catch (e) { /* stay on Home */ }
  renderDots();
  document.addEventListener('click', onUnreadTap);
  absorbNotifications();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) absorbNotifications(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', ev => {
    if (ev.data && ev.data.type === 'mymca-push') absorbNotifications();
  });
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
// ── Appearance ───────────────────────────────────────────────
// Same storage key and rules as the site toggle in nav.js: a saved choice
// wins, otherwise the phone's setting decides. "Phone" clears the choice.
// ── Notifications ────────────────────────────────────────────
// Web push. The server (push-notify) sends; this device signs up, and the
// switches below are saved on this device's row. A phone only offers push
// to an installed app, which is the only way this page runs.
function b64ToBytes(b64) {
  const pad = '='.repeat((4 - b64.length % 4) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

async function wireNotifications() {
  const card = document.getElementById('app-push-card');
  const status = document.getElementById('app-push-status');
  const toggle = document.getElementById('app-push-toggle');
  const opts = document.getElementById('app-push-options');
  const errEl = document.getElementById('app-push-error');
  const help = document.getElementById('app-push-help');
  const recheck = document.getElementById('app-push-recheck');
  const fail = msg => showError(errEl, { message: msg });
  const clearErr = () => { errEl.textContent = ''; errEl.style.display = 'none'; };
  const { data: me } = await supabase.from('profiles').select('age_band').eq('id', _user.id).maybeSingle();
  if (me && me.age_band === 'under_13') return;
  card.hidden = false;
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    status.textContent = 'This phone or browser can\u2019t receive notifications here. On iPhone, open the app from your Home Screen.';
    toggle.hidden = true;
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  let prefs = { news: true };

  async function paint() {
    const on = !!sub && Notification.permission === 'granted';
    toggle.textContent = on ? 'Turn off notifications' : 'Turn on notifications';
    // The site's busy-label animation can leave a stale fixed width on the
    // button, which clips the new text. Let it size itself.
    toggle.style.width = '';
    opts.hidden = !on;
    const denied = Notification.permission === 'denied';
    help.hidden = !denied;
    toggle.hidden = denied;
    if (denied) {
      status.textContent = 'Notifications are turned off for this app on your phone. A website can\u2019t change that for you, but it only takes a moment in Settings.';
    } else {
      status.textContent = '';
    }
    status.hidden = !status.textContent;
    if (on) {
      const { data } = await supabase.from('push_subscriptions').select('prefs').eq('endpoint', sub.endpoint).maybeSingle();
      prefs = (data && data.prefs) || prefs;
      opts.querySelectorAll('[data-push-pref]').forEach(box => { box.checked = prefs[box.dataset.pushPref] !== false; });
    }
  }

  toggle.addEventListener('click', async () => {
    clearErr();
    toggle.disabled = true;
    try {
      if (sub) {
        const endpoint = sub.endpoint;
        await sub.unsubscribe();
        sub = null;
        await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint);
      } else {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') { await paint(); return; }
        const { data, error } = await supabase.functions.invoke('push-notify', { body: { action: 'key' } });
        if (error || !data || !data.key) {
          console.error('push key failed:', error);
          throw new Error('Notifications aren\u2019t switched on at the server yet. Please tell an admin.');
        }
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(data.key) });
        const j = sub.toJSON();
        const { error: saveErr } = await supabase.rpc('push_save_subscription', {
          p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_prefs: prefs
        });
        if (saveErr) { await sub.unsubscribe(); sub = null; throw saveErr; }
      }
      await paint();
    } catch (e) {
      console.error('notifications toggle failed:', e);
      fail(e.message || 'Something went wrong. Try again.');
    } finally {
      toggle.disabled = false;
      // Runs after the site's busy-label animation has finished.
      setTimeout(() => { toggle.style.width = ''; }, 400);
    }
  });

  opts.addEventListener('change', async (ev) => {
    const box = ev.target.closest('[data-push-pref]');
    if (!box || !sub) return;
    const next = Object.assign({}, prefs, { [box.dataset.pushPref]: box.checked });
    const { error } = await supabase.from('push_subscriptions').update({ prefs: next }).eq('endpoint', sub.endpoint);
    if (error) { box.checked = !box.checked; fail('Could not save that. Try again.'); return; }
    prefs = next;
  });

  recheck.addEventListener('click', async () => {
    clearErr();
    if (Notification.permission === 'denied') {
      fail('Still turned off. Change it in Settings first, then tap this again.');
      return;
    }
    await paint();
  });

  // Back from Settings: look again without needing a tap.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) paint().catch(() => {}); });

  await paint();
}

function wireTheme() {
  const root = document.documentElement;
  const btns = Array.from(document.querySelectorAll('[data-theme-choice]'));
  const meta = document.querySelector('meta[name="theme-color"]');
  function stored() { try { return localStorage.getItem('mca_theme'); } catch (e) { return null; } }
  function paint() {
    const s = stored();
    const cur = (s === 'dark' || s === 'light') ? s : 'system';
    btns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeChoice === cur)));
    if (meta) meta.setAttribute('content', root.getAttribute('data-theme') === 'dark' ? '#1a2035' : '#18489e');
  }
  function apply(choice) {
    const dark = choice === 'dark' || (choice === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    root.classList.add('mca-no-transition');
    void root.offsetWidth;
    if (dark) root.setAttribute('data-theme', 'dark'); else root.removeAttribute('data-theme');
    try { if (choice === 'system') localStorage.removeItem('mca_theme'); else localStorage.setItem('mca_theme', choice); } catch (e) {}
    requestAnimationFrame(() => root.classList.remove('mca-no-transition'));
    paint();
  }
  btns.forEach(b => b.addEventListener('click', () => apply(b.dataset.themeChoice)));
  paint();
}

function wireSignOut() {
  const btn = document.getElementById('app-sign-out');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await signOut(); }
    catch (e) { console.error('sign out failed:', e); }
    location.reload();
  });
}

// ── About you (read-only) ────────────────────────────────────
// Same fields account.html shows. Only the display name is editable here.
function kv(label, value) {
  return '<div class="app-kv"><span>' + escapeHtml(label) + '</span><span>' + escapeHtml(value) + '</span></div>';
}

function membershipLabel(p) {
  const status = p.membership_status || 'none';
  if (status === 'none') return 'Not a member';
  const end = p.membership_current_period_end ? new Date(p.membership_current_period_end) : null;
  if (!end || isNaN(end.getTime()) || end.getTime() <= Date.now()) return 'Expired';
  const word = (status === 'active' || status === 'trialing') ? 'Active' : String(status).replace(/_/g, ' ');
  return word + ' until ' + end.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// Comes from the signed-in account itself, so nothing extra is fetched.
function memberSince(u) {
  const d = u && u.created_at ? new Date(u.created_at) : null;
  return d && !isNaN(d) ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '\u2014';
}
// The five newest published articles. Tapping one opens its summary; the link
// goes to the full article page. Same public rows the news page shows.
async function loadNews() {
  const el = document.getElementById('app-news');
  const { data, error } = await supabase.from('news_articles')
    .select('id,title,slug,summary,category,published_at')
    .eq('status', 'published').order('published_at', { ascending: false }).limit(5);
  if (error) throw error;
  if (!data || !data.length) { el.innerHTML = '<div class="app-muted">No news yet.</div>'; return; }
  el.innerHTML = data.map(a => {
    const link = a.slug ? 'article.html?slug=' + encodeURIComponent(a.slug) : 'news.html';
    return '<details class="app-biz"><summary><div><div class="app-item-main">' + escapeHtml(a.title || 'Untitled') + '</div>' +
      '<div class="app-item-sub">' + escapeHtml([a.category, a.published_at ? new Date(a.published_at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : ''].filter(Boolean).join(' · ')) + '</div></div></summary>' +
      '<div class="app-news-body">' + (a.summary ? escapeHtml(a.summary) + '<br>' : '') +
      '<a href="' + link + '">Read the full article</a></div></details>';
  }).join('') + '<a class="app-news-all" href="news.html">See all news</a>';
}

async function loadAbout() {
  const el = document.getElementById('app-about');
  const [{ data: p, error }, clubRes] = await Promise.all([
    supabase.from('profiles')
      .select('username, minecraft_username, minecraft_verified, membership_status, membership_current_period_end')
      .eq('id', _user.id).maybeSingle(),
    loadMyClub()
  ]);
  if (error) throw error;
  const prof = p || {};
  const mc = prof.minecraft_username
    ? prof.minecraft_username + (prof.minecraft_verified ? ' (verified)' : ' (not verified)')
    : 'Not linked';
  el.innerHTML =
    kv('Username', prof.username || '—') +
    kv('Member since', memberSince(_user)) +
    kv('Minecraft', mc) +
    kv('Membership', membershipLabel(prof)) +
    kv('Club', clubRes);
}

async function loadMyClub() {
  const { data: mine, error } = await supabase.from('club_members')
    .select('club_id, status').eq('user_id', _user.id).maybeSingle();
  if (error) { console.error('club load failed:', error.message); return '—'; }
  if (!mine) return 'None';
  const { data: club } = await supabase.from('club_presidents')
    .select('club_name, region').eq('id', mine.club_id).maybeSingle();
  if (!club) return '—';
  const name = club.club_name + (club.region ? ' — ' + club.region : '');
  return mine.status === 'approved' ? name : name + ' (request pending)';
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
    document.getElementById('app-wallets').innerHTML = msg;
    document.getElementById('app-businesses').innerHTML = msg;
    document.getElementById('app-activity').innerHTML = msg;
    return;
  }

  const avail = _accounts.reduce((s, a) => s + Number(a.balance || 0), 0);
  const held = _accounts.reduce((s, a) => s + Number(a.reserved_balance || 0), 0);
  document.getElementById('app-available').textContent = fmtMarks(avail);
  document.getElementById('app-reserved').textContent = fmtMarks(held);
  document.getElementById('app-wallets-count').textContent = String(_accounts.length);

  renderWallets();
  fillTransferOptions();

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

// Every wallet the member can use (personal, business, and so on), straight
// from economy_my_accounts. Read-only; transfers stay on the economy page.
function renderWallets() {
  const el = document.getElementById('app-wallets');
  if (!_accounts.length) {
    el.innerHTML = '<div class="app-muted">No wallets yet.</div>';
    return;
  }
  const row = a => {
    const held = Number(a.reserved_balance || 0);
    const bits = [];
    if (held > 0) bits.push(fmtMarks(held) + ' reserved');
    if (a.is_frozen) bits.push('frozen');
    return '<div class="app-item"><div>' +
      '<div class="app-item-main">' + escapeHtml(String(a.name || 'Wallet').replace(/\s*\(company account\)\s*$/i, '') || 'Wallet') + '</div>' +
      (bits.length ? '<div class="app-item-sub">' + escapeHtml(bits.join(' · ')) + '</div>' : '') +
      '</div><div class="app-amt">' + escapeHtml(fmtMarks(a.balance)) + '</div></div>';
  };
  const groups = [
    ['Personal', _accounts.filter(a => a.type === 'personal')],
    ['Business', _accounts.filter(a => a.type === 'business')],
    ['Company', _accounts.filter(a => a.type === 'company')],
    ['Other', _accounts.filter(a => a.type !== 'personal' && a.type !== 'business' && a.type !== 'company')]
  ].filter(g => g[1].length);
  el.innerHTML = groups.map(g =>
    '<div class="app-wallet-group"><div class="app-sub-title">' + g[0] + '</div>' + g[1].map(row).join('') + '</div>'
  ).join('');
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
    const held = Number(a.reserved_balance || 0);
    let inn = 0, out = 0, recent = [];
    if (rows) {
      for (const t of rows) {
        if (t.to_account_id === a.id) inn += Number(t.amount || 0);
        if (t.from_account_id === a.id) out += Number(t.amount || 0);
        if ((t.to_account_id === a.id || t.from_account_id === a.id) && recent.length < 5) recent.push(t);
      }
    }
    const period = capped ? 'last ' + HISTORY_LIMIT + ' transactions' : 'last ' + HISTORY_DAYS + ' days';
    const recentHtml = !rows ? '<div class="app-muted">Could not load activity.</div>'
      : (recent.length ? recent.map(t => {
          const incoming = t.to_account_id === a.id;
          return '<div class="app-item"><div>' +
            '<div class="app-item-main">' + escapeHtml(String(t.type || '').replace(/_/g, ' ') + (t.memo ? ' — ' + t.memo : '')) + '</div>' +
            '<div class="app-item-sub">' + escapeHtml(fmtDate(t.created_at)) + '</div></div>' +
            '<div class="app-amt ' + (incoming ? 'app-in' : 'app-out') + '">' + escapeHtml((incoming ? '+ ' : '− ') + fmtMarks(t.amount)) + '</div></div>';
        }).join('') : '<div class="app-muted">No activity in the ' + period + '.</div>');
    return '<details class="app-biz" data-account="' + escapeHtml(a.id) + '">' +
      '<summary><div class="app-item-main">' + escapeHtml(a.name) + '</div>' +
      '<div class="app-amt" style="margin-left:auto;">' + escapeHtml(fmtMarks(a.balance)) + '</div></summary>' +
      '<div class="app-biz-body">' +
      kv('Available', fmtMarks(a.balance)) +
      kv('Reserved', fmtMarks(held)) +
      kv('Status', a.is_frozen ? 'Frozen' : 'Active') +
      (rows ? kv('Money in (' + period + ')', fmtMarks(inn)) + kv('Money out (' + period + ')', fmtMarks(out)) : '') +
      '<div class="app-sub-title">People with access</div>' +
      '<div class="app-biz-people"><div class="app-muted">Open to load…</div></div>' +
      '<div class="app-sub-title">Recent activity</div>' + recentHtml +
      '</div></details>';
  }).join('');
  // toggle does not bubble, so listen in the capture phase.
  el.addEventListener('toggle', onBizToggle, true);
}

// People with access to a business wallet, loaded the first time it is opened.
// Read-only. What this member is allowed to see is decided by RLS on the
// server; a restricted view simply lists fewer people.
async function onBizToggle(ev) {
  const d = ev.target;
  if (!d.classList || !d.classList.contains('app-biz') || !d.open || d.dataset.loaded) return;
  d.dataset.loaded = '1';
  const slot = d.querySelector('.app-biz-people');
  slot.innerHTML = '<div class="app-muted">Loading…</div>';
  try {
    const { data: members, error } = await supabase.from('economy_account_members')
      .select('*').eq('account_id', d.dataset.account);
    if (error) throw error;
    if (!members || !members.length) { slot.innerHTML = '<div class="app-muted">No one listed.</div>'; return; }
    const ids = Array.from(new Set(members.map(m => m.user_id).filter(Boolean)));
    const { data: profs } = await supabase.from('public_profiles').select('id,username,display_name').in('id', ids);
    const byId = new Map((profs || []).map(p => [p.id, p]));
    slot.innerHTML = members.map(m => {
      const p = byId.get(m.user_id) || {};
      const name = p.display_name || p.username || 'Member';
      const you = m.user_id === _user.id ? ' (you)' : '';
      const role = m.role ? String(m.role).replace(/_/g, ' ') : '';
      return '<div class="app-item"><div class="app-item-main">' + escapeHtml(name + you) + '</div>' +
        (role ? '<div class="app-item-sub" style="margin:0;">' + escapeHtml(role) + '</div>' : '') + '</div>';
    }).join('');
  } catch (e) {
    console.error('business members failed:', e);
    d.dataset.loaded = '';
    slot.innerHTML = '<div class="app-muted">Could not load people.</div>';
  }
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
  applyUnread();
}
