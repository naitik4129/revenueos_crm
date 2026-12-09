-- 027_check_brain_results_views.sql — READ-ONLY checks after migration 027 (brain results views).
-- Only SELECTs. Run each query on its own. Expected results are in the comment above each query.

-- 1. The four views exist and only service_role (and the owner) can read them.
--    Expected: 4 rows, owner postgres, grantees = {service_role} (no anon / authenticated / crm_app).
select c.relname, pg_get_userbyid(c.relowner) as owner,
       array(select distinct g.grantee from information_schema.role_table_grants g
              where g.table_schema = 'public' and g.table_name = c.relname and g.grantee <> 'postgres') as grantees
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind = 'v'
   and c.relname in ('brain_results_campaigns', 'brain_results_lead', 'brain_results_campaign', 'brain_dnc')
 order by c.relname;

-- 2. Campaign map: one row per (channel, campaign_ref), never a test run.
--    Expected: dupes = 0, test_runs = 0.
select count(*) - count(distinct (channel, campaign_ref)) as dupes,
       count(*) filter (where exists (select 1 from public.brain_customer_runs r
                                       where r.run_key = k.run_key and r.test_mode)) as test_runs
  from public.brain_results_campaigns k;

-- 3. Per campaign numbers (what the brain's monitor saves). Expected (2026-12-09): quickhowl-3e11e3 email
--    4e850cd5 225 sent / 77 bounced; calls 01a20cc9 169 sent / 77 answered / 1 deal, 01a21204 124 / 65.
select customer, channel, task_id, campaign_ref, sent, delivered, opened, replied, bounced, opted_out,
       answered, interested, meetings, deals, won
  from public.brain_results_campaign
 order by customer, task_id, channel;

-- 4. Each deal credited at most once. Expected: 0 rows.
select customer, contact_id, count(*) as credited
  from public.brain_results_lead
 where deal
 group by customer, contact_id
having count(*) > 1;

-- 5. Do-not-contact list by scope and reason. Expected (2026-12-09): email / email_permanent_bounce 77, no
--    contact without email AND phone for an email / phone scope.
select customer, scope, reason, count(*) as contacts,
       count(*) filter (where quickicp_person_id is not null) as with_quickicp_id,
       count(*) filter (where (scope = 'email' and email is null) or (scope = 'phone' and phone_e164 is null)) as unusable
  from public.brain_dnc
 group by customer, scope, reason
 order by customer, scope, reason;
