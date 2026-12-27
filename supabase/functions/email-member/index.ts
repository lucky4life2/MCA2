import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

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

  // Only staff who can manage members may email an individual user this way.
  const { data: canManage, error: permErr } = await userClient.rpc('user_has_permission', { perm: 'can_manage_users' });
  if (permErr || !canManage) return json({ error: 'You do not have permission to email members.' }, 403);

  let body: { user_id?: string; subject?: string; message?: string };
  try { body = await req.json(); } catch { return json({ error: 'Invalid request body.' }, 400); }
  const targetId = (body.user_id || '').trim();
  const subject = (body.subject || '').trim();
  const message = (body.message || '').trim();
  if (!targetId) return json({ error: 'user_id is required.' }, 400);
  if (!subject) return json({ error: 'Subject is required.' }, 400);
  if (!message) return json({ error: 'Message is required.' }, 400);
  if (subject.length > 200) return json({ error: 'Subject is too long.' }, 400);
  if (message.length > 10000) return json({ error: 'Message is too long.' }, 400);

  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  const { data: target, error: targetErr } = await adminClient
    .from('profiles')
    .select('id, email, email_access_revoked, display_name, username')
    .eq('id', targetId)
    .single();
  if (targetErr || !target) return json({ error: 'Member not found.' }, 404);
  if (!target.email || target.email_access_revoked) return json({ error: 'This member has no usable email address on file.' }, 400);

  // Sender name from profiles, not user_metadata (which any user can rewrite
  // via auth.updateUser) so it can't be spoofed in the email or the audit log.
  const { data: sender } = await adminClient
    .from('profiles').select('display_name, username').eq('id', user.id).maybeSingle();
  const senderName = sender?.display_name || sender?.username || 'MCA Staff';
  const paragraphs = message.split(/\n{2,}/).map(p => `<p style="font-size:15px;line-height:1.6;margin:0 0 14px;">${escapeHtml(p).replace(/\n/g,'<br>')}</p>`).join('');
  const html = `
    <div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a;">
      <h1 style="font-size:18px;margin:0 0 16px;">${escapeHtml(subject)}</h1>
      ${paragraphs}
      <p style="font-size:12px;color:#999;margin-top:32px;border-top:1px solid #eee;padding-top:16px;">Sent to you by ${escapeHtml(senderName)} via MCA staff tools. Questions? Reply to this email or contact us at minecraftclubofamerica@gmail.com.</p>
    </div>`;

  const resendRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'MCA <noreply@minecraftclubofamerica.me>',
      to: [target.email],
      reply_to: 'minecraftclubofamerica@gmail.com',
      subject,
      html,
    }),
  });
  if (!resendRes.ok) {
    console.error('email-member resend', resendRes.status, await resendRes.text());
    return json({ error: 'Email failed to send.' }, 502);
  }

  await adminClient.from('audit_log').insert({
    actor_id: user.id,
    actor_name: senderName,
    action: 'email_member',
    table_name: 'profiles',
    record_id: target.id,
    summary: `Emailed ${target.display_name || target.username || 'member'}: "${subject}"`,
  });

  return json({ ok: true }, 200);
});
