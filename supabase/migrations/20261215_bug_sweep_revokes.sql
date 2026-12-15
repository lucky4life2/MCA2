-- MCA bug sweep 2026-12-15.
-- Applied live 2026-12-15 except the authenticated admin_notes revoke,
-- which must be applied after the admin frontend stops select('*') on
-- products (same PR). _economy_transfer trusted p_actor without checking
-- auth.uid() and was executable by anon/authenticated: anyone with a
-- source account ID + member user ID + destination could drain it.
revoke execute on function public._economy_transfer(uuid,uuid,uuid,numeric,text,uuid) from anon, authenticated, public;
revoke execute on function public.economy_transfer(uuid,uuid,numeric,text,uuid) from anon, public;
revoke execute on function public.decide_admin_message_thread(uuid,text,text) from anon, public;
grant execute on function public.economy_transfer(uuid,uuid,numeric,text,uuid) to authenticated;
grant execute on function public.decide_admin_message_thread(uuid,text,text) to authenticated;
revoke truncate, trigger, references on public.carts, public.checkout_intents from anon, authenticated;
revoke select (admin_notes) on public.products from anon;
-- Apply after this PR merges:
-- revoke select (admin_notes) on public.products from authenticated;
