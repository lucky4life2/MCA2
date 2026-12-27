import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  try {
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
    const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;

    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
    const accessToken = authHeader.slice(7);

    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });

    const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { data: profile } = await adminClient
      .from('profiles')
      .select('account_status')
      .eq('id', user.id)
      .maybeSingle();

    const status = profile?.account_status ?? 'active';

    if (status === 'frozen' || status === 'terminated') {
      // End every OTHER session for this user; the current one stays so
      // account.html can show the appeal screen. admin.signOut takes the
      // caller's access token (it previously got a user id and always failed).
      const { error } = await adminClient.auth.admin.signOut(accessToken, 'others');
      if (error) console.error('check-account-status signOut', error.message);
    }

    return new Response(JSON.stringify({ status }), {
      status: 200,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  } catch (e) {
    console.error('check-account-status', e);
    return new Response(JSON.stringify({ error: 'Something went wrong.' }), { status: 500, headers: CORS });
  }
});
