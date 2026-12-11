-- 032_check_brain_results_calls.sql — READ-ONLY checks after migration 032. Only SELECTs; run each on its own.

-- 1. The view exists and only service_role (and the owner) can read it.
--    Expected: 1 row, owner postgres, grantees = {service_role}.
select c.relname, pg_get_userbyid(c.relowner) as owner,
       array(select distinct g.grantee from information_schema.role_table_grants g
              where g.table_schema = 'public' and g.table_name = c.relname and g.grantee <> 'postgres') as grantees
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind = 'v' and c.relname = 'brain_results_call';

-- 2. Calls by status. Expected (2026-12-10): quickhowl-3e11e3 322 = completed 143, no_answer 139, failed 40.
select customer, status, count(*) as calls
  from public.brain_results_call
 group by rollup (customer, status)
 order by customer, status nulls last;

-- 3. One row per call. Expected: 0.
select count(*) - count(distinct call_id) as dupes from public.brain_results_call;

-- 4. Same calls as the CRM copied (crm_calls source 'ai'). Expected: ai_calls = view_calls (322 for quickhowl-3e11e3).
select p.brain_customer_key as customer,
       (select count(*) from public.crm_calls c where c.workspace_id = w.id and c.source = 'ai') as ai_calls,
       (select count(*) from public.brain_results_call r where r.customer = p.brain_customer_key) as view_calls
  from public.crm_workspaces w
  join public.revenueos_projects p on p.id = w.platform_project_id
 where w.is_active and length(trim(coalesce(p.brain_customer_key, ''))) > 0;
