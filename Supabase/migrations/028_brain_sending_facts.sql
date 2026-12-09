-- 028_brain_sending_facts.sql
-- The sending facts the brain plans its weekly volume with (brain weekly/facts.py), read back through the Data API
-- with the service_role key, like 027. Read-only: 2 views, no table, no row changed. Drop them and nothing else moves.
--
--   brain_call_pace        one row per customer: how long one call attempt really takes on Quickhowl (voice.calls of
--                          the brain's own non-test campaigns, through 027's brain_results_campaigns):
--                          avg_attempt_seconds = ended_at - started_at (ring + talk), avg_gap_seconds = the pause between
--                          a call's end and the next call's start in the same campaign (0-600 s; longer = a break or
--                          the window closing, left out).
--   brain_email_mailboxes  one row per mailbox of the customer's email-tool workspace (the workspace of the brain's
--                          latest email launch for that customer): connection / health / policy / circuit state,
--                          blocked_until, created_at (age, for warm-up), safety_hold = an ACTIVE safety_holds row for
--                          that mailbox, + the workspace's status / sending restriction. No address, no credential.
--
-- WhatsApp phones need no view: the brain already reads public.whatsapp_devices (client_reference = customer).
--
-- Also: service_role gets SELECT back on public.crm_feed_contacts / crm_feed_deals (020's views). 020 granted it,
-- but crm_secure_objects() (001) revokes service_role from EVERY crm_* view each time a migration calls it, so the
-- brain's "already handled in the CRM" filter (fail-open) has been reading nothing.
-- ORDER: run after 027 AND after 026 (026 calls crm_secure_objects()). Any later migration that calls
-- crm_secure_objects() removes this grant again: re-run the access block at the end of this file after it.
-- Run as postgres.

begin;

create view public.brain_call_pace as
with c as (
  select k.customer, v.ended_at,
         extract(epoch from v.ended_at - v.started_at) as attempt_s,
         extract(epoch from v.started_at - lag(v.ended_at) over (partition by v.campaign_id order by v.started_at)) as gap_s
    from voice.calls v
    join public.brain_results_campaigns k on k.channel = 'call' and k.campaign_ref = v.campaign_id::text
   where v.started_at is not null and v.ended_at is not null
)
select customer, count(*) as attempts,
       round(avg(attempt_s) filter (where attempt_s between 0 and 3600))::int as avg_attempt_seconds,
       round(avg(gap_s) filter (where gap_s between 0 and 600))::int as avg_gap_seconds,
       max(ended_at) as last_call_at
  from c
 group by customer;

create view public.brain_email_mailboxes as
with ws as (
  select distinct on (r.customer) r.customer, t.response ->> 'workspace_id' as workspace_id
    from public.brain_tool_calls t
    join public.brain_plan_tasks p on p.id = t.task_row_id
    join public.brain_customer_runs r on r.id = p.run_id
   where t.tool = 'email_tool' and t.step = 'launch' and t.status = 'done'
     and t.response ->> 'workspace_id' is not null
   order by r.customer, t.started_at desc
)
select ws.customer, w.id as workspace_id, w.status as workspace_status, w.sending_restriction_reason,
       m.id as mailbox_id, m.connection_state, m.health_state, m.policy_state, m.circuit_state, m.blocked_until,
       m.created_at,
       exists (select 1 from public.safety_holds h where h.target_mailbox_id = m.id and h.status = 'ACTIVE') as safety_hold
  from ws
  join public.workspaces w on w.id::text = ws.workspace_id
  left join public.mailboxes m on m.workspace_id = w.id;

-- Access: the brain reads via the Data API (service_role); nobody else (see 020, 027) ------------------
-- Read-only: SELECT only. The two crm_feed_* views already exist (020); owner and grants are set the same way.
do $$
declare
  v text;
begin
  foreach v in array array['brain_call_pace', 'brain_email_mailboxes', 'crm_feed_contacts', 'crm_feed_deals'] loop
    execute format('alter view public.%I owner to postgres', v);
    execute format('revoke all on public.%I from public, anon, authenticated, crm_app', v);
    execute format('grant select on public.%I to service_role', v);
  end loop;
end $$;

commit;
