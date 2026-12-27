// Retired 2026-09-24 (security audit). Email linking now goes through
// add-email-to-account + verify-email-code. Nothing in the site calls this;
// it is kept as a 410 stub instead of being deleted. Delete it from the
// Supabase dashboard whenever convenient.
Deno.serve(() => new Response(JSON.stringify({ error: 'This endpoint has been retired.' }), {
  status: 410,
  headers: { 'Content-Type': 'application/json' },
}));
