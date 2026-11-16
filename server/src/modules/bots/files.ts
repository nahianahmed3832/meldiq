import type { BotService } from "./service.js";
import type { Bot } from "./store.js";
import { ApiError, forbidden, notFound } from "../../shared/errors.js";
import { requireFeature } from "../../app/platformControls.js";

/** Separate file consent. Existing messages.post/history approvals do not grant these new capabilities. */
export class BotFiles {
  constructor(private readonly bots: BotService) {}
  admission(
    bot: Bot,
    channelId: string,
    scope: "files.upload" | "files.read",
    createdAt?: number,
  ) {
    const ctx = this.bots.ctx;
    const destination = ctx.authz.requireMember(channelId, bot.id);
    if (destination.archived_at) throw notFound("No active file destination");
    const ownerScope = destination.type === "DM" ? ctx.config.botTeamDirectMessages : null;
    const ownerInbox = ownerScope?.botId === bot.id && ownerScope.ownerId === bot.ownerId ? ownerScope : null;
    const orgId = destination.type === "CHANNEL" ? destination.org_id : ownerInbox?.communityId;
    if (!orgId) throw notFound("No bot file destination");
    const installation = this.bots.permissions.installationIdentity(
      orgId,
      bot.id,
    );
    const current = () => {
      if (!this.bots.permissions.currentCredential(bot.id, bot.tokenHash))
        throw new ApiError(
          401,
          "unauthorized",
          "The bot credential was revoked",
        );
      if (
        installation !==
        this.bots.permissions.installationIdentity(orgId, bot.id)
      )
        throw forbidden("This bot installation changed");
      const conv = ctx.authz.requireMember(channelId, bot.id);
      if (conv.archived_at || conv.type !== destination.type)
        throw notFound("No active file destination");
      if (ownerInbox) {
        const owner = ctx.bots.directMessages.require(bot, conv.id);
        if (ctx.config.botTeamDirectMessages !== ownerInbox || owner.user_id !== ownerInbox.ownerId ||
            ctx.authz.orgRole(orgId, ownerInbox.ownerId) !== "OWNER")
          throw notFound("No bot file destination");
      } else if (conv.org_id !== orgId) {
        throw notFound("No active community file destination");
      }
      this.bots.permissions.require(bot, orgId, scope);
      if (scope === "files.upload") {
        requireFeature(ctx.platform, "uploads", bot.id);
        if (
          !ctx.authz.canPost(conv, bot.id) ||
          !ctx.authz.canAttach(conv, bot.id)
        )
          throw forbidden("This bot cannot attach files in this conversation");
      } else {
        const since = ctx.authz.historySince(conv, bot.id);
        if (since !== null && createdAt !== undefined && createdAt < since)
          throw notFound("Attachment not found or expired");
      }
    };
    current();
    return current;
  }
}
