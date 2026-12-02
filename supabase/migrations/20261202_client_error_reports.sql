-- Client error reports: first-party error tracking for the website.
-- Browsers may INSERT a small, size-capped report (page path, error
-- message, source location, truncated stack, user agent). Clients get
-- no SELECT/UPDATE/DELETE: reports are reviewed through the Supabase
-- dashboard or service-role SQL only. No account IDs, form contents,
-- query strings, or passwords are collected.
create table if not exists public.client_error_reports (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  page_path text not null check (page_path like '/%' and char_length(page_path) <= 200),
  message text not null check (char_length(message) between 1 and 500),
  source text check (source is null or char_length(source) <= 200),
  line_no integer check (line_no is null or line_no >= 0),
  col_no integer check (col_no is null or col_no >= 0),
  stack text check (stack is null or char_length(stack) <= 2000),
  user_agent text check (user_agent is null or char_length(user_agent) <= 300)
);

alter table public.client_error_reports enable row level security;

revoke all on table public.client_error_reports from anon, authenticated;
grant insert on table public.client_error_reports to anon, authenticated;

drop policy if exists "clients insert error reports" on public.client_error_reports;
create policy "clients insert error reports"
  on public.client_error_reports
  for insert
  to anon, authenticated
  with check (true);

create index if not exists client_error_reports_created_at_idx
  on public.client_error_reports (created_at desc);

comment on table public.client_error_reports is
  'First-party browser error reports. Insert-only for clients; review via dashboard/service role. Retention: security/audit log schedule (12 months).';
