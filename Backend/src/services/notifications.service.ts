import type { Queryable } from "../dto.js";
import { NotFoundError } from "../errors.js";
import type { NotificationKind } from "../domain/enums.js";

export interface NotificationRow {
  id: string;
  recipient_id: string;
  workspace_id: string;
  contact_id: string | null;
  deal_id: string | null;
  title: string;
  detail: string | null;
  kind: NotificationKind;
  href: string | null;
  read: boolean;
  created_at: Date;
}

function toDto(row: NotificationRow) {
  return {
    id: row.id,
    title: row.title,
    detail: row.detail ?? undefined,
    kind: row.kind,
    contactId: row.contact_id ?? undefined,
    dealId: row.deal_id ?? undefined,
    href: row.href ?? undefined,
    read: row.read,
    at: row.created_at.toISOString(),
  };
}

// Everything here is scoped to (recipient, current workspace). Admins are recipients only as the last
// resort (notifyOwnerOrMembers: nobody else to tell) and for sending-safety alerts (notifyAdmins).

export async function listNotificationsFor(db: Queryable, recipientId: string, workspaceId: string) {
  const result = await db.query<NotificationRow>(
    `select * from crm_notifications
      where recipient_id = $1 and workspace_id = $2
      order by created_at desc
      limit 100`,
    [recipientId, workspaceId],
  );
  return result.rows.map(toDto);
}

export async function markNotificationRead(db: Queryable, recipientId: string, workspaceId: string, id: string) {
  const result = await db.query<NotificationRow>(
    `update crm_notifications set read = true
      where id = $1 and recipient_id = $2 and workspace_id = $3
      returning *`,
    [id, recipientId, workspaceId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Notification");
  return toDto(row);
}

export async function markAllNotificationsRead(db: Queryable, recipientId: string, workspaceId: string) {
  await db.query(`update crm_notifications set read = true where recipient_id = $1 and workspace_id = $2 and read = false`, [recipientId, workspaceId]);
  return listNotificationsFor(db, recipientId, workspaceId);
}

/**
 * People who may get a workspace's notifications, mapped like resolveActor: a platform user with no crm_profiles
 * row, or an active salesperson row, counts; an admin or an explicitly deactivated row does not.
 */
const ELIGIBLE = (idSql: string) =>
  `not exists (select 1 from crm_profiles cp where cp.id = ${idSql} and (not cp.is_active or cp.role = 'admin'))`;

/**
 * The workspace's salespeople: its platform project's owner + full-access (non-client) members, plus the
 * legacy crm_workspace_members salesperson rows (kept, as resolveActor keeps crm_profiles).
 */
const WORKSPACE_PEOPLE = `
  select pr.owner_id as id from crm_workspaces w join public.revenueos_projects pr on pr.id = w.platform_project_id where w.id = $1
  union
  select pm.user_id from crm_workspaces w
    join public.revenueos_project_members pm on pm.project_id = w.platform_project_id and pm.role <> 'client'
   where w.id = $1
  union
  select m.user_id from crm_workspace_members m join crm_profiles p on p.id = m.user_id and p.role = 'salesperson'
   where m.workspace_id = $1`;

/** The platform project owner of a workspace (the hot-lead assignee when nobody else owns it), or null. */
export async function projectOwnerOf(db: Queryable, workspaceId: string): Promise<string | null> {
  const r = await db.query<{ owner_id: string }>(
    `select pr.owner_id from crm_workspaces w join public.revenueos_projects pr on pr.id = w.platform_project_id
      where w.id = $1 and ${ELIGIBLE("pr.owner_id")}`,
    [workspaceId],
  );
  return r.rows[0]?.owner_id ?? null;
}

/**
 * Tells the deal's / task's owner; with no (eligible) owner, the workspace's salespeople (WORKSPACE_PEOPLE); with
 * nobody there either, every active admin ("Unassigned <what>: no owner or salesperson for <workspace>") and a
 * warning in the log. Never sends to 0 people silently. Returns how many were told.
 */
export async function notifyOwnerOrMembers(
  db: Queryable,
  n: {
    workspaceId: string;
    ownerId: string | null;
    contactId: string | null;
    dealId: string | null;
    title: string;
    detail: string;
    kind: NotificationKind;
    href: string;
    /** Names the item in the admins' fallback title, e.g. "hot lead". */
    what?: string;
  },
): Promise<number> {
  const params = [n.workspaceId, n.contactId, n.dealId, n.title, n.detail, n.kind, n.href];
  const insert = `insert into crm_notifications (workspace_id, recipient_id, contact_id, deal_id, title, detail, kind, href)
     select $1, u.id, $2, $3, $4, $5, $6, $7`;
  if (n.ownerId) {
    const told = await db.query(`${insert} from (select $8::uuid as id) u where ${ELIGIBLE("u.id")}`, [...params, n.ownerId]);
    if (told.rowCount) return told.rowCount;
  }
  const told = await db.query(`${insert} from (${WORKSPACE_PEOPLE}) u where u.id is not null and ${ELIGIBLE("u.id")}`, params);
  if (told.rowCount) return told.rowCount;

  const ws = (await db.query<{ name: string }>(`select name from crm_workspaces where id = $1`, [n.workspaceId])).rows[0]?.name ?? n.workspaceId;
  const admins = await notifyAdmins(db, {
    workspaceId: n.workspaceId,
    title: `Unassigned ${n.what ?? "item"}: no owner or salesperson for ${ws}`,
    detail: `${n.title}. ${n.detail}`.slice(0, 1000),
    href: n.href,
  });
  console.warn(`[notifications] ${ws}: no owner or salesperson for "${n.title}"; told ${admins} admin(s)`);
  return admins;
}

/**
 * Sending-safety alerts (an automatic pause of a channel) go to every active admin: the one
 * exception to "admins get no notifications", since only admins can resume a channel.
 */
export async function notifyAdmins(db: Queryable, n: { workspaceId: string; title: string; detail: string; href: string }): Promise<number> {
  const r = await db.query(
    `insert into crm_notifications (workspace_id, recipient_id, title, detail, kind, href)
     select $1, p.id, $2, $3, 'warning', $4 from crm_profiles p where p.is_active and p.role = 'admin'`,
    [n.workspaceId, n.title, n.detail, n.href],
  );
  return r.rowCount ?? 0;
}
