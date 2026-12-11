-- 032_brain_results_calls.sql
-- One row per call of the brain's call campaigns, so the platform counts calls by outcome from the same
-- source as 027 (brain_results_campaigns decides which campaigns are the brain's; test runs left out).
-- Read-only: one view, no table, no row changed. Drop it and nothing else moves.
--
--   brain_results_call   customer, run/task, campaign, and the call's status / outcome / connected /
--                        duration / start, from brain_feed_calls (018 + 021 fallback): the same rows the
--                        CRM copies into crm_calls (source 'ai').
--
-- Access as 027: owned by postgres, service_role may SELECT (the platform reads it through the Data API);
-- nobody else. Run as postgres, after 027.

begin;

create view public.brain_results_call as
select k.customer, k.run_key, k.task_id, k.task_row_id, k.campaign_ref,
       f.id::text as call_id, f.status, f.outcome, f.connected, f.duration_seconds, f.started_at
  from public.brain_feed_calls f
  join public.brain_results_campaigns k
    on k.channel = 'call' and k.campaign_ref = f.campaign_id::text and k.customer = f.customer;

alter view public.brain_results_call owner to postgres;
revoke all on public.brain_results_call from public, anon, authenticated, crm_app;
grant select on public.brain_results_call to service_role;

commit;
