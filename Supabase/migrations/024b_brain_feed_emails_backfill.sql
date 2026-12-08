-- 024b_brain_feed_emails_backfill.sql
-- Run AFTER the backend that reads body_html is live (024 and 024a first). Two things:
--  1. Reply timeline events written before this change have no external key. Each one gets the key the
--     new code uses (email_tool / 'reply:<recipient_outcomes id>') and metadata.messageId, so re-reading
--     its outcome below does not log it twice.
--  2. The email feeds' bookmarks are cleared, so the next worker pass reads every sent email and outcome
--     again: bodies fill in, each sent email gets one "Campaign Email Sent" event, nothing is duplicated
--     (statuses only move up, event times and texts are kept from first sight, events are keyed).
-- Touches only crm_* rows; reads the brain_feed_* views. Skipped by the PGlite tests.

begin;

update public.crm_timeline_events t
   set external_source = 'email_tool',
       external_id = 'reply:' || o.id,
       metadata = coalesce(t.metadata, '{}'::jsonb) || jsonb_build_object('messageId', a.external_id)
  from public.crm_email_activities a
  join public.crm_workspaces w on w.id = a.workspace_id
  join public.revenueos_projects p on p.id = w.platform_project_id
  join public.brain_feed_email_outcomes o on o.customer = p.brain_customer_key and o.kind = 'REPLIED' and o.occurred_at = a.replied_at
 where a.external_source = 'email_tool'
   and (a.external_id = 'enrollment:' || o.enrollment_id
        or exists (select 1 from public.brain_feed_emails e where e.id::text = a.external_id and e.enrollment_id = o.enrollment_id))
   and t.workspace_id = a.workspace_id and t.contact_id = a.contact_id
   and t.event_kind = 'email' and t.title = 'Replied to Campaign Email' and t.actor_source = 'brain'
   and t.external_id is null and t.occurred_at = a.replied_at;

delete from public.crm_brain_feed_cursors where feed in ('emails', 'email_outcomes');

commit;
