import { createHash } from "node:crypto";
import type { Rows, RowWriter } from "../../infrastructure/database/rows/index.js";
import type { SupportAction, SupportCaseDetail } from "../../shared/contracts/http/griipBuddySupport.js";
import { conflict } from "../../shared/errors.js";
import type { z } from "zod/v4";

type Action = z.infer<typeof SupportAction>;
type Case = z.infer<typeof SupportCaseDetail>["case"];
type ActionKey = { case_id: string; event_id: string };
export type ActionRow = ActionKey & {
  agent_id: string;
  fingerprint: string;
  payload: string | null;
  attempts: number;
  bridged_at: number | null;
  failure_status: number | null;
};
const cases = "griipbuddy_support_cases";
const receipts = "griipbuddy_support_receipts";
const actions = "griipbuddy_support_actions";
const reads = "griipbuddy_support_reads";

export class SupportJournal {
  constructor(private readonly rows: Rows) {}

  private link(writer: RowWriter, marketId: string, caseId: string, now: number) {
    const previous = writer.get<{ market_id: string }>(cases, { id: caseId });
    if (previous && previous.market_id !== marketId) throw conflict("This case belongs to another support market");
    if (!previous) writer.insert(cases, { id: caseId, market_id: marketId, linked_at: now });
  }

  async recordDelivery(detail: Case) {
    const messages = detail.messages.filter(message => message.role === "CUSTOMER" && message.visibility === "PUBLIC");
    await this.rows.write(writer => {
      const now = Date.now();
      this.link(writer, detail.marketId, detail.id, now);
      for (const { id, sequence } of messages) {
        const key = { case_id: detail.id, message_id: id };
        writer.insert(receipts, { ...key, received_at: now, message_sequence: sequence }, { orIgnore: true });
        writer.update(receipts, { ...key, message_sequence: null }, { message_sequence: sequence });
      }
    });
    // A repeated confirmation is safe after a lost acknowledgement response.
    return messages.filter(message => message.delivery === "accepted").map(message => message.id);
  }

  async accept(agentId: string, marketId: string, caseId: string, action: Action) {
    const payload = JSON.stringify(action);
    const fingerprint = createHash("sha256").update(payload).digest("hex");
    const key = { case_id: caseId, event_id: action.eventId };
    return this.rows.write(writer => {
      const now = Date.now();
      this.link(writer, marketId, caseId, now);
      const previous = writer.get<ActionRow>(actions, key);
      if (previous) {
        if (previous.fingerprint !== fingerprint || previous.agent_id !== agentId) {
          throw conflict("This support action ID is already in use");
        }
        return previous;
      }
      const row = { ...key, agent_id: agentId, fingerprint, payload, attempts: 0, bridged_at: null, failure_status: null };
      writer.insert(actions, { ...row, accepted_at: now, retry_at: now + 2_000 });
      return row;
    });
  }

  market(caseId: string) {
    return this.rows.get<{ market_id: string }>(cases, { id: caseId })?.market_id;
  }

  seen(agentId: string, caseId: string) {
    return this.rows.get<{ through_sequence: number }>(reads, { case_id: caseId, agent_id: agentId })?.through_sequence ?? 0;
  }

  async markRead(agentId: string, caseId: string, messageId: string) {
    const sequence = this.rows.get<{ message_sequence: number | null }>(receipts, { case_id: caseId, message_id: messageId })?.message_sequence;
    if (!sequence) return null;
    const key = { case_id: caseId, agent_id: agentId };
    return this.rows.write(writer => {
      const previous = writer.get<{ through_sequence: number }>(reads, key);
      if (!previous) writer.insert(reads, { ...key, through_sequence: sequence });
      else if (previous.through_sequence < sequence) writer.update(reads, key, { through_sequence: sequence });
      return Math.max(previous?.through_sequence ?? 0, sequence);
    });
  }

  actionState(agentId: string, caseId: string, eventId: string) {
    const row = this.rows.get<ActionRow>(actions, { case_id: caseId, event_id: eventId, agent_id: agentId });
    return row && { state: row.failure_status !== null ? "rejected" as const : row.bridged_at ? "bridged" as const : "pending" as const };
  }

  queued(agentId: string, caseId: string) {
    return this.rows.all(actions, { where: { case_id: caseId, agent_id: agentId, payload: { ne: null } } }).length;
  }

  due() {
    return this.rows.all<ActionRow>(actions, {
      where: { retry_at: { lte: Date.now() }, payload: { ne: null } },
      orderBy: [["retry_at", "asc"]], limit: 10,
    });
  }

  async sent(key: ActionKey) {
    await this.rows.write(writer => {
      writer.update(actions, { case_id: key.case_id, event_id: key.event_id, payload: { ne: null } },
        { bridged_at: Date.now(), payload: null });
    });
  }

  async failed(row: ActionRow, status: number | null) {
    await this.rows.write(writer => {
      writer.update(actions, { case_id: row.case_id, event_id: row.event_id, payload: { ne: null } },
        status === null ? { attempts: row.attempts + 1, retry_at: Date.now() + Math.min(60_000, 2_000 * 2 ** Math.min(5, row.attempts)) }
          : { failure_status: status, payload: null });
    });
  }
}
