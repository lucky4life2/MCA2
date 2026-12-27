-- Overnight audit hardening (2026-12-26). NOT applied live; apply with
-- Kyden's merge/deploy word, test project first.
--
-- 1. Age fields: clients could write date_of_birth/age_band on first set
--    via PostgREST, bypassing submit-age-check (which then 409s forever)
--    and feeding self-declared ages to the checkout age cap. Only the
--    submit-age-check service role may write them.
-- 2. can_manage_minecraft: protect_profile_columns early-returned for
--    that permission, so an MC-link staffer could rewrite other members'
--    age fields/opt-ins. Now other-row updates by that role may touch
--    Minecraft fields only.
-- 3. refund_requests: direct INSERT policy let a buyer forge a
--    pre-approved refund row, bypassing request_refund() checks.
--    (Already dropped live 2026-12-22; this keeps repo replay honest.)

revoke update (date_of_birth, age_band) on public.profiles from anon, authenticated;

drop policy if exists refund_requests_insert_own on public.refund_requests;
revoke insert, delete on public.refund_requests from anon, authenticated;

create or replace function public.protect_profile_columns()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'private'
as $function$
declare
  v_full_staff boolean;
  v_code_rpc boolean := coalesce(current_setting('mca.set_mc_verify_code', true), '') = 'on';
  v_unlink_rpc boolean := coalesce(current_setting('mca.unlink_minecraft', true), '') = 'on';
  v_lifecycle_rpc boolean := coalesce(current_setting('mca.own_account_lifecycle', true), '') = 'on';
begin
  if auth.role() = 'service_role' or session_user = 'postgres' then
    return new;
  end if;
  v_full_staff := user_has_permission('can_manage_users')
                  or user_has_permission('can_assign_admin');
  -- can_manage_minecraft on someone else's row: Minecraft fields only.
  -- (Previously this checked four columns then early-returned, leaving
  -- age fields, opt-ins, account_status, etc. writable.)
  if old.id is distinct from auth.uid()
     and not v_full_staff
     and user_has_permission('can_manage_minecraft') then
    if new.username is distinct from old.username
       or new.display_name is distinct from old.display_name
       or new.public_listing_opt_in is distinct from old.public_listing_opt_in
       or new.news_email_opt_in is distinct from old.news_email_opt_in
       or new.task_email_opt_in is distinct from old.task_email_opt_in
       or new.date_of_birth is distinct from old.date_of_birth
       or new.age_band is distinct from old.age_band
       or new.account_status is distinct from old.account_status
       or new.role is distinct from old.role
       or new.email is distinct from old.email
       or new.email_access_revoked is distinct from old.email_access_revoked
       or new.discord_id is distinct from old.discord_id
       or new.google_id is distinct from old.google_id
       or new.deletion_scheduled_at is distinct from old.deletion_scheduled_at then
      raise exception 'can_manage_minecraft only allows changes to this member''s Minecraft-related fields.';
    end if;
    return new;
  end if;
  if v_full_staff then
    return new;
  end if;
  if new.role is distinct from old.role then
    raise exception 'You do not have permission to change the role column.';
  end if;
  if new.minecraft_verified is distinct from old.minecraft_verified and not v_unlink_rpc then
    raise exception 'You do not have permission to change minecraft_verified.';
  end if;
  if new.minecraft_uuid is distinct from old.minecraft_uuid and not v_unlink_rpc then
    raise exception 'You do not have permission to change minecraft_uuid.';
  end if;
  if new.email_access_revoked is distinct from old.email_access_revoked then
    raise exception 'You do not have permission to change email_access_revoked.';
  end if;
  if new.account_status is distinct from old.account_status then
    if not (v_lifecycle_rpc
            and old.id = auth.uid()
            and ((old.account_status = 'active' and new.account_status in ('pending_deletion', 'deactivated'))
                 or (old.account_status = 'deactivated' and new.account_status in ('pending_deletion', 'active'))
                 or (old.account_status = 'pending_deletion' and new.account_status = 'active'))) then
      raise exception 'You do not have permission to change account_status.';
    end if;
  end if;
  if new.mc_verify_code is distinct from old.mc_verify_code and new.mc_verify_code is not null and not v_code_rpc and not v_unlink_rpc then
    raise exception 'Use set_mc_verify_code() to set a Minecraft verification code.';
  end if;
  if new.mc_verify_expires is distinct from old.mc_verify_expires and new.mc_verify_expires is not null and not v_code_rpc and not v_unlink_rpc then
    raise exception 'Use set_mc_verify_code() to set a Minecraft verification code.';
  end if;
  if new.password_reset_token is distinct from old.password_reset_token then
    raise exception 'You do not have permission to change password_reset_token.';
  end if;
  if new.pending_email_token is distinct from old.pending_email_token then
    raise exception 'You do not have permission to change pending_email_token.';
  end if;
  if new.task_email_opt_in is distinct from old.task_email_opt_in
     and not (user_has_permission('can_manage_tasks')
              or user_has_permission('can_check_off_tasks')
              or user_has_permission('can_test_tasks')) then
    raise exception 'You do not have permission to change task_email_opt_in.';
  end if;
  -- Age fields are written only by submit-age-check (service role, exempt
  -- above). Block every client change, including first set.
  if new.date_of_birth is distinct from old.date_of_birth then
    raise exception 'Date of birth is set through the age check and cannot be changed directly.';
  end if;
  if new.age_band is distinct from old.age_band then
    raise exception 'Age band is set through the age check and cannot be changed directly.';
  end if;
  if old.account_status in ('age_unverified','coppa_restricted') then
    if new.username is distinct from old.username
       or new.display_name is distinct from old.display_name
       or new.minecraft_username is distinct from old.minecraft_username then
      raise exception 'This account has not cleared the age gate yet and cannot set a profile identity.';
    end if;
  end if;
  if old.age_band = 'under_13'
     and ((new.discord_id is distinct from old.discord_id and new.discord_id is not null)
          or (new.google_id is distinct from old.google_id and new.google_id is not null)) then
    if not exists (
      select 1 from public.minor_consent mc
      where mc.user_id = old.id and mc.third_party_disclosure_consent = true
    ) then
      raise exception 'Linking a third-party account requires parental consent for third-party disclosure, which has not been given for this account.';
    end if;
  end if;
  return new;
end;
$function$;
