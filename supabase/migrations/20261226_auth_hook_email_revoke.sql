-- Audit decisions 2026-12-26: enforce email-access revocation server-side.
--
-- Problem: email sign-in routes through sign-in-with-email so the
-- email_access_revoked check runs, but nothing stopped a direct GoTrue
-- password grant with the public publishable key. A revoked user could
-- mint a session and use whatever RLS permits.
--
-- Fix: a Custom Access Token auth hook (available on Free/Pro, unlike the
-- Password Verification hook which is Teams/Enterprise). It runs on every
-- token issuance, knows the authentication_method, and rejects password
-- grants (and refreshes of password sessions) for revoked accounts.
-- OAuth (Discord/Google) is untouched: revocation is email-only by design
-- and the sign-in error itself tells users to use Discord. Frozen /
-- terminated accounts are NOT blocked: they must reach the appeal screen.
--
-- DEPLOY ORDER (do not skip): apply this migration first, then enable the
-- hook (Dashboard -> Authentication -> Hooks -> Custom Access Token ->
-- Postgres function public.hook_custom_access_token, or config.toml
-- [auth.hook.custom_access_token]). If the hook errors, ALL token
-- issuance fails, so test with a revoked test account + a normal account
-- + a Discord sign-in immediately after enabling. Rollback = disable hook.
--
-- The hook also stamps mca_account_status / mca_email_access_revoked
-- claims so future RLS/RPC helpers can enforce status without a profiles
-- lookup per query.

create or replace function public.hook_custom_access_token(event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (event ->> 'user_id')::uuid;
  v_method text := coalesce(event ->> 'authentication_method', '');
  v_claims jsonb := coalesce(event -> 'claims', '{}'::jsonb);
  v_revoked boolean := false;
  v_status text;
  v_amr_password boolean := false;
begin
  select p.email_access_revoked, p.account_status
    into v_revoked, v_status
    from public.profiles p
   where p.id = v_user_id;

  -- No profile yet (mid-signup): let default behaviour continue.
  if not found then
    return jsonb_build_object('claims', v_claims);
  end if;

  -- Refreshes report authentication_method='token_refresh'; the original
  -- method survives in the amr claim. A revoked account's existing
  -- password session must die at refresh, not live forever.
  select exists (
    select 1
      from jsonb_array_elements(coalesce(v_claims -> 'amr', '[]'::jsonb)) as a
     where a ->> 'method' = 'password'
  ) into v_amr_password;

  if coalesce(v_revoked, false)
     and (v_method = 'password' or (v_method = 'token_refresh' and v_amr_password)) then
    return jsonb_build_object(
      'error', jsonb_build_object(
        'http_code', 403,
        'message', 'Email sign-in has been disabled for this account. Please sign in with Discord.'
      )
    );
  end if;

  v_claims := v_claims
    || jsonb_build_object(
         'mca_account_status', coalesce(v_status, 'active'),
         'mca_email_access_revoked', coalesce(v_revoked, false)
       );
  return jsonb_build_object('claims', v_claims);
end;
$$;

comment on function public.hook_custom_access_token(jsonb) is
  'Audit 2026-12-26: Custom Access Token hook. Rejects password grants/refreshes for email_access_revoked accounts (direct GoTrue bypass of sign-in-with-email); OAuth untouched; stamps mca_account_status claims. Enable in Dashboard Auth Hooks after applying.';

revoke execute on function public.hook_custom_access_token(jsonb)
  from public, anon, authenticated;
grant execute on function public.hook_custom_access_token(jsonb)
  to supabase_auth_admin;
