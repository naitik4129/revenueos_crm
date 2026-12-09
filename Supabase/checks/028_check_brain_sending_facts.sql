-- 028_check_brain_sending_facts.sql — READ-ONLY checks after migration 028 (brain sending facts views).
-- Only SELECTs. Run each query on its own. Expected results are in the comment above each query.

-- 1. The two new views + the two crm_feed_* views: only service_role (and the owner) can read them, SELECT only.
--    Expected: 4 rows, owner postgres, grantees = {service_role:SELECT}.
select c.relname, pg_get_userbyid(c.relowner) as owner,
       array(select distinct g.grantee || ':' || g.privilege_type from information_schema.role_table_grants g
              where g.table_schema = 'public' and g.table_name = c.relname and g.grantee <> 'postgres') as grantees
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind = 'v'
   and c.relname in ('brain_call_pace', 'brain_email_mailboxes', 'crm_feed_contacts', 'crm_feed_deals')
 order by c.relname;

-- 2. Call pace: one row per customer, plausible numbers.
--    Expected: dupes = 0; avg_attempt_seconds between 10 and 600; avg_gap_seconds null or between 0 and 600.
select count(*) - count(distinct customer) as dupes, min(avg_attempt_seconds), max(avg_attempt_seconds),
       min(avg_gap_seconds), max(avg_gap_seconds)
  from public.brain_call_pace;

-- 3. Mailboxes: one workspace per customer; safety_hold matches safety_holds.
--    Expected: workspaces_per_customer = 1 for every row; holds = the ACTIVE MAILBOX holds of those workspaces.
select customer, count(distinct workspace_id) as workspaces_per_customer, count(mailbox_id) as mailboxes,
       count(*) filter (where safety_hold) as holds
  from public.brain_email_mailboxes
 group by customer
 order by customer;
