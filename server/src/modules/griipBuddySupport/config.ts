import { z } from "zod/v4";
import { SupportId, SupportMarketId } from "../../shared/contracts/http/griipBuddySupport.js";

export interface GriipBuddySupportConfig {
  bridgeUrl: string;
  token: string;
  marketGrants: ReadonlyMap<string, readonly string[]>;
}

const MarketGrants = z.record(SupportId, z.array(SupportMarketId).min(1));
const loopbacks = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function griipBuddySupportConfig(env: NodeJS.ProcessEnv): GriipBuddySupportConfig | null {
  const url = env.GRIIPBUDDY_SUPPORT_BRIDGE_URL?.trim();
  const token = env.GRIIPBUDDY_SUPPORT_BRIDGE_TOKEN?.trim();
  const grants = env.GRIIPBUDDY_SUPPORT_MARKET_GRANTS?.trim();
  if (!url && !token && !grants) return null;
  if (!url || !token || !grants || token.length < 32 || /\s/.test(token)) {
    throw new Error("GriipBuddy support requires an endpoint, a scoped bridge token and explicit market grants");
  }

  const bridge = new URL(url);
  const isLocalDevelopment = env.APP_ENV !== "production" && env.NODE_ENV !== "production" && bridge.protocol === "http:" && loopbacks.has(bridge.hostname);
  const supportPath = /^\/(?:[a-z][a-z0-9-]*\/)?api\/internal\/support$/;
  if ((!isLocalDevelopment && bridge.protocol !== "https:") || bridge.username || bridge.password || bridge.search || bridge.hash || !supportPath.test(bridge.pathname)) {
    throw new Error("GRIIPBUDDY_SUPPORT_BRIDGE_URL must identify the support API over HTTPS");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(grants);
  } catch {
    throw new Error("GRIIPBUDDY_SUPPORT_MARKET_GRANTS must contain a JSON object");
  }
  const parsed = MarketGrants.safeParse(decoded);
  if (!parsed.success) throw new Error("GRIIPBUDDY_SUPPORT_MARKET_GRANTS must map staff user IDs to allowed market IDs");
  const marketGrants = new Map(Object.entries(parsed.data).map(([userId, marketIds]) => [userId, Array.from(new Set(marketIds)).sort()]));
  return { bridgeUrl: bridge.toString(), token, marketGrants };
}
