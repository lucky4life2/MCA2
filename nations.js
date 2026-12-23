/* nations.js — loads and renders nations from Supabase */

import { supabase, getUser } from './supabase.js';

const SUPABASE_URL_N  = 'https://hjaywokvgdzhvsoygctc.supabase.co';
const SUPABASE_ANON_N = 'sb_publishable_4lPs4a1t0cOdDRZ1VTpMpQ_fC2dHV_T';

/* ── ESCAPING ──────────────────────────────────────────────────
   Nation rows are editable by nation leaders through update_own_nation, so
   every field below is untrusted input and has to be escaped before it goes
   anywhere near innerHTML. */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/* Flag filenames come from the DB and are pasted straight into an <img src>
   under images/flags/, so reject anything that could escape that folder or
   switch the URL scheme. */
function safeFlagFile(name) {
  const f = String(name ?? '');
  return /^[A-Za-z0-9._-]+\.(png|jpe?g|gif|webp|svg)$/i.test(f) ? f : '';
}

/* ── MARKDOWN RENDERER (simple) ─────────────────────────────── */
function renderMd(text) {
  return text
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>')
    .replace(/\*(.+?)\*/g,'<em>$1</em>')
    .replace(/^### (.+)$/gm,'<h3>$1</h3>')
    .replace(/^## (.+)$/gm,'<h3>$1</h3>')
    .replace(/^- (.+)$/gm,'<li>$1</li>')
    .replace(/(<li>.*<\/li>\n?)+/g, s => `<ul>${s}</ul>`)
    .replace(/\n{2,}/g,'</p><p>')
    .replace(/^(?!<[hul])/gm, '')
    .replace(/\n/g,' ')
    .replace(/^(.+)$/, '<p>$1</p>');
}

/* ── GRID RENDER ─────────────────────────────────────────────── */
function renderGrid(nations) {
  const grid = document.getElementById('nations-grid');
  if (!grid) return;

  if (nations.length === 0) {
    grid.innerHTML = '<p style="grid-column:1/-1;color:var(--mid);font-size:14px;">No nations have been founded on the current server yet. Explore, found a town, and build it into a nation — be the first.</p>';
    return;
  }

  grid.innerHTML = nations.map((n, i) => {
    const flagFile = safeFlagFile(n.flag);
    const flagHtml = `<div class="nation-flag-box">${
      flagFile
        ? `<img src="images/flags/${encodeURIComponent(flagFile)}" alt="${esc(n.name)} flag" data-flag="class" loading="lazy" decoding="async">`
        : `<span class="flag-placeholder">No flag</span>`
    }</div>`;
    return `
      <div class="nation-flag-item" data-season="${esc(n.season || '')}" data-action="open-nation-detail" data-index="${i}" role="button" tabindex="0" style="cursor:pointer;" title="View ${esc(n.name)}">
        ${flagHtml}
        <div class="nation-name">${esc(n.name)}</div>
        ${n.season ? `<div class="nation-season-tag">${esc(n.season)}</div>` : ''}
      </div>`;
  }).join('');
  bindFlagImages(grid);
}

/* ── YEAR / SERVER FILTER ────────────────────────────────────── */
function renderSeasonFilter(nations) {
  const filterEl = document.getElementById('nations-filter');
  if (!filterEl) return;

  const seasons = [...new Set(nations.map(n => n.season).filter(Boolean))];
  if (seasons.length < 2) { filterEl.innerHTML = ''; return; } // not worth a filter for one season

  filterEl.innerHTML = `
    <button class="archive-filter-btn active" data-season="all">All</button>
    ${seasons.map(s => `<button class="archive-filter-btn" data-season="${esc(s)}">${esc(s)}</button>`).join('')}
  `;
  filterEl.querySelectorAll('.archive-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      filterEl.querySelectorAll('.archive-filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const active = btn.dataset.season;
      document.querySelectorAll('#nations-grid .nation-flag-item').forEach(card => {
        card.style.display = (active === 'all' || card.dataset.season === active) ? '' : 'none';
      });
    });
  });
}

/* ── DETAIL VIEW ─────────────────────────────────────────────── */
let _nations = [];
let _myOwnedNationIds = [];
/* Names of the server(s) flagged is_current on the history page. Leaders may
   only edit a nation that belongs to the current server — anything on a past
   (or unstarted) server is archival and admin-only. Mirrors the same check in
   the update_own_nation RPC, which is what actually enforces it. */
