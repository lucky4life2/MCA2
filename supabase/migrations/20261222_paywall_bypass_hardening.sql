-- Paywall-bypass audit 2026-12-22 hardening.
--
-- 1. profiles: anon/authenticated held table-wide INSERT/DELETE (plus
--    truncate/references/trigger) grants. RLS currently has no
--    INSERT/DELETE policy so the grants are inert, but one future
--    permissive policy would let a user delete-and-reinsert their own
--    profile with membership_status='active' and a far-future period
--    end — the guard trigger is UPDATE-only. Profile rows are created
--    by the auth trigger / service role, never by clients.
revoke insert, delete, truncate, references, trigger
  on public.profiles from anon, authenticated;

-- 2. refund_requests: the direct-insert policy let any authenticated
--    user insert a row already marked approved with arbitrary
--    resolved_by/order_id, bypassing request_refund()'s checks.
--    request_refund() (security definer) is the only creation path.
drop policy if exists refund_requests_insert_own on public.refund_requests;
revoke insert, delete on public.refund_requests from authenticated, anon;

-- 3. One pending refund request per order (request_refund's
--    check-then-insert had no unique backstop).
create unique index if not exists refund_requests_one_pending_per_order
  on public.refund_requests (order_id)
  where status = 'pending';
