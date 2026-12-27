import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-mca-plugin-key',
};

// How recently the plugin must have sent a heartbeat for the bridge to be
// considered "online". The plugin should heartbeat every ~60s; we allow
// 2.5x that interval before declaring it offline.
const HEARTBEAT_STALE_AFTER_MS = 150_000;

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
  const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const PLUGIN_SECRET = Deno.env.get('MCA_PLUGIN_SECRET');
  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  // Health check used by the admin page's "Ping Bridge" button.
  // This used to just confirm the Edge Function itself was deployed,
  // which made it say "Online" even when the in-game plugin was never
  // running. It now reports whether the plugin has actually checked in
  // recently via heartbeat.
  if (req.method === 'GET') {
    const { data: row } = await adminClient
      .from('settings')
      .select('value, updated_at')
      .eq('key', 'plugin_heartbeat')
      .maybeSingle();

    let pluginOnline = false;
    let lastSeen: string | null = null;
    let serverName: string | null = null;

    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value);
        lastSeen = parsed.last_seen ?? row.updated_at ?? null;
        serverName = parsed.server ?? null;
      } catch {
        lastSeen = row.updated_at ?? null;
      }
      if (lastSeen) {
        const ageMs = Date.now() - new Date(lastSeen).getTime();
        pluginOnline = ageMs >= 0 && ageMs <= HEARTBEAT_STALE_AFTER_MS;
      }
    }

    return new Response(JSON.stringify({
      status: 'ok',
      bridge_deployed: true,
      plugin_online: pluginOnline,
      last_seen: lastSeen,
      server: serverName,
    }), {
      status: 200,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }

  try {
    // ---- Authenticate the caller (fail CLOSED) ----------------------------
    // This used to be `if (PLUGIN_SECRET) { ...check... }`, so when the secret
    // was not configured the check was skipped entirely and the endpoint was
    // wide open: this function runs with verify_jwt disabled and holds the
    // service-role key, so anyone on the internet could POST a code+username
    // to mark a Minecraft account verified, or forge plugin heartbeats.
    // An unconfigured secret is now a hard failure instead of an open door.
    if (!PLUGIN_SECRET) {
      return new Response(JSON.stringify({
        error: 'Plugin bridge is not configured. Set the MCA_PLUGIN_SECRET secret on this function and have the plugin send it as the x-mca-plugin-key header.',
      }), { status: 503, headers: CORS });
    }
    const provided = req.headers.get('x-mca-plugin-key');
    if (!provided || !timingSafeEqual(provided, PLUGIN_SECRET)) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
    }

    const body = await req.json();

    // Heartbeat: the in-game plugin calls this periodically (e.g. every
    // 60s) just to prove it is alive and connected. This is what GET above
    // checks the freshness of.
    if (body?.type === 'heartbeat') {
      const { error: hbErr } = await adminClient
        .from('settings')
        .upsert({
          key: 'plugin_heartbeat',
          value: JSON.stringify({ last_seen: new Date().toISOString(), server: body.server ?? null }),
          updated_at: new Date().toISOString(),
        });
      if (hbErr) {
        return new Response(JSON.stringify({ success: false, error: hbErr.message }), { status: 500, headers: CORS });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }

    // Existing flow: verifying a player's /mcaverify code in-game.
    const { code, username, uuid } = body;
    if (!code || !username) {
      return new Response(JSON.stringify({ error: 'Missing code or username' }), { status: 400, headers: CORS });
    }

    const { data: profile, error: profileErr } = await adminClient
      .from('profiles')
      .select('id, minecraft_username, mc_verify_code, mc_verify_expires')
      .eq('mc_verify_code', code)
      .maybeSingle();

    if (profileErr || !profile) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid code.' }), { status: 400, headers: CORS });
    }

    if (!profile.mc_verify_expires || new Date(profile.mc_verify_expires) < new Date()) {
      return new Response(JSON.stringify({ success: false, error: 'Code expired.' }), { status: 400, headers: CORS });
    }

    if (!profile.minecraft_username || profile.minecraft_username.toLowerCase() !== String(username).toLowerCase()) {
      return new Response(JSON.stringify({ success: false, error: 'Username does not match the linked account.' }), { status: 400, headers: CORS });
    }

    const { error: updateErr } = await adminClient
      .from('profiles')
      .update({
        minecraft_verified: true,
        minecraft_uuid: uuid ?? null,
        mc_verify_code: null,
        mc_verify_expires: null,
      })
      .eq('id', profile.id);

    if (updateErr) {
      return new Response(JSON.stringify({ success: false, error: updateErr.message }), { status: 500, headers: CORS });
    }

    return new Response(JSON.stringify({ success: true, message: `Verified ${username}!` }), {
      status: 200,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: CORS });
  }
});
