/**
 * Brain feed reader (brain-feed.service.ts) on the PGlite test database. The brain_feed_* views of
 * migration 018 read tables the test database does not have, so stand-in tables with the same
 * columns play the views here: the reader only depends on those columns (the contract).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { startTestDb, type TestDb } from "./testDb.js";

describe("brain feed reader: companies and people (PGlite)", () => {
  let testDb: TestDb;
  let seed: Pool;
  let feed: typeof import("../../src/services/brain-feed.service.js");
  let ws: string;
  let other: string;
  let sam: string;

  const one = async (sql: string, params: unknown[] = []) => (await seed.query(sql, params)).rows[0];
  const count = async (sql: string, params: unknown[] = []) => Number((await one(sql, params)).n);
  const contactOf = async (personId: string) =>
    one(
      `select c.* from crm_contacts c join crm_external_refs r on r.contact_id = c.id
        where r.workspace_id = $1 and r.source = 'quickicp' and r.external_id = $2`,
      [ws, personId],
    );

  async function project(customer: string | null) {
    return (await one(`insert into public.revenueos_projects (customer_name, brain_customer_key) values ($1, $2) returning id`, [customer ?? "none", customer])).id as string;
  }
  async function workspace(name: string, projectId: string | null) {
    return (await one(`insert into crm_workspaces (name, slug, platform_project_id) values ($1, lower($1), $2) returning id`, [name, projectId])).id as string;
  }
  const company = (id: number, customer: string, name: string, extra: Record<string, unknown> = {}, at = "2026-10-01T10:00:00Z") =>
    seed.query(
      `insert into brain_feed_companies (id, customer, name, website, industry, location, headcount, phone, linkedin_url, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [id, customer, name, extra.website ?? null, extra.industry ?? null, extra.location ?? null, extra.headcount ?? null, null, null, at],
    );
  const person = (id: number, customer: string, fields: Record<string, unknown>, at = "2026-10-01T10:00:00Z") =>
    seed.query(
      `insert into brain_feed_people (id, customer, company_id, full_name, job_title, email, phone, linkedin_url, country, location, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
      [id, customer, fields.company_id ?? null, fields.full_name ?? null, fields.job_title ?? null, fields.email ?? null, fields.phone ?? null, fields.linkedin_url ?? null, fields.country ?? null, fields.location ?? null, at],
    );
  const runFor = (workspaceId: string, customer: string, name: import("../../src/services/brain-feed.service.js").Feed, pageSize?: number) =>
    feed.syncFeed({ workspaceId, customer }, name, { pageSize });

  let callSeq = 0;
  /** A finished Quickhowl call in brain_feed_calls; returns its id. */
  async function call(
    fields: { phone: string; outcome: string; status?: string; connected?: boolean; summary?: string; name?: string; email?: string; transcript?: string; recordingUrl?: string },
    at = "2026-10-09T10:00:00Z",
  ) {
    const id = `00000000-0000-4000-8000-${String(++callSeq).padStart(12, "0")}`;
    await seed.query(
      `insert into brain_feed_calls (id, customer, phone, contact_name, contact_email, direction, status, outcome, connected,
         started_at, duration_seconds, summary, transcript, recording_url, created_at, updated_at)
       values ($1, 'acme-key', $2, $3, $4, 'outbound', $5, $6, $7, $8, 95, $9, $10, $11, $8, $8)`,
      [id, fields.phone, fields.name ?? null, fields.email ?? null, fields.status ?? "completed", fields.outcome, fields.connected ?? true, at,
        fields.summary ?? null, fields.transcript ?? null, fields.recordingUrl ?? null],
    );
    return id;
  }
  const crmCall = (quickhowlId: string) => one(`select * from crm_calls where workspace_id = $1 and external_source = 'quickhowl' and external_id = $2`, [ws, quickhowlId]);
  const openTasks = (where: string, params: unknown[]) =>
    seed.query(`select task_type, title, owner_id, due_at, deal_id, contact_id from crm_tasks where status = 'open' and ${where} order by created_at`, params).then((r) => r.rows);

  beforeAll(async () => {
    testDb = await startTestDb();
    process.env.DATABASE_URL = testDb.url;
    seed = new Pool({ connectionString: testDb.url, max: 1 });
    // Stand-ins for the views of 018: same names and columns.
    await seed.query(`
      create table public.brain_feed_companies (
        id bigint primary key, customer text not null, name text, website text, industry text, location text,
        headcount integer, phone text, linkedin_url text, created_at timestamptz not null, updated_at timestamptz not null);
      create table public.brain_feed_calls (
        id uuid primary key, customer text not null, campaign_id uuid, phone text, contact_name text, contact_email text,
        contact_company text, direction text, status text, outcome text, connected boolean not null, started_at timestamptz,
        answered_at timestamptz, ended_at timestamptz, duration_seconds integer, summary text, sentiment text, extracted_data jsonb,
        recording_url text, transcript text, created_at timestamptz not null, updated_at timestamptz not null);
      create table public.brain_feed_emails (
        id uuid primary key, customer text not null, campaign_id uuid, campaign_name text, step integer, subject text,
        to_email text, enrollment_id uuid, sent_at timestamptz, opened_at timestamptz, bounced_at timestamptz, bounce_type text,
        created_at timestamptz not null, updated_at timestamptz not null, body_html text);
      create table public.brain_feed_email_outcomes (
        id uuid primary key, customer text not null, campaign_id uuid, enrollment_id uuid, kind text, occurred_at timestamptz,
        email text, reply_subject text, reply_text text, created_at timestamptz not null, updated_at timestamptz not null);
      create table public.brain_feed_whatsapp_messages (
        id text primary key, customer text not null, campaign_ref text, campaign_name text, phone text, contact_name text,
        message_text text, status text, sent_at timestamptz, delivered_at timestamptz, read_at timestamptz,
        created_at timestamptz not null, updated_at timestamptz not null, source_id uuid);
      create table public.brain_feed_whatsapp_inbound (
        id text primary key, customer text not null, phone text, contact_name text, inbound_text text, is_stop boolean,
        received_at timestamptz, reply_to_id text, created_at timestamptz not null, updated_at timestamptz not null);
      create table public.brain_feed_whatsapp_opt_outs (
        id text primary key, customer text not null, phone text, reply_to_id text, created_at timestamptz not null, updated_at timestamptz not null);
      create table public.brain_hot_leads (
        id text primary key, customer text not null, channel text, campaign_ref text, label text, objection text,
        contact_id uuid, quickicp_id text, email text, phone text, reply_text text, at timestamptz, updated_at timestamptz not null);
    `);
    feed = await import("../../src/services/brain-feed.service.js");
    ws = await workspace("Acme Client", await project("acme-key"));
    sam = (await one(`insert into auth.users (email) values ('sam@motm.in') returning id`)).id;
    await seed.query(`insert into public.revenueos_profiles (id, full_name, email) values ($1, 'Sam Sales', 'sam@motm.in')`, [sam]);
    await seed.query(`insert into crm_profiles (id, role) values ($1, 'salesperson')`, [sam]);
    await seed.query(`insert into crm_workspace_members (workspace_id, user_id) values ($1, $2)`, [ws, sam]);
    await seed.query(`update crm_workspaces set default_owner_id = $2 where id = $1`, [ws, sam]);
    other = await workspace("Other Client", await project("other-key"));
    await workspace("No Project", null);
    await workspace("No Key", await project(null));
  }, 60_000);

  afterAll(async () => {
    await seed?.end();
    await (await import("../../src/db.js")).pool.end();
    await testDb?.stop();
  });

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("takes part only for workspaces linked to a project with a brain key", async () => {
    const list = await feed.feedWorkspaces();
    expect(list.map((w) => w.customer).sort()).toEqual(["acme-key", "other-key"]);
    expect(list.find((w) => w.customer === "acme-key")?.workspaceId).toBe(ws);
  });

  it("copies companies, then people linked to them, as prospects from the brain; other customers' rows stay out", async () => {
    await company(1, "acme-key", "Kilo Robotics", { website: "https://www.kilorobotics.io/", industry: "Robotics", location: "Pune", headcount: 120 });
    await company(2, "acme-key", "Lima Foods", { website: "limafoods.in" });
    await company(3, "other-key", "Not Acme", { website: "notacme.com" });
    await person(10, "acme-key", { company_id: 1, full_name: "Riya Shah", job_title: "Head of Sales", email: "Riya@KiloRobotics.io", phone: "9812345678", country: "India" });
    await person(11, "acme-key", { company_id: 2, full_name: "Dev Rao", linkedin_url: "https://linkedin.com/in/devrao" });
    await person(12, "other-key", { full_name: "Other Person", email: "x@notacme.com" });

    expect(await runFor(ws, "acme-key", "companies")).toMatchObject({ read: 2, created: 2, failed: 0 });
    expect(await runFor(ws, "acme-key", "people")).toMatchObject({ read: 2, created: 2, failed: 0 });

    const kilo = await one(`select * from crm_companies where workspace_id = $1 and name = 'Kilo Robotics'`, [ws]);
    expect(kilo).toMatchObject({ domain: "kilorobotics.io", industry: "Robotics", location: "Pune", headcount: 120, source: "brain" });
    const riya = await contactOf("10");
    expect(riya).toMatchObject({
      first_name: "Riya", last_name: "Shah", job_title: "Head of Sales", email: "riya@kilorobotics.io",
      phone_e164: "+919812345678", company_id: kilo.id, lifecycle_stage: "prospect", source: "brain",
    });
    expect((await contactOf("11")).linkedin_url).toBe("https://linkedin.com/in/devrao");

    expect(await count(`select count(*) n from crm_companies where workspace_id = $1`, [ws])).toBe(2);
    expect(await count(`select count(*) n from crm_contacts where workspace_id = $1`, [ws])).toBe(2);
    expect(await count(`select count(*) n from crm_contacts where workspace_id = $1`, [other])).toBe(0);
  });

  it("a second run reads nothing new and duplicates nothing", async () => {
    expect(await runFor(ws, "acme-key", "companies")).toMatchObject({ read: 0 });
    expect(await runFor(ws, "acme-key", "people")).toMatchObject({ read: 0 });
    expect(await count(`select count(*) n from crm_contacts where workspace_id = $1`, [ws])).toBe(2);
    expect(await one(`select rows_read, rows_failed, last_id from crm_brain_feed_cursors where workspace_id = $1 and feed = 'people'`, [ws])).toEqual({
      rows_read: "2", rows_failed: "0", last_id: "11",
    });
  });

  it("a changed row is read again and only fills empty fields; what the team typed stays", async () => {
    await seed.query(`update crm_contacts set job_title = 'CEO (typed by Sam)' where id = $1`, [(await contactOf("10")).id]);
    await seed.query(
      `update brain_feed_people set job_title = 'VP Sales', location = 'Pune', updated_at = '2026-10-05T10:00:00Z' where id = 10`,
    );
    expect(await runFor(ws, "acme-key", "people")).toMatchObject({ read: 1, created: 0, updated: 1 });
    expect(await contactOf("10")).toMatchObject({ job_title: "CEO (typed by Sam)", location: "Pune" });
  });

  it("pages by (updated_at, id): rows sharing one timestamp are each taken exactly once", async () => {
    for (let i = 0; i < 5; i++) await company(100 + i, "acme-key", `Tie Co ${i}`, { website: `tie${i}.com` }, "2026-10-06T09:00:00.123456Z");
    const r = await runFor(ws, "acme-key", "companies", 2);
    expect(r).toMatchObject({ read: 5, created: 5 });
    expect(await count(`select count(*) n from crm_companies where workspace_id = $1 and name like 'Tie Co %'`, [ws])).toBe(5);
    expect(await runFor(ws, "acme-key", "companies", 2)).toMatchObject({ read: 0 });
  });

  it("a row the intake refuses is counted and logged, and the bookmark moves past it", async () => {
    await person(20, "acme-key", { full_name: "No Way To Reach" }, "2026-10-07T10:00:00Z");
    await person(21, "acme-key", { full_name: "Tara Nair", email: "tara@limafoods.in", company_id: 2 }, "2026-10-07T10:00:01Z");
    expect(await runFor(ws, "acme-key", "people")).toMatchObject({ read: 2, created: 1, failed: 1 });
    expect(await contactOf("21")).toMatchObject({ email: "tara@limafoods.in" });
    const cursor = await one(`select last_id, rows_failed, last_error from crm_brain_feed_cursors where workspace_id = $1 and feed = 'people'`, [ws]);
    expect(cursor.last_id).toBe("21");
    expect(cursor.rows_failed).toBe("1");
    expect(cursor.last_error).toMatch(/^20: /);
    expect(await runFor(ws, "acme-key", "people")).toMatchObject({ read: 0 });
  });

  it("runBrainFeed runs every taking-part workspace, companies before people, and logs what moved", async () => {
    await company(30, "other-key", "Other Co", { website: "otherco.com" }, "2026-10-08T10:00:00Z");
    await person(31, "other-key", { full_name: "Omar Ali", email: "omar@otherco.com", company_id: 30 }, "2026-10-08T10:00:00Z");
    const lines: string[] = [];
    await feed.runBrainFeed({ log: (m) => lines.push(m) });
    const omar = await one(
      `select c.company_id, co.name from crm_contacts c join crm_companies co on co.id = c.company_id
        where c.workspace_id = $1 and c.email = 'omar@otherco.com'`,
      [other],
    );
    expect(omar.name).toBe("Other Co");
    expect(lines.some((l) => l.startsWith("[brain-feed] other-key: companies 2 read"))).toBe(true);
    expect(lines.some((l) => l.startsWith("[brain-feed] acme-key"))).toBe(false);
  });

  describe("calls", () => {
    it("interested: an AI call, a qualified deal in Meeting Scheduling owned by the default owner, one 'Schedule discovery meeting' task", async () => {
      const riya = await contactOf("10");
      const id = await call({ phone: "+91 98123 45678", outcome: "interested", summary: "Wants a demo next week." });
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 1, created: 1, failed: 0 });

      const c = await crmCall(id);
      expect(c).toMatchObject({ contact_id: riya.id, source: "ai", connected: true, ai_outcome: "interested", duration_seconds: 95 });
      const deal = await one(`select * from crm_deals where contact_id = $1 and outcome = 'open'`, [riya.id]);
      expect(deal).toMatchObject({ stage: "meeting_scheduling", owner_id: sam });
      expect(c.deal_id).toBe(deal.id);
      expect((await contactOf("10")).lifecycle_stage).toBe("qualified");
      expect(await openTasks("deal_id = $1", [deal.id])).toEqual([
        expect.objectContaining({ task_type: "schedule_meeting", title: "Schedule discovery meeting", owner_id: sam }),
      ]);
      expect(await count(`select count(*) n from crm_notifications where recipient_id = $1 and deal_id = $2`, [sam, deal.id])).toBe(1);
    });

    it("the same call read again (Quickhowl updated it) makes no second deal, task or notification", async () => {
      await seed.query(`update brain_feed_calls set summary = 'Wants a demo next week. Budget approved.', updated_at = '2026-10-09T11:00:00Z' where outcome = 'interested'`);
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 1, created: 0, failed: 0 });
      const riya = await contactOf("10");
      expect(await count(`select count(*) n from crm_deals where contact_id = $1`, [riya.id])).toBe(1);
      expect(await count(`select count(*) n from crm_tasks where contact_id = $1 and status = 'open'`, [riya.id])).toBe(1);
      expect(await count(`select count(*) n from crm_notifications where recipient_id = $1`, [sam])).toBe(1);
    });

    it("callback_requested: a call task on the contact for the default owner, next working day 10:00 IST, no deal, once", async () => {
      const tara = await contactOf("21");
      await call({ phone: "9876500001", email: "tara@limafoods.in", outcome: "callback_requested" }, "2026-10-09T12:00:00Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 1, failed: 0 });
      const tasks = await openTasks("contact_id = $1", [tara.id]);
      expect(tasks).toEqual([expect.objectContaining({ task_type: "call", title: "Callback requested by lead", owner_id: sam, deal_id: null })]);
      const due = new Date(tasks[0].due_at);
      expect(due.getUTCHours() * 60 + due.getUTCMinutes()).toBe(4 * 60 + 30);
      expect([0, 6]).not.toContain(due.getUTCDay());
      expect(await count(`select count(*) n from crm_deals where contact_id = $1`, [tara.id])).toBe(0);

      await seed.query(`update brain_feed_calls set updated_at = '2026-10-09T13:00:00Z' where outcome = 'callback_requested'`);
      await runFor(ws, "acme-key", "calls");
      expect(await openTasks("contact_id = $1", [tara.id])).toHaveLength(1);
    });

    it("do_not_call puts the contact on Do Not Contact; wrong_number marks the phone", async () => {
      await call({ phone: "9000000101", name: "Asked Never", outcome: "do_not_call" }, "2026-10-09T14:00:00Z");
      await call({ phone: "9000000102", name: "Wrong Person", outcome: "wrong_number" }, "2026-10-09T14:00:01Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 2, created: 2, failed: 0 });
      const never = await one(`select * from crm_contacts where workspace_id = $1 and phone_e164 = '+919000000101'`, [ws]);
      expect(never).toMatchObject({ status: "do_not_contact", first_name: "Asked", lifecycle_stage: "engaged" });
      const wrong = await one(`select id from crm_contacts where workspace_id = $1 and phone_e164 = '+919000000102'`, [ws]);
      expect(await one(`select status from crm_contact_channels where contact_id = $1 and channel = 'phone'`, [wrong.id])).toEqual({ status: "wrong_number" });
    });

    it("a call still in progress is passed over, and taken once Quickhowl finishes it; not_interested stays activity only", async () => {
      const id = await call({ phone: "9000000103", name: "Later Finished", outcome: "pending", status: "ringing", connected: false }, "2026-10-09T15:00:00Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 1, skipped: 1, created: 0 });
      expect(await crmCall(id)).toBeUndefined();

      await seed.query(`update brain_feed_calls set status = 'completed', outcome = 'not_interested', connected = true, updated_at = '2026-10-09T15:05:00Z' where id = $1`, [id]);
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 1, created: 1, skipped: 0 });
      const c = await crmCall(id);
      expect(c.ai_outcome).toBe("not_interested");
      expect(await count(`select count(*) n from crm_deals where contact_id = $1`, [c.contact_id])).toBe(0);
      expect(await openTasks("contact_id = $1", [c.contact_id])).toEqual([]);
    });

    it("a finished call still marked pending is taken with no outcome; one still dialling is passed over", async () => {
      const ended = await call({ phone: "9000000104", name: "Ended Pending", outcome: "pending", status: "failed", connected: false }, "2026-10-09T16:00:00Z");
      const dialling = await call({ phone: "9000000105", name: "Still Dialling", outcome: "pending", status: "initiated", connected: false }, "2026-10-09T16:00:01Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 2, created: 1, skipped: 1, failed: 0 });
      expect(await crmCall(ended)).toMatchObject({ ai_outcome: null, connected: false });
      expect(await crmCall(dialling)).toBeUndefined();
    });

    it("a call re-keyed to its voice id (migration 022) is updated in place: transcript and recording, no second deal, task or notification", async () => {
      const oldInterested = await call({ phone: "9000000106", name: "Remap Interested", outcome: "interested", summary: "From the brain." }, "2026-10-09T17:00:00Z");
      const oldCallback = await call({ phone: "9000000107", name: "Remap Callback", outcome: "callback_requested" }, "2026-10-09T17:00:01Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 2, created: 2, failed: 0 });
      const before = [await crmCall(oldInterested), await crmCall(oldCallback)];
      const deal = await one(`select id from crm_deals where contact_id = $1 and outcome = 'open'`, [before[0].contact_id]);

      // What 022 does: the CRM call and its handover / callback markers take the voice call's id, and
      // the view now gives the voice row instead of the fallback row.
      const fresh = [await call({ phone: "9000000106", name: "Remap Interested", outcome: "interested", transcript: "Agent: Hello…", recordingUrl: "https://rec/1.mp3" }, "2026-10-09T18:00:00Z"),
        await call({ phone: "9000000107", name: "Remap Callback", outcome: "callback_requested", transcript: "Agent: Hi…", recordingUrl: "https://rec/2.mp3" }, "2026-10-09T18:00:01Z")];
      for (const [i, oldId] of [oldInterested, oldCallback].entries()) {
        await seed.query(`update crm_calls set external_id = $2 where workspace_id = $3 and external_source = 'quickhowl' and external_id = $1`, [oldId, fresh[i], ws]);
        await seed.query(
          `update crm_timeline_events set external_id = replace(external_id, $1, $2)
            where workspace_id = $3 and external_source = 'quickhowl' and external_id in ('call:' || $1, 'callback:' || $1)`,
          [oldId, fresh[i], ws],
        );
        await seed.query(`delete from brain_feed_calls where id = $1`, [oldId]);
      }

      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ read: 2, created: 0, updated: 2, failed: 0 });
      const after = [await crmCall(fresh[0]!), await crmCall(fresh[1]!)];
      expect(after[0]).toMatchObject({ id: before[0].id, transcript: "Agent: Hello…", recording_url: "https://rec/1.mp3", summary: "From the brain.", deal_id: deal.id });
      expect(after[1]).toMatchObject({ id: before[1].id, transcript: "Agent: Hi…", recording_url: "https://rec/2.mp3" });
      for (const c of before) expect(await count(`select count(*) n from crm_calls where contact_id = $1`, [c.contact_id])).toBe(1);
      expect(await count(`select count(*) n from crm_deals where contact_id = $1`, [before[0].contact_id])).toBe(1);
      expect(await count(`select count(*) n from crm_deals where contact_id = $1`, [before[1].contact_id])).toBe(0);
      expect(await openTasks("deal_id = $1", [deal.id])).toHaveLength(1);
      expect(await openTasks("contact_id = $1", [before[1].contact_id])).toHaveLength(1);
      expect(await count(`select count(*) n from crm_notifications where deal_id = $1`, [deal.id])).toBe(1);
    });

    it("same-week retries: each try says its attempt; after 3 unanswered calls one note + one task to call by hand", async () => {
      const phone = "9000000201";
      const titles = async () =>
        (await seed.query(
          `select t.title from crm_timeline_events t join crm_contacts c on c.id = t.contact_id
            where c.workspace_id = $1 and c.phone_e164 = '+91' || $2 and t.event_kind = 'call' order by t.occurred_at, t.title`,
          [ws, phone],
        )).rows.map((r) => r.title);
      await call({ phone, name: "Never Answers", outcome: "no_answer", status: "no_answer", connected: false }, "2026-10-12T05:00:00Z");
      // our side failed (line / system): not a try, never renamed
      await call({ phone, name: "Never Answers", outcome: "pending", status: "failed", connected: false }, "2026-10-13T11:00:00Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ created: 2, failed: 0 });
      await call({ phone, name: "Never Answers", outcome: "voicemail", status: "completed", connected: false }, "2026-10-13T11:30:00Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ created: 1, failed: 0 });
      const contact = await one(`select id from crm_contacts where workspace_id = $1 and phone_e164 = '+919000000201'`, [ws]);
      expect(await openTasks("contact_id = $1", [contact.id])).toEqual([]);
      await call({ phone, name: "Never Answers", outcome: "no_answer", status: "no_answer", connected: false }, "2026-10-14T04:00:00Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ created: 1, failed: 0 });
      expect(await titles()).toEqual([
        "AI Call (not connected)",
        "AI Call (not connected)",
        "AI Call · attempt 2 of 3 (not connected)",
        "AI Call · attempt 3 of 3 (not connected)",
        "Not reached after 3 AI calls",
      ]);
      expect(await openTasks("contact_id = $1", [contact.id])).toEqual([
        expect.objectContaining({ task_type: "call", title: "Call manually: not reached by 3 AI calls", owner_id: sam }),
      ]);
      // read again: no second note or task
      await seed.query(`update brain_feed_calls set updated_at = '2026-10-14T06:00:00Z' where phone = $1`, [phone]);
      await runFor(ws, "acme-key", "calls");
      expect(await openTasks("contact_id = $1", [contact.id])).toHaveLength(1);
    });

    it("same-week retries: answered on the 2nd try = 'attempt 2 of 3 (connected)', no note, no task", async () => {
      const phone = "9000000202";
      await call({ phone, name: "Second Time", outcome: "no_answer", status: "no_answer", connected: false }, "2026-10-19T05:00:00Z");
      await call({ phone, name: "Second Time", outcome: "not_interested", connected: true }, "2026-10-20T11:00:00Z");
      expect(await runFor(ws, "acme-key", "calls")).toMatchObject({ created: 2, failed: 0 });
      const contact = await one(`select id from crm_contacts where workspace_id = $1 and phone_e164 = '+919000000202'`, [ws]);
      const titles = (await seed.query(`select title from crm_timeline_events where contact_id = $1 and event_kind = 'call' order by occurred_at`, [contact.id])).rows.map((r) => r.title);
      expect(titles).toEqual(["AI Call (not connected)", "AI Call · attempt 2 of 3 (connected)"]);
      expect(await openTasks("contact_id = $1", [contact.id])).toEqual([]);
    });

    it("next working day 10:00 IST skips the weekend (calls)", () => {
      // Friday 2026-10-09 20:00 IST -> Monday 2026-10-12 10:00 IST (04:30 UTC).
      expect(feed.nextWorkingDayIst(new Date("2026-10-09T14:30:00Z"))).toBe("2026-10-12T04:30:00.000Z");
      // Monday 08:00 IST -> Tuesday.
      expect(feed.nextWorkingDayIst(new Date("2026-10-12T02:30:00Z"))).toBe("2026-10-13T04:30:00.000Z");
    });
  });

  describe("emails", () => {
    const CAMPAIGN = "10000000-0000-4000-8000-000000000001";
    const uuid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const enrollment = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    async function sent(n: number, to: string, extra: { opened?: string; bounced?: string; bounceType?: string } = {}, at = "2026-10-10T09:00:00Z") {
      await seed.query(
        `insert into brain_feed_emails (id, customer, campaign_id, campaign_name, step, subject, to_email, enrollment_id, sent_at,
           opened_at, bounced_at, bounce_type, created_at, updated_at, body_html)
         values ($1, 'acme-key', $2, 'October outreach', 1, 'Quick question', $3, $4, $5, $6, $7, $8, $5, $5, $9)`,
        [uuid(n), CAMPAIGN, to, enrollment(n), at, extra.opened ?? null, extra.bounced ?? null, extra.bounceType ?? null, `<div><p>Hello ${n}</p><p>Bye</p></div>`],
      );
    }
    async function outcome(n: number, enrollmentNo: number, kind: string, email: string, replyText: string | null = null, at = "2026-10-11T09:00:00Z") {
      await seed.query(
        `insert into brain_feed_email_outcomes (id, customer, campaign_id, enrollment_id, kind, occurred_at, email, reply_text, created_at, updated_at)
         values ($1, 'acme-key', $2, $3, $4, $5, $6, $7, $5, $5)`,
        [`40000000-0000-4000-8000-${String(n).padStart(12, "0")}`, CAMPAIGN, enrollment(enrollmentNo), kind, at, email, replyText],
      );
    }
    const activity = (n: number) => one(`select * from crm_email_activities where workspace_id = $1 and external_source = 'email_tool' and external_id = $2`, [ws, uuid(n)]);
    const contactByEmail = (email: string) => one(`select * from crm_contacts where workspace_id = $1 and lower(email) = $2`, [ws, email]);
    const emailChannel = async (email: string) =>
      (await one(`select ch.status from crm_contact_channels ch join crm_contacts c on c.id = ch.contact_id where c.workspace_id = $1 and lower(c.email) = $2 and ch.channel = 'email'`, [ws, email]))?.status;

    it("a sent campaign email is recorded on its contact (a new one becomes a prospect) and makes it contacted", async () => {
      await sent(1, "Neha@Redwood.in");
      expect(await runFor(ws, "acme-key", "emails")).toMatchObject({ read: 1, created: 1, failed: 0 });
      const neha = await contactByEmail("neha@redwood.in");
      expect(neha).toMatchObject({ lifecycle_stage: "contacted", source: "brain" });
      expect(await activity(1)).toMatchObject({ contact_id: neha.id, status: "sent", campaign_ref: CAMPAIGN, campaign_name: "October outreach", step: 1, subject: "Quick question" });
    });

    it("opens move the status but not the lifecycle; a hard bounce blocks the address, a soft one does not", async () => {
      await seed.query(`update brain_feed_emails set opened_at = '2026-10-10T10:00:00Z', updated_at = '2026-10-10T10:00:00Z' where id = $1`, [uuid(1)]);
      await sent(2, "gone@nowhere.in", { bounced: "2026-10-10T09:05:00Z", bounceType: "HARD" }, "2026-10-10T09:01:00Z");
      await sent(3, "full@inbox.in", { bounced: "2026-10-10T09:05:00Z", bounceType: "SOFT" }, "2026-10-10T09:02:00Z");
      expect(await runFor(ws, "acme-key", "emails")).toMatchObject({ read: 3, failed: 0 });
      expect((await activity(1)).status).toBe("opened");
      expect((await contactByEmail("neha@redwood.in")).lifecycle_stage).toBe("contacted");
      expect((await activity(2)).status).toBe("bounced");
      expect(await emailChannel("gone@nowhere.in")).toBe("permanent_bounce");
      expect((await activity(3)).status).toBe("sent");
      expect(await emailChannel("full@inbox.in")).toBeUndefined();
    });

    it("outcomes land on the email they answer: a reply (with its text) makes the contact engaged; unsubscribes and complaints block email", async () => {
      await sent(4, "quit@acme.in", {}, "2026-10-10T11:00:00Z");
      await sent(5, "angry@acme.in", {}, "2026-10-10T11:01:00Z");
      await runFor(ws, "acme-key", "emails");
      await outcome(1, 1, "REPLIED", "neha@redwood.in", "Yes, let's talk on Monday.");
      await outcome(2, 4, "UNSUBSCRIBED", "quit@acme.in", null, "2026-10-11T09:00:01Z");
      await outcome(3, 5, "COMPLAINT", "angry@acme.in", null, "2026-10-11T09:00:02Z");
      expect(await runFor(ws, "acme-key", "email_outcomes")).toMatchObject({ read: 3, failed: 0 });

      expect(await activity(1)).toMatchObject({ status: "replied", reply_text: "Yes, let's talk on Monday." });
      expect((await contactByEmail("neha@redwood.in")).lifecycle_stage).toBe("engaged");
      expect((await activity(4)).status).toBe("unsubscribed");
      expect(await emailChannel("quit@acme.in")).toBe("unsubscribed");
      expect(await emailChannel("angry@acme.in")).toBe("unsubscribed");
    });

    it("an outcome with no sent email of its enrollment gets its own row; nothing is read twice", async () => {
      await outcome(4, 99, "REPLIED", "neha@redwood.in", "Following up from my other address.", "2026-10-11T09:00:03Z");
      expect(await runFor(ws, "acme-key", "email_outcomes")).toMatchObject({ read: 1, created: 1, failed: 0 });
      const own = await one(`select status, reply_text from crm_email_activities where workspace_id = $1 and external_id = $2`, [ws, `enrollment:${enrollment(99)}`]);
      expect(own).toEqual({ status: "replied", reply_text: "Following up from my other address." });

      const before = await count(`select count(*) n from crm_email_activities where workspace_id = $1`, [ws]);
      expect(await runFor(ws, "acme-key", "emails")).toMatchObject({ read: 0 });
      expect(await runFor(ws, "acme-key", "email_outcomes")).toMatchObject({ read: 0 });
      expect(await count(`select count(*) n from crm_email_activities where workspace_id = $1`, [ws])).toBe(before);
    });

    const emailEvents = (title: string) =>
      seed.query(`select contact_id, detail, external_id, metadata->>'messageId' as message_id from crm_timeline_events
                   where workspace_id = $1 and event_kind = 'email' and title = $2 order by occurred_at, external_id`, [ws, title]).then((r) => r.rows);

    it("keeps the sent body and logs each sent email once on the timeline", async () => {
      expect((await activity(1)).body_html).toBe("<div><p>Hello 1</p><p>Bye</p></div>");
      const sentEvents = await emailEvents("Campaign Email Sent");
      expect(sentEvents).toHaveLength(5);
      expect(sentEvents[0]).toMatchObject({ detail: "Quick question", external_id: `sent:${uuid(1)}`, message_id: uuid(1) });
    });

    it("keeps every reply: a second reply to the same email is its own event, the first text stays on the email", async () => {
      await outcome(5, 1, "REPLIED", "neha@redwood.in", "Actually, Tuesday is better.", "2026-10-12T09:00:00Z");
      expect(await runFor(ws, "acme-key", "email_outcomes")).toMatchObject({ read: 1, failed: 0 });
      expect((await activity(1)).reply_text).toBe("Yes, let's talk on Monday.");
      const replies = (await emailEvents("Replied to Campaign Email")).filter((r) => r.message_id === uuid(1));
      expect(replies.map((r) => r.detail)).toEqual(["Yes, let's talk on Monday.", "Actually, Tuesday is better."]);
    });

    it("re-reading everything (bookmarks cleared, as 024b does) fills bodies and duplicates nothing", async () => {
      const timeline = () => count(`select count(*) n from crm_timeline_events where workspace_id = $1`, [ws]);
      const before = await timeline();
      // A row written before 024 has no body: the re-read fills it, and never overwrites one.
      await seed.query(`update crm_email_activities set body_html = null where workspace_id = $1 and external_id = $2`, [ws, uuid(2)]);
      await seed.query(`update brain_feed_emails set body_html = '<p>changed</p>' where id = $1`, [uuid(1)]);
      await seed.query(`delete from crm_brain_feed_cursors where workspace_id = $1 and feed in ('emails', 'email_outcomes')`, [ws]);
      expect(await runFor(ws, "acme-key", "emails")).toMatchObject({ read: 5, created: 0, failed: 0 });
      expect(await runFor(ws, "acme-key", "email_outcomes")).toMatchObject({ read: 5, created: 0, failed: 0 });
      expect(await timeline()).toBe(before);
      expect((await activity(2)).body_html).toBe("<div><p>Hello 2</p><p>Bye</p></div>");
      expect((await activity(1)).body_html).toBe("<div><p>Hello 1</p><p>Bye</p></div>");
    });

    it("the contact's email list shows the body as plain text and every reply", async () => {
      const { listEmailActivities } = await import("../../src/services/calls.service.js");
      const neha = await contactByEmail("neha@redwood.in");
      const list = await listEmailActivities(seed, ws, neha.id);
      const first = list.find((e) => e.subject === "Quick question" && e.status === "replied" && e.bodyText)!;
      expect(first.bodyText).toBe("Hello 1\n\nBye");
      expect(first.replies.map((r) => r.text)).toEqual(["Yes, let's talk on Monday.", "Actually, Tuesday is better."]);
      expect(JSON.stringify(list)).not.toContain("<p>");
    });
  });

  describe("whatsapp", () => {
    const SRC = "aaaaaaaa-0000-4000-8000-000000000001";
    async function waSent(n: number, phone: string, fields: { status?: string; delivered?: string; read?: string; name?: string } = {}, at = "2026-12-01T09:00:00Z") {
      await seed.query(
        `insert into brain_feed_whatsapp_messages (id, customer, campaign_ref, campaign_name, phone, contact_name, message_text, status,
           sent_at, delivered_at, read_at, created_at, updated_at, source_id)
         values ($1, 'acme-key', 'WA-1', 'December WhatsApp', $2, $3, $4, $5, $6, $7, $8, $6, $6, $9)
         on conflict (id) do update set status = excluded.status, delivered_at = excluded.delivered_at, read_at = excluded.read_at,
           updated_at = excluded.updated_at`,
        [`${SRC}:${n}`, phone, fields.name ?? null, `Hello ${n}`, fields.status ?? "sent", at, fields.delivered ?? null, fields.read ?? null, SRC],
      );
    }
    const touch = (n: number, at: string) => seed.query(`update brain_feed_whatsapp_messages set updated_at = $2 where id = $1`, [`${SRC}:${n}`, at]);
    async function waReply(n: number, replyTo: number, text: string, opts: { phone?: string; stop?: boolean } = {}, at = "2026-12-02T09:00:00Z") {
      await seed.query(
        `insert into brain_feed_whatsapp_inbound (id, customer, phone, contact_name, inbound_text, is_stop, received_at, reply_to_id, created_at, updated_at)
         values ($1, 'acme-key', $2, null, $3, $4, $5, $6, $5, $5)`,
        [`${SRC}:in${n}`, opts.phone ?? null, text, opts.stop ?? false, at, `${SRC}:${replyTo}`],
      );
    }
    const waRow = (externalId: string) => one(`select * from crm_whatsapp_activities where workspace_id = $1 and external_source = 'whatsapp_tool' and external_id = $2`, [ws, externalId]);
    const byPhone = (e164: string) => one(`select * from crm_contacts where workspace_id = $1 and phone_e164 = $2`, [ws, e164]);
    const waChannel = async (contactId: string) =>
      (await one(`select status from crm_contact_channels where contact_id = $1 and channel = 'whatsapp'`, [contactId]))?.status;

    it("a sent message is recorded on its contact by E.164 phone (10 digits = +91), once, and makes it contacted", async () => {
      await waSent(1, "919811100001", { name: "Ravi Kumar" });
      await waSent(2, "9811100002", {}, "2026-12-01T09:01:00Z");
      expect(await runFor(ws, "acme-key", "whatsapp_messages")).toMatchObject({ read: 2, created: 2, failed: 0 });
      const ravi = await byPhone("+919811100001");
      expect(ravi).toMatchObject({ lifecycle_stage: "contacted", first_name: "Ravi" });
      expect(await byPhone("+919811100002")).toBeTruthy();
      expect(await waRow(`${SRC}:1`)).toMatchObject({ contact_id: ravi.id, direction: "outbound", status: "sent", body: "Hello 1", campaign_ref: "WA-1" });
      expect(await runFor(ws, "acme-key", "whatsapp_messages")).toMatchObject({ read: 0 });
      const sentEvents = await count(`select count(*) n from crm_timeline_events where workspace_id = $1 and external_source = 'whatsapp_tool' and external_id like 'sent:%'`, [ws]);
      expect(sentEvents).toBe(2);
    });

    it("ticks move forward only and keep their first times", async () => {
      await waSent(1, "919811100001", { status: "read", delivered: "2026-12-01T09:02:00Z", read: "2026-12-01T09:05:00Z" });
      await touch(1, "2026-12-01T10:00:00Z");
      await runFor(ws, "acme-key", "whatsapp_messages");
      // A stale row (delivered) read again later never takes read away.
      await waSent(1, "919811100001", { status: "delivered", delivered: "2026-12-01T09:03:00Z" });
      await touch(1, "2026-12-01T11:00:00Z");
      expect(await runFor(ws, "acme-key", "whatsapp_messages")).toMatchObject({ read: 1, created: 0, failed: 0 });
      const row = await waRow(`${SRC}:1`);
      expect(row.status).toBe("read");
      expect(row.delivered_at.toISOString()).toBe("2026-12-01T09:02:00.000Z");
      expect(row.read_at.toISOString()).toBe("2026-12-01T09:05:00.000Z");
    });

    it("a reply lands on the contact of the message it answers, even from a hidden (@lid) number; it stops automation and makes the contact engaged", async () => {
      const ravi = await byPhone("+919811100001");
      const deal = (await one(`insert into crm_deals (workspace_id, contact_id, automation_mode) values ($1, $2, 'active') returning id`, [ws, ravi.id])).id;
      await waReply(1, 1, "Interested, call me", { phone: "123456789012345" });
      expect(await runFor(ws, "acme-key", "whatsapp_inbound")).toMatchObject({ read: 1, created: 1, failed: 0 });
      const reply = await waRow(`in:${SRC}:in1`);
      expect(reply).toMatchObject({ contact_id: ravi.id, direction: "inbound", body: "Interested, call me", status: null, reply_to_id: (await waRow(`${SRC}:1`)).id });
      expect((await byPhone("+919811100001")).lifecycle_stage).toBe("engaged");
      expect(await one(`select automation_mode, response_state from crm_deals where id = $1`, [deal])).toEqual({ automation_mode: "manual", response_state: "responded" });
      expect(await count(`select count(*) n from crm_timeline_events where workspace_id = $1 and external_id = $2`, [ws, `reply:${SRC}:in1`])).toBe(1);
      expect(await runFor(ws, "acme-key", "whatsapp_inbound")).toMatchObject({ read: 0 });
    });

    it("a reply whose tool id is also a sent message's id is still recorded (the tool numbers both from 1)", async () => {
      const ravi = await byPhone("+919811100001");
      // The reply's own id is "<source>:2", the same as the second sent message's id.
      await seed.query(
        `insert into brain_feed_whatsapp_inbound (id, customer, phone, contact_name, inbound_text, is_stop, received_at, reply_to_id, created_at, updated_at)
         values ($1, 'acme-key', null, null, 'Call me.', false, $2, $3, $2, $2)`,
        [`${SRC}:2`, "2026-12-02T09:00:30Z", `${SRC}:1`],
      );
      expect(await runFor(ws, "acme-key", "whatsapp_inbound")).toMatchObject({ read: 1, created: 1, failed: 0 });
      expect(await waRow(`in:${SRC}:2`)).toMatchObject({ contact_id: ravi.id, direction: "inbound", body: "Call me." });
      expect(await waRow(`${SRC}:2`)).toMatchObject({ direction: "outbound", body: "Hello 2" });
      await seed.query(`delete from crm_whatsapp_activities where external_id = $1`, [`in:${SRC}:2`]);
      await seed.query(`delete from brain_feed_whatsapp_inbound where id = $1`, [`${SRC}:2`]);
    });

    it("STOP opts the WhatsApp channel out, but never over Do Not Contact; a reply to an unknown message fails and is counted", async () => {
      const second = await byPhone("+919811100002");
      await waReply(2, 2, "STOP", { stop: true }, "2026-12-02T09:01:00Z");
      await waReply(3, 77, "who is this", {}, "2026-12-02T09:02:00Z");
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await runFor(ws, "acme-key", "whatsapp_inbound")).toMatchObject({ read: 2, created: 1, failed: 1 });
      quiet.mockRestore();
      expect(await waChannel(second.id)).toBe("opted_out");
      expect((await waRow(`in:${SRC}:in2`)).is_stop).toBe(true);

      const ravi = await byPhone("+919811100001");
      await seed.query(`insert into crm_contact_channels (contact_id, channel, status) values ($1, 'whatsapp', 'do_not_contact')`, [ravi.id]);
      await seed.query(
        `insert into brain_feed_whatsapp_opt_outs (id, customer, phone, reply_to_id, created_at, updated_at) values
           ($1, 'acme-key', '919811100001', $2, '2026-12-03T09:00:00Z', '2026-12-03T09:00:00Z'),
           ($3, 'acme-key', '445550001111', null, '2026-12-03T09:00:01Z', '2026-12-03T09:00:01Z')`,
        [`${SRC}:919811100001`, `${SRC}:1`, `${SRC}:445550001111`],
      );
      expect(await runFor(ws, "acme-key", "whatsapp_opt_outs")).toMatchObject({ read: 2, failed: 0 });
      expect(await waChannel(ravi.id)).toBe("do_not_contact");
    });

    it("the contact's WhatsApp list is the conversation, oldest first, with ticks", async () => {
      const { listWhatsAppActivities } = await import("../../src/services/whatsapp-feed.service.js");
      const ravi = await byPhone("+919811100001");
      const list = await listWhatsAppActivities(seed, ws, ravi.id);
      expect(list.map((m) => [m.direction, m.body, m.status])).toEqual([
        ["outbound", "Hello 1", "read"],
        ["inbound", "Interested, call me", undefined],
      ]);
      expect(list[1]!.replyToId).toBe(list[0]!.id);
      expect(list[0]!.readAt).toBe("2026-12-01T09:05:00.000Z");
    });
  });

  describe("hot leads (030: replies the brain's monitor labelled)", () => {
    const hot = (id: string, fields: Record<string, unknown>, at = "2026-12-10T09:00:00Z") =>
      seed.query(
        `insert into brain_hot_leads (id, customer, channel, campaign_ref, label, contact_id, quickicp_id, email, phone, reply_text, at, updated_at)
         values ($1, 'acme-key', $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
         on conflict (id) do update set updated_at = excluded.updated_at`,
        [id, fields.channel ?? "email", fields.campaign ?? "camp-1", fields.label, fields.contactId ?? null, fields.quickicpId ?? null,
          fields.email ?? null, fields.phone ?? null, fields.reply ?? null, at],
      );
    const counts = async (contactId: string) => ({
      deals: await count(`select count(*) as n from crm_deals where contact_id = $1`, [contactId]),
      tasks: await count(`select count(*) as n from crm_tasks where contact_id = $1 and status = 'open'`, [contactId]),
      notes: await count(`select count(*) as n from crm_notifications where contact_id = $1`, [contactId]),
    });
    let nina: string;
    let omar: string;

    beforeAll(async () => {
      const add = async (first: string, email: string) =>
        (await one(`insert into crm_contacts (workspace_id, first_name, email) values ($1, $2, $3) returning id`, [ws, first, email])).id as string;
      nina = await add("Nina", "nina@hotlead.test");
      omar = await add("Omar", "omar@hotlead.test");
    });

    it("an interested reply = one deal at Meeting Scheduling, one task for the salesperson, one notification", async () => {
      await hot("t1:email:camp-1:a:1", { label: "interested", contactId: nina, email: "nina@hotlead.test", reply: "Yes, let's talk next week" });
      expect(await runFor(ws, "acme-key", "hot_leads")).toMatchObject({ read: 1, created: 1, failed: 0 });
      const deal = await one(`select stage, outcome, owner_id from crm_deals where contact_id = $1`, [nina]);
      expect(deal).toMatchObject({ stage: "meeting_scheduling", outcome: "open", owner_id: sam });
      expect(await openTasks("contact_id = $1", [nina])).toMatchObject([{ task_type: "schedule_meeting", owner_id: sam }]);
      expect(await counts(nina)).toEqual({ deals: 1, tasks: 1, notes: 1 });
      const n = await one(`select recipient_id, title, detail from crm_notifications where contact_id = $1`, [nina]);
      expect(n).toMatchObject({ recipient_id: sam, title: "New qualified handover" });
      expect(n.detail).toContain("let's talk next week");
    });

    it("a replay (the monitor re-saves, or a second reply in the same campaign) adds nothing", async () => {
      await hot("t1:email:camp-1:a:1", { label: "interested", contactId: nina }, "2026-12-10T10:00:00Z");
      await hot("t1:email:camp-1:a:2", { label: "interested", contactId: nina, email: "nina@hotlead.test" }, "2026-12-10T10:00:01Z");
      expect(await runFor(ws, "acme-key", "hot_leads")).toMatchObject({ read: 2, created: 0, failed: 0 });
      expect(await counts(nina)).toEqual({ deals: 1, tasks: 1, notes: 1 });
    });

    it("a warm reply ('not now') = one follow-up task only: no deal, no notification; once", async () => {
      await hot("t2:email:camp-1:b:1", { label: "not_now", contactId: omar, email: "omar@hotlead.test", reply: "Not now, try in Q2" }, "2026-12-10T11:00:00Z");
      expect(await runFor(ws, "acme-key", "hot_leads")).toMatchObject({ read: 1, created: 1, failed: 0 });
      expect(await openTasks("contact_id = $1", [omar])).toMatchObject([{ task_type: "follow_up", owner_id: sam }]);
      await hot("t2:email:camp-1:b:1", { label: "not_now", contactId: omar }, "2026-12-10T12:00:00Z");
      await runFor(ws, "acme-key", "hot_leads");
      expect(await counts(omar)).toEqual({ deals: 0, tasks: 1, notes: 0 });
    });

    it("a hot-lead task still open after 24 h gets one reminder notification, once", async () => {
      const later = (hours: number) => new Date(Date.now() + hours * 3_600_000);
      expect(await feed.remindOpenTasks(later(23))).toBe(0);
      // Also the meeting tasks of the interested AI calls above (the same qualified path).
      const waiting = await count(`select count(*) as n from crm_tasks where status = 'open' and remind_after is not null`);
      expect(await feed.remindOpenTasks(later(25))).toBe(waiting);
      expect(await feed.remindOpenTasks(later(50))).toBe(0);
      const reminders = await seed.query(
        `select contact_id, recipient_id from crm_notifications where title = 'Hot lead still waiting' and contact_id = any($1::uuid[])`,
        [[nina, omar]],
      );
      expect(reminders.rows.map((r) => r.contact_id).sort()).toEqual([nina, omar].sort());
      expect(reminders.rows.every((r) => r.recipient_id === sam)).toBe(true);
    });
  });

  describe("notification recipients (platform-driven access, 031)", () => {
    const user = async (email: string, role?: "admin" | "salesperson") => {
      const id = (await one(`insert into auth.users (email) values ($1) returning id`, [email])).id as string;
      await seed.query(`insert into public.revenueos_profiles (id, full_name, email) values ($1, $2, $2)`, [id, email]);
      if (role) await seed.query(`insert into crm_profiles (id, role) values ($1, $2)`, [id, role]);
      return id;
    };
    const ownedProject = async (key: string, owner: string) =>
      (await one(`insert into public.revenueos_projects (customer_name, brain_customer_key, owner_id) values ($1, $1, $2) returning id`, [key, owner])).id as string;
    const hot = (id: string, customer: string, contactId: string, at: string) =>
      seed.query(
        `insert into brain_hot_leads (id, customer, channel, campaign_ref, label, contact_id, reply_text, at, updated_at)
         values ($1, $2, 'email', 'camp-9', 'interested', $3, 'Call me', $4, $4) on conflict (id) do update set updated_at = excluded.updated_at`,
        [id, customer, contactId, at],
      );
    const notes = (contactId: string) =>
      seed.query(`select recipient_id, title from crm_notifications where contact_id = $1 order by recipient_id`, [contactId]).then((r) => r.rows);
    const contactIn = async (workspaceId: string, email: string) =>
      (await one(`insert into crm_contacts (workspace_id, first_name, email) values ($1, 'Lead', $2) returning id`, [workspaceId, email])).id as string;

    it("an owner set = only the owner is told", async () => {
      const lead = await contactIn(ws, "owned@hotlead.test");
      const told = await (await import("../../src/services/notifications.service.js")).notifyOwnerOrMembers(
        (await import("../../src/db.js")).pool,
        { workspaceId: ws, ownerId: sam, contactId: lead, dealId: null, title: "T", detail: "D", kind: "info", href: "/x" },
      );
      expect(told).toBe(1);
      expect(await notes(lead)).toEqual([{ recipient_id: sam, title: "T" }]);
    });

    it("no owner, no default owner: the platform project owner gets the task and the notification (+ its salesperson members); a replay adds nothing", async () => {
      const paula = await user("paula@platform.test"); // platform-only: no crm_profiles row
      const mike = await user("mike@platform.test");
      const carla = await user("carla@client.test");
      const pid = await ownedProject("quickhowl-key", paula);
      await seed.query(`insert into public.revenueos_project_members (project_id, user_id, role) values ($1, $2, 'salesperson'), ($1, $3, 'client')`, [pid, mike, carla]);
      const qws = await workspace("Quickhowl", pid);
      const robin = await contactIn(qws, "robin@hotlead.test");
      await hot("q1:email:camp-9:r:1", "quickhowl-key", robin, "2026-12-10T09:00:00Z");
      expect(await runFor(qws, "quickhowl-key", "hot_leads")).toMatchObject({ read: 1, created: 1, failed: 0 });
      expect(await one(`select owner_id from crm_deals where contact_id = $1`, [robin])).toEqual({ owner_id: null });
      expect(await openTasks("contact_id = $1", [robin])).toMatchObject([{ task_type: "schedule_meeting", owner_id: paula }]);
      expect(await notes(robin)).toEqual(
        [paula, mike].sort().map((id) => ({ recipient_id: id, title: "New qualified handover" })),
      );
      await hot("q1:email:camp-9:r:1", "quickhowl-key", robin, "2026-12-10T10:00:00Z");
      expect(await runFor(qws, "quickhowl-key", "hot_leads")).toMatchObject({ read: 1, created: 0, failed: 0 });
      expect(await notes(robin)).toHaveLength(2);
    });

    it("nobody to tell (project owned by an admin, no members): every admin gets 'Unassigned hot lead' and a warning is logged", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const ada = await user("ada@motm.test", "admin");
      const nws = await workspace("Raj Multitech 2", await ownedProject("raj-key", ada));
      const vaishali = await contactIn(nws, "vaishali@hotlead.test");
      await hot("r1:email:camp-9:v:1", "raj-key", vaishali, "2026-12-10T09:00:00Z");
      expect(await runFor(nws, "raj-key", "hot_leads")).toMatchObject({ read: 1, created: 1, failed: 0 });
      const admins = await seed.query(`select recipient_id, title from crm_notifications where workspace_id = $1`, [nws]);
      expect(admins.rows).toContainEqual({ recipient_id: ada, title: "Unassigned hot lead: no owner or salesperson for Raj Multitech 2" });
      expect(admins.rows.every((r) => r.title.startsWith("Unassigned hot lead"))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Raj Multitech 2: no owner or salesperson"));
      // The admin-owned project gives no assignee either.
      expect(await openTasks("contact_id = $1", [vaishali])).toMatchObject([{ owner_id: null }]);
    });
  });
});
