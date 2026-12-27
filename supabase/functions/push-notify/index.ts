import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-push-secret',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

type Sub = { id: string; user_id?: string; endpoint: string; p256dh: string; auth_key: string; prefs?: any };
type Msg = { title: string; body: string; url: string };

// Delivers one message. `errors` lists the HTTP status codes the push service
// answered with when it refused (never the message or keys), so a bad key or
// contact address shows up in the drain result.
async function sendTo(subs: Sub[], m: Msg) {
  let sent = 0;
  const dead: string[] = [];
  const errors: string[] = [];
  const body = JSON.stringify(m);
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth_key } }, body, { TTL: 86400 });
      sent++;
    } catch (e: any) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) dead.push(s.id);
      errors.push(String(e && e.statusCode ? e.statusCode : 'error') + ' ' + new URL(s.endpoint).host);
    }
  }));
  return { sent, dead, errors };
}

async function sendAll(admin: any, subs: Sub[], m: Msg) {
  const { sent, dead, errors } = await sendTo(subs, m);
  if (dead.length) await admin.from('push_subscriptions').delete().in('id', dead);
  return { sent, removed: dead.length, total: subs.length, errors };
}

const wants = (s: Sub, kind: string) => !s.prefs || s.prefs[kind] !== false;
const SUB_COLS = 'id,user_id,endpoint,p256dh,auth_key,prefs';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const PUB = Deno.env.get('VAPID_PUBLIC_KEY');
    const PRIV = Deno.env.get('VAPID_PRIVATE_KEY');
    const SUBJECT = Deno.env.get('VAPID_SUBJECT');
    if (!PUB || !PRIV || !SUBJECT) return json({ error: 'Notifications are not set up on the server yet.' }, 503);
    webpush.setVapidDetails(SUBJECT, PUB, PRIV);

    const url = Deno.env.get('SUPABASE_URL')!;
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { action, endpoint, articleId } = await req.json();

    if (action === 'drain') {
      const given = req.headers.get('x-push-secret') || '';
      const { data: ok } = given ? await admin.rpc('push_drain_ok', { p_secret: given }) : { data: false };
      if (ok !== true) return json({ error: 'Unauthorized' }, 401);
      const { data: rows } = await admin.from('push_outbox').select('id,user_id,kind,title,body,url')
        .is('sent_at', null).order('id').limit(200);
      let sent = 0;
      const errors: string[] = [];
      if (rows && rows.length) {
        const ids = [...new Set(rows.map((r: any) => r.user_id))];
        const { data: subs } = await admin.from('push_subscriptions').select(SUB_COLS).in('user_id', ids);
        const dead = new Set<string>();
        for (const r of rows) {
          const mine = (subs || []).filter((s: any) => s.user_id === r.user_id && wants(s, r.kind) && !dead.has(s.id));
          const res = await sendTo(mine, { title: r.title, body: r.body, url: r.url });
          sent += res.sent;
          errors.push(...res.errors);
          res.dead.forEach((d) => dead.add(d));
        }
        if (dead.size) await admin.from('push_subscriptions').delete().in('id', [...dead]);
        await admin.from('push_outbox').update({ sent_at: new Date().toISOString() }).in('id', rows.map((r: any) => r.id));
      }
      await admin.from('push_outbox').delete().lt('sent_at', new Date(Date.now() - 7 * 864e5).toISOString());
      return json({ processed: rows?.length || 0, sent, errors: errors.slice(0, 10) });
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Unauthorized' }, 401);
    const userClient = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: authHeader } } });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return json({ error: 'Unauthorized' }, 401);

    if (action === 'key') return json({ key: PUB });

    if (action === 'test') {
      let q = admin.from('push_subscriptions').select(SUB_COLS).eq('user_id', user.id);
      if (endpoint) q = q.eq('endpoint', String(endpoint));
      const { data: subs } = await q;
      if (!subs || !subs.length) return json({ error: 'No device is signed up for notifications.' }, 404);
      return json(await sendAll(admin, subs, { title: 'MyMCA', body: 'Notifications are working.', url: '/app.html' }));
    }

    if (action === 'news') {
      const { data: canManage, error: permErr } = await userClient.rpc('user_has_permission', { perm: 'can_manage_news' });
      if (permErr || !canManage) return json({ error: 'You do not have permission to send news notifications.' }, 403);
      if (!articleId) return json({ error: 'Missing articleId' }, 400);
      const { data: a } = await admin.from('news_articles').select('title,slug,summary,status').eq('id', articleId).single();
      if (!a || a.status !== 'published' || !a.slug) return json({ error: 'Article is not published.' }, 400);
      const { data: subs } = await admin.from('push_subscriptions').select(SUB_COLS);
      const wanted = (subs || []).filter((s: any) => wants(s, 'news'));
      if (!wanted.length) return json({ sent: 0, total: 0 });
      const text = String(a.summary || '').trim();
      return json(await sendAll(admin, wanted, {
        title: String(a.title).slice(0, 120),
        body: text.length > 140 ? text.slice(0, 140).replace(/\s\S*$/, '') + '…' : (text || 'New on MCA'),
        url: '/article.html?slug=' + encodeURIComponent(a.slug),
      }));
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
