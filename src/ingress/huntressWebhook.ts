import {
  claimHuntressDelivery,
  closeHuntressReport,
  getCreatedTicket,
  getHuntressReport,
  initSchema,
  putCreatedTicket,
  putHuntressReport,
} from "../core/db.js";
import { emitTicketCommented, emitTicketCreated, emitTicketResolved } from "../core/events.js";
import { breadcrumb, debug, describeError } from "../core/log.js";
import type { Env } from "../core/types.js";
import { assetNum } from "./sync.js";

/**
 * Huntress webhook ingress — POST /v1/huntress/webhook.
 *
 * Huntress's native webhooks (Svix-signed) deliver incident-report events for EVERY
 * organization in the Huntress account. This handler:
 *   1. verifies the Svix signature against HUNTRESS_WEBHOOK_SECRET (fail closed),
 *   2. drops every organization not listed in HUNTRESS_WEBHOOK_ORGS (200, no-op —
 *      a 2xx so Huntress doesn't keep retrying deliveries we never want),
 *   3. for a listed organization, emits ticket.created / ticket.resolved on the event
 *      spine so the Jira egress mirrors it into that client's Jira.
 *
 * No Gorelo ticket is created: the event carries an empty goreloId and no number. The
 * created_tickets ledger still gets a row (keyed by a synthetic id) because that is
 * where the Jira sink stores the issue key it later closes.
 *
 * The raw Huntress field names aren't published in one place, so extraction below is
 * deliberately tolerant (several candidate keys per field). A delivery whose report id
 * or organization can't be found is dropped with a breadcrumb naming only the
 * top-level keys it did carry (never values), so the mapping can be fixed from logs.
 */

// Svix's replay window: a delivery whose timestamp is further than this from now is
// rejected even with a valid signature.
const TOLERANCE_SECONDS = 5 * 60;

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

// --- signature (Svix / Standard Webhooks) ----------------------------------

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Svix header, accepting both the `svix-*` and Standard Webhooks `webhook-*` names. */
function svixHeader(request: Request, name: "id" | "timestamp" | "signature"): string {
  return (request.headers.get(`svix-${name}`) ?? request.headers.get(`webhook-${name}`) ?? "").trim();
}

/**
 * Verify a Svix signature: HMAC-SHA256 over `${id}.${timestamp}.${body}` keyed with the
 * base64 secret after its `whsec_` prefix; the signature header is a space-separated
 * list of `v1,<base64>` entries, any one of which may match (secret rotation).
 */
export async function verifySvix(
  secret: string,
  headers: { id: string; timestamp: string; signature: string },
  body: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const { id, timestamp, signature } = headers;
  if (!secret || !id || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > TOLERANCE_SECONDS) return false;
  let keyBytes: Uint8Array;
  try {
    keyBytes = base64ToBytes(secret.startsWith("whsec_") ? secret.slice(6) : secret);
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  const expected = bytesToBase64(new Uint8Array(mac));
  return signature
    .split(" ")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("v1,"))
    .some((s) => constantTimeEqual(s.slice(3), expected));
}

// --- org filter ---------------------------------------------------------------

/** HUNTRESS_WEBHOOK_ORGS -> Huntress org id (string) → Gorelo client id. */
export function parseHuntressOrgs(env: Env): Map<string, number> {
  const out = new Map<string, number>();
  const raw = (env.HUNTRESS_WEBHOOK_ORGS ?? "").trim();
  if (!raw) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    breadcrumb("HUNTRESS_WEBHOOK_ORGS is not valid JSON — every Huntress webhook is dropped");
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    breadcrumb("HUNTRESS_WEBHOOK_ORGS is not a JSON object — every Huntress webhook is dropped");
    return out;
  }
  for (const [orgId, clientId] of Object.entries(parsed as Record<string, unknown>)) {
    const n = Number(clientId);
    if (orgId.trim() && Number.isInteger(n) && n > 0) out.set(orgId.trim(), n);
  }
  return out;
}

// --- payload extraction -------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** First non-empty string/number among `keys` on any of `objs`, as a trimmed string. */
function pick(objs: readonly (Obj | undefined)[], keys: readonly string[]): string {
  for (const o of objs) {
    if (!o) continue;
    for (const k of keys) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
  }
  return "";
}

