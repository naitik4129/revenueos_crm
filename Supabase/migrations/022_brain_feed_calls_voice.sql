-- 022_brain_feed_calls_voice.sql
-- brain_feed_calls reads the voice platform's own schema `voice` (calls, call_transcripts,
-- campaign_contacts, revenueos_launches), so the CRM gets every real call with its summary,
-- transcript and recording.
--
-- Why: 018/021 read public.calls, which stopped being written on 2026-11-03. Since then only the
-- 021 fallback (brain-recorded outcomes) fed the CRM, and it stopped with the last real brain run on
-- 2026-11-25. The real call records are in voice.calls.
--
-- In ONE transaction, in this order:
--   1. Remap: CRM calls copied from the 021 fallback (id = md5(campaign:person)) get the id of their
--      voice call (same campaign; phone's last 10 digits, else contact name; same outcome first, then
--      the latest). Their handover (`call:<id>`) and callback (`callback:<id>`) timeline markers are
--      renamed too, so re-reading them never makes a second deal or task. A voice call is given to at
--      most one CRM call and never to one already in the CRM; an unmatched call stays as it is.
--   2. The view, rebuilt: voice calls UNION the old public.calls not in voice UNION the 021 fallback,
--      the fallback only for campaigns with no call in voice or public.calls. Same columns as 018/021.
--   3. Calls bookmarks reset, so the next feed pass reads every call again (safe: intake is idempotent
--      by call id and the remapped calls update in place).
--
-- Customer of a voice call: brain_feed_campaigns (brain-launched, never a test run), else its launch
-- reference `motm-<slug>-call-<yyyymmdd>-<hhmmss>` when exactly one brain_customer_key is
-- `<slug>-<6 hex>`. Launches named motm-testcall-* / motm-linetest-* (test calls) and calls with no
-- campaign have no customer and are never copied.
--
-- Access as 018: the view runs with its owner's rights (run this as postgres), so crm_app needs no
-- right on schema voice; crm_app may SELECT the view, the Data API roles get nothing.

begin;

-- 1. Remap the fallback calls to their voice calls -------------------------------------------------
-- Match key = the contact name the brain recorded; the phone only when it recorded no name (the
-- fallback's phone comes from a QuickICP lookup that often gives another person's number). Within one
-- campaign and key, CRM calls and voice calls are paired one to one (CRM calls by id, voice calls
-- latest first), so namesakes and retries never share a voice call.
create temp table crm_022_remap on commit drop as
with fb as (
  select c.id as crm_id, c.workspace_id, c.external_id as old_id, b.campaign_id,
         case when trim(coalesce(b.contact_name, '')) <> '' then 'name:' || lower(trim(b.contact_name))
              when right(regexp_replace(coalesce(b.phone, ''), '\D', '', 'g'), 10) <> ''
                then 'tel:' || right(regexp_replace(b.phone, '\D', '', 'g'), 10) end as k
    from public.crm_calls c
    join (select distinct on (id) id, campaign_id, phone, contact_name
            from public.brain_feed_calls order by id, updated_at desc) b on b.id::text = c.external_id
   where c.external_source = 'quickhowl'
     and not exists (select 1 from public.calls p where p.id::text = c.external_id)
     and not exists (select 1 from voice.calls v where v.id::text = c.external_id)
),
fbn as (
  select fb.*, row_number() over (partition by workspace_id, campaign_id, k order by crm_id) as n
    from fb where k is not null
),
grp as (select distinct workspace_id, campaign_id, k from fbn),
vn as (
  select g.workspace_id, g.campaign_id, g.k, v.id as voice_id,
         row_number() over (partition by g.workspace_id, g.campaign_id, g.k
                            order by v.ended_at desc nulls last, v.created_at desc, v.id) as n
    from grp g
    join voice.calls v on v.campaign_id = g.campaign_id
    left join voice.campaign_contacts cc on cc.id = v.contact_id
   where g.k in ('name:' || lower(trim(coalesce(cc.name, ''))),
                 'tel:' || right(regexp_replace(coalesce(v.phone_number, ''), '\D', '', 'g'), 10))
     and not exists (select 1 from public.crm_calls x
                      where x.workspace_id = g.workspace_id and x.external_source = 'quickhowl' and x.external_id = v.id::text)
),
pairs as (
  select f.crm_id, f.workspace_id, f.old_id, v.voice_id,
         row_number() over (partition by f.workspace_id, v.voice_id order by f.crm_id) as taken
    from fbn f join vn v using (workspace_id, campaign_id, k, n)
)
select crm_id, workspace_id, old_id, voice_id::text as new_id from pairs where taken = 1;

update public.crm_calls c set external_id = m.new_id
  from crm_022_remap m where c.id = m.crm_id;

update public.crm_timeline_events t set external_id = 'call:' || m.new_id
  from crm_022_remap m
 where t.workspace_id = m.workspace_id and t.external_source = 'quickhowl' and t.external_id = 'call:' || m.old_id;

update public.crm_timeline_events t set external_id = 'callback:' || m.new_id
  from crm_022_remap m
 where t.workspace_id = m.workspace_id and t.external_source = 'quickhowl' and t.external_id = 'callback:' || m.old_id;

