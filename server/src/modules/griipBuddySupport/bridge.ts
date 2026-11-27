import type { z } from "zod/v4";
import { z as schema } from "zod/v4";
import { SupportAction, SupportCaseDetail, SupportCases } from "../../shared/contracts/http/griipBuddySupport.js";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../../shared/errors.js";
import type { GriipBuddySupportConfig } from "./config.js";
import { type ActionRow, SupportJournal } from "./journal.js";

const BRIDGE_TIMEOUT_MS = 9000;
const acknowledged = schema.strictObject({ acknowledged: schema.literal(true) });
type Action = z.infer<typeof SupportAction>;
type Detail = z.infer<typeof SupportCaseDetail>;
type Confirmation = { action: "acknowledge"; messageIds: string[] };
type StaffName = (id: string) => string | undefined;

const unavailable = () => new ApiError(503, "unavailable", "The GriipBuddy support queue is temporarily unavailable. Try again shortly.");
const rejection = (status: number) => {
  if (status === 400) return badRequest("GriipBuddy rejected the support action");
  if (status === 403) return forbidden("You do not have access to this support case");
  if (status === 404) return notFound("Support case not found");
  if (status === 409) return conflict("The support case changed. Refresh it and try again");
  return unavailable();
};

export class SupportBridge {
  private readonly inFlight = new Map<string, Promise<Detail>>();
  private worker: NodeJS.Timeout | undefined;
  private retrying: Promise<unknown> | undefined;

  constructor(private readonly config: GriipBuddySupportConfig, private readonly journal: SupportJournal,
    private readonly staffName: StaffName) {}

  markets(agentId: string): readonly string[] {
    return this.config.marketGrants.get(agentId) ?? [];
  }

  async cases(agentId: string, marketId: string) {
    const response = await this.request(SupportCases, agentId, marketId);
    if (response.cases.some(item => item.marketId !== marketId)) throw unavailable();
    return { cases: response.cases.map(item => this.caseSummary(agentId, item)) };
  }

  async detail(agentId: string, marketId: string, caseId: string, before?: number) {
    const response = await this.caseRequest(agentId, marketId, caseId, undefined, before);
    await this.receive(agentId, response);
    return this.decorateDetail(agentId, response);
  }

  async act(agentId: string, marketId: string, caseId: string, action: Action) {
    this.authorize(agentId, marketId);
    this.validateAssignment(marketId, action);
    const existingMarket = this.journal.market(caseId);
    if (existingMarket && existingMarket !== marketId) throw notFound("Support case not found");
    if (!existingMarket) await this.detail(agentId, marketId, caseId);
    const row = await this.journal.accept(agentId, marketId, caseId, action);
    if (row.failure_status !== null) throw rejection(row.failure_status);
    if (!row.payload) return this.detail(agentId, marketId, caseId);
    return this.deliver(marketId, row);
  }

  async read(agentId: string, marketId: string, caseId: string, messageId: string) {
    this.authorizeCase(agentId, marketId, caseId);
    const through = await this.journal.markRead(agentId, caseId, messageId);
    if (!through) throw notFound("Support message not found");
    return { through };
  }

  actionState(agentId: string, marketId: string, caseId: string, eventId: string) {
    this.authorizeCase(agentId, marketId, caseId);
    const state = this.journal.actionState(agentId, caseId, eventId);
    if (!state) throw notFound("Support action not found");
    return state;
  }

  start() {
    this.worker = setInterval(() => {
      if (this.retrying) return;
      this.retrying = this.retryDue().catch(() => undefined).finally(() => { this.retrying = undefined; });
    }, 2_000);
    this.worker.unref();
  }

  async close() {
    clearInterval(this.worker);
    await this.retrying;
    await Promise.allSettled(this.inFlight.values());
  }

  private async retryDue() {
    for (const row of this.journal.due()) {
      const marketId = this.journal.market(row.case_id);
      if (marketId) await this.deliver(marketId, row).catch(() => undefined);
    }
  }

