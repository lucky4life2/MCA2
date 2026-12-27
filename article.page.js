import { supabase, signedUrlForPublished, resolvePrivateBucketImagesInMarkdown } from './supabase.js';

// Article fields are author-supplied and go through innerHTML below, so
// anything interpolated has to be escaped first.
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// Only http(s) and relative URLs may reach an href/src, so a javascript: or
// data: payload in image_url or a markdown link can't execute.
function safeUrl(url) {
  // Positive allowlist: the browser's own URL parser resolves the value (it
  // strips every leading C0 control char, which the old regex missed) and only
  // http(s) survives. Relative links resolve against this page, so they still work.
  // Empty/missing input must NOT fall through: new URL('', base) resolves to the
  // page URL itself, which would render a broken <img> pointing at this document.
  if (url == null || String(url).trim() === '') return '';
  try {
    const p = new URL(String(url), location.href);
    return (p.protocol === 'https:' || p.protocol === 'http:') ? p.href : '';
  } catch { return ''; }
}

function renderMarkdown(md) {
  if (!md) return '';
  // Reference-style images/links: `[photo-1]: <url>` definitions are
  // collected and stripped; `![alt][photo-1]` / `[text][photo-1]` resolve
  // against them. Body photos are inserted this way so the typing box
  // shows a short readable line instead of a long storage path.
  const refDefs = {};
  md = md.replace(/^\[([^\]]+)\]:[ \t]*(\S+)[ \t]*$/gm, (m, ref, url) => { refDefs[ref.trim().toLowerCase()] = url; return ''; });
  let html = md
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/^#### (.+)$/gm, '<h4>$1</h4>')
    .replace(/^### (.+)$/gm,  '<h3>$1</h3>')
    .replace(/^## (.+)$/gm,   '<h2>$1</h2>')
    .replace(/^# (.+)$/gm,    '<h1>$1</h1>')
    .replace(/^---+$/gm, '<hr>')
    .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(.+?)\*\*/g,     '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g,         '<em>$1</em>')
    // Intraword underscores stay literal (snake_case, file_name.yml), matching
    // CommonMark — `_(.+?)_` used to eat them and italicise the middle.
    .replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/!\[([^\]]*)\]\[([^\]]+)\]/g, (m, alt, ref) => {
      const u = safeUrl(refDefs[ref.trim().toLowerCase()] || '');
      return u ? `<img src="${u}" alt="${alt}" loading="lazy" decoding="async" style="max-width:100%;border-radius:4px;">` : alt;
    })
    .replace(/\[([^\]]+)\]\[([^\]]+)\]/g, (m, text, ref) => {
      const u = safeUrl(refDefs[ref.trim().toLowerCase()] || '');
      return u ? `<a href="${u}" target="_blank" rel="noopener noreferrer">${text}</a>` : text;
    })
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (m, alt, url) => {
      const u = safeUrl(url);
      return u ? `<img src="${u}" alt="${alt}" loading="lazy" decoding="async" style="max-width:100%;border-radius:4px;">` : '';
    })
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, text, url) => {
      const u = safeUrl(url);
      return u ? `<a href="${u}" target="_blank" rel="noopener noreferrer">${text}</a>` : text;
    })
    .replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');
  html = html.replace(/(^[-*] .+\n?)+/gm, match => {
    const items = match.trim().split('\n').map(l => `<li>${l.replace(/^[-*] /,'')}</li>`).join('');
    return `<ul>${items}</ul>`;
  });
  html = html.replace(/(^\d+\. .+\n?)+/gm, match => {
    const items = match.trim().split('\n').map(l => `<li>${l.replace(/^\d+\. /,'')}</li>`).join('');
    return `<ol>${items}</ol>`;
  });
  html = html.split(/\n{2,}/).map(block => {
    block = block.trim();
    if (!block) return '';
    if (/^<(h[1-6]|ul|ol|blockquote|hr|img)/.test(block)) return block;
    return `<p>${block.replace(/\n/g, '<br>')}</p>`;
  }).join('\n');
  return html;
}

function formatDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { year:'numeric', month:'long', day:'numeric' });
}

async function shareArticle(article) {
  const url = `${location.origin}/article.html?slug=${encodeURIComponent(article.slug)}`;
  if (navigator.share) {
    try {
      await navigator.share({ title: article.title || 'Minecraft Club of America', url });
      return;
    } catch (e) { /* fall through to clipboard */ }
  }
  try {
    await navigator.clipboard.writeText(url);
    const btn = document.getElementById('share-btn');
    if (btn) {
      const orig = btn.innerHTML;
      btn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Copied!`;
      btn.style.background = 'var(--green, #22c55e)'; btn.style.color = '#fff'; btn.style.borderColor = 'transparent';
      setTimeout(() => { btn.innerHTML = orig; btn.style.background = ''; btn.style.color = ''; btn.style.borderColor = ''; }, 2000);
    }
  } catch {
    // Fallback for browsers without clipboard permission: copy from a
    // temporary field; only fall back to a manual prompt if that fails.
    let copied = false;
    try {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      copied = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (err) { /* fall through to prompt */ }
    if (copied) {
      const btn = document.getElementById('share-btn');
      if (btn) {
        const orig = btn.innerHTML;
        btn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Copied!`;
        btn.style.background = 'var(--green, #22c55e)'; btn.style.color = '#fff'; btn.style.borderColor = 'transparent';
        setTimeout(() => { btn.innerHTML = orig; btn.style.background = ''; btn.style.color = ''; btn.style.borderColor = ''; }, 2000);
      }
    } else {
      prompt('Copy this link:', url);
    }
  }
}

const loadingEl = document.getElementById('article-loading');
const errorEl   = document.getElementById('article-error');
const bodyEl    = document.getElementById('article-body');

const params = new URLSearchParams(location.search);
const slug   = params.get('slug');