/**
 * The normalized report a delivery describes. Covers both Huntress families seen on the
 * wire: incident reports (`incident_report.*`) and escalations (`escalation.*`). A real
 * escalation delivery is flat:
 *   { "event_type": "escalation.closed", "id": 1554932, "type": "Microsoft 365 Login",
 *     "subject": "…", "severity": "high", "status": "resolved",
 *     "organizations": [{ "id": 638049, "name": "…" }], "account": { … }, … }
 * Note `type` there is the CATEGORY, not the event — the event is `event_type`.
 */
export interface HuntressReport {
  eventType: string;
  /** `<family>:<id>` (e.g. "escalation:1554932") so the two families' ids never collide. */
  reportId: string;
  /** Every organization the report names, in payload order, with names where given. */
  orgs: Array<{ id: string; name: string }>;
  category: string;
  subject: string;
  summary: string;
  severity: string;
  status: string;
  affected: string;
  url: string;
  /** The comment text on a `…comment_added` event. */
  comment: string;
}

export function extractReport(payload: unknown): HuntressReport {
  const top = isObj(payload) ? payload : {};
  const data = isObj(top.data) ? top.data : undefined;
  const report =
    (data && isObj(data.incident_report) ? data.incident_report : undefined) ??
    (isObj(top.incident_report) ? top.incident_report : undefined) ??
    data;
  const objs = [report, data, top];
  const agent = objs.map((o) => (o && isObj(o.agent) ? o.agent : undefined));

  // `event_type` is the event; `type` is only an event when it looks like one
  // ("incident_report.created") — on escalations it's the category ("Microsoft 365 Login").
  const rawType = pick([top], ["type"]);
  const typeIsEvent = /^[a-z_]+\.[a-z_]+$/i.test(rawType);
  const eventType = (pick([top], ["event_type", "event"]) || (typeIsEvent ? rawType : "")).toLowerCase();
  const family = eventType.includes(".") ? eventType.slice(0, eventType.lastIndexOf(".")) : "";

  // Organizations: a list (`organizations: [{id,name}]`, escalations), a single object
  // (`organization: {id,name}`), or flat `organization_id`/`organization_name`.
  const orgs: Array<{ id: string; name: string }> = [];
  const addOrg = (id: string, name: string): void => {
    if (id && !orgs.some((o) => o.id === id)) orgs.push({ id, name });
  };
  for (const o of objs) {
    if (!o) continue;
    if (Array.isArray(o.organizations)) {
      for (const x of o.organizations) if (isObj(x)) addOrg(pick([x], ["id"]), pick([x], ["name"]));
    }
    if (isObj(o.organization)) addOrg(pick([o.organization], ["id"]), pick([o.organization], ["name"]));
    addOrg(pick([o], ["organization_id", "org_id"]), pick([o], ["organization_name"]));
  }

  const id = pick(objs, ["incident_report_id", "report_id", "id"]);
  return {
    eventType,
    reportId: id ? (family ? `${family}:${id}` : id) : "",
    orgs,
    category: typeIsEvent ? "" : rawType,
    subject: pick(objs, ["subject", "title", "name"]),
    summary: pick(objs, ["summary", "body", "description"]),
    severity: pick(objs, ["severity"]).toLowerCase(),
    status: pick(objs, ["status"]).toLowerCase(),
    affected: pick(objs, ["hostname", "affected"]) || pick(agent, ["hostname", "name"]),
    url: pick(objs, ["url", "report_url", "html_url", "api_url"]),
    comment: pick(objs, ["comment"]),
  };
}

type Action = "create" | "close" | "comment" | "ignore";

/** Which lifecycle step a delivery is. Event type wins; status is the fallback. */
// Event families that are forwarded. Others Huntress sends (platform_action.*,
// account notices, test.event, …) are acknowledged and ignored.
const FORWARDED_FAMILIES = new Set(["incident_report", "escalation"]);

export function actionFor(r: HuntressReport): Action {
  const t = r.eventType;
  if (t.includes(".") && !FORWARDED_FAMILIES.has(t.slice(0, t.lastIndexOf(".")))) return "ignore";
  if (/(closed|resolved|dismissed)$/.test(t)) return "close";
  if (/created$/.test(t)) return "create";
  if (/comment_added$/.test(t)) return "comment";
  if (t) return "ignore"; // a known-but-uninteresting event (e.g. comment_added)
  if (r.status === "closed" || r.status === "dismissed" || r.status === "resolved") return "close";
  if (r.status === "sent") return "create";
  return "ignore";
}

