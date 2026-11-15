import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/app/config.js";
import { PostgresRelayStore } from "../src/modules/messaging/relay/postgresStore.js";
import { expectStatus, startServer, type Harness } from "./support/harness.js";
import type { GriipClient } from "./support/griipClient.js";

describe.skipIf(!process.env.MELDIQ_TEST_PG_URL)("operator-authorized team bot direct messages", () => {
  let server: Harness;
  let owner: GriipClient;
  let communityId: string;
  let botId: string;
  let token: string;

  const reviewPath = () => `/v2/bots/${botId}/direct-messages`;
  const historyPath = (id: string) => `/v2/bot/conversations/${id}/messages`;
  const request = async (method: string, url: string, body?: unknown, credential = token) => {
    const response = await fetch(server.baseUrl + url, {
      method,
      headers: { authorization: `Bot ${credential}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const send = (user: GriipClient, messageId: string, credential = token) => request("POST", `/v2/bot/users/${user.userId}/dm`, { content: "Test work assignment", messageId }, credential);
  const join = async (name: string, role = "MEMBER") => {
    const member = await server.client(name);
    member.serverMessages = true;
    const { invite } = await owner.req("POST", `/v1/orgs/${communityId}/invites`, { role });
    await member.req("POST", "/v1/invites/accept", { code: invite.code });
    return member;
  };
  const requested = async (rev: number, permissions: string[]) => owner.req("PUT", `/v2/developer/bots/${botId}/permissions`, { rev, permissions });
  const consent = async (user: GriipClient, enabled: boolean) => {
    const review = await user.req("GET", reviewPath());
    return user.req("PUT", reviewPath(), { enabled, rev: review.rev, manifestRev: review.manifestRev, noticeVersion: review.noticeVersion });
  };

  beforeAll(async () => {
    server = await startServer();
    owner = await server.client("teamdmowner");
    const { org } = await owner.req("POST", "/v1/orgs", { name: "Team DM fixture" });
    communityId = org.id;
    const made = await owner.req("POST", "/v2/developer/bots", { name: "Team bot fixture", public: true });
    botId = made.bot.id;
    token = made.token;
    await owner.req("POST", `/v1/orgs/${communityId}/bots`, { botId });
    await requested(0, ["direct_messages"]);
  });
  afterAll(async () => { await server?.close(); });

  it("opens a scoped private DM only for the designated bot and a current full member", async () => {
    const member = await join("teamdmrecipient");
    const guest = await join("teamdmguest", "GUEST");
    const outsider = await server.client("teamdmoutsider");
    const other = await outsider.req("POST", "/v2/developer/bots", { name: "Other bot fixture", public: true });
    expect((await send(member, "team-dm-default-off")).status).toBe(404);
    const env = { BOT_TEAM_DIRECT_MESSAGES: `${communityId}:${botId}:${owner.userId}` };
    server.ctx.config.botTeamDirectMessages = loadConfig(env).botTeamDirectMessages;
    expect(() => loadConfig({ BOT_TEAM_DIRECT_MESSAGES: "wrong" })).toThrow("BOT_TEAM_DIRECT_MESSAGES");
    expect((await send(member, "team-dm-different-bot", other.token)).status).toBe(404);
    expect((await send(guest, "team-dm-no-guest")).status).toBe(404);
    expect((await send(outsider, "team-dm-no-outsider")).status).toBe(404);

    const delivered = await Promise.all([send(member, "team-dm-one"), send(member, "team-dm-one")]);
    for (const result of delivered) expect(result.status, JSON.stringify(result.body)).toBe(200);
    const conversation = delivered[0].body.conversationId;
    expect(delivered[1].body.conversationId).toBe(conversation);
    expect(delivered.map((result) => result.body.duplicate).sort()).toEqual([false, true]);
    const review = await member.req("GET", reviewPath());
    expect(review).toMatchObject({ enabled: true, conversationId: conversation });
    expect(server.ctx.ws.get("bot_dm_consents", { bot_id: botId, user_id: member.userId })).toMatchObject({ enabled: 1, manifest_rev: -2 });
    await member.send(conversation, { type: "text", text: "Team reply" }, "message", "team-dm-person-one");
    expect((await request("GET", "/v2/bot/events")).body.events).toContainEqual(expect.objectContaining({ type: "dm_message", sourceId: "team-dm-person-one", channelId: conversation }));

    // A permissions revision refreshes a current team grant without reopening a revoked conversation.
    await requested(1, ["direct_messages", "events.read"]);
    const renewed = await send(member, "team-dm-renew");
    expect(renewed.status).toBe(200);
    expect(renewed.body.conversationId).toBe(conversation);
    await consent(member, false);
    expect((await send(member, "team-dm-disabled")).status).toBe(403);
    expect((await request("GET", historyPath(conversation))).status).toBe(403);
  });

  it("preserves blocks and opt-outs established before an outreach attempt", async () => {
    const declined = await join("teamdmdeclined");
    expect((await consent(declined, false)).enabled).toBe(false);
    expect((await send(declined, "team-dm-opt-out")).status).toBe(404);

    const blocked = await join("teamdmblocked");
    await blocked.req("POST", "/v1/blocks", { userId: botId });
    expect((await send(blocked, "team-dm-blocked")).status).toBe(404);
    await blocked.req("DELETE", `/v1/blocks/${botId}`);
    expect((await send(blocked, "team-dm-unblocked")).status).toBe(404);
  });

  it("revokes team access at message commit when membership changes and preserves independent consent", async () => {
    const removed = await join("teamdmremoved");
    const accepted = await send(removed, "team-dm-before-removal");
    expect(accepted.status).toBe(200);
    const conversation = accepted.body.conversationId;
    const remove = () => owner.req("DELETE", `/v1/orgs/${communityId}/members/${removed.userId}`);
    const relay = server.ctx.relay;
    const history = server.ctx.messages;
    const race = server.ctx.postgres?.database.config.deliveryMode === "legacy" && relay instanceof PostgresRelayStore
      ? vi.spyOn(relay, "acceptEvent").mockImplementationOnce(async (...args) => {
          await remove();
          return PostgresRelayStore.prototype.acceptEvent.apply(relay, args);
        })
      : (() => {
          const add = history.add.bind(history);
          return vi.spyOn(history, "add").mockImplementationOnce(async (...args) => {
            await remove();
            return add(...args);
          });
        })();
    try {
      expect((await send(removed, "team-dm-membership-race")).status).toBe(403);
    } finally { race.mockRestore(); }
    expect((await request("GET", historyPath(conversation))).status).toBe(403);
    await expectStatus(removed.send(conversation, { type: "text", text: "Should fail" }), 403);

    const independent = await join("teamdmpersonal");
    expect((await consent(independent, true)).enabled).toBe(true);
    const personal = await send(independent, "team-dm-personal-independent");
    expect(personal.status).toBe(200);
    await owner.req("DELETE", `/v1/orgs/${communityId}/members/${independent.userId}`);
    expect((await send(independent, "team-dm-personal-after-leave")).status).toBe(200);

    const team = await join("teamdmuninstall");
    const result = await send(team, "team-dm-before-uninstall");
    expect(result.status).toBe(200);
    await owner.req("DELETE", `/v1/orgs/${communityId}/bots/${botId}`);
    expect((await request("GET", historyPath(result.body.conversationId))).status).toBe(403);
  });
});
