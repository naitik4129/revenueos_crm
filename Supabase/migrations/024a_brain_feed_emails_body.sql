-- 024a_brain_feed_emails_body.sql
-- brain_feed_emails (018) gets the sent body: body_html = messages.content_body_html. Added as the
-- LAST column, so `create or replace view` keeps every existing column as it was (018's contract).
-- The old backend names its columns, so it keeps working; run this before the backend that reads body_html.
-- Skipped by the PGlite tests (their stand-in is a table with the same columns).

begin;

create or replace view public.brain_feed_emails as
select m.id, k.customer, m.campaign_id, cp.name as campaign_name, s.position as step,
       m.content_subject as subject, m.frozen_destination as to_email, m.enrollment_id,
       m.accepted_at as sent_at,
       ev.opened_at, ev.bounced_at, ev.bounce_type,
       m.created_at,
       greatest(m.updated_at, ev.last_event_at) as updated_at,
       m.content_body_html as body_html
  from public.messages m
  join public.brain_feed_campaigns k on k.tool = 'email_tool' and k.campaign_id = m.campaign_id and not k.test_mode
  left join public.campaigns cp on cp.workspace_id = m.workspace_id and cp.id = m.campaign_id
  left join public.sequence_steps s on s.workspace_id = m.workspace_id and s.sequence_id = m.sequence_id and s.id = m.step_id
  left join lateral (
    select min(e.first_occurred_at) filter (where e.kind = 'OPENED') as opened_at,
           min(e.first_occurred_at) filter (where e.kind = 'BOUNCED') as bounced_at,
           min(e.bounce_type) filter (where e.kind = 'BOUNCED') as bounce_type,
           max(greatest(e.last_occurred_at, e.created_at)) as last_event_at
      from public.message_events e
     where e.workspace_id = m.workspace_id and e.message_id = m.id
  ) ev on true
 where m.purpose = 'CAMPAIGN' and m.status = 'SENT';

-- Same access as 018: crm_app reads; the Data API roles get nothing.
revoke all on public.brain_feed_emails from public, anon, authenticated, service_role;
grant select on public.brain_feed_emails to crm_app;

commit;