do $$ begin raise notice '022: % fallback call(s) remapped to voice calls', (select count(*) from crm_022_remap); end $$;

-- 2. The view --------------------------------------------------------------------------------------
drop view if exists public.brain_feed_calls;

create view public.brain_feed_calls as
with voice_customer as (
  select k.campaign_id, k.customer
    from public.brain_feed_campaigns k
   where k.tool = 'quickhowl' and not k.test_mode
  union all
  select l.campaign_id, min(p.brain_customer_key)
    from voice.revenueos_launches l
    cross join lateral (select regexp_replace(l.reference, '^motm-([a-z0-9-]+)-call-[0-9]{8}-[0-9]{6}$', '\1') as slug) s
    join public.revenueos_projects p on p.brain_customer_key ~ ('^' || s.slug || '-[0-9a-f]{6}$')
   where l.reference ~ '^motm-[a-z0-9-]+-call-[0-9]{8}-[0-9]{6}$'
     and not exists (select 1 from public.brain_feed_campaigns k where k.tool = 'quickhowl' and k.campaign_id = l.campaign_id)
   group by l.campaign_id
  having count(distinct p.brain_customer_key) = 1
)
-- Voice platform call records ----------------------------------------------------------------------
select c.id, q.customer, c.campaign_id, c.phone_number::text as phone, cc.name::text as contact_name,
       cc.email::text as contact_email, cc.company::text as contact_company, c.direction::text as direction,
       c.status::text as status, c.outcome::text as outcome, (c.answered_at is not null) as connected,
       c.started_at, c.answered_at, c.ended_at, c.duration_seconds, c.summary, c.sentiment::text as sentiment,
       c.extracted_data, c.recording_url::text as recording_url, tr.full_text as transcript, c.created_at,
       greatest(c.updated_at, tr.created_at) as updated_at
  from voice.calls c
  join voice_customer q on q.campaign_id = c.campaign_id
  left join voice.campaign_contacts cc on cc.id = c.contact_id
  left join lateral (
    select t.full_text, t.created_at from voice.call_transcripts t
     where t.call_id = c.id order by t.created_at desc limit 1
  ) tr on true

union all

-- Old records in public.calls (written until 2026-11-03), unless voice has the same call ---------
select c.id, k.customer, c.campaign_id, c.phone_number::text, cc.name::text, cc.email::text, cc.company::text,
       c.direction::text, c.status::text, c.outcome::text, (c.answered_at is not null), c.started_at, c.answered_at,
       c.ended_at, c.duration_seconds, c.summary, c.sentiment::text, c.extracted_data, c.recording_url::text,
       tr.full_text, c.created_at, greatest(c.updated_at, tr.created_at)
  from public.calls c
  join public.brain_feed_campaigns k on k.tool = 'quickhowl' and k.campaign_id = c.campaign_id and not k.test_mode
  left join public.campaign_contacts cc on cc.id = c.contact_id
  left join lateral (
    select t.full_text, t.created_at from public.call_transcripts t
     where t.call_id = c.id order by t.created_at desc limit 1
  ) tr on true
 where not exists (select 1 from voice.calls v where v.id = c.id)

union all

-- 021 fallback from the brain's recorded outcomes, only for campaigns with no call record at all --
select md5(k.campaign_id::text || ':' || coalesce(o.value ->> 'person_id', ''))::uuid,
       k.customer,
       k.campaign_id,
       pp.phone_number::text,
       o.value ->> 'name',
       pp.email::text,
       o.value ->> 'company',
       'outbound'::text,
       o.value ->> 'status',
       o.value ->> 'outcome',
       (o.value ->> 'status' = 'completed'),
       t.finished_at,
       null::timestamptz,
       null::timestamptz,
       case when o.value ->> 'duration_seconds' ~ '^[0-9]+$' then (o.value ->> 'duration_seconds')::int end,
       o.value ->> 'summary',
       null::text,
       null::jsonb,
       null::text,
       null::text,
       t.finished_at,
       t.updated_at
  from (
    select pt.id, pt.run_id, pt.task_id, pt.result, pt.finished_at, pt.updated_at
      from public.brain_plan_tasks pt
     where pt.output_type = 'calls'
       and jsonb_typeof(pt.result -> 'outcomes') = 'array'
  ) t
  join public.brain_customer_runs r on r.id = t.run_id
  join public.brain_feed_campaigns k
    on k.tool = 'quickhowl' and k.run_key = r.run_key and k.task_id = t.task_id and not k.test_mode
  cross join lateral jsonb_array_elements(t.result -> 'outcomes') as o(value)
  left join public.quickicp_revenueos_client_people_data pp
    on (o.value ->> 'person_id') ~ '^[0-9]+$' and pp.id = (o.value ->> 'person_id')::bigint
 where not exists (select 1 from public.calls c where c.campaign_id = k.campaign_id)
   and not exists (select 1 from voice.calls v where v.campaign_id = k.campaign_id);

revoke all on public.brain_feed_calls from public, anon, authenticated, service_role;
grant select on public.brain_feed_calls to crm_app;

-- 3. Read every call again on the next feed pass ---------------------------------------------------
update public.crm_brain_feed_cursors set last_updated_at = null, last_id = null where feed = 'calls';

commit;