let _currentServerNames = [];
function isEditableSeason(season) {
  const s = (season || '').trim().toLowerCase();
  if (!s) return true;                        // unassigned nations aren't archived
  if (!_currentServerNames.length) return true; // no current server marked — don't lock anyone out
  return _currentServerNames.includes(s);
}
/* Only nations on the current server belong on this page — nations from
   past servers are archival (see the History page). When no server is
   marked current, show everything rather than an empty page. */
function isCurrentSeason(season) {
  const s = (season || '').trim().toLowerCase();
  if (!s) return true;                        // unassigned nations aren't archival
  if (!_currentServerNames.length) return true;
  return _currentServerNames.includes(s);
}

// Index of the nation whose detail view is currently open, or null. Tracked so
// the ownership lookup — which resolves after the grid is already clickable —
// can re-render an already-open detail once it knows whether to show Edit.
let _openDetailIndex = null;

function openNationDetail(i) {
  const n = _nations[i];
  if (!n) return;
  _openDetailIndex = i;

  document.getElementById('nations-grid').closest('.section').style.display = 'none';
  const detail = document.getElementById('nation-detail-section');
  detail.style.display = '';

  document.getElementById('nation-detail-label').textContent = 'Nation Profile';
  document.getElementById('nation-detail-name').textContent  = n.name;

  const coreFields = [
    ['Leader',        n.leader],
    ['Capital',       n.capital],
    ['Government',    n.government],
    ['Founded',       n.founded],
    ['Founder',       n.founder],
    ['Population',    n.population],
    ['Territory',     n.territory],
    ['Status',        n.status],
    ['Year / Server', n.season],
  ].filter(([,v]) => v);

  const extraFields = n.fields || [];

  const detailFlagFile = safeFlagFile(n.flag);
  const flagHtml = detailFlagFile
    ? `<img src="images/flags/${encodeURIComponent(detailFlagFile)}" alt="${esc(n.name)} flag" data-flag="detail" loading="lazy" decoding="async">`
    : '';

  const tableRows = [...coreFields, ...extraFields.map(f => [f.key, f.value])]
    .map(([k, v]) => `<tr><td style="font-weight:600;padding:6px 16px 6px 0;color:var(--mid);font-size:13px;white-space:nowrap;">${esc(k)}</td><td style="padding:6px 0;font-size:14px;">${esc(v)}</td></tr>`)
    .join('');

  const tableHtml = tableRows
    ? `<table style="border-collapse:collapse;margin-bottom:1.5rem;">${tableRows}</table>`
    : '';

  const bodyHtml = n.body ? `<div class="article-body">${renderMd(n.body)}</div>` : '';

  const isOwner = _myOwnedNationIds.includes(n.id);
  const canEdit = isOwner && isEditableSeason(n.season);
  const lockedHtml = (isOwner && !canEdit) ? `
    <div style="margin-bottom:1.5rem;padding:.9rem 1.1rem;border:1px solid var(--border);border-radius:8px;font-size:13px;color:var(--mid);">
      This nation belongs to <strong>${esc(n.season)}</strong>, which is not the current server. Its details are part of the historical record and can only be changed by an MCA admin.
    </div>` : '';
  const editHtml = canEdit ? `
    <div id="nation-owner-edit-toggle" style="margin-bottom:1.5rem;">
      <button class="btn btn-outline" id="nation-owner-edit-btn" style="font-size:13px;">Edit your nation's info</button>
    </div>
    <div id="nation-owner-edit-form" style="display:none;margin-bottom:1.5rem;padding:1.25rem;border:1px solid var(--border);border-radius:8px;">
      <p style="font-size:12px;color:var(--mid);margin-bottom:1rem;">You can update the fields below. Flag images and the nation name are managed by MCA admins.</p>
      <div class="col2-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
        <div><label class="form-label">Leader(s)</label><input type="text" id="noe-leader" class="form-input" value="${esc(n.leader || '')}"></div>
        <div><label class="form-label">Capital</label><input type="text" id="noe-capital" class="form-input" value="${esc(n.capital || '')}"></div>
        <div><label class="form-label">Government</label><input type="text" id="noe-government" class="form-input" value="${esc(n.government || '')}"></div>
        <div><label class="form-label">Founded</label><input type="text" id="noe-founded" class="form-input" value="${esc(n.founded || '')}"></div>
        <div><label class="form-label">Founder</label><input type="text" id="noe-founder" class="form-input" value="${esc(n.founder || '')}"></div>
        <div><label class="form-label">Population</label><input type="text" id="noe-population" class="form-input" value="${esc(n.population || '')}"></div>
        <div><label class="form-label">Territory</label><input type="text" id="noe-territory" class="form-input" value="${esc(n.territory || '')}"></div>
        <div style="grid-column:1/-1;"><label class="form-label">Status</label><input type="text" id="noe-status" class="form-input" value="${esc(n.status || '')}"></div>
        <div style="grid-column:1/-1;"><label class="form-label">Description</label><textarea id="noe-body" class="form-input" rows="4" style="resize:vertical;">${esc(n.body || '')}</textarea></div>
      </div>
      <div id="nation-owner-edit-error" style="display:none;color:#c0392b;font-size:13px;margin-top:8px;"></div>
      <div style="display:flex;gap:10px;margin-top:1rem;">
        <button class="btn btn-primary" id="nation-owner-save-btn" style="font-size:13px;">Save Changes</button>
        <button class="btn btn-outline" id="nation-owner-cancel-btn" style="font-size:13px;">Cancel</button>
      </div>
    </div>` : '';

  document.getElementById('nation-detail-body').innerHTML = flagHtml + lockedHtml + editHtml + tableHtml + bodyHtml;
  bindFlagImages(document.getElementById('nation-detail-body'));

  if (canEdit) {
    const toggle = document.getElementById('nation-owner-edit-toggle');
    const form = document.getElementById('nation-owner-edit-form');
    document.getElementById('nation-owner-edit-btn').addEventListener('click', () => {
      toggle.style.display = 'none';
      form.style.display = 'block';
    });
    document.getElementById('nation-owner-cancel-btn').addEventListener('click', () => openNationDetail(i));
    document.getElementById('nation-owner-save-btn').addEventListener('click', async () => {
      const btn = document.getElementById('nation-owner-save-btn');
      const errEl = document.getElementById('nation-owner-edit-error');
      errEl.style.display = 'none';
      btn.disabled = true; btn.textContent = 'Saving…';
      const { error } = await supabase.rpc('update_own_nation', {
        p_nation_id: n.id,
        p_leader:     document.getElementById('noe-leader').value,
        p_capital:    document.getElementById('noe-capital').value,
        p_government: document.getElementById('noe-government').value,
        p_founded:    document.getElementById('noe-founded').value,
        p_founder:    document.getElementById('noe-founder').value,
        p_population: document.getElementById('noe-population').value,
        p_territory:  document.getElementById('noe-territory').value,
        p_status:     document.getElementById('noe-status').value,
        p_body:       document.getElementById('noe-body').value,
      });
      if (error) {
        errEl.textContent = error.message || 'Could not save changes.';
        errEl.style.display = 'block';
        btn.disabled = false; btn.textContent = 'Save Changes';
        return;
      }
      const res = await fetch(
        `${SUPABASE_URL_N}/rest/v1/nations?select=*&order=sort_order.asc`,
        { headers: { 'apikey': SUPABASE_ANON_N, 'Authorization': `Bearer ${SUPABASE_ANON_N}` } }
      );
      const rows = await res.json();
      _nations = rows.map(r => ({
        id: r.id, name: r.name, leader: r.leader || '', capital: r.capital || '',
        government: r.government || '', founded: r.founded || '', founder: r.founder || '', population: r.population || '',
        territory: r.territory || '', status: r.status || '', season: r.season || '', flag: r.flag || '', body: r.body || '', fields: [],
      }));
      renderGrid(_nations);
      renderSeasonFilter(_nations);
      openNationDetail(i);
    });
  }
}

