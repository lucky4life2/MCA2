import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const BAD_CREDS = 'Invalid login credentials';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  try {
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
    const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;

    const body = await req.json().catch(() => ({}));
    // `email` may also be a username. Usernames are resolved here with the
    // service role so an email address is never returned to the browser
    // (this replaces the public get_email_by_username RPC).
    const identifier = typeof body.email === 'string' ? body.email.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!identifier || !password || identifier.length > 320) {
      return new Response(JSON.stringify({ error: 'Missing email or password' }), { status: 400, headers: CORS });
    }

    const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    let email = identifier.toLowerCase();
    if (!identifier.includes('@')) {
      const { data: byName } = await adminClient
        .from('profiles')
        .select('email')
        .ilike('username', identifier.replace(/[\\%_]/g, '\\$&'))
        .limit(1)
        .maybeSingle();
      // Same response as a wrong password, so usernames can't be enumerated.
      if (!byName?.email) {
        return new Response(JSON.stringify({ error: BAD_CREDS }), { status: 401, headers: CORS });
      }
      email = byName.email.toLowerCase();
    }

    // Server-side profile check
    const { data: profile } = await adminClient
      .from('profiles')
      .select('email_access_revoked, account_status')
      .eq('email', email)
      .maybeSingle();

    if (profile?.email_access_revoked === true) {
      return new Response(
        JSON.stringify({ error: 'Email sign-in has been disabled for this account. Please sign in with Discord.' }),
        { status: 403, headers: CORS }
      );
    }
    // NOTE: frozen/terminated accounts are intentionally allowed to sign in.
    // account.html detects account_status after login and restricts them to
    // an appeal-only screen (no normal account access). Hard-blocking sign-in
    // here meant frozen/terminated users could never reach that appeal screen,
    // since freeze_account() also deletes their sessions server-side.

    const anonClient = createClient(SUPABASE_URL, ANON_KEY);
    const { data, error: signInErr } = await anonClient.auth.signInWithPassword({ email, password });
    if (signInErr) {
      return new Response(JSON.stringify({ error: BAD_CREDS }), { status: 401, headers: CORS });
    }

    // Require a confirmed email before handing out a session. The password
    // grant succeeds for an unconfirmed account, so an account whose signup
    // code was never entered must finish the code check instead.
    if (!data.user?.email_confirmed_at) {
      if (data.session?.access_token) {
        await adminClient.auth.admin.signOut(data.session.access_token, 'global').catch(() => {});
      }
      return new Response(JSON.stringify({
        error: 'Please verify your email address before signing in.',
        needsVerification: true,
        userId: data.user!.id,
      }), { status: 403, headers: CORS });
    }

    return new Response(JSON.stringify({
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      expires_at: data.session.expires_at,
      user: data.user,
      account_status: profile?.account_status ?? 'active',
    }), { status: 200, headers: { ...CORS, 'Content-Type': 'application/json' } });

  } catch (e) {
    console.error('sign-in-with-email', e);
    return new Response(JSON.stringify({ error: 'Sign-in failed. Please try again.' }), { status: 500, headers: CORS });
  }
});