  private deliver(marketId: string, row: ActionRow): Promise<Detail> {
    const key = row.case_id + ":" + row.event_id;
    const active = this.inFlight.get(key);
    if (active) return active;
    const result = this.deliverOnce(marketId, row).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, result);
    return result;
  }

  private async deliverOnce(marketId: string, row: ActionRow) {
    const payload = SupportAction.parse(JSON.parse(row.payload!));
    let response: Detail;
    try {
      this.validateAssignment(marketId, payload);
      response = await this.caseRequest(row.agent_id, marketId, row.case_id, payload);
    } catch (error) {
      const status = error instanceof ApiError && error.statusCode < 500 ? error.statusCode : null;
      await this.journal.failed(row, status);
      throw error;
    }
    await this.journal.sent(row);
    await this.receive(row.agent_id, response);
    return this.decorateDetail(row.agent_id, response);
  }

  private async receive(agentId: string, response: Detail) {
    const { case: detail } = response;
    const messageIds = await this.journal.recordDelivery(detail);
    if (!messageIds.length) return;
    // If confirmation is lost, the next history read will confirm the same durable receipts.
    await this.request(acknowledged, agentId, detail.marketId, detail.id, { action: "acknowledge", messageIds })
      .catch(() => undefined);
  }

  private async caseRequest(agentId: string, marketId: string, caseId: string, action?: Action, before?: number) {
    const response = await this.request(SupportCaseDetail, agentId, marketId, caseId, action, before);
    if (response.case.marketId !== marketId || response.case.id !== caseId) throw unavailable();
    return response;
  }

  private authorize(agentId: string, marketId: string) {
    if (!this.staffName(agentId) || !this.markets(agentId).includes(marketId)) throw forbidden("You do not have access to this support market");
  }

  private authorizeCase(agentId: string, marketId: string, caseId: string) {
    this.authorize(agentId, marketId);
    if (this.journal.market(caseId) !== marketId) throw notFound("Support case not found");
  }

  private validateAssignment(marketId: string, action: Action) {
    if (action.action === "assign" && (!this.staffName(action.assignTo) || !this.markets(action.assignTo).includes(marketId))) {
      throw forbidden("That staff member is unavailable in this market");
    }
  }

  private caseSummary<T extends z.infer<typeof SupportCases>["cases"][number]>(agentId: string, item: T) {
    return { ...item, unread: (item.customerSequence ?? 0) > this.journal.seen(agentId, item.id),
      assigneeName: item.assigneeId && this.markets(item.assigneeId).includes(item.marketId) ? this.staffName(item.assigneeId) : null };
  }

  private decorateDetail(agentId: string, response: Detail): Detail {
    const item = response.case;
    const assignableStaff = [...this.config.marketGrants]
      .filter(([, markets]) => markets.includes(item.marketId))
      .flatMap(([id]) => { const name = this.staffName(id); return name ? [{ id, name }] : []; })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { case: { ...this.caseSummary(agentId, item), assignableStaff, queuedActions: this.journal.queued(agentId, item.id) } };
  }

  private async request<S extends z.ZodType>(
    schema: S,
    agentId: string,
    marketId: string,
    caseId?: string,
    action?: Action | Confirmation,
    before?: number,
  ): Promise<z.infer<S>> {
    this.authorize(agentId, marketId);
    const url = new URL(this.config.bridgeUrl);
    const headers = { authorization: `Bearer ${this.config.token}`, "x-support-agent-id": agentId, accept: "application/json" };
    if (!action) {
      url.searchParams.set("marketId", marketId);
      if (caseId) url.searchParams.set("caseId", caseId);
      if (before !== undefined) url.searchParams.set("before", String(before));
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: action ? "POST" : "GET",
        headers: action ? { ...headers, "content-type": "application/json" } : headers,
        body: action ? JSON.stringify({ marketId, caseId, ...action }) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
      });
    } catch { throw unavailable(); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      // Only the authenticated application contract can give a definitive command rejection.
      // Route rollout failures and a mismatched bridge credential can look like proxy 404s or 403s.
      const confirmed = response.headers.get("x-griipbuddy-support-contract") === "1";
      throw confirmed && [400, 404, 409].includes(response.status) ? rejection(response.status) : unavailable();
    }
    const value: unknown = await response.json().catch(() => null);
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw unavailable();
    return parsed.data;
  }
}
