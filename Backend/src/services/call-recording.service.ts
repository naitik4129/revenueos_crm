import type { Queryable } from "../dto.js";
import { env } from "../env.js";
import { AppError, NotFoundError } from "../errors.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CallRecording {
  contentType: string;
  body: Buffer;
}

/**
 * The audio of one Quickhowl call of this workspace's contact, fetched from the voice platform
 * (GET /api/integrations/revenueos/calls/{id}/recording), which holds the Vobiz credentials; the
 * CRM never sees them. 404 `not_found` = no recording; 404 `call_not_found` = the voice platform
 * never had this call (old rows), so the frontend keeps the row's plain link.
 */
export async function fetchCallRecording(
  db: Queryable,
  workspaceId: string,
  contactId: string,
  callId: string,
): Promise<CallRecording> {
  const row = (
    await db.query<{ external_id: string | null; client_reference: string | null }>(
      // crm_call_client_refs (migration 023): the project's calling account, else its brain_customer_key
      `select c.external_id, r.client_reference
         from crm_calls c
         join crm_workspaces w on w.id = c.workspace_id
         left join public.crm_call_client_refs r on r.project_id = w.platform_project_id
        where c.id = $1 and c.workspace_id = $2 and c.contact_id = $3
          and c.external_source = 'quickhowl' and c.recording_url is not null`,
      [callId, workspaceId, contactId],
    )
  ).rows[0];
  if (!row?.external_id || !UUID_RE.test(row.external_id)) throw new NotFoundError("Recording");

  const clientReference = row.client_reference;
  if (!clientReference) throw new NotFoundError("Recording");
  if (!env.VOICE_API_URL || !env.REVENUEOS_API_KEY) {
    throw new AppError(503, "recording_unconfigured", "Call recordings are not configured on this server.");
  }

  const url = new URL(`/api/integrations/revenueos/calls/${row.external_id}/recording`, env.VOICE_API_URL);
  url.searchParams.set("client_reference", clientReference);
  let res: Response;
  try {
    res = await fetch(url, { headers: { "X-RevenueOS-Key": env.REVENUEOS_API_KEY }, signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new AppError(502, "recording_unavailable", "The voice platform could not be reached.");
  }
  if (res.status === 404) {
    const code = ((await res.json().catch(() => ({}))) as { code?: string }).code;
    if (code === "CALL_NOT_FOUND") throw new AppError(404, "call_not_found", "The voice platform has no such call.");
    throw new NotFoundError("Recording");
  }
  if (!res.ok) throw new AppError(502, "recording_unavailable", "The voice platform could not fetch the recording.");
  return {
    contentType: res.headers.get("content-type") ?? "audio/mpeg",
    body: Buffer.from(await res.arrayBuffer()),
  };
}
