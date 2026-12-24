import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { getCreatedTicket, initSchema } from "../src/core/db.js";
import { clearSubscribers, registerSubscriber } from "../src/core/events.js";
import { flushPendingJira, jiraSubscriber } from "../src/egress/jira/index.js";
import { actionFor, extractReport, parseHuntressOrgs, verifySvix } from "../src/ingress/huntressWebhook.js";

// Huntress webhook ingress: Svix verification, the org filter (everything not listed is
// dropped), and the created/closed -> Jira wiring. Jira is MOCKED (as in
// egress-jira.test.ts); no Gorelo call is expected at all — any one fails the test via
// the unmocked-fetch throw.

const HOST = "https://t2t.example.com";
const PATH = "/v1/huntress/webhook";
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const ORG_ON = "4242";
const ORG_OFF = "9999";
const JIRA_HOST = "acme.atlassian.net";
const JIRA_CLOUD_ID = "acme-cloud-id";
const TARGETS = JSON.stringify([
  {
    clientId: 10,
    baseUrl: `https://${JIRA_HOST}`,
    projectKey: "SEC",
    issueType: "Task",
    email: "svc@acme.com",
    apiToken: "tok",
    resolvedTransition: "Done",
  },
]);

const json = (status: number, data: unknown): Response =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

let realFetch: typeof fetch;
let jiraCreates: Array<Record<string, unknown>> = [];
let jiraComments: string[] = [];
let jiraTransitions: string[] = [];
let jiraDown = false;
let jiraCommentBodies: string[] = [];
beforeAll(() => {
  realFetch = globalThis.fetch;
});
function installFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    if (req.method === "GET" && url.host === JIRA_HOST && url.pathname === "/_edge/tenant_info") {
      return json(200, { cloudId: JIRA_CLOUD_ID });
    }
    const base = `/ex/jira/${JIRA_CLOUD_ID}/rest/api/3/issue`;
    if (url.host === "api.atlassian.com") {
      if (req.method === "POST" && url.pathname === base) {
        if (jiraDown) return json(503, { errorMessages: ["down"] });
        jiraCreates.push((await req.json()) as Record<string, unknown>);
        return json(201, { id: "10001", key: "SEC-7" });
      }
      if (req.method === "POST" && url.pathname === `${base}/SEC-7/comment`) {
        jiraComments.push(url.pathname);
        jiraCommentBodies.push(JSON.stringify(await req.json()));
        return json(201, {});
      }
      if (req.method === "GET" && url.pathname === `${base}/SEC-7/transitions`) {
        return json(200, { transitions: [{ id: "31", name: "Done" }] });
      }
      if (req.method === "POST" && url.pathname === `${base}/SEC-7/transitions`) {
        jiraTransitions.push(url.pathname);
        return new Response(null, { status: 204 });
      }
    }
    throw new Error(`unmocked fetch: ${req.method} ${req.url}`);
  }) as typeof fetch;
}

async function sign(body: string, id = `msg_${crypto.randomUUID()}`, ts = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(SECRET.slice(6)), (c) => c.charCodeAt(0)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  return { id, ts: String(ts), sig: `v1,${btoa(String.fromCharCode(...mac))}` };
}

