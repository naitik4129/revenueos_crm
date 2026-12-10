-- 030_brain_hot_leads.sql
-- brain_hot_leads: the email / WhatsApp replies the brain's campaign_monitor labelled 'interested' or 'not_now'
-- (warm), one row per label, for the CRM's hot-lead feed (brain-feed.service.ts, feed 'hot_leads'). Source: the
-- labels the monitor saves on each outreach task (brain_plan_tasks.result -> 'labels', key
-- '<channel>:<campaign ref>:<CRM contact id>:<replied_at>'), real runs only (no test runs). Calls are left out: the
-- call feed already turns an interested call into a deal and a callback into a task.
-- Columns: customer, id (task row : label key), channel, campaign_ref, label, objection, contact_id (the CRM
-- contact the reply came from), quickicp_id, email, phone, reply_text (the monitor's first 300 characters), at
-- (the reply time), updated_at (the task's: moves on every monitor check, so the feed re-reads; the CRM side is
-- idempotent per contact + campaign).
-- Owned by postgres; SELECT to crm_app only (the brain never reads or writes CRM tables through it).
-- The PGlite tests skip this file (no brain tables there); 030a (the feed cursor) is the CRM part.

begin;

create view public.brain_hot_leads as
select r.customer,
       p.id::text || ':' || l.key as id,
       k.parts[1] as channel,
       k.parts[2] as campaign_ref,
       l.value ->> 'label' as label,
       l.value ->> 'objection' as objection,
       c.id as contact_id,
       (select min(x.external_id) from public.crm_external_refs x
         where x.contact_id = c.id and x.source = 'quickicp') as quickicp_id,
       c.email,
       coalesce(c.phone_e164, c.phone) as phone,
       (select ld ->> 'text'
          from jsonb_array_elements(case when jsonb_typeof(p.result -> 'leads') = 'array'
                                         then p.result -> 'leads' else '[]'::jsonb end) ld
         where ld ->> 'channel' = k.parts[1] and ld ->> 'contact_id' = k.parts[3]
         limit 1) as reply_text,
       case when k.parts[4] ~ '^\d{4}-\d{2}-\d{2}' then k.parts[4]::timestamptz end as at,
       p.updated_at
  from public.brain_plan_tasks p
  join public.brain_customer_runs r on r.id = p.run_id and not r.test_mode
  cross join lateral jsonb_each(case when jsonb_typeof(p.result -> 'labels') = 'object'
                                     then p.result -> 'labels' else '{}'::jsonb end) l(key, value)
  cross join lateral (select regexp_match(l.key, '^([^:]*):([^:]*):([^:]*):(.*)$') as parts) k
  left join public.crm_contacts c
    on k.parts[3] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and c.id = k.parts[3]::uuid
 where k.parts is not null
   and k.parts[1] in ('email', 'whatsapp')
   and l.value ->> 'label' in ('interested', 'not_now');

alter view public.brain_hot_leads owner to postgres;
revoke all on public.brain_hot_leads from public, anon, authenticated, service_role;
grant select on public.brain_hot_leads to crm_app;

commit;
