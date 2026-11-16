import type { FastifyInstance, FastifyRequest, RouteOptions } from "fastify";
import type { AppContext } from "../../app/context.js";
import {
  BOT_DOMAIN_ADAPTERS,
  type BotDomainAdapter,
} from "../../shared/contracts/http/botDomainAdapters.js";
import { isSessionAuthenticationHook } from "../auth/index.js";
import { forbidden, notFound } from "../../shared/errors.js";
import { perBot, requireBot, theBot } from "./auth.js";
import { botResourceCommunity } from "../organizations/index.js";
import { botFileContext } from "../files/index.js";
import { ConversationQuery, UploadStartBody } from "../../shared/contracts/http/files.js";
import { parse } from "../../shared/validation/index.js";

async function resourceOrg(
  ctx: AppContext,
  adapter: BotDomainAdapter,
  req: FastifyRequest,
): Promise<string | null> {
  const p = req.params as Record<string, string>;
  if (adapter.resource === "file" || adapter.resource === "fileQuery" || adapter.resource === "fileBody" || adapter.resource === "fileUpload") {
    const bot = theBot(req);
    const file = adapter.resource === "fileQuery" ? { conversationId: parse(ConversationQuery, req.query).conversationId }
      : adapter.resource === "fileBody" ? { conversationId: parse(UploadStartBody, req.body).conversationId }
        : await botFileContext(ctx, p.id, bot.id, adapter.resource === "fileUpload");
    await ctx.bots.permissions.ensureCredentials(bot);
    await ctx.bots.events.fresh(bot);
    req.botFileAdmission = ctx.bots.files.admission(bot, file.conversationId, adapter.scope as "files.upload" | "files.read", "createdAt" in file ? file.createdAt : undefined);
    if (adapter.resource === "fileQuery" && ctx.authz.conversation(file.conversationId)?.type === "DM")
      throw forbidden("Private bot file uploads must use a direct upload session");
    return null;
  }
  if (adapter.resource === "self") return null;
  if (adapter.resource === "org") return p.orgId;
  const id = p.roleId ?? p.id;
  const conversation =
    adapter.resource === "conversation" || adapter.resource === "history"
      ? ctx.authz.conversation(id)
      : null;
  if (adapter.resource === "history" && conversation?.type === "DM") {
    ctx.bots.directMessages.require(theBot(req), id);
    return null;
  }
  const org =
    adapter.resource === "conversation" || adapter.resource === "history"
      ? conversation?.type === "CHANNEL"
        ? conversation.org_id
        : null
      : adapter.resource === "meeting"
        ? ctx.meetings.communityOf(id)
        : botResourceCommunity(ctx.ws, adapter.resource, id);
  // Community adapters cannot enter a person's DMs/groups, including through a guessed resource id.
  if (!org) throw notFound("Resource not found");
  return org;
}

/**
 * Register allowlisted bot adapters in the SAME encapsulation as their native controller. Keep every domain hook,
 * schema and handler; replace only the explicitly marked person-session credential hook with bot authentication.
 * There is no internal HTTP request, human access token or parallel implementation of community authorization.
 */
export function installBotDomainAdapters(
  app: FastifyInstance,
  ctx: AppContext,
): void {
  // One transient wake-up for successful authoritative writes; replay remains durable across restarts.
  app.addHook("onResponse", async (req, reply) => {
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      reply.statusCode < 400
    )
      ctx.bots?.events.notify();
  });
  app.addHook("onRoute", function (options) {
    if (options.url.startsWith("/v2/bot/")) return;
    const methods = Array.isArray(options.method)
      ? options.method
      : [options.method];
    for (const adapter of BOT_DOMAIN_ADAPTERS.filter(
      (item) => item.source === options.url && methods.includes(item.method),
    )) {
      const hooks = options.preHandler
        ? Array.isArray(options.preHandler)
          ? options.preHandler
          : [options.preHandler]
        : [];
      if (!hooks.some(isSessionAuthenticationHook))
        throw new Error(
          `Bot adapter requires an explicit session gate: ${adapter.source}`,
        );
      const allowed = async (req: FastifyRequest) => {
        const bot = theBot(req);
        const orgId = await resourceOrg(ctx, adapter, req);
        if (orgId && adapter.scope)
          ctx.bots.permissions.require(bot, orgId, adapter.scope);
        // This identity exists only on this bot route. It is never a device/session credential or user WS grant.
        req.auth = { userId: bot.id, deviceId: `bot-${bot.id}` };
      };
      this.route({
        ...options,
        handler:
          adapter.method === "GET" &&
          [
            "/v2/conversations/:id/messages",
            "/v2/conversations/:id/message-collections",
          ].includes(adapter.source)
            ? async function (req, reply) {
                const value = await options.handler.call(this, req, reply);
                return ctx.bots.messages.projectNativePage(
                  theBot(req),
                  (req.params as { id: string }).id,
                  value,
                );
              }
            : adapter.resource.startsWith("file") && adapter.resource !== "file"
              ? async function (req, reply) {
                  const value = await options.handler.call(this, req, reply);
                  req.botFileAdmission?.();
                  return value;
                }
              : options.handler,
        method: adapter.method,
        url: adapter.url,
        path: adapter.url,
        prefix: undefined,
        config: { ...options.config, rateLimit: perBot(ctx, 60).rateLimit },
        preHandler: [
          requireBot(ctx),
          allowed,
          ...hooks.filter((hook) => !isSessionAuthenticationHook(hook)),
        ],
      } as RouteOptions);
    }
  });
}
