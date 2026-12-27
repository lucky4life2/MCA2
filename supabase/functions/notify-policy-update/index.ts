import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const SITE_URL = 'https://minecraftclubofamerica.me';

function escapeHtml(s: string) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c] as string));
}
function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
  const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
  const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
  if (!RESEND_API_KEY) return json({ error: 'Email delivery not configured.' }, 500);

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return json({ error: 'Unauthorized' }, 401);
  const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authHeader } } });
  const { data: { user }, error: userErr } = await userClient.auth.getUser();
  if (userErr || !user) return json({ error: 'Unauthorized' }, 401);

  const { data: canManage, error: permErr } = await userClient.rpc('user_has_permission', { perm: 'can_manage_config' });
  if (permErr || !canManage) return json({ error: 'You do not have permission to send legal notices.' }, 403);

  let body: { document?: string; summary?: string };
  try { body = await req.json(); } catch { return json({ error: 'Invalid request body.' }, 400); }
  const docKey = body.document === 'terms' ? 'terms' : body.document === 'privacy' ? 'privacy' : null;
  if (!docKey) return json({ error: 'document must be "terms" or "privacy".' }, 400);
  const summary = (body.summary || '').trim();

  const docLabel = docKey === 'terms' ? 'Terms of Service' : 'Privacy Policy';
  const docUrl = `${SITE_URL}/${docKey}.html`;

  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  // Recipients: every member with a usable, non-revoked email — this is a
  // legally required notice, not a newsletter, so it does NOT filter on
  // news_email_opt_in the way notify-news-subscribers does.
  const { data: members, error: memErr } = await adminClient
    .from('profiles')
    .select('email')
    .not('email', 'is', null)
    .neq('email_access_revoked', true);
  if (memErr) return json({ error: memErr.message }, 500);

  // Plus the parent/guardian on file for any approved (active) under-13 account —
  // parents may have no MCA account of their own, so they wouldn't otherwise be reached.
  const { data: parents, error: parErr } = await adminClient
    .from('minor_consent')
    .select('parent_email')
    .eq('status', 'approved')
    .not('parent_email', 'is', null);
  if (parErr) return json({ error: parErr.message }, 500);

  const emails = new Set<string>();
  (members || []).forEach(m => m.email && emails.add(m.email));
  (parents || []).forEach(p => p.parent_email && emails.add(p.parent_email));
  const recipients = Array.from(emails);
  if (recipients.length === 0) return json({ ok: true, sent: 0, total: 0, message: 'No recipients found.' }, 200);

  const subject = `MCA ${docLabel} Updated`;
  const html = `
    <div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a;">
      <h1 style="font-size:20px;margin:0 0 14px;">Our ${escapeHtml(docLabel)} has been updated</h1>
      <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Minecraft Club of America has made a change to its ${escapeHtml(docLabel)}. ${summary ? 'Summary of what changed: ' + escapeHtml(summary) : 'Please review the updated document for details.'}</p>
      <a href="${docUrl}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 20px;border-radius:6px;font-size:14px;font-weight:600;">Read the updated ${escapeHtml(docLabel)}</a>
      <p style="font-size:12px;color:#999;margin-top:32px;border-top:1px solid #eee;padding-top:16px;">You're receiving this required notice because you (or a child in your care) have an MCA account, or you're the parent/guardian on file for one. Questions? Reply to this email or contact us at minecraftclubofamerica@gmail.com.</p>
    </div>`;

  const CHUNK = 100;
  let sent = 0;
  const failures: string[] = [];
  for (let i = 0; i < recipients.length; i += CHUNK) {
    const chunk = recipients.slice(i, i + CHUNK);
    const batchBody = chunk.map(email => ({ from: 'MCA <noreply@minecraftclubofamerica.me>', to: [email], subject, html }));
    const resendRes = await fetch('https://api.resend.com/emails/batch', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(batchBody),
    });
    if (resendRes.ok) sent += chunk.length; else failures.push(await resendRes.text());
  }

  return json({ ok: failures.length === 0, sent, total: recipients.length, errors: failures.length ? failures : undefined }, 200);
});
