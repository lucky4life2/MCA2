import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
const CORS = { 'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };

// Unauthenticated, and a correct guess hands back a session — so the number of
// guesses a single code tolerates has to be capped.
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

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
    const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
    const { email, code } = await req.json();
    if (!email || !code) return new Response(JSON.stringify({ error: 'Missing email or code.' }), { status: 400, headers: CORS });
    const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    // Look the user up by profiles.email instead of auth.admin.listUsers(),
    // which only returns one page (default 50) of users and would silently
    // stop finding accounts past that page as the club grows.
    const normalizedEmail = String(email).toLowerCase().trim();
    const { data: profileRow } = await adminClient.from('profiles').select('id').eq('email', normalizedEmail).maybeSingle();
    let user: { id: string; email?: string | null } | null = null;
    if (profileRow?.id) {
      const { data: lookup } = await adminClient.auth.admin.getUserById(profileRow.id);
      user = lookup?.user ?? null;
    }
    if (!user) return new Response(JSON.stringify({ error: 'Invalid or expired code.' }), { status: 400, headers: CORS });
    const { data: profile } = await adminClient.from('profiles').select('password_reset_token, password_reset_expires').eq('id', user.id).single();
    if (!profile?.password_reset_expires || new Date(profile.password_reset_expires) < new Date()) return new Response(JSON.stringify({ error: 'Code has expired.' }), { status: 400, headers: CORS });

    // Count this guess before checking it (atomic, returns the new total).
    const { data: attempts, error: attemptErr } = await adminClient.rpc('consume_code_attempt', {
      p_user_id: user.id,
      p_kind: 'password_reset',
    });
    if (attemptErr) return new Response(JSON.stringify({ error: 'Could not check the code. Please try again.' }), { status: 500, headers: CORS });
    if ((attempts ?? 0) > MAX_CODE_ATTEMPTS) {
      await adminClient.from('profiles').update({ password_reset_token: null, password_reset_expires: null }).eq('id', user.id);
      return new Response(JSON.stringify({ error: 'Too many incorrect attempts. Please request a new code.' }), { status: 429, headers: CORS });
    }

    // password_reset_token holds a SHA-256 hash, not the plaintext code.
    const codeHash = await sha256Hex(String(code).trim());
    if (!timingSafeEqual(codeHash, String(profile.password_reset_token ?? ''))) return new Response(JSON.stringify({ error: 'Invalid code.' }), { status: 400, headers: CORS });
    await adminClient.from('profiles').update({ password_reset_token: null, password_reset_expires: null, password_reset_attempts: 0 }).eq('id', user.id);
    const { data: linkData } = await adminClient.auth.admin.generateLink({ type: 'magiclink', email: user.email! });
    const url = new URL(linkData!.properties.action_link);
    const token_hash = url.searchParams.get('token_hash') || linkData!.properties.hashed_token;
    const anonClient = createClient(SUPABASE_URL, ANON_KEY);
    const { data: sessionData } = await anonClient.auth.verifyOtp({ token_hash: token_hash!, type: 'magiclink' });
    return new Response(JSON.stringify({ success: true, access_token: sessionData?.session?.access_token, refresh_token: sessionData?.session?.refresh_token }), { status: 200, headers: CORS });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: CORS });
  }
});