async function post(payload: unknown, opts: { headerPrefix?: string; badSig?: boolean } = {}): Promise<Response> {
  const body = JSON.stringify(payload);
  const s = await sign(body);
  const p = opts.headerPrefix ?? "svix";
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${HOST}${PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [`${p}-id`]: s.id,
        [`${p}-timestamp`]: s.ts,
        [`${p}-signature`]: opts.badSig ? "v1,AAAA" : s.sig,
      },
      body,
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

const report = (type: string, org = ORG_ON, id = "rpt-1") => ({
  type,
  data: {
    id,
    subject: "Ransomware canary tripped",
    summary: "Huntress detected suspicious activity.",
    severity: "critical",
    status: type.endsWith("closed") ? "closed" : "sent",
    organization: { id: Number(org), name: "Acme" },
    agent: { hostname: "pc-01" },
    url: "https://acme.huntress.io/reports/1",
  },
});

const saved: Record<string, string | undefined> = {};
const KEYS = ["ENABLE_JIRA", "JIRA_TARGETS", "HUNTRESS_WEBHOOK_SECRET", "HUNTRESS_WEBHOOK_ORGS"] as const;
beforeEach(async () => {
  jiraCreates = [];
  jiraComments = [];
  jiraTransitions = [];
  jiraDown = false;
  jiraCommentBodies = [];
  clearSubscribers();
  registerSubscriber(jiraSubscriber);
  installFetch();
  await initSchema(env.DB);
  await env.DB.batch([env.DB.prepare(`DELETE FROM huntress_reports`), env.DB.prepare(`DELETE FROM created_tickets`), env.DB.prepare(`DELETE FROM pending_jira`), env.DB.prepare(`DELETE FROM huntress_deliveries`)]);
  const e = env as unknown as Record<string, string | undefined>;
  for (const k of KEYS) saved[k] = e[k];
  e.ENABLE_JIRA = "true";
  e.JIRA_TARGETS = TARGETS;
  e.HUNTRESS_WEBHOOK_SECRET = SECRET;
  e.HUNTRESS_WEBHOOK_ORGS = JSON.stringify({ [ORG_ON]: 10 });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  const e = env as unknown as Record<string, string | undefined>;
  for (const k of KEYS) e[k] = saved[k];
});

describe("verifySvix", () => {
  it("accepts Svix's published example signature", async () => {
    const ok = await verifySvix(
      SECRET,
      { id: "msg_p5jXN8AQM9LWM0D4loKWxJek", timestamp: "1614265330", signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" },
      '{"test": 2432232314}',
      1614265330,
    );
    expect(ok).toBe(true);
  });

  it("rejects a tampered body, a stale timestamp, and a missing header", async () => {
    const h = { id: "msg_p5jXN8AQM9LWM0D4loKWxJek", timestamp: "1614265330", signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" };
    expect(await verifySvix(SECRET, h, '{"test": 2432232315}', 1614265330)).toBe(false);
    expect(await verifySvix(SECRET, h, '{"test": 2432232314}', 1614265330 + 600)).toBe(false);
    expect(await verifySvix(SECRET, { ...h, signature: "" }, '{"test": 2432232314}', 1614265330)).toBe(false);
  });

  it("accepts any one matching signature in a rotated list", async () => {
    const h = {
      id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
      timestamp: "1614265330",
      signature: "v1,bm90LWl0 v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    };
    expect(await verifySvix(SECRET, h, '{"test": 2432232314}', 1614265330)).toBe(true);
  });
});

// Real deliveries captured from Huntress (2026-12-24), names replaced.
const ESCALATION_CLOSED = {
  account: { id: 37433, name: "MSP" },
  api_url: "https://api.huntress.io/v1/escalations/1554932",
  created_at: "2026-12-16 13:22:27 -0600",
  event_type: "escalation.closed",
  id: 1554932,
  organizations: [{ id: 638049, name: "Org A" }],
  resolved_at: "2026-12-24 15:54:43 -0600",
  severity: "high",
  status: "resolved",
  subject: "Unexpected Country - Spain",
  total_organizations_impacted: 1,
  type: "Microsoft 365 Login",
  updated_at: "2026-12-24 15:54:43 -0600",
};
const INCIDENT_CREATED = {
  account: { id: 37433, name: "MSP" },
  account_id: 37433,
  api_url: "https://api.huntress.io/v1/incident_reports/2746321",
  body: "SIMULATED INCIDENT\n\nUser: user@example.org\nOrganization: Org B\n\nSeverity: Critical\n\nEvidence suggests session token theft.",
  closed_at: null,
  created_at: "2026-12-24 16:10:55 -0600",
  event_type: "incident_report.created",
  id: 2746321,
  indicator_counts: { managed_identity: 0, ransomware_canaries: 0 },
  organization: { id: 468988, name: "Org B" },
  organization_id: 468988,
  platform: "microsoft_365",
  sent_at: "2026-12-24 16:10:56 -0600",
  severity: "critical",
  status: "sent",
  status_updated_at: "2026-12-24 16:10:56 -0600",
  subject: "SIMULATED - CRITICAL - ISOLATED - Incident on user@example.org (Org B)",
  summary: null,
  updated_at: "2026-12-24 16:10:56 -0600",
};
const TEST_EVENT = { event_type: "test.event", message: "Hello World" };

describe("payload parsing", () => {
  it("reads a real escalation delivery (event_type wins over type; organizations list)", () => {
    const r = extractReport(ESCALATION_CLOSED);
    expect(r).toMatchObject({
      eventType: "escalation.closed",
      reportId: "escalation:1554932",
      orgs: [{ id: "638049", name: "Org A" }],
      category: "Microsoft 365 Login",
      subject: "Unexpected Country - Spain",
      severity: "high",
    });
    expect(actionFor(r)).toBe("close");
    expect(actionFor(extractReport({ ...ESCALATION_CLOSED, event_type: "escalation.created" }))).toBe("create");
  });

  it("reads a real incident_report.created delivery (null summary falls back to body)", () => {
    const r = extractReport(INCIDENT_CREATED);
    expect(r).toMatchObject({
      eventType: "incident_report.created",
      reportId: "incident_report:2746321",
      orgs: [{ id: "468988", name: "Org B" }],
      subject: "SIMULATED - CRITICAL - ISOLATED - Incident on user@example.org (Org B)",
      severity: "critical",
    });
    expect(r.summary).toContain("session token theft");
    expect(actionFor(r)).toBe("create");
    const closed = extractReport({ ...INCIDENT_CREATED, event_type: "incident_report.closed", status: "closed" });
    expect(closed.reportId).toBe(r.reportId);
    expect(actionFor(closed)).toBe("close");
  });

  it("ignores Huntress's test event", () => {
    expect(actionFor(extractReport(TEST_EVENT))).toBe("ignore");
    const platformAction = {
      event_type: "platform_action.created",
      id: 1602172,
      organizations: [{ id: 468988, name: "Org B" }],
      severity: "low",
      status: "sent",
      subject: "AD Sync Identity Enablement Failure",
      type: "AD Sync Identity Enablement",
    };
    expect(actionFor(extractReport(platformAction))).toBe("ignore");
  });

  it("reads nested and flat incident-report shapes", () => {
    const nested = extractReport(report("incident_report.created"));
    expect(nested).toMatchObject({
      reportId: "incident_report:rpt-1",
      orgs: [{ id: ORG_ON, name: "Acme" }],
      affected: "pc-01",
      severity: "critical",
    });
    const flat = extractReport({ event: "incident_report.closed", incident_report_id: 5, organization_id: "77" });
    expect(flat).toMatchObject({ reportId: "incident_report:5", orgs: [{ id: "77", name: "" }] });
    expect(actionFor(flat)).toBe("close");
    expect(actionFor(extractReport({ type: "incident_report.comment_added" }))).toBe("comment");
  });

  it("parses the org map and ignores junk entries", () => {
    const e = { HUNTRESS_WEBHOOK_ORGS: '{"1": 10, "2": "x", "3": -1}' } as never;
    expect([...parseHuntressOrgs(e)]).toEqual([["1", 10]]);
    expect(parseHuntressOrgs({ HUNTRESS_WEBHOOK_ORGS: "not json" } as never).size).toBe(0);
  });
});

describe("POST /v1/huntress/webhook", () => {
  it("rejects a bad signature with 401 and forwards nothing", async () => {
    const res = await post(report("incident_report.created"), { badSig: true });
    expect(res.status).toBe(401);
    expect(jiraCreates).toHaveLength(0);
  });

  it("fails closed with 503 when no secret is configured", async () => {
    (env as unknown as Record<string, string | undefined>).HUNTRESS_WEBHOOK_SECRET = undefined;
    const res = await post(report("incident_report.created"));
    expect(res.status).toBe(503);
  });

  it("drops an organization that isn't listed (200, no Jira, no ledger)", async () => {
    const res = await post(report("incident_report.created", ORG_OFF));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ignored: "organization not enabled" });
    expect(jiraCreates).toHaveLength(0);
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM huntress_reports`).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("forwards a listed org's report to Jira, with no Gorelo call", async () => {
    const res = await post(report("incident_report.created"), { headerPrefix: "webhook" });
    expect(res.status).toBe(200);
    expect(jiraCreates).toHaveLength(1);
    const fields = jiraCreates[0]!.fields as Record<string, unknown>;
    expect(fields.summary).toBe("Ransomware canary tripped");
    expect(fields.labels).toEqual(["huntress"]);
    const row = await env.DB.prepare(`SELECT halo_id FROM huntress_reports WHERE report_id = 'incident_report:rpt-1'`).first<{ halo_id: number }>();
    expect((await getCreatedTicket(env.DB, row!.halo_id))?.jira_issue_key).toBe("SEC-7");
  });

  it("ignores a redelivered create", async () => {
    await post(report("incident_report.created"));
    const res = await post(report("incident_report.created"));
    expect(await res.json()).toMatchObject({ duplicate: true });
    expect(jiraCreates).toHaveLength(1);
  });

  it("closes the Jira issue when the report closes, once", async () => {
    await post(report("incident_report.created"));
    const res = await post(report("incident_report.closed"));
    expect(await res.json()).toMatchObject({ closed: true });
    expect(jiraComments).toHaveLength(1);
    expect(jiraTransitions).toHaveLength(1);
    await post(report("incident_report.closed"));
    expect(jiraComments).toHaveLength(1);
  });

  it("ignores empty comments and closes for reports it never saw", async () => {
    expect(await (await post(report("incident_report.comment_added"))).json()).toMatchObject({ ignored: expect.any(String) });
    expect(await (await post(report("incident_report.closed", ORG_ON, "never-seen"))).json()).toMatchObject({
      ignored: "unknown report",
    });
    expect(jiraComments).toHaveLength(0);
  });

  it("forwards and closes a real escalation for a listed org, drops it for others", async () => {
    const created = { ...ESCALATION_CLOSED, event_type: "escalation.created", status: "open" };
    // Not listed -> dropped.
    expect(await (await post(created)).json()).toMatchObject({ ignored: "organization not enabled" });
    expect(jiraCreates).toHaveLength(0);
    // Listed (second org on a multi-org escalation still matches) -> forwarded.
    (env as unknown as Record<string, string | undefined>).HUNTRESS_WEBHOOK_ORGS = JSON.stringify({ "638049": 10 });
    const multi = { ...created, organizations: [{ id: 1, name: "Other" }, ...ESCALATION_CLOSED.organizations] };
    expect(await (await post(multi)).json()).toMatchObject({ forwarded: true });
    expect(jiraCreates).toHaveLength(1);
    const fields = jiraCreates[0]!.fields as Record<string, unknown>;
    expect(fields.summary).toBe("Unexpected Country - Spain");
    expect(JSON.stringify(fields.description)).toContain("Microsoft 365 Login");
    expect(await (await post(ESCALATION_CLOSED)).json()).toMatchObject({ closed: true });
    expect(jiraTransitions).toHaveLength(1);
  });

  it("sends Huntress's test event to Jira for the enabled org, once per delivery", async () => {
    const body = JSON.stringify(TEST_EVENT);
    const s = await sign(body, "msg_test_1");
    const send = async (): Promise<Response> => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(`${HOST}${PATH}`, {
          method: "POST",
          headers: { "svix-id": s.id, "svix-timestamp": s.ts, "svix-signature": s.sig },
          body,
        }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return res;
    };
    expect(await (await send()).json()).toMatchObject({ forwarded: true, test: true });
    expect(jiraCreates).toHaveLength(1);
    const fields = jiraCreates[0]!.fields as Record<string, unknown>;
    expect(fields.summary).toBe("Huntress webhook test");
    expect(JSON.stringify(fields.description)).toContain("Hello World");
    await send(); // redelivery of the same message
    expect(jiraCreates).toHaveLength(1);
  });

  it("ignores a test event when no organization is enabled", async () => {
    (env as unknown as Record<string, string | undefined>).HUNTRESS_WEBHOOK_ORGS = undefined;
    expect(await (await post(TEST_EVENT)).json()).toMatchObject({ ignored: "no organizations enabled" });
    expect(jiraCreates).toHaveLength(0);
  });

  it("closes after a failed create once the retry lands (close arrives first)", async () => {
    jiraDown = true;
    await post(report("incident_report.created"));
    expect(jiraCreates).toHaveLength(0);
    // Closed 14s later in the real capture — before any cron retry.
    await post(report("incident_report.closed"));
    expect(jiraComments).toHaveLength(0);
    const kinds = await env.DB.prepare(`SELECT kind FROM pending_jira ORDER BY id`).all<{ kind: string }>();
    expect(kinds.results.map((r) => r.kind)).toEqual(["create", "close"]);
    // Jira recovers; the cron drains create then close.
    jiraDown = false;
    await env.DB.prepare(`UPDATE pending_jira SET created_at = '2000-01-01T00:00:0' || id || 'Z'`).run();
    await flushPendingJira(env);
    expect(jiraCreates).toHaveLength(1);
    expect(jiraComments).toHaveLength(1);
    expect(jiraTransitions).toHaveLength(1);
  });

  it("posts a Huntress comment to the Jira issue, once per delivery", async () => {
    await post(report("incident_report.created"));
    const payload = { ...report("incident_report.comment_added"), comment: "Remediation plan approved." };
    const body = JSON.stringify(payload);
    const s = await sign(body, "msg_comment_1");
    const send = async (): Promise<Response> => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(`${HOST}${PATH}`, {
          method: "POST",
          headers: { "svix-id": s.id, "svix-timestamp": s.ts, "svix-signature": s.sig },
          body,
        }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return res;
    };
    expect(await (await send()).json()).toMatchObject({ commented: true });
    expect(jiraCommentBodies).toHaveLength(1);
    expect(jiraCommentBodies[0]).toContain("Remediation plan approved.");
    await send(); // Huntress retry of the same message
    expect(jiraCommentBodies).toHaveLength(1);
  });

  it("queues a comment behind a create that is still retrying", async () => {
    jiraDown = true;
    await post(report("incident_report.created"));
    await post({ ...report("incident_report.comment_added"), comment: "Approved." });
    jiraDown = false;
    await env.DB.prepare(`UPDATE pending_jira SET created_at = '2000-01-01T00:00:0' || id || 'Z'`).run();
    await flushPendingJira(env);
    expect(jiraCreates).toHaveLength(1);
    expect(jiraCommentBodies).toHaveLength(1);
    expect(jiraTransitions).toHaveLength(0);
  });

  it("answers 405 to a GET", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${HOST}${PATH}`), env, ctx);
    expect(res.status).toBe(405);
  });
});
