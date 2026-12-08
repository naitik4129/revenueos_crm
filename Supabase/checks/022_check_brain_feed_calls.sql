-- 022_check_brain_feed_calls.sql — READ-ONLY checks after migration 022 and the first feed pass.
-- Only SELECTs. Run each query on its own. Set `since` (params) to when 022 was applied.
-- Expected results are in the comment above each query.

-- 1. Per workspace: calls the view offers vs calls in the CRM. Expected: missing = 0
--    (in_progress rows are passed over until Quickhowl finishes them).
with ws as (
  select w.id as workspace_id, w.name, p.brain_customer_key as customer
    from crm_workspaces w join public.revenueos_projects p on p.id = w.platform_project_id
   where w.is_active and p.brain_customer_key is not null
)
select ws.name, ws.customer,
       count(v.id) as view_rows,
       count(v.id) filter (where v.status in ('initiated', 'ringing', 'connected')) as in_progress,
       count(c.id) as in_crm,
       count(v.id) filter (where c.id is null and v.status not in ('initiated', 'ringing', 'connected')) as missing,
       count(v.transcript) as view_transcripts, count(c.transcript) as crm_transcripts,
       count(v.recording_url) as view_recordings, count(c.recording_url) as crm_recordings
  from ws
  left join public.brain_feed_calls v on v.customer = ws.customer
  left join crm_calls c on c.workspace_id = ws.workspace_id and c.external_source = 'quickhowl' and c.external_id = v.id::text
 group by ws.name, ws.customer
 order by ws.name;

-- 2. Rows still missing (detail of 1). Expected: no rows.
select v.customer, v.id, v.status, v.outcome, v.updated_at
  from public.brain_feed_calls v
  join public.revenueos_projects p on p.brain_customer_key = v.customer
  join crm_workspaces w on w.platform_project_id = p.id and w.is_active
 where v.status not in ('initiated', 'ringing', 'connected')
   and not exists (select 1 from crm_calls c
                    where c.workspace_id = w.id and c.external_source = 'quickhowl' and c.external_id = v.id::text)
 order by v.customer, v.updated_at;

-- 3. CRM calls with transcript / recording / summary emptier than the view. Expected: no rows.
select w.name, c.id, c.external_id,
       (v.transcript is not null and c.transcript is null) as transcript_missing,
       (v.recording_url is not null and c.recording_url is null) as recording_missing,
       (v.summary is not null and c.summary is null) as summary_missing
  from crm_calls c
  join crm_workspaces w on w.id = c.workspace_id
  join public.brain_feed_calls v on v.id::text = c.external_id
 where c.external_source = 'quickhowl'
   and ((v.transcript is not null and c.transcript is null)
     or (v.recording_url is not null and c.recording_url is null)
     or (v.summary is not null and c.summary is null));

-- 4. Duplicates: two CRM calls of one contact for the same voice call time. Expected: no rows.
select c.workspace_id, c.contact_id, c.occurred_at, count(*) as n, string_agg(c.external_id, ', ') as ids
  from crm_calls c
 where c.external_source = 'quickhowl'
 group by c.workspace_id, c.contact_id, c.occurred_at
having count(*) > 1;

-- 5. CRM AI calls whose id is in neither the view nor public.calls (not remapped by 022).
--    Expected: no rows. Rows here = fallback calls 022 could not match (still md5 ids).
select w.name, c.id, c.external_id, c.ai_outcome, c.occurred_at
  from crm_calls c
  join crm_workspaces w on w.id = c.workspace_id
 where c.external_source = 'quickhowl'
   and not exists (select 1 from public.brain_feed_calls v where v.id::text = c.external_id)
   and not exists (select 1 from public.calls p where p.id::text = c.external_id)
   and not exists (select 1 from voice.calls vc where vc.id::text = c.external_id);

-- 6. Handover / callback markers point at an existing CRM call. Expected: no rows.
select t.workspace_id, t.external_id
  from crm_timeline_events t
 where t.external_source = 'quickhowl'
   and split_part(t.external_id, ':', 1) in ('call', 'callback')
   and not exists (select 1 from crm_calls c
                    where c.workspace_id = t.workspace_id and c.external_source = 'quickhowl'
                      and c.external_id = split_part(t.external_id, ':', 2));

-- 7. One handover / callback per call. Expected: no rows.
select t.workspace_id, split_part(t.external_id, ':', 2) as call_id, count(*) filter (where t.external_id like 'call:%') as handovers,
       count(*) filter (where t.external_id like 'callback:%') as callbacks
  from crm_timeline_events t
 where t.external_source = 'quickhowl'
 group by 1, 2
having count(*) filter (where t.external_id like 'call:%') > 1 or count(*) filter (where t.external_id like 'callback:%') > 1;

-- 8. Calls bookmarks: past the newest call, no error. Expected: last_updated_at >= the view's max
--    updated_at for that customer, last_error null.
select w.name, c.last_updated_at, c.rows_read, c.rows_failed, c.last_run_at, c.last_error,
       (select max(v.updated_at) from public.brain_feed_calls v where v.customer = p.brain_customer_key) as view_max
  from crm_brain_feed_cursors c
  join crm_workspaces w on w.id = c.workspace_id
  left join public.revenueos_projects p on p.id = w.platform_project_id
 where c.feed = 'calls'
 order by w.name;

-- 9. New contacts the AI calls created since 022 (the duplicate-prospect risk). Review by hand:
--    a name that already exists in the workspace is likely a duplicate of a QuickICP person.
with params as (select timestamptz '2026-12-08 00:00:00+00' as since)
select w.name as workspace, ct.id, ct.first_name, ct.last_name, ct.email, ct.phone_e164, ct.created_at,
       exists (select 1 from crm_contacts o
                where o.workspace_id = ct.workspace_id and o.id <> ct.id
                  and lower(coalesce(o.first_name, '') || ' ' || coalesce(o.last_name, ''))
                    = lower(coalesce(ct.first_name, '') || ' ' || coalesce(ct.last_name, ''))) as namesake_exists
  from crm_contacts ct
  join crm_workspaces w on w.id = ct.workspace_id
  cross join params
 where ct.created_at >= params.since
   and exists (select 1 from crm_calls c where c.contact_id = ct.id and c.source = 'ai')
 order by w.name, ct.created_at;

-- 10. Calls taken with no outcome (finished but Quickhowl still says pending). Information only.
select w.name, count(*) as no_outcome
  from crm_calls c join crm_workspaces w on w.id = c.workspace_id
 where c.source = 'ai' and c.ai_outcome is null
 group by w.name;
