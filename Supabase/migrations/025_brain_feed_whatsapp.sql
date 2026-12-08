-- 025_brain_feed_whatsapp.sql
-- WhatsApp tool data for the CRM, as read-only views in the brain_feed_* contract (018): the CRM reads
-- only these views, never the whatsapp_* tables behind them (synced from the WhatsApp tool).
--   customer   = whatsapp_*.client_reference (= revenueos_projects.brain_customer_key)
--   id         = source_id:local_id (unique per customer: one WhatsApp tool install = one source_id)
--   updated_at = when the row last changed in Supabase (synced_at), the CRM's bookmark
-- Messages of a test campaign (a brain WhatsApp campaign whose run was test_mode) never appear.
-- Inbound messages and opt-outs carry reply_to_id: the id of our sent message they answer (same
-- client, same source, same number: equal digits or equal last 10 digits), preferring the latest one
-- sent before them. An inbound message linked to none of our sends is left out.
--
-- Access as 018: owned by postgres (which owns the whatsapp_* tables); crm_app may SELECT; the Data API
-- roles get nothing. Skipped by the PGlite tests (stand-in tables with the same columns).
-- Run before the CRM backend that reads them.

begin;

-- What we sent (sent / delivered / read); ticks from delivery_status ------------------------------
create view public.brain_feed_whatsapp_messages as
select m.source_id::text || ':' || m.local_id as id,
       m.client_reference as customer,
       k.reference as campaign_ref,
       k.name as campaign_name,
       m.phone,
       m.contact_name,
       m.message_text,
       case when m.delivery_status in ('delivered', 'read') then m.delivery_status else 'sent' end as status,
       m.sent_at,
       m.delivered_at,
       m.read_at,
       coalesce(m.created_at, m.synced_at) as created_at,
       m.synced_at as updated_at,
       m.source_id
  from public.whatsapp_messages m
  left join public.whatsapp_campaigns k
    on k.client_reference = m.client_reference and k.source_id = m.source_id and k.local_id = m.campaign_local_id
 where m.status in ('sent', 'delivered', 'read')
   and m.sent_at is not null
   and (k.reference is null or not exists (
         select 1
           from public.brain_tool_calls t
           join public.brain_plan_tasks p on p.id = t.task_row_id
           join public.brain_customer_runs r on r.id = p.run_id
          where t.tool = 'whatsapp' and r.test_mode and t.response ->> 'reference' = k.reference));

-- Replies to what we sent -------------------------------------------------------------------------
create view public.brain_feed_whatsapp_inbound as
select i.source_id::text || ':' || i.local_id as id,
       i.client_reference as customer,
       i.phone,
       i.contact_name,
       i.inbound_text,
       i.is_stop,
       i.received_at,
       ours.id as reply_to_id,
       coalesce(i.received_at, i.synced_at) as created_at,
       -- greatest: an inbound synced before the message it answers is read again once that message is there
       greatest(i.synced_at, ours.updated_at) as updated_at
  from public.whatsapp_inbound_messages i
  cross join lateral (
    select m.id, m.updated_at
      from public.brain_feed_whatsapp_messages m
     where m.customer = i.client_reference and m.source_id = i.source_id
       and (m.phone = i.phone or (length(m.phone) >= 10 and length(i.phone) >= 10 and right(m.phone, 10) = right(i.phone, 10)))
     order by (m.sent_at <= i.received_at) desc, abs(extract(epoch from (m.sent_at - i.received_at)))
     limit 1
  ) ours;

-- Numbers that asked not to be messaged (reply_to_id when we messaged them) -------------------------
create view public.brain_feed_whatsapp_opt_outs as
select o.source_id::text || ':' || o.local_id as id,
       o.client_reference as customer,
       o.phone,
       ours.id as reply_to_id,
       coalesce(o.created_at, o.synced_at) as created_at,
       greatest(o.synced_at, ours.updated_at) as updated_at
  from public.whatsapp_opt_outs o
  left join lateral (
    select m.id, m.updated_at
      from public.brain_feed_whatsapp_messages m
     where m.customer = o.client_reference and m.source_id = o.source_id
       and (m.phone = o.phone or (length(m.phone) >= 10 and length(o.phone) >= 10 and right(m.phone, 10) = right(o.phone, 10)))
     order by m.sent_at desc
     limit 1
  ) ours on true;

-- Access: crm_app reads; the Data API roles get nothing --------------------------------------------
do $$
declare
  v text;
begin
  foreach v in array array['brain_feed_whatsapp_messages', 'brain_feed_whatsapp_inbound', 'brain_feed_whatsapp_opt_outs'] loop
    execute format('alter view public.%I owner to postgres', v);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', v);
    execute format('grant select on public.%I to crm_app', v);
  end loop;
end $$;

commit;
