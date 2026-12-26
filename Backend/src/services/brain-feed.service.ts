/**
 * Brain feed reader: copies the brain's data into the CRM by reading the read-only views
 * public.brain_feed_* (migration 018, the contract with the brain, Quickhowl and the Email Tool).
 * CLAUDE.md "Brain feed".
 *
 *  - A workspace takes part when its platform project has a brain_customer_key; the views' rows
 *    with that `customer` go to it.
 *  - Each view is paged by (updated_at, id) from a bookmark in crm_brain_feed_cursors, so a run
 *    reads only what changed. Rows are written through the brain API's own batch path
 *    (runBatch + the set-based handlers), so every intake rule holds: idempotent by external id,
 *    brain data only fills empty fields, contact match order, lifecycle forward only.
 *  - An item the intake refuses is counted and logged; the bookmark still moves past it.
 */
import { z } from "zod";
import { addDaysIso, type Queryable } from "../dto.js";
import { pool, withTransaction } from "../db.js";
import { PIPELINE_STAGES } from "../domain/enums.js";
import * as bulk from "./brain-bulk.service.js";
import {
  applyHandover,
  callItem,
  companyItem,
  contactItem,
  emailEventItem,
  MAX_BATCH,
  runBatch,
  upsertCall,
  upsertCompany,
  upsertContact,
  upsertEmailEvent,
  type BulkHandler,
  type ItemOutcome,
  type ItemResult,
} from "./brain.service.js";
import { getDealOr404, updateDeal } from "./deals.service.js";
import { notifyOwnerOrMembers, projectOwnerOf } from "./notifications.service.js";
import { cancelOpenTasksForDeal, createTask } from "./tasks.service.js";
import { addTimelineEvent, BRAIN_ACTOR } from "./timeline.service.js";
import * as wa from "./whatsapp-feed.service.js";

/** In run order: people link to companies; calls and emails find their contacts; outcomes land on sent emails;
 * WhatsApp replies and opt-outs land on the WhatsApp messages they answer. */
export const FEEDS = [
  "companies", "people", "calls", "emails", "email_outcomes", "whatsapp_messages", "whatsapp_inbound", "whatsapp_opt_outs", "hot_leads",
] as const;
export type Feed = (typeof FEEDS)[number];

/** Pages a single run may take per workspace and feed; the next run carries on from the bookmark. */
export const MAX_PAGES_PER_RUN = 20;

export interface FeedWorkspace {
  workspaceId: string;
  customer: string;
}

/** Active workspaces linked to a platform project that has a brain customer key. */
export async function feedWorkspaces(db: Queryable = pool): Promise<FeedWorkspace[]> {
  const r = await db.query<{ workspace_id: string; customer: string }>(
    `select w.id as workspace_id, p.brain_customer_key as customer
       from crm_workspaces w
       join public.revenueos_projects p on p.id = w.platform_project_id
      where w.is_active and p.brain_customer_key is not null and length(trim(p.brain_customer_key)) > 0
      order by w.created_at, w.id`,
  );
  return r.rows.map((row) => ({ workspaceId: row.workspace_id, customer: row.customer }));
}

type Row = Record<string, unknown> & { id: string; cursor_at: string };
const str = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
const iso = (v: unknown) => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

/** How one view becomes brain intake items: the same schema, set-based handler and per-item fallback as its /brain/v1 route. */
interface FeedSpec<T> {
  view: string;
  /** Columns read besides id and updated_at. */
  columns: string;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  /** One intake item per row, or several (an email row = its sent, opened and bounced events, in that order). */
  toItem: (row: Row) => unknown;
  toItems?: (row: Row) => unknown[];
  handle: (db: Queryable, workspaceId: string, item: T) => Promise<ItemOutcome>;
  /** Set-based write of a page; without one each item gets its own transaction (fine at WhatsApp volumes). */
  bulk?: BulkHandler<T>;
  /** Rows not to write yet (e.g. a call still in progress); the bookmark still moves past them. */
  skip?: (row: Row) => boolean;
  /** After a page is written: what follows from each written row. Returns the rows that failed here. */
  after?: (ws: FeedWorkspace, written: { row: Row; result: ItemResult }[]) => Promise<{ id: string; message: string }[]>;
}

const spec = <T>(s: FeedSpec<T>) => s as unknown as FeedSpec<unknown>;

