/**
 * GET /contacts/:id/calls/:callId/recording on the PGlite test database, with migration 023's view
 * crm_call_client_refs over the revenueos_brain_accounts stand-in. Supabase Auth and the voice
 * platform (global fetch) are mocked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { startTestDb, type TestDb } from "./testDb.js";

vi.mock("../../src/supabaseAdmin.js", () => ({
  supabaseAdmin: { auth: { getUser: async (token: string) => ({ data: { user: { id: token } }, error: null }) } },
}));

describe("call recordings (PGlite)", () => {
  let testDb: TestDb;
  let seed: Pool;
  let app: Express;
  let appPool: Pool;
  let sam: string;
  let w1: string;
  let w2: string;
  let project: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  let n = 0;

  const get = (path: string, ws = w1) =>
    request(app).get(`/api/v1${path}`).set("Authorization", `Bearer ${sam}`).set("X-Workspace-Id", ws);

  const newCall = async (fields: { source?: string | null; externalId?: string | null; url?: string | null }, ws = w1) => {
    const contact = (
      await seed.query(`insert into crm_contacts (workspace_id, first_name, email) values ($1, 'C', $2) returning id`, [ws, `c${++n}@x.com`])
    ).rows[0].id as string;
    const call = (
      await seed.query(
        `insert into crm_calls (workspace_id, contact_id, source, connected, occurred_at, external_source, external_id, recording_url)
         values ($1, $2, 'ai', true, now(), $3, $4, $5) returning id`,
        [ws, contact, fields.source ?? null, fields.externalId ?? null, fields.url ?? null],
      )
    ).rows[0].id as string;
    return { contact, call };
  };
  const quickhowlCall = async (ws = w1) => {
    const voiceId = randomUUID();
    return { voiceId, ...(await newCall({ source: "quickhowl", externalId: voiceId, url: "https://media.vobiz.ai/v1/Account/MA_1/Recording/r.mp3" }, ws)) };
  };

  beforeAll(async () => {
    testDb = await startTestDb();
    process.env.DATABASE_URL = testDb.url;
    process.env.VOICE_API_URL = "https://voice.test";
    process.env.REVENUEOS_API_KEY = "voice-key";
    seed = new Pool({ connectionString: testDb.url, max: 1 });
    app = (await import("../../src/app.js")).createApp();
    appPool = (await import("../../src/db.js")).pool;

    sam = (await seed.query(`insert into auth.users (email) values ('sam@x.com') returning id`)).rows[0].id;
    await seed.query(`insert into public.revenueos_profiles (id, full_name, email) values ($1, 'Sam', 'sam@x.com')`, [sam]);
    await seed.query(`insert into crm_profiles (id, role) values ($1, 'salesperson')`, [sam]);
    project = (
      await seed.query(`insert into public.revenueos_projects (customer_name, brain_customer_key) values ('Acme', 'acme-abc123') returning id`)
    ).rows[0].id;
    w1 = (await seed.query(`insert into crm_workspaces (name, slug, platform_project_id) values ('One', 'one', $1) returning id`, [project])).rows[0].id;
    w2 = (await seed.query(`insert into crm_workspaces (name, slug) values ('Two', 'two') returning id`)).rows[0].id;
    await seed.query(`insert into crm_workspace_members (workspace_id, user_id) values ($1, $3), ($2, $3)`, [w1, w2, sam]);
  }, 60_000);

  beforeEach(async () => {
    await seed.query(`delete from public.revenueos_brain_accounts`);
    await seed.query(`insert into public.revenueos_brain_accounts (project_id, calls_client_reference) values ($1, 'qh-acme')`, [project]);
    fetchMock = vi.fn(async () => new Response(Buffer.from("ID3-audio"), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await appPool?.end();
    await seed?.end();
    await testDb?.stop();
  });

  it("streams the audio from the voice platform with the key and the project's client_reference", async () => {
    const { contact, call, voiceId } = await quickhowlCall();
    const res = await get(`/contacts/${contact}/calls/${call}/recording`).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("audio/mpeg");
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(Buffer.from(res.body).toString()).toBe("ID3-audio");

    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe(`https://voice.test/api/integrations/revenueos/calls/${voiceId}/recording?client_reference=qh-acme`);
    expect((init.headers as Record<string, string>)["X-RevenueOS-Key"]).toBe("voice-key");
  });

  it("falls back to brain_customer_key when the project has no calling account", async () => {
    await seed.query(`update public.revenueos_brain_accounts set calls_client_reference = '  ' where project_id = $1`, [project]);
    const { contact, call } = await quickhowlCall();
    expect((await get(`/contacts/${contact}/calls/${call}/recording`)).status).toBe(200);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("client_reference=acme-abc123");
  });

  it("lists quickhowl rows as playable and keeps every row's plain link", async () => {
    const { contact } = await quickhowlCall();
    await seed.query(
      `insert into crm_calls (workspace_id, contact_id, source, connected, occurred_at, recording_url)
       values ($1, $2, 'ai', true, now() - interval '1 day', 'https://files.example.com/r.mp3')`,
      [w1, contact],
    );
    const calls = (await get(`/contacts/${contact}/calls`)).body.data;
    expect(calls).toEqual([
      expect.objectContaining({ recordingPlayable: true, recordingUrl: "https://media.vobiz.ai/v1/Account/MA_1/Recording/r.mp3" }),
      expect.objectContaining({ recordingPlayable: false, recordingUrl: "https://files.example.com/r.mp3" }),
    ]);
  });

  it("is 404 for another workspace's call, another contact, a non-quickhowl row or no recording, without calling out", async () => {
    const { contact, call } = await quickhowlCall();
    const other = await quickhowlCall();
    expect((await get(`/contacts/${contact}/calls/${call}/recording`, w2)).status).toBe(404);
    expect((await get(`/contacts/${other.contact}/calls/${call}/recording`)).status).toBe(404);
    const plain = await newCall({ url: "https://files.example.com/r.mp3" });
    expect((await get(`/contacts/${plain.contact}/calls/${plain.call}/recording`)).status).toBe(404);
    const none = await newCall({ source: "quickhowl", externalId: randomUUID() });
    expect((await get(`/contacts/${none.contact}/calls/${none.call}/recording`)).status).toBe(404);
    const badId = await newCall({ source: "quickhowl", externalId: "../../admin", url: "https://media.vobiz.ai/x.mp3" });
    expect((await get(`/contacts/${badId.contact}/calls/${badId.call}/recording`)).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exposes crm_call_client_refs to crm_app only, never the accounts table behind it", async () => {
    const p = (
      await seed.query(
        `select has_table_privilege('crm_app', 'public.crm_call_client_refs', 'select') crm_app,
                has_table_privilege('anon', 'public.crm_call_client_refs', 'select') anon,
                has_table_privilege('authenticated', 'public.crm_call_client_refs', 'select') authed,
                has_table_privilege('service_role', 'public.crm_call_client_refs', 'select') service,
                has_table_privilege('crm_app', 'public.revenueos_brain_accounts', 'select') accounts`,
      )
    ).rows[0];
    expect(p).toEqual({ crm_app: true, anon: false, authed: false, service: false, accounts: false });
    const other = (await seed.query(`insert into public.revenueos_projects (customer_name) values ('None') returning id`)).rows[0].id;
    const refs = (await seed.query(`select project_id, client_reference from public.crm_call_client_refs`)).rows;
    expect(refs).toEqual([{ project_id: project, client_reference: "qh-acme" }]); // a project with neither is left out
    expect(refs.some((r: { project_id: string }) => r.project_id === other)).toBe(false);
  });

  it("is 404 for a workspace with no platform project", async () => {
    const { contact, call } = await quickhowlCall(w2);
    expect((await get(`/contacts/${contact}/calls/${call}/recording`, w2)).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps the voice platform's answers: unknown call, no recording, failure, unreachable", async () => {
    const { contact, call } = await quickhowlCall();
    const path = `/contacts/${contact}/calls/${call}/recording`;
    const json = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    fetchMock.mockResolvedValueOnce(json(404, { detail: "Call not found", code: "CALL_NOT_FOUND" }));
    let res = await get(path);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("call_not_found");

    fetchMock.mockResolvedValueOnce(json(404, { detail: "Recording not found", code: "NOT_FOUND" }));
    res = await get(path);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");

    fetchMock.mockResolvedValueOnce(json(502, { detail: "Could not fetch recording from Vobiz" }));
    expect((await get(path)).status).toBe(502);

    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    res = await get(path);
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain("voice-key");
  });
});
