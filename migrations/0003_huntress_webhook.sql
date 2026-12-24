-- Huntress webhook ingress (POST /v1/huntress/webhook): incident reports mirrored
-- straight to Jira. Maps the Huntress report id to the created_tickets ledger key so a
-- redelivered "created" is ignored and a later "closed" closes the same Jira issue.
-- The Worker also self-creates this at runtime (src/core/db.ts initSchema); mirrors
-- that CREATE exactly.
CREATE TABLE IF NOT EXISTS huntress_reports (
  report_id  TEXT PRIMARY KEY,
  halo_id    INTEGER NOT NULL,
  org_id     TEXT,
  created_at TEXT NOT NULL,
  closed_at  TEXT
);

-- Deliveries already acted on, by Svix message id (dedups comments/test events, which
-- carry no id of their own, across Huntress retries).
CREATE TABLE IF NOT EXISTS huntress_deliveries (
  msg_id     TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
