-- 023_crm_call_client_refs.sql
-- The voice platform's client_reference per platform project, so the CRM can play a call's recording
-- through GET /api/integrations/revenueos/calls/{id}/recording?client_reference=... (the voice platform
-- holds the Vobiz credentials; the CRM never sees them).
--
-- client_reference = the project's own calling account (revenueos_brain_accounts.calls_client_reference),
-- else its brain_customer_key; blanks count as missing. Projects with neither are left out.
-- revenueos_brain_accounts holds one row per project (unique project_id), so one row per project here.
--
-- Access as 018/022: the view runs with its owner's rights (postgres), so crm_app needs no right on
-- revenueos_brain_accounts (and gets none: that table also holds the customers' passwords and tokens;
-- only this one derived column is exposed). crm_app may SELECT; the Data API roles get nothing.
-- Run as postgres. Read-only: creates one view, changes no data.

begin;

create view public.crm_call_client_refs as
select p.id as project_id,
       coalesce(nullif(trim(a.calls_client_reference), ''), nullif(trim(p.brain_customer_key), '')) as client_reference
  from public.revenueos_projects p
  left join public.revenueos_brain_accounts a on a.project_id = p.id
 where coalesce(nullif(trim(a.calls_client_reference), ''), nullif(trim(p.brain_customer_key), '')) is not null;

alter view public.crm_call_client_refs owner to postgres;
revoke all on public.crm_call_client_refs from public, anon, authenticated, service_role;
grant select on public.crm_call_client_refs to crm_app;

commit;
