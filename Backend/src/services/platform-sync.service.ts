import type { Queryable } from "../dto.js";

// The CRM is driven by the RevenueOS platform: access and workspaces come from the platform's
// public.revenueos_projects / revenueos_project_members (read-only; crm_app has select on them).
// A person may use a workspace because they own or are a member of its platform project.
//
// A member row carries a role (revenueos_project_members.role, platform migration 0015):
//   'salesperson' — full access to the project and its CRM workspace (like the owner).
//   'client'      — the CRM workspace only, read-only (made read-only by resolveActor + requireWritable).
// Both roles can OPEN the workspace, so ownsOrMemberOfProjectSql counts every member; the role is only
// used to decide full vs read-only (hasFullProjectAccessSql / hasClientAccessSql).

/**
 * SQL fragment: the user at `userIdSql` owns or is a member (any role, client included) of the
 * project at `projectIdSql`. Used to decide who can open a workspace.
 */
export function ownsOrMemberOfProjectSql(projectIdSql: string, userIdSql: string): string {
  return `(exists (select 1 from public.revenueos_projects pp where pp.id = ${projectIdSql} and pp.owner_id = ${userIdSql})
           or exists (select 1 from public.revenueos_project_members pm where pm.project_id = ${projectIdSql} and pm.user_id = ${userIdSql}))`;
}

/**
 * SQL fragment: the user at `userIdSql` has FULL access to ANY platform project — they own one, or
 * are a non-client member of one. These users are CRM salespeople (read + write).
 */
export function hasFullProjectAccessSql(userIdSql: string): string {
  return `(exists (select 1 from public.revenueos_projects pp where pp.owner_id = ${userIdSql})
           or exists (select 1 from public.revenueos_project_members pm where pm.user_id = ${userIdSql} and pm.role <> 'client'))`;
}

/**
 * SQL fragment: the user at `userIdSql` is a CLIENT member of ANY platform project. These users get
 * read-only CRM access to the workspace(s) they are a client of.
 */
export function hasClientAccessSql(userIdSql: string): string {
  return `exists (select 1 from public.revenueos_project_members pm where pm.user_id = ${userIdSql} and pm.role = 'client')`;
}

/** A workspace name not already taken (case-insensitive); the platform customer name, suffixed only on a clash. */
async function uniqueName(db: Queryable, customerName: string, brainKey: string, exceptId?: string): Promise<string> {
  const base = customerName.trim();
  // `exceptId`: a workspace being renamed does not clash with its own current name.
  const taken = async (name: string) =>
    ((await db.query(`select 1 from crm_workspaces where lower(name) = lower($1) and id is distinct from $2::uuid`, [name, exceptId ?? null]))
      .rowCount ?? 0) > 0;
  if (!(await taken(base))) return base;
  const withKey = `${base} (${brainKey})`;
  return (await taken(withKey)) ? `${base} (${brainKey.slice(-6)}-${Date.now().toString(36)})` : withKey;
}

/**
 * Creates a crm_workspaces row for each platform project the user may see that has none yet (admin:
 * every active project). slug = brain_customer_key (unique per project); name = the customer name,
 * made unique. Then RENAMES a workspace whose platform project was renamed (Edit project on the platform;
 * 2026-12-30: "TechNova Solution" stayed "TechNova Solutions" here): a name that is the customer name, or the
 * customer name with uniqueName's clash suffix, already fits and is left alone. Steady state inserts and renames
 * nothing (both queries return empty), so it is cheap to call on every workspace listing. The slug never changes.
 */
export async function ensureWorkspaces(db: Queryable, opts: { userId: string; isAdmin: boolean }): Promise<void> {
  const accessible = opts.isAdmin ? "true" : ownsOrMemberOfProjectSql("pr.id", "$1");
  const params = opts.isAdmin ? [] : [opts.userId];
  const missing = await db.query<{ id: string; customer_name: string; brain_customer_key: string }>(
    `select pr.id, pr.customer_name, pr.brain_customer_key
       from public.revenueos_projects pr
      where pr.archived_at is null
        and pr.brain_customer_key is not null
        and coalesce(trim(pr.customer_name), '') <> ''
        and ${accessible}
        and not exists (select 1 from crm_workspaces w where w.platform_project_id = pr.id)`,
    params,
  );
  for (const project of missing.rows) {
    const name = await uniqueName(db, project.customer_name, project.brain_customer_key);
    await db.query(
      `insert into crm_workspaces (name, slug, platform_project_id) values ($1, $2, $3)
       on conflict (platform_project_id) do nothing`,
      [name, project.brain_customer_key, project.id],
    );
  }

  const renamed = await db.query<{ id: string; customer_name: string; brain_customer_key: string }>(
    `select w.id, pr.customer_name, pr.brain_customer_key
       from crm_workspaces w
       join public.revenueos_projects pr on pr.id = w.platform_project_id
      where pr.archived_at is null
        and pr.brain_customer_key is not null
        and coalesce(trim(pr.customer_name), '') <> ''
        and ${accessible}
        and w.name <> trim(pr.customer_name)
        and w.name <> trim(pr.customer_name) || ' (' || pr.brain_customer_key || ')'
        and not starts_with(w.name, trim(pr.customer_name) || ' (' || right(pr.brain_customer_key, 6) || '-')`,
    params,
  );
  for (const row of renamed.rows) {
    const name = await uniqueName(db, row.customer_name, row.brain_customer_key, row.id);
    await db.query(`update crm_workspaces set name = $1, updated_at = now() where id = $2`, [name, row.id]);
  }
}