/** A labelled reply from brain_hot_leads (030). */
const hotLeadItem = z
  .object({
    externalId: z.string().min(1),
    channel: z.enum(["email", "whatsapp"]),
    campaignRef: z.string().min(1),
    label: z.enum(["interested", "not_now"]),
    contactId: z.string().uuid().nullable(),
    quickicpId: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    replyText: z.string().nullable(),
    at: z.string().nullable(),
  })
  .refine((i) => i.contactId || i.quickicpId || i.email || i.phone, { message: "a hot lead needs a contact" });

const SPECS: Record<Feed, FeedSpec<unknown>> = {
  companies: spec<z.infer<typeof companyItem>>({
    view: "brain_feed_companies",
    columns: "name, website, industry, location, headcount, phone, linkedin_url",
    schema: companyItem,
    toItem: (r) => ({
      source: "quickicp",
      externalId: String(r.id),
      name: str(r.name) ?? "",
      website: str(r.website),
      industry: str(r.industry),
      location: str(r.location),
      headcount: r.headcount === null || r.headcount === undefined ? null : Number(r.headcount),
      phone: str(r.phone),
      linkedinUrl: str(r.linkedin_url),
    }),
    handle: upsertCompany,
    bulk: bulk.bulkCompanies,
  }),
  people: spec<z.infer<typeof contactItem>>({
    view: "brain_feed_people",
    columns: "company_id, full_name, job_title, email, phone, linkedin_url, country, location",
    schema: contactItem,
    toItem: (r) => ({
      source: "quickicp",
      externalId: String(r.id),
      fullName: str(r.full_name),
      jobTitle: str(r.job_title),
      email: str(r.email),
      phone: str(r.phone),
      linkedinUrl: str(r.linkedin_url),
      country: str(r.country),
      location: str(r.location),
      companyRef: r.company_id === null || r.company_id === undefined ? undefined : { source: "quickicp", externalId: String(r.company_id) },
    }),
    handle: upsertContact,
    bulk: bulk.bulkContacts,
  }),
  calls: spec<z.infer<typeof callItem>>({
    view: "brain_feed_calls",
    columns: "phone, contact_name, contact_email, direction, status, outcome, connected, started_at, duration_seconds, summary, sentiment, transcript, recording_url",
    schema: callItem,
    toItem: (r) => ({
      source: "quickhowl",
      externalId: String(r.id),
      contact: { fullName: str(r.contact_name), email: str(r.contact_email), phone: str(r.phone) },
      direction: r.direction === "inbound" ? "inbound" : "outbound",
      connected: r.connected === true,
      // A finished call Quickhowl never gave a result keeps `pending`: no outcome.
      outcome: r.outcome === "pending" ? null : str(r.outcome),
      startedAt: r.started_at instanceof Date ? r.started_at.toISOString() : undefined,
      durationSeconds: r.duration_seconds === null || r.duration_seconds === undefined ? null : Number(r.duration_seconds),
      summary: str(r.summary),
      sentiment: str(r.sentiment),
      transcript: str(r.transcript),
      recordingUrl: str(r.recording_url),
      dnc: r.outcome === "do_not_call",
    }),
    handle: upsertCall,
    bulk: bulk.bulkCalls,
    // Still dialling, ringing or on the line: taken when Quickhowl updates it (updated_at moves).
    skip: (r) => ["initiated", "ringing", "connected"].includes(String(r.status)),
    after: applyCallOutcomes,
  }),
  // One sent campaign email: its sent event, then (if any) the first open and a hard bounce, as the
  // /email-events intake takes them (status only moves up; each event time is kept from first sight).
  emails: spec<z.infer<typeof emailEventItem>>({
    view: "brain_feed_emails",
    columns: "campaign_id, campaign_name, step, subject, to_email, sent_at, opened_at, bounced_at, bounce_type, body_html",
    schema: emailEventItem,
    toItem: () => {
      throw new Error("emails use toItems");
    },
    toItems: (r) => {
      const base = {
        source: "email_tool",
        messageId: String(r.id),
        contact: { email: str(r.to_email) },
        campaignRef: str(r.campaign_id),
        campaignName: str(r.campaign_name),
        step: r.step === null || r.step === undefined ? undefined : Number(r.step),
        subject: str(r.subject),
        bodyHtml: str(r.body_html),
      };
      const at = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
      const items: unknown[] = [{ ...base, event: "sent", occurredAt: at(r.sent_at) }];
      if (r.opened_at) items.push({ ...base, event: "opened", occurredAt: at(r.opened_at) });
      // Soft bounces are retried by the Email Tool; only a hard bounce blocks the address.
      if (r.bounced_at && r.bounce_type === "HARD") items.push({ ...base, event: "bounced", occurredAt: at(r.bounced_at) });
      return items;
    },
    handle: upsertEmailEvent,
    bulk: bulk.bulkEmailEvents,
  }),
  // A recipient's outcome in a campaign (per enrollment). It lands on the latest email sent to that
  // enrollment, so the reply or unsubscribe shows on the email it answered; with none, on its own row.
  email_outcomes: spec<z.infer<typeof emailEventItem>>({
    view: "brain_feed_email_outcomes",
    columns: `campaign_id, kind, occurred_at, email, reply_text,
      (select e.id::text from public.brain_feed_emails e where e.enrollment_id = f.enrollment_id order by e.sent_at desc, e.id desc limit 1) as message_id,
      f.enrollment_id::text as enrollment_key`,
    schema: emailEventItem,
    toItem: (r) => ({
      source: "email_tool",
      messageId: str(r.message_id) ?? `enrollment:${String(r.enrollment_key)}`,
      contact: { email: str(r.email) },
      campaignRef: str(r.campaign_id),
      // A complaint blocks email like an unsubscribe (as the Resend webhook does for workflow emails).
      event: ({ REPLIED: "replied", UNSUBSCRIBED: "unsubscribed", HARD_BOUNCE: "bounced", COMPLAINT: "unsubscribed" } as Record<string, string>)[String(r.kind)] ?? "invalid",
      occurredAt: r.occurred_at instanceof Date ? r.occurred_at.toISOString() : String(r.occurred_at),
      replyText: r.kind === "REPLIED" ? str(r.reply_text) : null,
      // One outcome per reply: its id keeps every reply on the timeline, not only the first.
      eventId: String(r.id),
    }),
    handle: upsertEmailEvent,
    bulk: bulk.bulkEmailEvents,
  }),
  // WhatsApp tool (migration 025): what we sent, with its ticks; read again whenever a tick arrives.
  whatsapp_messages: spec<z.infer<typeof wa.waSentItem>>({
    view: "brain_feed_whatsapp_messages",
    columns: "campaign_ref, campaign_name, phone, contact_name, message_text, status, sent_at, delivered_at, read_at",
    schema: wa.waSentItem,
    toItem: (r) => ({
      externalId: String(r.id),
      phone: str(r.phone),
      contactName: str(r.contact_name),
      body: str(r.message_text),
      campaignRef: str(r.campaign_ref),
      campaignName: str(r.campaign_name),
      status: str(r.status),
      sentAt: iso(r.sent_at),
      deliveredAt: iso(r.delivered_at),
      readAt: iso(r.read_at),
    }),
    handle: wa.upsertWhatsAppSent,
  }),
  // Replies linked to one of our sends (the view leaves the rest out); on that send's contact.
  whatsapp_inbound: spec<z.infer<typeof wa.waReplyItem>>({
    view: "brain_feed_whatsapp_inbound",
    columns: "inbound_text, is_stop, received_at, reply_to_id",
    schema: wa.waReplyItem,
    toItem: (r) => ({
      externalId: String(r.id),
      replyToId: str(r.reply_to_id),
      body: str(r.inbound_text),
      isStop: r.is_stop === true,
      receivedAt: iso(r.received_at),
    }),
    handle: wa.upsertWhatsAppReply,
  }),
  whatsapp_opt_outs: spec<z.infer<typeof wa.waOptOutItem>>({
    view: "brain_feed_whatsapp_opt_outs",
    columns: "phone, reply_to_id",
    schema: wa.waOptOutItem,
    toItem: (r) => ({ externalId: String(r.id), replyToId: str(r.reply_to_id), phone: str(r.phone) }),
    handle: wa.upsertWhatsAppOptOut,
  }),
  // Email / WhatsApp replies the brain's monitor labelled (migration 030): interested -> a deal, as an interested
  // AI call; not_now (warm) -> one follow-up task. Once per contact + campaign.
  hot_leads: spec<z.infer<typeof hotLeadItem>>({
    view: "brain_hot_leads",
    columns: "channel, campaign_ref, label, contact_id, quickicp_id, email, phone, reply_text, at",
    schema: hotLeadItem,
    toItem: (r) => ({
      externalId: String(r.id),
      channel: str(r.channel),
      campaignRef: str(r.campaign_ref),
      label: str(r.label),
      contactId: str(r.contact_id),
      quickicpId: str(r.quickicp_id),
      email: str(r.email),
      phone: str(r.phone),
      replyText: str(r.reply_text),
      at: iso(r.at),
    }),
    handle: hotLead,
  }),
};

