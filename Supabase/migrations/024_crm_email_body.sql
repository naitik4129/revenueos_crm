-- 024_crm_email_body.sql
-- The full HTML body of a campaign email the brain sent (Email Tool messages.content_body_html, read
-- through brain_feed_emails, 024a). Stored as sent; the CRM shows it only as plain text, never as HTML.
-- Filled once (brain data only fills empty fields). Run before 024a and before the backend that reads it.

begin;

alter table public.crm_email_activities add column body_html text;

commit;
