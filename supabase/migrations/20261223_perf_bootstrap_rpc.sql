-- Perf (2026-12-23): one nav bootstrap RPC instead of 11 round trips.
--
-- nav.js setSignedIn() used to fire, on every page load for a signed-in
-- visitor: a profiles select, get_my_role_preview (twice — once in
-- setSignedIn, once again in initRolePreviewBanner), user_has_permission
-- for can_view_admin plus a discarded can_bypass_membership check, then
-- can_publish_news and can_manage_archive sequentially, then the three
-- task permissions in parallel. get_nav_bootstrap() returns everything
-- the nav actually renders in a single call:
--
--   {
--     "profile":     { display_name, username, account_status,
--                      membership_status, membership_current_period_end }
--                    or null when the caller has no profile row,
--     "preview":     the get_my_role_preview() row or null,
--     "permissions": { can_view_admin, can_publish_news,
--                      can_manage_archive, can_manage_tasks,
--                      can_test_tasks, can_check_off_tasks }
--   }
--
-- Semantics are deliberately unchanged: every permission still goes
-- through public.user_has_permission(), so the AAL2 gate and the
-- role-preview substitution/revalidation inside it apply exactly as
-- they did to the individual RPCs, and the preview row is whatever
-- public.get_my_role_preview() returns for the caller. The profile is
-- scoped to auth.uid() — SECURITY DEFINER bypasses RLS, so that filter
-- is the only thing keeping this from reading someone else's row, and
-- only the five fields the nav already selected are returned.
--
-- The client falls back to the old per-permission path when this RPC
-- errors (e.g. before this migration is applied), so applying it is
-- not order-sensitive with the nav.js deploy.
--
-- APPLY: run once against live Supabase (migration workflow).
-- Reversible by dropping the function; the client fallback covers the
-- gap either way.

create or replace function public.get_nav_bootstrap()
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  v_profile jsonb;
  v_preview jsonb;
begin
  if v_uid is null then
    return null;
  end if;

  select jsonb_build_object(
           'display_name', p.display_name,
           'username', p.username,
           'account_status', p.account_status,
           'membership_status', p.membership_status,
           'membership_current_period_end', p.membership_current_period_end
         )
    into v_profile
    from public.profiles p
   where p.id = v_uid;

  -- get_my_role_preview() is table-returning (the client reads data[0]);
  -- to_jsonb keeps whatever columns it returns without this function
  -- having to restate them.
  select to_jsonb(t)
    into v_preview
    from public.get_my_role_preview() t
   limit 1;

  return jsonb_build_object(
    'profile', v_profile,
    'preview', v_preview,
    'permissions', jsonb_build_object(
      'can_view_admin',      public.user_has_permission('can_view_admin'),
      'can_publish_news',    public.user_has_permission('can_publish_news'),
      'can_manage_archive',  public.user_has_permission('can_manage_archive'),
      'can_manage_tasks',    public.user_has_permission('can_manage_tasks'),
      'can_test_tasks',      public.user_has_permission('can_test_tasks'),
      'can_check_off_tasks', public.user_has_permission('can_check_off_tasks')
    )
  );
end;
$function$;

comment on function public.get_nav_bootstrap() is
  'Perf 2026-12-23: profile + role preview + the six nav permissions in one call, replacing 11 per-page round trips. Permissions still resolve through user_has_permission (AAL2 + preview aware).';

revoke all on function public.get_nav_bootstrap() from public, anon;
grant execute on function public.get_nav_bootstrap() to authenticated;
