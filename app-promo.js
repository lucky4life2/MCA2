// PAUSED until launch: no page loads this file right now. To bring the "Get MyMCA" prompts back, add <div data-app-promo="card"></div> (account.html, economy.html) and <div data-app-promo="banner"></div> (index.html) plus <script src="app-promo.js" defer></script> to those pages.
// "Get MyMCA" prompts. Pages drop an empty <div data-app-promo="banner|card">
// where the prompt belongs; this fills it in. It only shows on phones and
// tablets that have not installed MyMCA (the Home Screen app), and links to
// /app, which shows the install steps. Nothing here touches accounts or data.
(function () {
  var slots = document.querySelectorAll('[data-app-promo]');
  if (!slots.length) return;

  var installed = window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  var ua = navigator.userAgent || '';
  var phone = /iPhone|iPad|iPod|Android/.test(ua) ||
    (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (installed || !phone) return;

  var KEY = 'mca_app_promo_dismissed';
  function dismissed() { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  function remember() { try { localStorage.setItem(KEY, '1'); } catch (e) { /* ignore */ } }

  function el(tag, css, text) {
    var n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text) n.textContent = text;
    return n;
  }

  slots.forEach(function (slot) {
    var banner = slot.getAttribute('data-app-promo') === 'banner';
    if (banner && dismissed()) return;

    var box = el('div',
      'display:flex;align-items:center;gap:12px;flex-wrap:wrap;background:#fff;border:1px solid var(--border,#dde3ee);' +
      'border-left:4px solid var(--blue,#18489e);border-radius:12px;padding:14px 16px;margin:0 0 16px;box-shadow:0 1px 2px rgba(0,0,0,.04);');
    var text = el('div', 'flex:1 1 220px;min-width:0;');
    text.appendChild(el('div', 'font-weight:700;font-size:15px;color:var(--blue,#18489e);', 'Get MyMCA on your Home Screen'));
    text.appendChild(el('div', 'font-size:13px;color:var(--muted,#5b6577);margin-top:2px;line-height:1.4;',
      'Your Marks, businesses and recent activity, one tap from your phone.'));
    box.appendChild(text);

    var link = el('a',
      'background:var(--blue,#18489e);color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:10px 16px;border-radius:10px;white-space:nowrap;',
      'See how');
    link.href = '/app';
    box.appendChild(link);

    if (banner) {
      var close = el('button',
        'background:none;border:none;color:var(--muted,#5b6577);font-size:22px;line-height:1;cursor:pointer;padding:4px 8px;', '\u00d7');
      close.type = 'button';
      close.setAttribute('aria-label', 'Dismiss');
      close.addEventListener('click', function () { remember(); box.remove(); });
      box.appendChild(close);
    }
    slot.appendChild(box);
  });
})();