function closeNationDetail() {
  _openDetailIndex = null;
  document.getElementById('nations-grid').closest('.section').style.display = '';
  document.getElementById('nation-detail-section').style.display = 'none';
}

/* ── FLAG FORMAT DETECTION ──────────────────────────────────── */
// Portrait ratio (height > width) = PMC banner; landscape = regular flag
function applyFlagClass(img) {
  const isBanner = img.naturalHeight > img.naturalWidth;
  img.classList.add(isBanner ? 'flag-banner' : 'flag-landscape');
}

function applyFlagDetailClass(img) {
  const isBanner = img.naturalHeight > img.naturalWidth;
  img.className = isBanner ? 'flag-detail-banner' : 'flag-detail-landscape';
}

/* Module scripts don't leak top-level functions onto window, but the
   HTML markup calls these via inline onclick/onload attributes — so
   they need to be attached explicitly. */
window.openNationDetail = openNationDetail;
window.closeNationDetail = closeNationDetail;
window.applyFlagClass = applyFlagClass;
window.applyFlagDetailClass = applyFlagDetailClass;
(async function init() {
  const grid = document.getElementById('nations-grid');
  if (!grid) return;

  // Started alongside the nations fetch so the edit gate is known by the time
  // anyone can click into a nation.
  const currentServersPromise = fetch(
    `${SUPABASE_URL_N}/rest/v1/history_servers?select=name&is_current=eq.true`,
    { headers: { 'apikey': SUPABASE_ANON_N, 'Authorization': `Bearer ${SUPABASE_ANON_N}` } }
  ).then(r => r.ok ? r.json() : [])
   .then(rows => { _currentServerNames = rows.map(r => (r.name || '').trim().toLowerCase()).filter(Boolean); })
   .catch(() => { /* leave empty — the RPC still enforces the rule on save */ });

  // Started here rather than after the render below: the grid becomes
  // clickable as soon as it renders, and an owner who clicks straight into
  // their own nation before this resolved used to get a detail view with no
  // Edit button at all.
  const ownershipPromise = (async () => {
    try {
      const user = await getUser();
      if (!user) return;
      const { data } = await supabase.from('nation_owners').select('nation_id').eq('user_id', user.id);
      _myOwnedNationIds = (data || []).map(r => r.nation_id);
    } catch(e) { /* not logged in / owner lookup failed — no edit access, fine */ }
  })();

  try {
    const res = await fetch(
      `${SUPABASE_URL_N}/rest/v1/nations?select=*&order=sort_order.asc`,
      { headers: { 'apikey': SUPABASE_ANON_N, 'Authorization': `Bearer ${SUPABASE_ANON_N}` } }
    );
    if (!res.ok) throw new Error('fetch failed');
    const rows = await res.json();
    _nations = rows.map(r => ({
      id:         r.id,
      name:       r.name,
      leader:     r.leader     || '',
      capital:    r.capital    || '',
      government: r.government || '',
      founded:    r.founded    || '',
      founder:    r.founder    || '',
      population: r.population || '',
      territory:  r.territory  || '',
      status:     r.status     || '',
      season:     r.season     || '',
      flag:       r.flag       || '',
      body:       r.body       || '',
      fields:     [],
    }));
    // Wait for the current-server lookup so past-server nations can be
    // filtered out before anything renders.
    await currentServersPromise;
    _nations = _nations.filter(n => isCurrentSeason(n.season));
    renderGrid(_nations);
    renderSeasonFilter(_nations);
  } catch(e) {
    grid.innerHTML = '<p style="grid-column:1/-1;color:var(--mid);font-size:14px;">Could not load nations. Check back soon.</p>';
  }

  await Promise.all([currentServersPromise, ownershipPromise]);

  // If the visitor already clicked into a nation while the lookups were in
  // flight, re-render that detail now that edit rights are actually known.
  if (_openDetailIndex !== null) openNationDetail(_openDetailIndex);
})();


