ALTER TABLE griipbuddy_support_receipts ADD COLUMN message_sequence INTEGER;

CREATE TABLE griipbuddy_support_reads (
  case_id TEXT NOT NULL REFERENCES griipbuddy_support_cases(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  through_sequence INTEGER NOT NULL,
  PRIMARY KEY (case_id, agent_id)
);
