import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../app/context.js";
import {
  SupportAction,
  SupportCursor,
  SupportEventParams,
  SupportHistoryQuery,
  SupportRead,
  supportCaseParams,
  supportMarketParams,
} from "../../shared/contracts/http/griipBuddySupport.js";
import { parse } from "../../shared/validation/index.js";
import { me, requireAuth } from "../auth/index.js";
import type { GriipBuddySupportConfig } from "./config.js";
import { SupportBridge } from "./bridge.js";
import { SupportJournal } from "./journal.js";

export const GRIIPBUDDY_SUPPORT_FEATURE = "griipbuddy-support";

export default async function supportRoutes(app: FastifyInstance, ctx: AppContext, config: GriipBuddySupportConfig) {
  const bridge = new SupportBridge(config, new SupportJournal(ctx.platform), (id) => {
    const user = ctx.identity.get<{ display_name: string; username: string }>("users",
      { id, home_server_id: null, disabled_at: null, deleted_at: null });
    return user && (user.display_name || user.username).slice(0, 200);
  });
  app.addHook("onReady", async () => bridge.start());
  app.addHook("onClose", async () => bridge.close());
  const limits = (max: number) => ({ preHandler: requireAuth(ctx), config: { rateLimit: { max, timeWindow: "1 minute" } } });
  app.addHook("onRequest", async (_req, reply) => { reply.header("cache-control", "no-store"); });

  app.get("/v2/griipbuddy-support/markets", limits(40), async (req) => {
    const agentId = me(req).userId;
    return { markets: bridge.markets(agentId), agentId };
  });
  app.get("/v2/griipbuddy-support/markets/:marketId/cases", limits(100), async (req) => {
    const { marketId } = parse(supportMarketParams, req.params);
    return bridge.cases(me(req).userId, marketId);
  });
  app.get("/v2/griipbuddy-support/markets/:marketId/cases/:caseId", limits(40), async (req) => {
    const { marketId, caseId } = parse(supportCaseParams, req.params);
    const { before } = parse(SupportHistoryQuery, req.query);
    return bridge.detail(me(req).userId, marketId, caseId, before === undefined ? undefined : parse(SupportCursor, Number(before)));
  });
  app.post("/v2/griipbuddy-support/markets/:marketId/cases/:caseId/actions", { ...limits(30), bodyLimit: 12_000 }, async (req) => {
    const { marketId, caseId } = parse(supportCaseParams, req.params);
    return bridge.act(me(req).userId, marketId, caseId, parse(SupportAction, req.body));
  });
  app.post("/v2/griipbuddy-support/markets/:marketId/cases/:caseId/read", { ...limits(40), bodyLimit: 1024 }, async (req) => {
    const { marketId, caseId } = parse(supportCaseParams, req.params);
    return bridge.read(me(req).userId, marketId, caseId, parse(SupportRead, req.body).messageId);
  });
  app.get("/v2/griipbuddy-support/markets/:marketId/cases/:caseId/actions/:eventId", limits(40), async (req) => {
    const { marketId, caseId, eventId } = parse(SupportEventParams, req.params);
    return bridge.actionState(me(req).userId, marketId, caseId, eventId);
  });
}