/** Plain-text body for the mirrored issue (the Jira sink prefixes nothing for these). */
function describeReport(r: HuntressReport): string {
  const orgNames = r.orgs.map((o) => o.name).filter(Boolean).join(", ");
  const lines = [
    orgNames && `Organization: ${orgNames}`,
    r.category && `Type: ${r.category}`,
    r.affected && `Affected: ${r.affected}`,
    r.severity && `Severity: ${r.severity}`,
    r.url && `Huntress: ${r.url}`,
  ].filter(Boolean) as string[];
  return [lines.join("\n"), r.summary].filter(Boolean).join("\n\n");
}

const nowIso = (): string => new Date().toISOString();

// --- handler ------------------------------------------------------------------

export async function handleHuntressWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("method not allowed (POST only)", { status: 405, headers: { allow: "POST" } });
  }
  const secret = (env.HUNTRESS_WEBHOOK_SECRET ?? "").trim();
  if (!secret) {
    breadcrumb("HUNTRESS webhook rejected: HUNTRESS_WEBHOOK_SECRET not set");
    return jsonResponse(503, { accepted: false, error: "not configured" });
  }

  const body = await request.text();
  const ok = await verifySvix(
    secret,
    {
      id: svixHeader(request, "id"),
      timestamp: svixHeader(request, "timestamp"),
      signature: svixHeader(request, "signature"),
    },
    body,
  );
  if (!ok) {
    breadcrumb("HUNTRESS webhook rejected: bad or missing signature");
    return jsonResponse(401, { accepted: false, error: "invalid signature" });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return jsonResponse(400, { accepted: false, error: "body is not JSON" });
  }
  debug(env, `HUNTRESS webhook payload ${body}`);

  const report = extractReport(payload);

  // Huntress's "Send test event" names no organization, so it goes to every enabled
  // one (normally just the one) — the point is to see a delivery land in Jira. Keyed
  // by the Svix message id so a redelivery doesn't open a second issue.
  if (report.eventType === "test.event") {
    const enabled = [...parseHuntressOrgs(env)];
    if (enabled.length === 0) return jsonResponse(200, { accepted: true, ignored: "no organizations enabled" });
    const msgId = svixHeader(request, "id");
    const message = isObj(payload) && typeof payload.message === "string" ? payload.message : "";
    try {
      await initSchema(env.DB);
      for (const [orgId, clientId] of enabled) {
        await createFromReport(
          env,
          ctx,
          {
            ...report,
            reportId: `test:${msgId}:${orgId}`,
            subject: "Huntress webhook test",
            summary: [
              "Test event sent from Huntress (Integrations → Webhooks). It confirms Huntress → relay → Jira works.",
              message && `Message: ${message}`,
              "Safe to close or delete.",
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
          orgId,
          clientId,
        );
      }
    } catch (err) {
      breadcrumb(`HUNTRESS webhook test event failed: ${describeError(err)}`);
      return jsonResponse(500, { accepted: false, error: "internal error" });
    }
    return jsonResponse(200, { accepted: true, forwarded: true, test: true });
  }

  const action = actionFor(report);
  if (action === "ignore") {
    return jsonResponse(200, { accepted: true, ignored: `event ${report.eventType || "unknown"}` });
  }
  if (!report.reportId || report.orgs.length === 0) {
    const keys = isObj(payload) ? Object.keys(payload).join(",") : typeof payload;
    breadcrumb(
      `HUNTRESS webhook dropped: no ${report.reportId ? "organization" : "report id"} found ` +
        `(event=${report.eventType || "?"} top-level keys=${keys})`,
    );
    return jsonResponse(200, { accepted: true, ignored: "unrecognized payload" });
  }

  // The filter: anything not explicitly listed goes nowhere.
  // A report can name several organizations; the first one listed in the map wins.
  const enabled = parseHuntressOrgs(env);
  const match = report.orgs.find((o) => enabled.has(o.id));
  const clientId = match ? enabled.get(match.id) : undefined;
  if (!match || clientId == null) {
    debug(env, `HUNTRESS webhook dropped orgs=${report.orgs.map((o) => o.id).join(",")} (not in HUNTRESS_WEBHOOK_ORGS)`);
    return jsonResponse(200, { accepted: true, ignored: "organization not enabled" });
  }

  try {
    await initSchema(env.DB);
    if (action === "create") return await createFromReport(env, ctx, report, match.id, clientId);
    if (action === "comment") return await commentFromReport(env, ctx, report, svixHeader(request, "id"));
    return await closeFromReport(env, ctx, report);
  } catch (err) {
    // A 5xx makes Huntress redeliver, which is what we want for a transient D1 error;
    // the report-id dedup makes the redelivery safe.
    breadcrumb(`HUNTRESS webhook ${action} failed report=${report.reportId}: ${describeError(err)}`);
    return jsonResponse(500, { accepted: false, error: "internal error" });
  }
}

async function createFromReport(
  env: Env,
  ctx: ExecutionContext,
  report: HuntressReport,
  orgId: string,
  clientId: number,
): Promise<Response> {
  if (await getHuntressReport(env.DB, report.reportId)) {
    return jsonResponse(200, { accepted: true, duplicate: true });
  }
  // A synthetic ledger key (no Gorelo number exists), same scheme as the Halo
  // surrogate ids: 48 bits of a random UUID.
  const haloId = assetNum(crypto.randomUUID()) || Date.now();
  const subject = report.subject || `Huntress incident ${report.reportId}`;
  const createdAt = nowIso();
  const fresh = await putHuntressReport(env.DB, {
    report_id: report.reportId,
    halo_id: haloId,
    org_id: orgId,
    created_at: createdAt,
  });
  if (!fresh) return jsonResponse(200, { accepted: true, duplicate: true }); // lost a race to a redelivery
  await putCreatedTicket(env.DB, {
    halo_id: haloId,
    gorelo_id: null,
    number: null,
    display_number: null,
    title: subject,
    client_id: clientId,
    contact_id: null,
    status_id: null,
    created_at: createdAt,
  });
  emitTicketCreated(
    {
      type: "ticket.created",
      goreloId: "",
      haloId,
      number: null,
      displayNumber: null,
      productKey: "huntress",
      clientId,
      locationId: null,
      contactId: null,
      deviceAssetIds: [],
      subject,
      descriptionText: describeReport(report),
      timestamp: createdAt,
    },
    { env, ctx },
  );
  breadcrumb(`HUNTRESS webhook forwarded report=${report.reportId} org=${orgId} client=${clientId}`);
  return jsonResponse(200, { accepted: true, forwarded: true });
}

async function closeFromReport(env: Env, ctx: ExecutionContext, report: HuntressReport): Promise<Response> {
  const row = await getHuntressReport(env.DB, report.reportId);
  if (!row) {
    // Closed before we ever saw it (e.g. created before the webhook existed).
    return jsonResponse(200, { accepted: true, ignored: "unknown report" });
  }
  if (!(await closeHuntressReport(env.DB, report.reportId, nowIso()))) {
    return jsonResponse(200, { accepted: true, duplicate: true });
  }
  const original = await getCreatedTicket(env.DB, row.halo_id);
  emitTicketResolved(
    {
      type: "ticket.resolved",
      original: {
        haloId: row.halo_id,
        goreloId: null,
        number: null,
        displayNumber: null,
        title: original?.title ?? null,
        clientId: original?.client_id ?? null,
        contactId: null,
      },
      productKey: "huntress",
      // No Gorelo ticket, so no Gorelo status: 0 marks "resolved at the source".
      resolvedStatusId: 0,
      timestamp: nowIso(),
    },
    { env, ctx },
  );
  breadcrumb(`HUNTRESS webhook closed report=${report.reportId}`);
  return jsonResponse(200, { accepted: true, closed: true });
}

async function commentFromReport(
  env: Env,
  ctx: ExecutionContext,
  report: HuntressReport,
  msgId: string,
): Promise<Response> {
  if (!report.comment) return jsonResponse(200, { accepted: true, ignored: "empty comment" });
  const row = await getHuntressReport(env.DB, report.reportId);
  if (!row) return jsonResponse(200, { accepted: true, ignored: "unknown report" });
  // A comment has no id of its own; the Svix message id is what Huntress reuses on retry.
  if (!(await claimHuntressDelivery(env.DB, msgId, nowIso()))) {
    return jsonResponse(200, { accepted: true, duplicate: true });
  }
  const original = await getCreatedTicket(env.DB, row.halo_id);
  emitTicketCommented(
    {
      type: "ticket.commented",
      original: {
        haloId: row.halo_id,
        goreloId: null,
        number: null,
        displayNumber: null,
        title: original?.title ?? null,
        clientId: original?.client_id ?? null,
        contactId: null,
      },
      productKey: "huntress",
      text: `Huntress comment:\n\n${report.comment}`,
      timestamp: nowIso(),
    },
    { env, ctx },
  );
  breadcrumb(`HUNTRESS webhook comment forwarded report=${report.reportId}`);
  return jsonResponse(200, { accepted: true, commented: true });
}
