import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const MAX_CODE_ATTEMPTS = 5;

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}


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

    // The password comes from the browser, which held it across the two steps
    // of the flow. It is never written to the database.
    const { code, password } = await req.json();
    if (!code) return new Response(JSON.stringify({ error: 'Missing code' }), { status: 400, headers: CORS });
    if (!password) {
      return new Response(JSON.stringify({ error: 'Your session expired before the password could be set. Please start over.' }), { status: 400, headers: CORS });
    }

    const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    const { data: profile, error: profileErr } = await adminClient
      .from('profiles')
      .select('pending_email, pending_email_token, pending_email_expires')
      .eq('id', user.id)
      .single();
    if (profileErr || !profile || !profile.pending_email) {
      return new Response(JSON.stringify({ error: 'No pending email request found. Please start over.' }), { status: 400, headers: CORS });
    }
    if (!profile.pending_email_expires || new Date(profile.pending_email_expires) < new Date()) {
      return new Response(JSON.stringify({ error: 'This code has expired. Please request a new one.' }), { status: 400, headers: CORS });
    }

    // Count this guess before checking it (atomic, returns the new total).
    const { data: attempts, error: attemptErr } = await adminClient.rpc('consume_code_attempt', {
      p_user_id: user.id,
      p_kind: 'pending_email',
    });
    if (attemptErr) {
      return new Response(JSON.stringify({ error: 'Could not check the code. Please try again.' }), { status: 500, headers: CORS });
    }
    if ((attempts ?? 0) > MAX_CODE_ATTEMPTS) {
      await adminClient.from('profiles').update({
        pending_email_token: null,
        pending_email_expires: null,
      }).eq('id', user.id);
      return new Response(JSON.stringify({ error: 'Too many incorrect attempts. Please request a new code.' }), { status: 429, headers: CORS });
    }

    // pending_email_token holds a SHA-256 hash, not the plaintext code.
    const codeHash = await sha256Hex(String(code).trim());
    if (!timingSafeEqual(codeHash, String(profile.pending_email_token ?? ''))) {
      return new Response(JSON.stringify({ error: 'Invalid code.' }), { status: 400, headers: CORS });
    }

    const email = profile.pending_email;

    // Code matches - now actually attach the email + password to this account.
    const { error: pwErr } = await adminClient.rpc('link_email_with_password', {
      p_user_id: user.id, p_email: email, p_password: password,
    });
    if (pwErr) return new Response(JSON.stringify({ error: pwErr.message }), { status: 500, headers: CORS });

    const { error: identityErr } = await adminClient.rpc('restore_email_identity', {
      p_user_id: user.id, p_email: email,
    });
    if (identityErr) return new Response(JSON.stringify({ error: identityErr.message }), { status: 500, headers: CORS });

    await adminClient.from('profiles').update({
      email,
      pending_email: null,
      pending_email_token: null,
      pending_email_expires: null,
      pending_email_attempts: 0,
    }).eq('id', user.id);

    await adminClient.auth.admin.updateUserById(user.id, { email });

    return new Response(JSON.stringify({ success: true }), { status: 200, headers: CORS });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: CORS });
  }
});
