-- 030a_crm_hot_lead_feed.sql
-- The CRM part of the hot-lead feed (brain-feed.service.ts): crm_brain_feed_cursors may bookmark 'hot_leads', and
-- a task may carry a one-time reminder: remind_after (set when a hot lead creates the task: 24 h later) and
-- reminded_at (set when the reminder notification went out, so it is sent once).
-- Contains `drop constraint` (the MCP refuses it): run in the SQL Editor, after 030.

begin;

alter table public.crm_brain_feed_cursors drop constraint crm_brain_feed_cursors_feed_valid;
alter table public.crm_brain_feed_cursors add constraint crm_brain_feed_cursors_feed_valid check (feed in
  ('companies', 'people', 'calls', 'emails', 'email_outcomes', 'whatsapp_messages', 'whatsapp_inbound', 'whatsapp_opt_outs',
   'hot_leads'));

alter table public.crm_tasks add column remind_after timestamptz;
alter table public.crm_tasks add column reminded_at timestamptz;
create index crm_tasks_remind_idx on public.crm_tasks (remind_after)
  where status = 'open' and remind_after is not null and reminded_at is null;

-- Locks down the new crm_* objects (see 001).
select public.crm_secure_objects();

commit;
