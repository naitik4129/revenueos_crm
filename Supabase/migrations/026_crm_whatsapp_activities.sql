-- 026_crm_whatsapp_activities.sql
-- WhatsApp tool messages in the CRM, one row per message (brain-feed.service.ts, from the views of 025):
-- what we sent (with its ticks: sent -> delivered -> read, forward only, each time kept from first
-- sight) and every reply linked to one of our sends (on the contact of the message it answers, even
-- when WhatsApp hid the sender's number). Idempotent by (workspace, external_source, external_id).
-- Also lets crm_brain_feed_cursors bookmark the three WhatsApp feeds.
-- Run before the backend that writes it (after 025).

begin;

create table public.crm_whatsapp_activities (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.crm_workspaces (id) on delete cascade,
  contact_id uuid not null,
  direction text not null,
  external_source text not null,
  external_id text not null,
  -- inbound: the sent message it answers
  reply_to_id uuid references public.crm_whatsapp_activities (id) on delete set null,
  campaign_ref text,
  campaign_name text,
  body text,
  -- outbound only: sent | delivered | read
  status text,
  occurred_at timestamptz not null,
  delivered_at timestamptz,
  read_at timestamptz,
  is_stop boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint crm_whatsapp_activities_contact_fk foreign key (contact_id, workspace_id)
    references public.crm_contacts (id, workspace_id) on delete cascade,
  constraint crm_whatsapp_activities_direction check (direction in ('outbound', 'inbound')),
  constraint crm_whatsapp_activities_status check (
    (direction = 'outbound' and status in ('sent', 'delivered', 'read')) or (direction = 'inbound' and status is null))
);

create unique index crm_whatsapp_activities_workspace_external_key
  on public.crm_whatsapp_activities (workspace_id, external_source, external_id);
create index crm_whatsapp_activities_contact_idx on public.crm_whatsapp_activities (contact_id, occurred_at);
create index crm_whatsapp_activities_reply_to_idx on public.crm_whatsapp_activities (reply_to_id) where reply_to_id is not null;

create trigger crm_whatsapp_activities_set_updated_at
  before update on public.crm_whatsapp_activities
  for each row execute function public.crm_set_updated_at();

alter table public.crm_brain_feed_cursors drop constraint crm_brain_feed_cursors_feed_valid;
alter table public.crm_brain_feed_cursors add constraint crm_brain_feed_cursors_feed_valid check (feed in
  ('companies', 'people', 'calls', 'emails', 'email_outcomes', 'whatsapp_messages', 'whatsapp_inbound', 'whatsapp_opt_outs'));

-- Locks down the new crm_* objects (see 001).
select public.crm_secure_objects();

commit;
