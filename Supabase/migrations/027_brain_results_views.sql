-- 027_brain_results_views.sql
-- What really happened to the brain's campaigns, read back by the brain (campaign_monitor, runners,
-- brain_review) through the Data API with the service_role key, like 020. Read-only: 4 views, no table,
-- no row changed. Drop them and nothing else moves.
--
--   brain_results_campaigns  which campaign belongs to which brain task (from brain_tool_calls):
--                            email = Email Tool campaign id, call = Quickhowl campaign id,
--                            whatsapp = our reference (crm_whatsapp_activities.campaign_ref).
--                            Test runs (brain_customer_runs.test_mode) are left out.
--   brain_results_lead       one row per customer x task x channel x campaign x CRM contact: sent, delivered,
--                            opened, replied, bounced, opted out, answered, interested, meeting, deal, won,
--                            + the reply text / call summary.
--   brain_results_campaign   the same, counted per campaign.
--   brain_dnc                one do-not-contact list across channels (scope all | email | phone | whatsapp).
--
-- Rules:
--   - Calls get their campaign through the call itself: crm_calls.external_id = brain_feed_calls.id
--     -> brain_feed_calls.campaign_id (no new column).
--   - Staff mail: none here; the CRM only imports replies the Email Tool matched to one of our sends.
--   - Out-of-office: none here; the Email Tool never records REPLIED for OOO / automated mail
--     (revenueos_email backend/app/modules/replies/service.py, is_qualifying).
--   - A deal is credited ONCE: to the call of its quickhowl handover (timeline external_id 'call:<id>'),
--     else to the contact's first positive touch (a reply that is not an opt-out, or an interested call).
--     A deal with neither is credited to nobody. Discarded deals do not count.
--   - meeting = deal stage meeting_scheduled or later, or won.
--   - Calls: delivered = answered = connected, bounced = wrong_number, opted_out = do_not_call.
--   - Email: delivered = a delivered_at, or sent and never bounced (the feed has no delivery event).
--
-- Run as postgres, after 026.

begin;

create view public.brain_results_campaigns as
select distinct on (x.channel, x.campaign_ref)
       x.channel, x.campaign_ref, r.customer, r.run_key, p.task_id, p.id as task_row_id, x.launched_at
  from (
    select t.task_row_id, t.started_at as launched_at,
           case t.tool when 'email_tool' then 'email' when 'quickhowl' then 'call' else 'whatsapp' end as channel,
           case t.tool when 'quickhowl' then t.response -> 'campaign' ->> 'id'
                       when 'email_tool' then t.response ->> 'campaign_id'
                       else t.response ->> 'reference' end as campaign_ref
      from public.brain_tool_calls t
     where t.status = 'done'
       and ((t.tool = 'quickhowl' and t.step in ('store', 'start'))
         or (t.tool = 'email_tool' and t.step in ('launch', 'approve'))
         or (t.tool = 'whatsapp' and t.step in ('launch', 'start')))
  ) x
  join public.brain_plan_tasks p on p.id = x.task_row_id
  join public.brain_customer_runs r on r.id = p.run_id
 where x.campaign_ref is not null and not r.test_mode
 order by x.channel, x.campaign_ref, x.launched_at;

