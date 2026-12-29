/**
 * WhatsApp tool messages -> crm_whatsapp_activities (read by brain-feed.service.ts from the views of
 * migration 025). One row per message, idempotent by (workspace, 'whatsapp_tool', view id).
 *  - Sent: matched to (or created as) a prospect by E.164 phone (a bare 10-digit number = +91);
 *    ticks only move forward, each time kept from first sight; contact -> contacted.
 *  - Reply: lands on the contact of the sent message it answers (reply_to_id), even when WhatsApp
 *    hid the sender's number; contact -> engaged, reply stops automation; STOP opts out.
 *    Its external_id is `in:<view id>`: the tool numbers sent messages and replies separately (both
 *    "<source>:<n>"), so a reply's bare id is often a sent message's id too, and the unique
 *    (workspace, source, external_id) skipped the reply without a word (QuickICP Main, 2026-12-29).
 *  - Opt-out: the WhatsApp channel -> opted_out (never over do_not_contact).
 */
import { z } from "zod";
import type { Queryable } from "../dto.js";
import { NotFoundError, ValidationError } from "../errors.js";
import { waPhoneE164 } from "../domain/phone.js";
import { upsertContact, type ItemOutcome } from "./brain.service.js";
import { advanceLifecycle, getContactOr404 } from "./contacts.service.js";
import { addTimelineEvent, BRAIN_ACTOR } from "./timeline.service.js";
import { stopAutomationOnReply } from "./whatsapp-safety.service.js";

export const WA_SOURCE = "whatsapp_tool";

const id = z.string().trim().min(1).max(300);
const text = z.string().max(20000).nullable().optional();
const at = z.string().datetime({ offset: true });

export const waSentItem = z.object({
  externalId: id,
  phone: z.string().nullable().optional(),
  contactName: z.string().max(300).nullable().optional(),
  body: text,
  campaignRef: z.string().max(300).nullable().optional(),
  campaignName: z.string().max(300).nullable().optional(),
  status: z.enum(["sent", "delivered", "read"]),
  sentAt: at,
  deliveredAt: at.nullable().optional(),
  readAt: at.nullable().optional(),
});
export const waReplyItem = z.object({ externalId: id, replyToId: id, body: text, isStop: z.boolean(), receivedAt: at });
export const waOptOutItem = z.object({ externalId: id, replyToId: id.nullable().optional(), phone: z.string().nullable().optional() });

const STATUS_RANK = `case $1 when 'read' then 3 when 'delivered' then 2 else 1 end`;

export async function upsertWhatsAppSent(db: Queryable, workspaceId: string, item: z.infer<typeof waSentItem>): Promise<ItemOutcome> {
  const phone = waPhoneE164(item.phone);
  if (!phone) throw new ValidationError("A WhatsApp message needs a valid phone number.");
  const contact = await upsertContact(db, workspaceId, { fullName: item.contactName || null, phone });
  const row = (
    await db.query<{ id: string; inserted: boolean }>(
      `insert into crm_whatsapp_activities
        (workspace_id, contact_id, direction, external_source, external_id, campaign_ref, campaign_name, body, status, occurred_at, delivered_at, read_at)
       values ($2, $3, 'outbound', '${WA_SOURCE}', $4, $5, $6, $7, $1, $8, $9, $10)
       on conflict (workspace_id, external_source, external_id)
       do update set status = case when ${STATUS_RANK.replace("$1", "excluded.status")} > ${STATUS_RANK.replace("$1", "crm_whatsapp_activities.status")}
                                   then excluded.status else crm_whatsapp_activities.status end,
                     delivered_at = coalesce(crm_whatsapp_activities.delivered_at, excluded.delivered_at),
                     read_at = coalesce(crm_whatsapp_activities.read_at, excluded.read_at),
                     body = coalesce(crm_whatsapp_activities.body, excluded.body),
                     campaign_ref = coalesce(crm_whatsapp_activities.campaign_ref, excluded.campaign_ref),
                     campaign_name = coalesce(crm_whatsapp_activities.campaign_name, excluded.campaign_name)
       returning id, (xmax = 0) as inserted`,
      [item.status, workspaceId, contact.id, item.externalId, item.campaignRef || null, item.campaignName || null, item.body || null,
        item.sentAt, item.deliveredAt ?? (item.readAt ?? null), item.readAt ?? null],
    )
  ).rows[0]!;
  if (row.inserted) {
    await addTimelineEvent(db, {
      contactId: contact.id,
      kind: "whatsapp",
      title: "WhatsApp Sent",
      detail: item.body || item.campaignName || null,
      occurredAt: new Date(item.sentAt),
      metadata: { whatsappActivityId: row.id, campaignRef: item.campaignRef ?? null },
      external: { source: WA_SOURCE, id: `sent:${item.externalId}` },
      skipIfRecorded: true,
      ...BRAIN_ACTOR,
    });
    await advanceLifecycle(db, contact.id, "contacted", BRAIN_ACTOR);
  }
  return { status: row.inserted ? "created" : "updated", id: row.id };
}

/** A reply's external_id: its own space, never a sent message's (see the file comment). */
export const replyExternalId = (viewId: string) => `in:${viewId}`;

