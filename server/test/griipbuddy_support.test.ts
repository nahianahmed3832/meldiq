import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, startServer } from "./support/harness.js";

const API = "/v2/griipbuddy-support/markets";
const CASE_ID = "ab58f724-112a-41a3-9ed4-ee54071f8e84";
const CASE = `${API}/bd/cases/${CASE_ID}`;
const TOKEN = "isolated-test-support-bridge-token-value";
const now = new Date("2026-11-23T04:00:00Z").toISOString();
const summary = { id: CASE_ID, marketId: "bd", channel: "website", status: "OPEN", assigneeId: null, updatedAt: now, identity: "guest", customerSequence: 0 };
const requests: {
  agent: unknown;
  authorization: unknown;
  path: string;
  body: Record<string, unknown> | null;
}[] = [];
const messages = new Map<unknown, { id: unknown; text: unknown; role: string; visibility: string; createdAt: string; sequence: number; delivery: string }>();
const customerId = randomUUID();
let harness: Harness;
let bridge: Server;
let agent: { userId: string; token: string };
let outsider: { userId: string; token: string };
let wrongMarket = false;
let failAfterCommit = false;

beforeAll(async () => {
  bridge = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const path = req.url ?? "";
    requests.push({ path, body, agent: req.headers["x-support-agent-id"], authorization: req.headers.authorization });
    if (body?.action === "acknowledge") {
      const stored = harness.ctx.platform.get("griipbuddy_support_receipts", { case_id: CASE_ID, message_id: customerId });
      if (!stored || !Array.isArray(body.messageIds) || !body.messageIds.includes(customerId)) {
        res.writeHead(409).end();
        return;
      }
      const message = messages.get(customerId);
      if (message) message.delivery = "bridged";
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ acknowledged: true }));
      return;
    }
    if (body && !messages.has(body.eventId)) {
      messages.set(body.eventId, {
        id: body.eventId, role: body.text ? "AGENT" : "SYSTEM", text: body.text ?? body.action, visibility: body.action === "reply" ? "PUBLIC" : "INTERNAL",
        createdAt: now, sequence: messages.size + 1, delivery: "bridged",
      });
    }
    if (failAfterCommit) {
      failAfterCommit = false;
      res.writeHead(503).end();
      return;
    }
    const item = { ...summary, customerSequence: messages.get(customerId)?.sequence ?? 0, marketId: wrongMarket ? "us" : "bd", privateFixtureEmail: "fixture@example.invalid" };
    const result = body || path.includes("caseId") ? { case: { ...item, messages: [...messages.values()] } } : { cases: [item] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  const endpoint = bridge.address();
  if (!endpoint || typeof endpoint === "string") throw new Error("Support fixture has no HTTP port");
  harness = await startServer({
    GRIIPBUDDY_SUPPORT_BRIDGE_URL: `http://127.0.0.1:${endpoint.port}/api/internal/support`,
    GRIIPBUDDY_SUPPORT_BRIDGE_TOKEN: TOKEN,
    GRIIPBUDDY_SUPPORT_MARKET_GRANTS: "{}",
  });
  [agent, outsider] = await Promise.all([harness.client("agent"), harness.client("outsider")]);
  (harness.ctx.config.griipBuddySupport!.marketGrants as Map<string, string[]>).set(agent.userId, ["bd"]);
});

afterAll(async () => {
  await harness?.close();
  if (bridge) {
    const closing = once(bridge, "close");
    bridge.close();
    bridge.closeAllConnections();
    await closing;
  }
});

const headers = (user: { token: string }) => ({ authorization: `Bearer ${user.token}` });

