import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// CSPRNG six-digit code with rejection sampling (uniform digits).
function generateSixDigitCode(): string {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0xFFFFFFFF / 1000000) * 1000000;
  let value: number;
  do {
    crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return String(value % 1000000).padStart(6, '0');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  try {
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
    const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');

    if (!RESEND_API_KEY) {
      return new Response(JSON.stringify({ error: 'Email delivery not configured.' }), { status: 500, headers: CORS });
    }

    const { email } = await req.json().catch(() => ({}));
    if (!email || typeof email !== 'string' || email.length > 320) {
      return new Response(JSON.stringify({ error: 'Missing email.' }), { status: 400, headers: CORS });
    }

    const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const normalizedEmail = email.toLowerCase().trim();

    // Each new code resets the per-code guess counter, so without a cap on
    // how often codes are issued the 5-guess limit could be looped forever
    // (and the mailbox bombed). Limits: 3 codes / email / hour and
    // 10 requests / IP / hour. Keyed on the submitted email, not the account,
    // so the response is identical whether or not an account exists.
    // Fail closed if the limiter itself errors.
    const ip = (req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
    const [byEmail, byIp] = await Promise.all([
      adminClient.rpc('check_rate_limit', { p_key: `pwreset:email:${normalizedEmail}`, p_max_count: 3, p_window_seconds: 3600 }),
      adminClient.rpc('check_rate_limit', { p_key: `pwreset:ip:${ip}`, p_max_count: 10, p_window_seconds: 3600 }),
    ]);
    if (byEmail.error || byIp.error || !byEmail.data || !byIp.data) {
      return new Response(JSON.stringify({ error: 'Too many reset requests. Please wait an hour and try again.' }), { status: 429, headers: CORS });
    }

    const { data: profileRow } = await adminClient
      .from('profiles')
      .select('id')
      .eq('email', normalizedEmail)
      .maybeSingle();

    let user: { id: string; email?: string | null } | null = null;
    if (profileRow?.id) {
      const { data: lookup } = await adminClient.auth.admin.getUserById(profileRow.id);
      user = lookup?.user ?? null;
    }

    // Always respond success to avoid revealing whether an account exists.
    if (!user) {
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: CORS });
    }

    const code = generateSixDigitCode();
    const codeHash = await sha256Hex(code);
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    const { error: upErr } = await adminClient
      .from('profiles')
      .update({ password_reset_token: codeHash, password_reset_expires: expires, password_reset_attempts: 0 })
      .eq('id', user.id);
    if (upErr) {
      return new Response(JSON.stringify({ error: 'Failed to initiate reset. Please try again.' }), { status: 500, headers: CORS });
    }

    const emailBody = `<p>Your MCA password reset code is:</p><h2 style="letter-spacing:4px;font-size:32px;">${code}</h2><p>This code expires in 15 minutes. If you didn't request this, you can ignore this email.</p>`;
    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'MCA <noreply@minecraftclubofamerica.me>',
        to: [normalizedEmail],
        subject: `Your MCA password reset code: ${code}`,
        html: emailBody,
      }),
    });

    if (!resendRes.ok) {
      console.error('request-password-reset resend', resendRes.status, await resendRes.text());
      return new Response(JSON.stringify({ error: 'Failed to send reset email. Please try again.' }), { status: 500, headers: CORS });
    }

    return new Response(JSON.stringify({ success: true }), { status: 200, headers: CORS });
  } catch (e) {
    console.error('request-password-reset', e);
    return new Response(JSON.stringify({ error: 'Something went wrong. Please try again.' }), { status: 500, headers: CORS });
  }
});
