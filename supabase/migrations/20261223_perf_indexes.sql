-- MCA performance part 3: composite indexes + batch mark-read RPC.
-- Prepared 2026-12-23, NOT applied live by this branch; apply after merge.
--
-- Verification (read-only, live project hjaywokvgdzhvsoygctc, 2026-12-23):
-- pg_indexes showed 337 indexes across 92 public tables. Most single-column
-- indexes proposed in docs/pass3-index-drafts.sql already exist live
-- (orders user/created + unique stripe ids, profiles stripe/username,
-- admin_message_items thread, congress/court notification user, congress
-- members user, economy trades company, audit_log created_at, user_roles
-- user_id, economy_transactions from/to, archive status/published, and the
-- congress/court detail FKs measure_id/case_id). This migration therefore
-- adds only the verified composite gaps: filter+order patterns in code
-- where live has at most the single-column versions. Every table/column
-- below was confirmed against live information_schema.columns.
-- All statements are IF NOT EXISTS and safe to re-run. Tables are small;
-- plain CREATE INDEX is fine (no CONCURRENTLY needed at this size).

-- Archive index: eq(status,'published') order by published_at desc
-- (archive.js). Live has separate status and published_at indexes only.
create index if not exists archive_documents_status_published_idx
  on public.archive_documents (status, published_at desc);

-- News list/search/app: eq(status,'published') order by published_at desc
-- (news.js, search.page.js, app.page.js); author list order by created_at
-- desc (news-publish.page.js); coauthor containment coauthor_ids.cs.{id}
-- needs GIN (column verified live as uuid[]).
create index if not exists news_articles_status_published_idx
  on public.news_articles (status, published_at desc);
create index if not exists news_articles_author_created_idx
  on public.news_articles (author_id, created_at desc);
create index if not exists news_articles_coauthor_ids_gin
  on public.news_articles using gin (coauthor_ids);

-- Notifications: eq(user_id) eq(is_read,false) order by created_at desc
-- limit 10 (congress.page.js, court.page.js). Live indexes stop at
-- (user_id, is_read), so the sort still needs a sort step.
create index if not exists congress_notifications_user_unread_created_idx
  on public.congress_notifications (user_id, is_read, created_at desc);
create index if not exists court_notifications_user_unread_created_idx
  on public.court_notifications (user_id, is_read, created_at desc);

-- Economy history: or(from_account_id.in.(...), to_account_id.in.(...))
-- order by created_at desc limit 40 (economy.page.js, app.page.js).
-- Live has plain from/to indexes; composites let each side of the OR
-- return rows already in created_at order.
create index if not exists economy_transactions_from_created_idx
  on public.economy_transactions (from_account_id, created_at desc);
create index if not exists economy_transactions_to_created_idx
  on public.economy_transactions (to_account_id, created_at desc);

-- Stocks detail: reports eq(company_id) order by period_end desc limit 4;
-- dividends eq(company_id) eq(status,'paid') order by paid_at desc limit 6
-- (stocks.page.js). Live has plain company_id indexes only.
create index if not exists economy_company_reports_company_period_idx
  on public.economy_company_reports (company_id, period_end desc);
create index if not exists economy_dividends_company_status_paid_idx
  on public.economy_dividends (company_id, status, paid_at desc);

-- Task comments: eq(task_id) order by created_at (tasks.page.js).
create index if not exists task_comments_task_created_idx
  on public.task_comments (task_id, created_at);

-- Admin orders: order by created_at desc limit 100, no user filter
-- (admin.page.js). Live orders indexes all lead with user_id.
create index if not exists orders_created_idx
  on public.orders (created_at desc);

-- Congress measure detail (congress.page.js): roll calls eq(measure_id)
-- order by created_at desc -- live has NO plain measure_id index here,
-- only a partial unique for open roll calls; debate eq(measure_id)
-- eq(is_archived,false) order by created_at; motions/reports
-- eq(measure_id) order by created_at desc.
create index if not exists congress_roll_calls_measure_created_idx
  on public.congress_roll_calls (measure_id, created_at desc);
create index if not exists congress_debate_posts_measure_archived_created_idx
  on public.congress_debate_posts (measure_id, is_archived, created_at);
create index if not exists congress_motions_measure_created_idx
  on public.congress_motions (measure_id, created_at desc);
create index if not exists congress_committee_reports_measure_created_idx
  on public.congress_committee_reports (measure_id, created_at desc);

-- Court case detail (court.page.js): filings/arguments/attachments/
-- opinions/motions/roll calls eq(case_id) ordered by created_at.
-- Plain case_id indexes exist live; composites cover the ordering.
create index if not exists court_filings_case_created_idx
  on public.court_filings (case_id, created_at);
create index if not exists court_arguments_case_archived_created_idx
  on public.court_arguments (case_id, is_archived, created_at);
create index if not exists court_opinions_case_created_idx
  on public.court_opinions (case_id, created_at desc);
create index if not exists court_motions_case_created_idx
  on public.court_motions (case_id, created_at desc);
create index if not exists court_roll_calls_case_created_idx
  on public.court_roll_calls (case_id, created_at desc);
create index if not exists court_attachments_case_created_idx
  on public.court_attachments (case_id, created_at);

-- Batch form of mark_thread_read_by_user: account.page.js marked each
-- unread thread with its own serial RPC. Same authorization rule as the
-- single-thread version (thread must belong to auth.uid()), one update
-- for all of the caller's threads in the list; ids that are not the
-- caller's are ignored rather than erroring the whole batch.
create or replace function public.mark_threads_read_by_user(p_thread_ids uuid[])
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  update public.admin_message_items i
     set read_by_user = true
    from public.admin_messages t
   where i.thread_id = t.id
     and t.id = any (p_thread_ids)
     and t.user_id = auth.uid()
     and i.sender_type = 'admin'
     and i.read_by_user = false;
end;
$$;
revoke all on function public.mark_threads_read_by_user(uuid[]) from public, anon;
grant execute on function public.mark_threads_read_by_user(uuid[]) to authenticated;
