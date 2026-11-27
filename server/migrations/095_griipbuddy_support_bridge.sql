CREATE TABLE griipbuddy_support_cases (
  id TEXT PRIMARY KEY NOT NULL,
  market_id TEXT NOT NULL,
  linked_at INTEGER NOT NULL
);

CREATE TABLE griipbuddy_support_receipts (
  case_id TEXT NOT NULL REFERENCES griipbuddy_support_cases(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, message_id)
);

CREATE TABLE griipbuddy_support_actions (
  case_id TEXT NOT NULL REFERENCES griipbuddy_support_cases(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  payload TEXT,
  accepted_at INTEGER NOT NULL,
  retry_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  bridged_at INTEGER,
  failure_status INTEGER,
  PRIMARY KEY (case_id, event_id)
);
CREATE INDEX griipbuddy_support_actions_retry ON griipbuddy_support_actions(retry_at);