create view public.brain_results_lead as
with ws as (
  select w.id as workspace_id, p.brain_customer_key as customer
    from public.crm_workspaces w
    join public.revenueos_projects p on p.id = w.platform_project_id
   where w.is_active and length(trim(coalesce(p.brain_customer_key, ''))) > 0
),
email as (
  select e.workspace_id, e.contact_id, 'email'::text as channel, e.campaign_ref,
         bool_or(e.delivered_at is not null) or not bool_or(e.bounced_at is not null) as delivered,
         bool_or(e.opened_at is not null) as opened,
         bool_or(e.replied_at is not null) as replied,
         bool_or(e.bounced_at is not null) as bounced,
         bool_or(e.unsubscribed_at is not null) as opted_out,
         false as answered, false as call_interested,
         min(e.replied_at) as replied_at,
         (array_agg(e.reply_text order by e.replied_at desc nulls last) filter (where e.reply_text is not null))[1] as reply_text,
         null::text as call_outcome,
         min(coalesce(e.sent_at, e.created_at)) as first_at
    from public.crm_email_activities e
   where e.campaign_ref is not null
   group by e.workspace_id, e.contact_id, e.campaign_ref
),
whatsapp as (
  select o.workspace_id, o.contact_id, 'whatsapp'::text, o.campaign_ref,
         bool_or(o.status in ('delivered', 'read')),
         bool_or(o.status = 'read'),
         bool_or(i.id is not null and not i.is_stop),
         false,
         bool_or(coalesce(i.is_stop, false)),
         false, false,
         min(i.occurred_at) filter (where not i.is_stop),
         (array_agg(i.body order by i.occurred_at desc) filter (where i.id is not null and not i.is_stop))[1],
         null::text,
         min(o.occurred_at)
    from public.crm_whatsapp_activities o
    left join public.crm_whatsapp_activities i on i.reply_to_id = o.id and i.direction = 'inbound'
   where o.direction = 'outbound' and o.campaign_ref is not null
   group by o.workspace_id, o.contact_id, o.campaign_ref
),
calls as (
  -- shortcut: joins the whole brain_feed_calls view; give crm_calls a campaign column if this gets slow
  select c.workspace_id, c.contact_id, 'call'::text, f.campaign_id::text,
         bool_or(c.connected),
         false,
         false,
         bool_or(c.ai_outcome = 'wrong_number'),
         bool_or(c.ai_outcome = 'do_not_call'),
         bool_or(c.connected),
         bool_or(c.ai_outcome = 'interested'),
         min(c.occurred_at) filter (where c.ai_outcome = 'interested'),
         (array_agg(c.summary order by c.occurred_at desc) filter (where c.summary is not null))[1],
         (array_agg(c.ai_outcome order by c.occurred_at desc) filter (where c.ai_outcome is not null))[1],
         min(c.occurred_at)
    from public.crm_calls c
    join public.brain_feed_calls f on f.id::text = c.external_id
   where c.source = 'ai' and c.external_source = 'quickhowl'
   group by c.workspace_id, c.contact_id, f.campaign_id
),
touches as (
  select t.*, case when t.call_interested or (t.replied and not t.opted_out) then t.replied_at end as positive_at
    from (select * from email union all select * from whatsapp union all select * from calls) t
),
credit as (
  -- each deal once: its handover call first, else the contact's first positive touch
  select distinct on (d.id) d.id as deal_id, d.workspace_id, d.contact_id, d.stage, d.outcome, c.channel, c.campaign_ref
    from public.crm_deals d
    join lateral (
      select 1 as prio, 'call'::text as channel, f.campaign_id::text as campaign_ref, h.occurred_at as at
        from public.crm_timeline_events h
        join public.brain_feed_calls f on h.external_id = 'call:' || f.id::text
       where h.deal_id = d.id and h.event_kind = 'handover' and h.external_source = 'quickhowl'
      union all
      select 2, x.channel, x.campaign_ref, x.positive_at
        from touches x
       where x.workspace_id = d.workspace_id and x.contact_id = d.contact_id and x.positive_at is not null
    ) c on true
   where d.outcome <> 'discarded'
   order by d.id, c.prio, c.at
),
deals as (
  select workspace_id, contact_id, channel, campaign_ref,
         bool_or(stage in ('meeting_scheduled', 'meeting_follow_up', 'proposal_preparation', 'proposal_sent',
                           'proposal_decision_pending', 'negotiation') or outcome = 'won') as meeting,
         bool_or(outcome = 'won') as won
    from credit
   group by workspace_id, contact_id, channel, campaign_ref
)
select ws.customer, k.run_key, k.task_id, k.task_row_id, t.channel, t.campaign_ref, t.contact_id,
       (select min(r.external_id) from public.crm_external_refs r
         where r.contact_id = t.contact_id and r.source = 'quickicp') as quickicp_person_id,
       true as sent, t.delivered, t.opened, t.replied, t.bounced, t.opted_out, t.answered,
       t.call_interested or d.contact_id is not null as interested,
       coalesce(d.meeting, false) as meeting,
       d.contact_id is not null as deal,
       coalesce(d.won, false) as won,
       t.replied_at, left(t.reply_text, 2000) as reply_text, t.call_outcome, t.first_at
  from touches t
  join ws on ws.workspace_id = t.workspace_id
  join public.brain_results_campaigns k on k.channel = t.channel and k.campaign_ref = t.campaign_ref
                                       and k.customer = ws.customer
  left join deals d on d.workspace_id = t.workspace_id and d.contact_id = t.contact_id
                   and d.channel = t.channel and d.campaign_ref = t.campaign_ref;

create view public.brain_results_campaign as
select customer, run_key, task_id, task_row_id, channel, campaign_ref,
       count(*)                              as sent,
       count(*) filter (where delivered)     as delivered,
       count(*) filter (where opened)        as opened,
       count(*) filter (where replied)       as replied,
       count(*) filter (where bounced)       as bounced,
       count(*) filter (where opted_out)     as opted_out,
       count(*) filter (where answered)      as answered,
       count(*) filter (where interested)    as interested,
       count(*) filter (where meeting)       as meetings,
       count(*) filter (where deal)          as deals,
       count(*) filter (where won)           as won,
       min(first_at)                         as first_at
  from public.brain_results_lead
 group by customer, run_key, task_id, task_row_id, channel, campaign_ref;

create view public.brain_dnc as
select p.brain_customer_key as customer, c.id as contact_id,
       (select min(r.external_id) from public.crm_external_refs r
         where r.contact_id = c.id and r.source = 'quickicp') as quickicp_person_id,
       lower(trim(c.email)) as email, c.phone_e164, b.scope, b.reason
  from public.crm_contacts c
  join public.crm_workspaces w on w.id = c.workspace_id and w.is_active
  join public.revenueos_projects p on p.id = w.platform_project_id and length(trim(coalesce(p.brain_customer_key, ''))) > 0
  cross join lateral (
    select 'all'::text as scope, 'do_not_contact'::text as reason where c.status = 'do_not_contact'
    union all
    -- same blocks as the CRM's suppressions feed (Backend brain.service.ts BLOCKED_CHANNEL)
    select ch.channel::text, ch.channel::text || '_' || ch.status
      from public.crm_contact_channels ch
     where ch.contact_id = c.id
       and ((ch.channel = 'email' and ch.status in ('unsubscribed', 'permanent_bounce'))
         or (ch.channel = 'phone' and ch.status = 'do_not_contact')
         or (ch.channel = 'whatsapp' and ch.status in ('do_not_contact', 'opted_out')))
    union all
    select 'whatsapp', 'whatsapp_stop'
     where exists (select 1 from public.crm_whatsapp_activities a where a.contact_id = c.id and a.is_stop)
  ) b;

-- Access: the brain reads via the Data API (service_role); nobody else (see 020) -------------------
do $$
declare
  v text;
begin
  foreach v in array array['brain_results_campaigns', 'brain_results_lead', 'brain_results_campaign', 'brain_dnc'] loop
    execute format('alter view public.%I owner to postgres', v);
    execute format('revoke all on public.%I from public, anon, authenticated, crm_app', v);
    execute format('grant select on public.%I to service_role', v);
  end loop;
end $$;

commit;
