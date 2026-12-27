import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Unsalted SHA-256 is enough for a single-use 15-minute code; verify-email-code
// hashes the submitted code the same way, so this MUST store the hash.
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

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;


// AAL step-up (audit 2026-12-26): a password-only (AAL1) session of an
// MFA-enrolled user must not reach sensitive actions by calling this
// function directly, bypassing the client's MFA redirect. Mirrors
// private.aal2_ok() in the database. Fail closed on any error.
async function aal2Satisfied(userClient: any, authHeader: string): Promise<boolean> {
  try {
    const token = authHeader.replace(/^Bearer\s+/i, '');
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (payload?.aal === 'aal2') return true;
    const { data, error } = await userClient.auth.mfa.listFactors();
    if (error || !data) return false;
    const factors = data.all ?? [...(data.totp ?? []), ...(data.phone ?? [])];
    return !factors.some((f: any) => f.status === 'verified');
  } catch { return false; }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  try {
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
    const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });

    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
    if (!(await aal2Satisfied(userClient, authHeader))) return new Response(JSON.stringify({ error: 'Please complete two-factor verification first.', code: 'mfa_required' }), { status: 403, headers: CORS });

    // Only the address is sent here; the password is submitted with the code
    // in step 2, so it never reaches the database.
    const body = await req.json().catch(() => ({}));
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!email || email.length > 320 || !EMAIL_RE.test(email)) {
      return new Response(JSON.stringify({ error: 'Please enter a valid email address.' }), { status: 400, headers: CORS });
    }

    const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    // Each call emails an arbitrary address and resets the guess counter, so
    // cap it: 3 codes per account per hour. Fail closed if the limiter errors.
    const { data: withinLimit, error: rlErr } = await adminClient.rpc('check_rate_limit', {
      p_key: `add-email:${user.id}`, p_max_count: 3, p_window_seconds: 3600,
    });
    if (rlErr || !withinLimit) {
      return new Response(JSON.stringify({ error: 'Too many verification emails. Please wait an hour and try again.' }), { status: 429, headers: CORS });
    }

    const { data: inUse, error: inUseErr } = await adminClient.rpc('email_in_use', {
      p_email: email, p_exclude_user_id: user.id,
    });
    if (inUseErr) {
      console.error('add-email-to-account email_in_use', inUseErr);
      return new Response(JSON.stringify({ error: 'Something went wrong. Please try again.' }), { status: 500, headers: CORS });
    }
    if (inUse) {
      return new Response(JSON.stringify({ error: 'That email is already associated with another account.' }), { status: 409, headers: CORS });
    }

    const code = generateSixDigitCode();
    const codeHash = await sha256Hex(code);
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    const { error: pendingErr } = await adminClient.from('profiles').update({
      pending_email: email,
      pending_email_token: codeHash,
      pending_email_expires: expires,
      pending_email_attempts: 0,
    }).eq('id', user.id);
    if (pendingErr) {
      console.error('add-email-to-account update', pendingErr);
      return new Response(JSON.stringify({ error: 'Something went wrong. Please try again.' }), { status: 500, headers: CORS });
    }

    const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
    if (!RESEND_API_KEY) {
      return new Response(JSON.stringify({ error: 'Email delivery is not configured.' }), { status: 500, headers: CORS });
    }

    const emailBody = `<p>Your MCA verification code is:</p><h2 style="letter-spacing:4px;font-size:32px;">${code}</h2><p>This code expires in 15 minutes. Do not share it with anyone.</p>`;
    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'MCA <noreply@minecraftclubofamerica.me>',
        to: [email],
        subject: `Your MCA verification code: ${code}`,
        html: emailBody,
      }),
    });
    if (!resendRes.ok) {
      console.error('add-email-to-account resend', resendRes.status, await resendRes.text());
      return new Response(JSON.stringify({ error: 'Failed to send verification email. Please try again.' }), { status: 500, headers: CORS });
    }

    return new Response(JSON.stringify({ success: true, confirmed: false, codeSent: true }), { status: 200, headers: CORS });
  } catch (e) {
    console.error('add-email-to-account', e);
    return new Response(JSON.stringify({ error: 'Something went wrong. Please try again.' }), { status: 500, headers: CORS });
  }
});