describe("GriipBuddy staff support bridge", () => {
  it("authenticates the staff device and denies ungranted markets before crossing the bridge", async () => {
    const start = requests.length;
    const guest = await harness.app.inject({ url: API });
    expect(guest.statusCode).toBe(401);
    const scope = await harness.app.inject({ url: API, headers: headers(outsider) });
    expect(scope.json()).toEqual({ markets: [], agentId: outsider.userId });
    const forbidden = await harness.app.inject({ url: `${API}/bd/cases`, headers: headers(outsider) });
    const crossMarket = await harness.app.inject({ url: `${API}/us/cases`, headers: headers(agent) });
    expect([forbidden.statusCode, crossMarket.statusCode]).toEqual([403, 403]);
    expect(requests).toHaveLength(start);
    if (harness.ctx.postgres) {
      const result = await harness.ctx.postgres.database.query(`
        SELECT
          has_table_privilege('authenticated', 'meldiq.griipbuddy_support_actions', 'SELECT') AS shopper,
          has_table_privilege('anon', 'meldiq.griipbuddy_support_reads', 'SELECT') AS guest,
          has_table_privilege('meldiq_api', 'meldiq.griipbuddy_support_reads', 'INSERT') AS server
      `);
      expect(result.rows[0]).toEqual({ shopper: false, guest: false, server: true });
    }
  });

  it("binds the bridge to its scoped server credential and filters unknown customer fields", async () => {
    const result = await harness.app.inject({ url: `${API}/bd/cases`, headers: { ...headers(agent), "x-support-agent-id": outsider.userId } });
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.json()).toEqual({ cases: [{ ...summary, unread: false, assigneeName: null }] });
    expect(requests.at(-1)).toMatchObject({ agent: agent.userId, authorization: `Bearer ${TOKEN}`, path: "/api/internal/support?marketId=bd" });
    wrongMarket = true;
    try {
      const mixed = await harness.app.inject({ url: `${API}/bd/cases`, headers: headers(agent) });
      expect(mixed.statusCode).toBe(503);
      expect(mixed.body).not.toContain(CASE_ID);
    } finally {
      wrongMarket = false;
    }
  });

  it("acknowledges a customer message only after the private receipt is durable", async () => {
    messages.set(customerId, { id: customerId, role: "CUSTOMER", text: "I'm shopping for a test item.", visibility: "PUBLIC",
      createdAt: now, sequence: 1, delivery: "accepted" });
    const fetched = await harness.app.inject({ url: CASE, headers: headers(agent) });
    expect(fetched.statusCode).toBe(200);
    expect(requests.at(-1)?.body).toMatchObject({ action: "acknowledge", messageIds: [customerId] });
    expect(messages.get(customerId)?.delivery).toBe("bridged");
    expect(harness.ctx.platform.get("griipbuddy_support_cases", { id: CASE_ID })).toMatchObject({ market_id: "bd" });
    expect(fetched.json().case.unread).toBe(true);
  });

  it("remembers read position per staff member and verifies its customer receipt", async () => {
    const peer = await harness.client("sameMarketAgent");
    const grants = harness.ctx.config.griipBuddySupport!.marketGrants as Map<string, string[]>;
    grants.set(peer.userId, ["bd"]);
    const read = (user: { token: string }, messageId: string) =>
      harness.app.inject({ method: "POST", url: CASE + "/read", headers: headers(user), payload: { messageId } });
    expect((await read(outsider, customerId)).statusCode).toBe(403);
    expect((await read(agent, randomUUID())).statusCode).toBe(404);
    expect((await read(agent, customerId)).json()).toEqual({ through: 1 });
    expect((await harness.app.inject({ url: CASE, headers: headers(agent) })).json().case.unread).toBe(false);
    expect((await harness.app.inject({ url: CASE, headers: headers(peer) })).json().case.unread).toBe(true);
    const assign = (assignTo: string) => harness.app.inject({ method: "POST", url: CASE + "/actions", headers: headers(agent),
      payload: { action: "assign", eventId: randomUUID(), assignTo } });
    expect((await assign(outsider.userId)).statusCode).toBe(403);
    expect((await assign(peer.userId)).statusCode).toBe(200);
  });

  it("keeps staff visibility explicit and carries the same event through a failed response and retry", async () => {
    const publicReply = { eventId: randomUUID(), action: "reply", text: "Fixture reply" };
    const internalNote = { eventId: randomUUID(), action: "note", text: "Fixture staff-only note" };
    const send = (payload: { eventId: string; action: string; text: string }) => harness.app.inject({ url: `${CASE}/actions`, method: "POST", headers: headers(agent), payload });
    failAfterCommit = true;
    expect((await send(publicReply)).statusCode).toBe(503);
    const state = (user: { token: string }) => harness.app.inject({ url: `${CASE}/actions/${publicReply.eventId}`, headers: headers(user) });
    expect((await state(agent)).json()).toEqual({ state: "pending" });
    expect((await state(outsider)).statusCode).toBe(403);
    expect(harness.ctx.platform.get("griipbuddy_support_actions", { case_id: CASE_ID, event_id: publicReply.eventId }))
      .toMatchObject({ agent_id: agent.userId, bridged_at: null, payload: expect.any(String) });
    expect((await send(publicReply)).statusCode).toBe(200);
    expect((await state(agent)).json()).toEqual({ state: "bridged" });
    expect(harness.ctx.platform.get("griipbuddy_support_actions", { case_id: CASE_ID, event_id: publicReply.eventId }))
      .toMatchObject({ bridged_at: expect.any(Number), payload: null });
    expect((await send(internalNote)).statusCode).toBe(200);
    expect(requests.slice(-3).map((request) => request.body)).toEqual([
      { marketId: "bd", caseId: CASE_ID, ...publicReply },
      { marketId: "bd", caseId: CASE_ID, ...publicReply },
      { marketId: "bd", caseId: CASE_ID, ...internalNote },
    ]);
    const detail = await harness.app.inject({ url: `${CASE}?before=12`, headers: headers(agent) });
    expect(requests.at(-1)?.path).toBe(`/api/internal/support?marketId=bd&caseId=${CASE_ID}&before=12`);
    expect(detail.json().case.messages.filter((message: { role: string }) => message.role === "AGENT"))
      .toMatchObject([{ id: publicReply.eventId, visibility: "PUBLIC" }, { id: internalNote.eventId, visibility: "INTERNAL" }]);
  });
});