if (!slug) {
  loadingEl.style.display = 'none';
  errorEl.textContent = 'No article specified.';
  errorEl.style.display = 'block';
} else {
  try {
    const { data: articles, error } = await supabase
      .from('news_articles')
      .select('id,title,slug,summary,body,category,author_name,published_at,updated_at,image_url,hero_images,status')
      .eq('status', 'published')
      .eq('slug', slug)
      .limit(1);

    if (error) throw error;
    const article = articles?.[0];

    if (!article) {
      loadingEl.style.display = 'none';
      errorEl.textContent = 'Article not found.';
      errorEl.style.display = 'block';
    } else {
      document.title = `${article.title} — Minecraft Club of America`;
      const cat = (article.category && article.category.toLowerCase() !== 'featured') ? article.category : 'General';

      // Coauthor byline — best-effort until the coauthoring migration is applied.
      let byline = '';
      try {
        const { data: co } = await supabase.from('news_articles')
          .select('coauthor_ids').eq('id', article.id).limit(1);
        const ids = co?.[0]?.coauthor_ids || [];
        if (ids.length) {
          const { data: profiles } = await supabase.from('public_profiles')
            .select('id,username,display_name').in('id', ids);
          const names = (profiles || []).map(p => p.display_name || p.username || 'Unknown');
          const all = [...(article.author_name ? [article.author_name] : []),
                       ...names.filter(n => n !== article.author_name)];
          if (all.length === 1) byline = `By ${all[0]}`;
          else if (all.length === 2) byline = `By ${all[0]} and ${all[1]}`;
          else if (all.length > 2) byline = `By ${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
        }
      } catch { /* migration not applied yet — fall through to author-only */ }
      if (!byline && article.author_name) byline = `By ${article.author_name}`;

      // Strip leading # Title from body if it duplicates the article title
      const bodyMdRaw = (article.body || '').replace(/^#\s+.+\n?/, '').trim();

      // news-images is a private bucket: the stored image_url is a storage
      // path (or a legacy public URL). Mint a signed URL for the hero
      // images and for any inline photos embedded in the body markdown.
      // This page only ever loads published rows, so the publication
      // gate passes here; a failed mint renders no hero image.
      const heroUrl = await signedUrlForPublished('news-images', article.image_url, { status: article.status });
      const extraHeroes = (Array.isArray(article.hero_images) ? article.hero_images : []).filter(v => typeof v === 'string' && v);
      const extraHeroUrls = [];
      for (const v of extraHeroes) {
        const u = await signedUrlForPublished('news-images', v, { status: article.status });
        if (u) extraHeroUrls.push(u);
      }
      // Main hero first, then the extra heroes; extraStart is the gallery
      // index of the first extra (1 when there is a main hero, 0 when the
      // main slot is empty and the extras carry the gallery alone).
      const heroGallery = [];
      if (safeUrl(heroUrl)) heroGallery.push(safeUrl(heroUrl));
      const extraStart = heroGallery.length;
      for (const u of extraHeroUrls) { const s = safeUrl(u); if (s) heroGallery.push(s); }
      const bodyMd = await resolvePrivateBucketImagesInMarkdown('news-images', bodyMdRaw, { status: article.status });

      bodyEl.innerHTML = `
        <div class="article-hero">
          <div class="article-hero-inner">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1.5rem;gap:1rem;flex-wrap:wrap;">
              <a href="news.html" class="article-back">← Back to News</a>
              <button id="share-btn" type="button" aria-label="Copy a link to this article" style="display:inline-flex;align-items:center;gap:8px;padding:0.45rem 1.1rem;border-radius:6px;border:1px solid var(--border);background:var(--white);color:var(--black);font-size:13px;font-weight:500;cursor:pointer;transition:background .15s,color .15s;">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
                Share
              </button>
            </div>
            ${heroGallery.length ? `<div class="article-image" style="margin-bottom:2rem;"><img id="article-hero-main" src="${esc(heroGallery[0])}" alt="${esc(article.title)}" decoding="async">${extraHeroUrls.length ? `<div id="article-hero-thumbs" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">${extraHeroUrls.map((u, i) => `<img src="${esc(safeUrl(u))}" data-hero-thumb="${extraStart + i}" alt="Hero photo ${extraStart + i + 1}" width="72" height="54" loading="lazy" decoding="async" style="width:72px;height:54px;object-fit:cover;border-radius:4px;cursor:pointer;">`).join('')}</div>` : ''}</div>` : ''}
            <div class="article-meta-top">
              <span class="news-card-category">${esc(cat)}</span>
              <span style="font-size:12px;color:var(--muted);">${esc(formatDate(article.published_at))}</span>
              ${article.updated_at && article.published_at && new Date(article.updated_at) > new Date(article.published_at) ? `<span style="font-size:12px;color:var(--muted);">Last updated ${esc(formatDate(article.updated_at))}</span>` : ''}
              ${byline ? `<span style="font-size:12px;color:var(--muted);">${esc(byline)}</span>` : ''}
            </div>
            <h1 class="article-title">${esc(article.title)}</h1>
            ${article.summary ? `<p class="article-summary">${esc(article.summary)}</p>` : ''}
          </div>
        </div>
        <div class="content article-content">
          <div class="article-hero-inner">
            <div class="article-body">
              ${renderMarkdown(bodyMd)}
            </div>
          </div>
        </div>`;

      document.getElementById('share-btn').addEventListener('click', () => shareArticle(article));

      // Extra hero images: clicking a thumbnail swaps the main hero photo.
      const heroThumbs = document.querySelectorAll('#article-hero-thumbs [data-hero-thumb]');
      heroThumbs.forEach(thumb => thumb.addEventListener('click', () => {
        const main = document.getElementById('article-hero-main');
        const url = heroGallery[Number(thumb.dataset.heroThumb)];
        if (main && url) {
          main.src = url;
          heroThumbs.forEach(t => t.style.outline = t === thumb ? '2px solid var(--blue)' : 'none');
        }
      }));

      loadingEl.style.display = 'none';
      bodyEl.style.display = 'block';
    }
  } catch (err) {
    loadingEl.style.display = 'none';
    errorEl.textContent = `Failed to load article: ${err.message}`;
    errorEl.style.display = 'block';
  }
}
