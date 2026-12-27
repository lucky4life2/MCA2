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
    if (!authHeader) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });

    // Verify caller has can_manage_users permission
    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { error: permErr } = await userClient.rpc('require_permission', { permission_name: 'can_manage_users' });
    if (permErr) return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: CORS });

    const { email } = await req.json();
    if (!email) return new Response(JSON.stringify({ error: 'Missing email' }), { status: 400, headers: CORS });

    // Use admin client to generate + send verification email
    const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { error } = await adminClient.auth.admin.generateLink({ type: 'signup', email });
    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500, headers: CORS });

    return new Response(JSON.stringify({ success: true }), { status: 200, headers: CORS });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: CORS });
  }
});