// ── Delegated actions (strict CSP) ────────────────────────────────
// Replaces the inline click/keydown/onload attributes this file used to
// render: flag images get their orientation class bound after render
// (immediately if already loaded, otherwise on load), and grid items go
// through the same delegated listeners the other pages use.
function bindFlagImages(root) {
  root.querySelectorAll('img[data-flag]').forEach((img) => {
    const apply = img.dataset.flag === 'detail' ? applyFlagDetailClass : applyFlagClass;
    if (img.complete && img.naturalWidth) apply(img);
    else img.addEventListener('load', () => apply(img));
  });
}
document.addEventListener('click', (e) => {
  const actionEl = e.target.closest?.('[data-action]');
  if (!actionEl) return;
  if (actionEl.dataset.action === 'open-nation-detail') openNationDetail(Number(actionEl.dataset.index));
  else if (actionEl.dataset.action === 'close-nation-detail') closeNationDetail();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const t = e.target;
  if (!t || !t.closest) return;
  if (['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return;
  const actionEl = t.closest('[data-action]');
  if (!actionEl) return;
  e.preventDefault();
  if (actionEl.dataset.action === 'open-nation-detail') openNationDetail(Number(actionEl.dataset.index));
  else if (actionEl.dataset.action === 'close-nation-detail') closeNationDetail();
});