// --- What an AI call's outcome does (CLAUDE.md "Brain feed": the human's mapping) -------------------

const MEETING_SCHEDULING = PIPELINE_STAGES.indexOf("meeting_scheduling");

/** 10:00 Asia/Kolkata on the next weekday. */
export function nextWorkingDayIst(from: Date = new Date()): string {
  const ist = new Date(from.getTime() + 330 * 60_000);
  const day = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1));
  while (day.getUTCDay() === 0 || day.getUTCDay() === 6) day.setUTCDate(day.getUTCDate() + 1);
  return new Date(day.getTime() + (10 * 60 - 330) * 60_000).toISOString();
}

const callContact = (r: Row) => ({ fullName: str(r.contact_name), email: str(r.contact_email), phone: str(r.phone) });

/**
 * interested -> a qualified handover (reuse / reopen / create the deal, default owner, notify),
 * then the 'positive' call routing: stage Meeting Scheduling (never backwards), stale follow-ups
 * cancelled, one "Schedule discovery meeting" task. callback_requested -> one call task, no deal.
 * wrong_number -> phone channel wrong_number. (do_not_call is the call item's dnc flag.)
 * Each runs at most once per call: the handover and the callback are keyed by the call id.
 */
async function applyCallOutcomes(ws: FeedWorkspace, written: { row: Row; result: ItemResult }[]) {
  const failed: { id: string; message: string }[] = [];
  for (const { row, result } of written) {
    if (result.status !== "created" || !result.id) continue;
    try {
      await withTransaction((db) => markAttempt(db, ws, row, result.id!));
    } catch (err) {
      console.error(`[brain-feed] workspace ${ws.workspaceId} call ${row.id} (attempt) failed:`, err);
      failed.push({ id: row.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const { row, result } of written) {
    if (!["interested", "callback_requested", "wrong_number"].includes(String(row.outcome)) || !result.id) continue;
    try {
      await withTransaction(async (db) => {
        const call = (await db.query<{ contact_id: string }>(`select contact_id from crm_calls where id = $1`, [result.id])).rows[0];
        if (!call) return;
        if (row.outcome === "interested") await interested(db, ws, row, result.id!);
        else if (row.outcome === "callback_requested") await callbackRequested(db, ws, row, call.contact_id);
        else await wrongNumber(db, call.contact_id);
      });
    } catch (err) {
      console.error(`[brain-feed] workspace ${ws.workspaceId} call ${row.id} (${String(row.outcome)}) failed:`, err);
      failed.push({ id: row.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return failed;
}

async function interested(db: Queryable, ws: FeedWorkspace, row: Row, callId: string) {
  const dealId = await qualify(db, ws.workspaceId, {
    source: "quickhowl",
    externalId: `call:${row.id}`,
    contact: callContact(row),
    summary: str(row.summary) ?? "Interested on an AI call.",
  });
  if (dealId) await db.query(`update crm_calls set deal_id = $2 where id = $1 and deal_id is null`, [callId, dealId]);
}

/** The hot lead's task: an own product helps the person start (sign-up link), a client's sales team books a meeting. */
export const hotLeadTaskTitle = (projectType: string | null) =>
  projectType === "own_product" ? "Help with first search / send sign-up link" : "Schedule discovery meeting";

/** The workspace's platform project type (platform migration 0021); read through to_jsonb so a DB without the column
 * still works (= client). */
async function projectTypeOf(db: Queryable, workspaceId: string): Promise<string | null> {
  const r = await db.query<{ project_type: string | null }>(
    `select to_jsonb(p) ->> 'project_type' as project_type
       from crm_workspaces w join public.revenueos_projects p on p.id = w.platform_project_id
      where w.id = $1`,
    [workspaceId],
  );
  return r.rows[0]?.project_type ?? null;
}

/** The hot-lead reminder: a task a hot lead created that is still open after this long gets one notification. */
export const REMIND_AFTER_HOURS = 24;
const remindLater = (db: Queryable, taskId: string) =>
  db.query(`update crm_tasks set remind_after = now() + make_interval(hours => $2) where id = $1`, [taskId, REMIND_AFTER_HOURS]);

/**
 * A qualified lead (an interested AI call or a reply labelled interested): the handover (reuse / reopen / create the
 * deal, default owner, notify), stage Meeting Scheduling (never backwards), stale follow-ups cancelled, one
 * "Schedule discovery meeting" task (reminded after 24 h). Once per key: returns the deal id when it ran now.
 */
async function qualify(db: Queryable, workspaceId: string, item: Parameters<typeof applyHandover>[2]): Promise<string | null> {
  const handover = await applyHandover(db, workspaceId, item);
  if (handover.status === "unchanged" || !handover.id) return null;
  const dealId = handover.id;
  const ws = { workspaceId };

  const deal = await getDealOr404(db, ws.workspaceId, dealId);
  if (PIPELINE_STAGES.indexOf(deal.stage) < MEETING_SCHEDULING) await updateDeal(db, null, ws.workspaceId, dealId, { stage: "meeting_scheduling" });
  // A new deal starts with a "First call" task; here the call already happened (as for a human call's
  // positive outcome, which creates its deal without one), so the next action is the meeting.
  const stale: ("follow_up" | "nurture" | "call")[] = handover.status === "created" ? ["follow_up", "nurture", "call"] : ["follow_up", "nurture"];
  await cancelOpenTasksForDeal(db, null, dealId, "Superseded by positive call outcome", stale);
  const open = await db.query(`select 1 from crm_tasks where deal_id = $1 and status = 'open' and task_type = 'schedule_meeting'`, [dealId]);
  if (!open.rows[0]) {
    // No deal owner (and so no default owner): the platform project owner gets the task.
    const ownerId = deal.owner_id ?? (await projectOwnerOf(db, ws.workspaceId));
    const title = hotLeadTaskTitle(await projectTypeOf(db, ws.workspaceId));
    const task = await createTask(db, BRAIN_ACTOR, ws.workspaceId, { dealId, ownerId, type: "schedule_meeting", title, dueAt: addDaysIso(1) });
    await remindLater(db, task.id);
  }
  return dealId;
}

// --- Hot leads: replies the brain's monitor labelled (migration 030) ---------------------------------

export const HOT_LEAD_SOURCE = "brain_hot_lead";
/** shortcut: a warm ('not now') reply is followed up a week later; make it a workspace setting if teams ask. */
export const WARM_FOLLOW_UP_DAYS = 7;

async function hotLead(db: Queryable, workspaceId: string, item: z.infer<typeof hotLeadItem>): Promise<ItemOutcome> {
  // The contact the reply came from, if it is in this workspace; else matched like any brain contact.
  const own = item.contactId
    ? (await db.query<{ id: string; email: string | null; phone: string | null }>(
        `select id, email, coalesce(phone_e164, phone) as phone from crm_contacts where id = $1 and workspace_id = $2`,
        [item.contactId, workspaceId],
      )).rows[0]
    : undefined;
  const contact = {
    ...(item.quickicpId ? { source: "quickicp" as const, externalId: item.quickicpId } : {}),
    email: own?.email ?? item.email,
    phone: own?.phone ?? item.phone,
  };
  // Once per contact + campaign, whatever the label or how often the monitor re-saves it.
  const key = `${item.channel}:${item.campaignRef}:${own?.id ?? item.quickicpId ?? item.email ?? item.phone}`;
  const said = item.replyText ? `: "${item.replyText.slice(0, 300)}"` : "";
  if (item.label === "interested") {
    const dealId = await qualify(db, workspaceId, {
      source: HOT_LEAD_SOURCE,
      externalId: `interested:${key}`,
      contact,
      summary: `Interested reply (${item.channel === "email" ? "email" : "WhatsApp"} campaign)${said}`,
    });
    return { status: dealId ? "created" : "unchanged", id: dealId };
  }

  const marker = await db.query(
    `select 1 from crm_timeline_events where workspace_id = $1 and external_source = $2 and external_id = $3`,
    [workspaceId, HOT_LEAD_SOURCE, `warm:${key}`],
  );
  if (marker.rows[0]) return { status: "unchanged", id: null };
  const contactId = own?.id ?? (await upsertContact(db, workspaceId, contact)).id;
  const ctx = (
    await db.query<{ deal_id: string | null; deal_owner: string | null; contact_owner: string | null; default_owner: string | null }>(
      `select d.id as deal_id, d.owner_id as deal_owner, c.owner_id as contact_owner, w.default_owner_id as default_owner
         from crm_contacts c join crm_workspaces w on w.id = c.workspace_id
         left join crm_deals d on d.contact_id = c.id and d.outcome = 'open'
        where c.id = $1`,
      [contactId],
    )
  ).rows[0]!;
  await addTimelineEvent(db, {
    contactId,
    dealId: ctx.deal_id,
    kind: "system",
    title: "Warm Reply (not now)",
    detail: item.replyText,
    external: { source: HOT_LEAD_SOURCE, id: `warm:${key}` },
    ...BRAIN_ACTOR,
  });
  const task = await createTask(db, BRAIN_ACTOR, workspaceId, {
    ...(ctx.deal_id ? { dealId: ctx.deal_id } : { contactId }),
    ownerId: ctx.deal_owner ?? ctx.contact_owner ?? ctx.default_owner ?? (await projectOwnerOf(db, workspaceId)),
    type: "follow_up",
    title: "Follow up: replied 'not now'",
    dueAt: addDaysIso(WARM_FOLLOW_UP_DAYS),
  });
  await remindLater(db, task.id);
  return { status: "created", id: task.id };
}

/**
 * The hot-lead reminder: every open task whose remind_after has passed and that was never reminded gets ONE
 * notification (the owner; with none, the workspace's salespeople; else admins). Runs after each feed pass.
 */
export async function remindOpenTasks(now: Date = new Date()): Promise<number> {
  return withTransaction(async (db) => {
    const due = (
      await db.query<{ id: string; workspace_id: string; deal_id: string | null; contact_id: string | null; owner_id: string | null; title: string }>(
        `update crm_tasks set reminded_at = $1
          where status = 'open' and remind_after is not null and remind_after <= $1 and reminded_at is null
          returning id, workspace_id, deal_id, contact_id, owner_id, title`,
        [now.toISOString()],
      )
    ).rows;
    for (const t of due) {
      await notifyOwnerOrMembers(db, {
        workspaceId: t.workspace_id,
        ownerId: t.owner_id,
        contactId: t.contact_id,
        dealId: t.deal_id,
        title: "Hot lead still waiting",
        detail: `"${t.title}" has been open for ${REMIND_AFTER_HOURS} hours.`,
        kind: "warning",
        href: t.deal_id ? `/deals/${t.deal_id}` : `/contacts/${t.contact_id}`,
        what: "hot lead",
      });
    }
    return due.length;
  });
}

// --- Same-week AI call retries (the brain's call_retry.py: not answered -> called again up to 3 times) -----------------

/** AI calls to one contact within this many days are one series of tries. */
export const TRY_WINDOW_DAYS = 7;
/** The brain calls a person at most this many times in a series (the first call + 2 retries). */
export const MAX_AI_TRIES = 3;

/** "AI Call · attempt 2 of 3 (not connected)". The first call keeps its plain title. */
export function attemptTitle(attempt: number, connected: boolean): string {
  const of = attempt <= MAX_AI_TRIES ? ` of ${MAX_AI_TRIES}` : "";
  return `AI Call · attempt ${attempt}${of} (${connected ? "connected" : "not connected"})`;
}

/**
 * A new AI call: which try it is for its contact. A try = answered, or rang without an answer (no answer / voicemail);
 * a call that failed on our side (line / system) is neither, as in the brain, so it is not counted or renamed.
 * Try 2+: its timeline entry says so. The last try, unanswered with no try answered in the series: one note
 * "Not reached after 3 AI calls" + one task to call by hand (once per contact per series).
 */
async function markAttempt(db: Queryable, ws: FeedWorkspace, row: Row, callId: string) {
  const tries = (
    await db.query<{ contact_id: string; connected: boolean; counts: boolean; attempt: number; reached: boolean }>(
      `select c.contact_id, c.connected, (c.connected or c.ai_outcome in ('no_answer', 'voicemail')) as counts,
              count(p.id)::int as attempt, coalesce(bool_or(p.connected), false) as reached
         from crm_calls c
         left join crm_calls p
           on p.contact_id = c.contact_id and p.source = 'ai' and p.external_source = 'quickhowl'
          and coalesce(p.direction, 'outbound') = 'outbound'
          and p.occurred_at > c.occurred_at - make_interval(days => $2)
          and (p.occurred_at < c.occurred_at or (p.occurred_at = c.occurred_at and p.id <= c.id))
          and (p.connected or p.ai_outcome in ('no_answer', 'voicemail'))
        where c.id = $1
        group by c.id, c.contact_id, c.connected, c.ai_outcome`,
      [callId, TRY_WINDOW_DAYS],
    )
  ).rows[0];
  if (!tries?.counts || tries.attempt < 2) return;
  await db.query(
    `update crm_timeline_events set title = $2 where related_call_id = $1 and event_kind = 'call' and title like 'AI Call (%'`,
    [callId, attemptTitle(tries.attempt, tries.connected)],
  );
  if (tries.attempt < MAX_AI_TRIES || tries.reached) return;
  const before = await db.query(
    `select 1 from crm_timeline_events where contact_id = $1 and external_source = 'quickhowl' and external_id like 'not_reached:%'
        and occurred_at > now() - make_interval(days => $2)`,
    [tries.contact_id, TRY_WINDOW_DAYS],
  );
  if (before.rows[0]) return;
  const ctx = await ownerContext(db, tries.contact_id);
  await addTimelineEvent(db, {
    contactId: tries.contact_id,
    dealId: ctx.deal_id,
    kind: "call",
    title: `Not reached after ${tries.attempt} AI calls`,
    detail: `The AI caller tried ${tries.attempt} times (different days and times) and nobody answered. A task was made to call by hand.`,
    external: { source: "quickhowl", id: `not_reached:${row.id}` },
    ...BRAIN_ACTOR,
  });
  await createTask(db, BRAIN_ACTOR, ws.workspaceId, {
    ...(ctx.deal_id ? { dealId: ctx.deal_id } : { contactId: tries.contact_id }),
    ownerId: ctx.deal_owner ?? ctx.contact_owner ?? ctx.default_owner,
    type: "call",
    title: `Call manually: not reached by ${tries.attempt} AI calls`,
    dueAt: nextWorkingDayIst(),
  });
}

/** The contact's open deal and who owns the follow-up: the deal's owner, else the contact's, else the workspace default. */
async function ownerContext(db: Queryable, contactId: string) {
  return (
    await db.query<{ deal_id: string | null; deal_owner: string | null; contact_owner: string | null; default_owner: string | null }>(
      `select d.id as deal_id, d.owner_id as deal_owner, c.owner_id as contact_owner, w.default_owner_id as default_owner
         from crm_contacts c join crm_workspaces w on w.id = c.workspace_id
         left join crm_deals d on d.contact_id = c.id and d.outcome = 'open'
        where c.id = $1`,
      [contactId],
    )
  ).rows[0]!;
}

async function callbackRequested(db: Queryable, ws: FeedWorkspace, row: Row, contactId: string) {
  // The marker event makes it once per call (unique workspace + external source + id).
  const marker = await db.query(
    `select 1 from crm_timeline_events where workspace_id = $1 and external_source = 'quickhowl' and external_id = $2`,
    [ws.workspaceId, `callback:${row.id}`],
  );
  if (marker.rows[0]) return;
  const ctx = await ownerContext(db, contactId);
  await addTimelineEvent(db, {
    contactId,
    dealId: ctx.deal_id,
    kind: "call",
    title: "Callback Requested (AI call)",
    detail: str(row.summary),
    external: { source: "quickhowl", id: `callback:${row.id}` },
    ...BRAIN_ACTOR,
  });
  await createTask(db, BRAIN_ACTOR, ws.workspaceId, {
    ...(ctx.deal_id ? { dealId: ctx.deal_id } : { contactId }),
    ownerId: ctx.deal_owner ?? ctx.contact_owner ?? ctx.default_owner,
    type: "call",
    title: "Callback requested by lead",
    dueAt: nextWorkingDayIst(),
  });
}

async function wrongNumber(db: Queryable, contactId: string) {
  // Never downgrades a Do Not Contact phone.
  await db.query(
    `insert into crm_contact_channels (contact_id, channel, status, reason) values ($1, 'phone', 'wrong_number', 'AI call: wrong number')
     on conflict (contact_id, channel) do update set status = excluded.status, reason = excluded.reason
       where crm_contact_channels.status <> 'do_not_contact'`,
    [contactId],
  );
}

export interface FeedRunResult {
  feed: Feed;
  read: number;
  created: number;
  updated: number;
  unchanged: number;
  /** Rows passed over for now (see FeedSpec.skip). */
  skipped: number;
  failed: number;
}

/**
 * Reads one view for one workspace from its bookmark, up to MAX_PAGES_PER_RUN pages of
 * `pageSize` rows, writing each page through the brain intake and moving the bookmark after it.
 */
export async function syncFeed(ws: FeedWorkspace, feed: Feed, opts: { pageSize?: number; db?: Queryable } = {}): Promise<FeedRunResult> {
  const db = opts.db ?? pool;
  const pageSize = Math.min(opts.pageSize ?? MAX_BATCH, MAX_BATCH);
  const spec = SPECS[feed];
  const result: FeedRunResult = { feed, read: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  await db.query(`insert into crm_brain_feed_cursors (workspace_id, feed) values ($1, $2) on conflict do nothing`, [ws.workspaceId, feed]);

  for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
    // The bookmark is compared in SQL (timestamptz to timestamptz) so no precision is lost on the way.
    const rows = (
      await db.query<Row>(
        `select ${spec.columns}, f.id::text as id, f.updated_at::text as cursor_at
           from public.${spec.view} f
           join crm_brain_feed_cursors c on c.workspace_id = $1 and c.feed = $2
          where f.customer = $3
            and (c.last_updated_at is null or (f.updated_at, f.id::text) > (c.last_updated_at, c.last_id))
          order by f.updated_at, f.id::text
          limit $4`,
        [ws.workspaceId, feed, ws.customer, pageSize],
      )
    ).rows;
    if (!rows.length) break;

    const take = spec.skip ? rows.filter((r) => !spec.skip!(r)) : rows;
    // Items in row order; itemRow[i] is the row item i came from.
    const items: unknown[] = [];
    const itemRow: Row[] = [];
    for (const row of take) {
      for (const item of spec.toItems ? spec.toItems(row) : [spec.toItem(row)]) {
        items.push(item);
        itemRow.push(row);
      }
    }
    const errors: { id: string; message: string }[] = [];
    if (items.length) {
      const out = await runBatch(ws.workspaceId, items, spec.schema, spec.handle, { label: `feed:${feed}`, bulk: spec.bulk });
      result.created += out.counts.created;
      result.updated += out.counts.updated;
      result.unchanged += out.counts.unchanged;
      for (const r of out.results) if (r.status === "error") errors.push({ id: itemRow[r.index]!.id, message: r.error?.message ?? "Item failed." });
      if (spec.after) {
        const written = out.results.flatMap((r) => (r.status === "error" ? [] : [{ row: itemRow[r.index]!, result: r }]));
        errors.push(...(await spec.after(ws, written)));
      }
    }
    result.read += rows.length;
    result.skipped += rows.length - take.length;
    // A row counts once however many of its items failed.
    result.failed += new Set(errors.map((e) => e.id)).size;

    const last = rows[rows.length - 1]!;
    const firstError = errors[0] ? `${errors[0].id}: ${errors[0].message}` : null;
    await db.query(
      `update crm_brain_feed_cursors
          set last_updated_at = $3::timestamptz, last_id = $4, rows_read = rows_read + $5, rows_failed = rows_failed + $6,
              last_run_at = now(), last_error = coalesce($7, last_error)
        where workspace_id = $1 and feed = $2`,
      [ws.workspaceId, feed, last.cursor_at, last.id, rows.length, new Set(errors.map((e) => e.id)).size, firstError],
    );
    if (rows.length < pageSize) break;
  }
  return result;
}

/** One pass over every taking-part workspace: companies first (people link to them), then people. */
export async function runBrainFeed(opts: { pageSize?: number; log?: (message: string) => void } = {}) {
  const results: { workspace: FeedWorkspace; feeds: FeedRunResult[] }[] = [];
  for (const ws of await feedWorkspaces()) {
    const feeds: FeedRunResult[] = [];
    for (const feed of FEEDS) {
      try {
        feeds.push(await syncFeed(ws, feed, opts));
      } catch (err) {
        // One workspace's failure never stops the others; the bookmark stays where it was.
        console.error(`[brain-feed] workspace ${ws.workspaceId} (${ws.customer}) ${feed} failed:`, err);
        break;
      }
    }
    const moved = feeds.filter((f) => f.read > 0);
    if (moved.length && opts.log) {
      opts.log(`[brain-feed] ${ws.customer}: ${moved.map((f) => `${f.feed} ${f.read} read (${f.created} new, ${f.failed} failed)`).join(", ")}`);
    }
    results.push({ workspace: ws, feeds });
  }
  const reminded = await remindOpenTasks().catch((err) => {
    console.error("[brain-feed] reminders failed:", err);
    return 0;
  });
  if (reminded && opts.log) opts.log(`[brain-feed] ${reminded} hot-lead reminder(s) sent`);
  return results;
}