export async function upsertWhatsAppReply(db: Queryable, workspaceId: string, item: z.infer<typeof waReplyItem>): Promise<ItemOutcome> {
  // Saved before the in: prefix under its bare id: already recorded, never twice.
  const legacy = await db.query(
    `select 1 from crm_whatsapp_activities where workspace_id = $1 and external_source = '${WA_SOURCE}' and external_id = $2 and direction = 'inbound'`,
    [workspaceId, item.externalId],
  );
  if (legacy.rowCount) return { status: "unchanged", id: null };
  const parent = (
    await db.query<{ id: string; contact_id: string }>(
      `select id, contact_id from crm_whatsapp_activities where workspace_id = $1 and external_source = '${WA_SOURCE}' and external_id = $2`,
      [workspaceId, item.replyToId],
    )
  ).rows[0];
  if (!parent) throw new NotFoundError("The WhatsApp message this reply answers");
  const row = (
    await db.query<{ id: string }>(
      `insert into crm_whatsapp_activities (workspace_id, contact_id, direction, external_source, external_id, reply_to_id, body, occurred_at, is_stop)
       values ($1, $2, 'inbound', '${WA_SOURCE}', $3, $4, $5, $6, $7)
       on conflict (workspace_id, external_source, external_id) do nothing
       returning id`,
      [workspaceId, parent.contact_id, replyExternalId(item.externalId), parent.id, item.body || null, item.receivedAt, item.isStop],
    )
  ).rows[0];
  if (!row) return { status: "unchanged", id: null };

  const deals = await stopAutomationOnReply(db, parent.contact_id, "WhatsApp reply to a campaign message");
  await advanceLifecycle(db, parent.contact_id, "engaged", BRAIN_ACTOR);
  await addTimelineEvent(db, {
    contactId: parent.contact_id,
    dealId: deals.rows[0]?.id ?? null,
    kind: "whatsapp",
    title: "WhatsApp Reply",
    detail: item.body || null,
    occurredAt: new Date(item.receivedAt),
    metadata: { whatsappActivityId: row.id, replyTo: parent.id },
    external: { source: WA_SOURCE, id: `reply:${item.externalId}` },
    skipIfRecorded: true,
    ...BRAIN_ACTOR,
  });
  if (item.isStop) await optOut(db, parent.contact_id, "Replied STOP on WhatsApp");
  return { status: "created", id: row.id };
}

export async function upsertWhatsAppOptOut(db: Queryable, workspaceId: string, item: z.infer<typeof waOptOutItem>): Promise<ItemOutcome> {
  let contactId: string | null = null;
  if (item.replyToId) {
    contactId =
      (
        await db.query<{ contact_id: string }>(
          `select contact_id from crm_whatsapp_activities where workspace_id = $1 and external_source = '${WA_SOURCE}' and external_id = $2`,
          [workspaceId, item.replyToId],
        )
      ).rows[0]?.contact_id ?? null;
  }
  const phone = waPhoneE164(item.phone);
  if (!contactId && phone) {
    contactId = (await db.query<{ id: string }>(`select id from crm_contacts where workspace_id = $1 and phone_e164 = $2 and status <> 'merged'`, [workspaceId, phone])).rows[0]?.id ?? null;
  }
  // Not a contact of this workspace: nothing to block here.
  if (!contactId) return { status: "unchanged", id: null };
  const changed = await optOut(db, contactId, "Opted out on WhatsApp");
  return { status: changed ? "updated" : "unchanged", id: contactId };
}

/** WhatsApp channel -> opted_out (never over do_not_contact), with a timeline event when it changes. */
async function optOut(db: Queryable, contactId: string, reason: string) {
  const r = await db.query(
    `insert into crm_contact_channels (contact_id, channel, status, reason) values ($1, 'whatsapp', 'opted_out', $2)
     on conflict (contact_id, channel) do update set status = 'opted_out', reason = excluded.reason, updated_by = null
       where crm_contact_channels.status not in ('opted_out', 'do_not_contact')`,
    [contactId, reason],
  );
  if (!r.rowCount) return false;
  await addTimelineEvent(db, { contactId, kind: "whatsapp", title: "WhatsApp opt-out (STOP)", detail: reason, ...BRAIN_ACTOR });
  return true;
}

/** A contact's WhatsApp conversation (our messages and the replies), oldest first. */
export async function listWhatsAppActivities(db: Queryable, workspaceId: string, contactId: string) {
  await getContactOr404(db, workspaceId, contactId);
  const r = await db.query<{
    id: string;
    direction: "outbound" | "inbound";
    reply_to_id: string | null;
    campaign_name: string | null;
    body: string | null;
    status: "sent" | "delivered" | "read" | null;
    occurred_at: Date;
    delivered_at: Date | null;
    read_at: Date | null;
    is_stop: boolean;
  }>(
    `select id, direction, reply_to_id, campaign_name, body, status, occurred_at, delivered_at, read_at, is_stop
       from crm_whatsapp_activities where workspace_id = $1 and contact_id = $2 order by occurred_at, created_at`,
    [workspaceId, contactId],
  );
  return r.rows.map((a) => ({
    id: a.id,
    direction: a.direction,
    replyToId: a.reply_to_id ?? undefined,
    campaignName: a.campaign_name ?? undefined,
    body: a.body ?? undefined,
    status: a.status ?? undefined,
    at: a.occurred_at.toISOString(),
    deliveredAt: a.delivered_at?.toISOString(),
    readAt: a.read_at?.toISOString(),
    isStop: a.is_stop,
  }));
}
