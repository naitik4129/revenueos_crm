-- 031_crm_platform_recipients.sql
-- Access is platform-driven (revenueos_projects owner + revenueos_project_members, see platform-sync.service.ts):
-- most users have NO crm_profiles row. A notification recipient and a task owner may now be any platform user
-- (auth.users), so a hot lead can be assigned to and notified to the platform project owner.
-- crm_notifications.recipient_id and crm_tasks.owner_id: FK crm_profiles -> auth.users (same on-delete rules).
-- Contains `drop constraint` (the MCP refuses it): run in the SQL Editor. Existing rows already satisfy it
-- (every crm_profiles id is an auth.users id).

begin;

alter table public.crm_notifications drop constraint crm_notifications_recipient_id_fkey;
alter table public.crm_notifications add constraint crm_notifications_recipient_id_fkey
  foreign key (recipient_id) references auth.users (id) on delete cascade;

alter table public.crm_tasks drop constraint crm_tasks_owner_id_fkey;
alter table public.crm_tasks add constraint crm_tasks_owner_id_fkey
  foreign key (owner_id) references auth.users (id) on delete set null;

commit;
