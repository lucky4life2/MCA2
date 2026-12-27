// Retired 2026-09-24 (security audit). It scheduled deletion from a bare
// bearer token, bypassing the MFA re-auth that schedule_own_account_deletion()
// now enforces server-side. account.html calls that RPC; nothing calls this.
// Kept as a 410 stub instead of being deleted.
Deno.serve(() => new Response(JSON.stringify({ error: 'This endpoint has been retired.' }), {
  status: 410,
  headers: { 'Content-Type': 'application/json' },
}));
