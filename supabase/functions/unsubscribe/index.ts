import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body, status) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method === 'GET') return json({ ok: false, hint: 'POST to unsubscribe.' }, 405);
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const url = new URL(req.url);
  const uid = url.searchParams.get('uid') || '';
  const token = url.searchParams.get('token') || '';
  const scope = url.searchParams.get('scope') || 'news';

  if (!uid || !token) return json({ error: 'Missing or invalid unsubscribe link.' }, 400);
  if (scope !== 'news' && scope !== 'tasks' && scope !== 'all') {
    return json({ error: 'Missing or invalid unsubscribe link.' }, 400);
  }

  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  const { data: profile, error: fetchErr } = await adminClient
    .from('profiles')
    .select('id, email_unsub_token, news_email_opt_in, task_email_opt_in')
    .eq('id', uid)
    .maybeSingle();

  if (fetchErr || !profile) return json({ error: 'Missing or invalid unsubscribe link.' }, 404);
  if (profile.email_unsub_token !== token) return json({ error: 'Missing or invalid unsubscribe link.' }, 400);

  const update = {};
  if (scope === 'news' || scope === 'all') {
    update.news_email_opt_in = false;
    // A dormant account's saved preference is restored on reactivation;
    // clear it so an unsubscribe made while dormant sticks.
    update.news_email_opt_in_before_deactivation = null;
  }
  if (scope === 'tasks' || scope === 'all') update.task_email_opt_in = false;

  const { error: updateErr } = await adminClient.from('profiles').update(update).eq('id', uid);
  if (updateErr) return json({ error: updateErr.message }, 500);

  return json({ ok: true, scope }, 200);
});
