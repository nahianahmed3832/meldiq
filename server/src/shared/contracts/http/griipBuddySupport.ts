import { z } from "zod/v4";
import { route } from "./route.js";

export const SupportId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
export const SupportMarketId = z.string().max(32).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const SupportCursor = z.number().int().min(1).max(2147483647);
const SupportTime = z.union([z.iso.datetime({ offset: true }), z.number().int().nonnegative().max(8_640_000_000_000_000)]);
const SupportStatus = z.enum(["OPEN", "WAITING", "RESOLVED"]);
const SupportMarketParams = z.strictObject({ marketId: SupportMarketId });
const SupportCaseParams = SupportMarketParams.extend({ caseId: z.uuid() });
export const SupportEventParams = SupportCaseParams.extend({ eventId: z.uuid() });
export const SupportHistoryQuery = z.strictObject({ before: z.string().regex(/^[1-9]\d{0,9}$/).optional() });

const SupportCase = z.object({
  id: z.uuid(),
  marketId: SupportMarketId,
  channel: z.enum(["website", "whatsapp"]),
  status: SupportStatus,
  assigneeId: SupportId.nullable(),
  revision: z.number().int().nonnegative().optional(),
  department: z.string().max(200).nullish(),
  updatedAt: SupportTime,
  needsReply: z.boolean().optional(),
  unread: z.boolean().optional(),
  customerSequence: z.number().int().min(0).max(2147483647).optional(),
  identity: z.enum(["shopper", "guest", "unknown"]).optional(),
  assigneeName: z.string().max(200).nullish(),
  preview: z.string().max(3000).nullish(),
});

const SupportMessage = z.object({
  id: z.uuid(),
  sequence: SupportCursor,
  role: z.enum(["CUSTOMER", "AGENT", "SYSTEM"]),
  visibility: z.enum(["PUBLIC", "INTERNAL"]),
  text: z.string().max(5000),
  createdAt: SupportTime,
  delivery: z.enum(["accepted", "bridged", "delivered"]),
});

export const SupportMarkets = z.strictObject({ markets: z.array(SupportMarketId), agentId: SupportId });
export const SupportCases = z.object({ cases: z.array(SupportCase).max(100) });
export const SupportCaseDetail = z.object({
  case: SupportCase.extend({
    messages: z.array(SupportMessage).max(60),
    before: SupportCursor.nullish(),
    orderReference: z.string().max(200).nullish(),
    productName: z.string().max(200).nullish(),
    assignableStaff: z.array(z.object({ id: SupportId, name: z.string().max(200) })).optional(),
    queuedActions: z.number().int().nonnegative().optional(),
  }),
});

export const SupportAction = z.discriminatedUnion("action", [
  z.strictObject({ eventId: z.uuid(), action: z.enum(["reply", "note"]), text: z.string().trim().min(1).max(2000) }),
  z.strictObject({ eventId: z.uuid(), action: z.literal("claim") }),
  z.strictObject({ eventId: z.uuid(), action: z.literal("assign"), assignTo: SupportId, expectedRevision: z.number().int().nonnegative().optional() }),
  z.strictObject({ eventId: z.uuid(), action: z.enum(["waiting", "resolve", "reopen"]), expectedRevision: z.number().int().nonnegative().optional() }),
]);
export const SupportRead = z.strictObject({ messageId: z.uuid() });
export const SupportReadResult = z.strictObject({ through: SupportCursor });
export const SupportActionState = z.strictObject({ state: z.enum(["pending", "bridged", "rejected"]) });

export const supportMarketParams = SupportMarketParams;
export const supportCaseParams = SupportCaseParams;
const support = (c: Omit<Parameters<typeof route>[0], "tag" | "auth" | "requires">) =>
  route({ tag: "griipbuddy-support", auth: true, requires: "griipbuddy-support", ...c });

export const griipBuddySupportRoutes = [
  support({ method: "GET", url: "/v2/griipbuddy-support/markets", summary: "Markets the signed-in staff member can support.", response: SupportMarkets }),
  support({
    method: "GET",
    url: "/v2/griipbuddy-support/markets/:marketId/cases",
    summary: "List cases in a granted market's private support queue.",
    params: SupportMarketParams,
    response: SupportCases,
    errors: ["forbidden", "unavailable", "not_found"],
  }),
  support({
    method: "GET",
    url: "/v2/griipbuddy-support/markets/:marketId/cases/:caseId",
    summary: "Read an authorized case and its internal notes.",
    params: SupportCaseParams,
    query: SupportHistoryQuery,
    response: SupportCaseDetail,
    errors: ["forbidden", "unavailable", "not_found"],
  }),
  support({
    method: "POST",
    url: "/v2/griipbuddy-support/markets/:marketId/cases/:caseId/actions",
    summary: "Apply an idempotent support action using the authenticated staff identity.",
    params: SupportCaseParams,
    body: SupportAction,
    response: SupportCaseDetail,
    errors: ["bad_request", "conflict", "forbidden", "unavailable", "not_found"],
  }),
  support({
    method: "POST",
    url: "/v2/griipbuddy-support/markets/:marketId/cases/:caseId/read",
    summary: "Record this staff member’s read position at a received customer message.",
    params: SupportCaseParams,
    body: SupportRead,
    response: SupportReadResult,
    errors: ["bad_request", "forbidden", "not_found"],
  }),
  support({
    method: "GET",
    url: "/v2/griipbuddy-support/markets/:marketId/cases/:caseId/actions/:eventId",
    summary: "Recover the authenticated staff member’s stored support action state.",
    params: SupportEventParams,
    response: SupportActionState,
    errors: ["forbidden", "not_found"],
  }),
];
