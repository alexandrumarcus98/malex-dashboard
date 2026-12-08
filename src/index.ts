import { getDbTables, getHistory, getIncidentsList, getOverview } from "./api";
import { jsonResponse, verifyIngestAuth, verifyUserAccess } from "./auth";
import { runScheduledTasks, tryAcquireManualCronCooldown } from "./cron";
import { handleIngest, parseAllowedNodeIds } from "./ingest";
import type { Env } from "./types";

function isSameOriginPost(request: Request, url: URL): boolean {
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin") {
    return false;
  }
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).origin === url.origin;
    } catch {
      return false;
    }
  }
  return secFetchSite === "same-origin";
}

const MAX_INGEST_BODY_BYTES = 65_536;

async function readBodyUpTo(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function parseJsonBody(
  request: Request,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > MAX_INGEST_BODY_BYTES) {
      return { ok: false, status: 413, error: "Payload too large" };
    }
  }
  try {
    const raw = await readBodyUpTo(request, MAX_INGEST_BODY_BYTES);
    if (raw === null) {
      return { ok: false, status: 413, error: "Payload too large" };
    }
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      const nowSec = Math.floor(Date.now() / 1000);

      if (url.pathname === "/api/ingest/vps" || url.pathname === "/api/ingest/node") {
        if (request.method !== "POST") {
          return jsonResponse({ error: "Method not allowed" }, 405);
        }
        const auth = await verifyIngestAuth(request, env);
        if (!auth.ok) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        const parsed = await parseJsonBody(request);
        if (!parsed.ok) {
          return jsonResponse({ error: parsed.error }, parsed.status);
        }
        const primaryNodeId = (env.PRIMARY_NODE_ID || "vps").trim() || "vps";
        const defaultNode = url.pathname.endsWith("/vps") ? primaryNodeId : "node";
        const allowedNodeIds = parseAllowedNodeIds(env.HEARTBEAT_NODES_JSON, primaryNodeId);
        const result = await handleIngest(env.DB, parsed.data, defaultNode, nowSec, allowedNodeIds);
        if (!result.ok) {
          return jsonResponse({ error: result.error }, result.status ?? 400);
        }
        return jsonResponse({ ok: true, nodeId: result.nodeId, status: result.status, recordedAt: nowSec }, 202);
      }

      if (url.pathname.startsWith("/api/")) {
        const user = await verifyUserAccess(request, env);
        if (!user.ok) {
          return jsonResponse({ error: user.error }, user.status);
        }

        if (url.pathname === "/api/overview" && request.method === "GET") {
          const overview = await getOverview(env, user.email, nowSec);
          return jsonResponse(overview);
        }

        if (url.pathname === "/api/history" && request.method === "GET") {
          const range = url.searchParams.get("range") === "7d" ? "7d" : "24h";
          const includeProbes = url.searchParams.get("includeProbes") !== "0";
          const primaryNodeId = (env.PRIMARY_NODE_ID || "vps").trim() || "vps";
          const history = await getHistory(env.DB, range, nowSec, includeProbes, primaryNodeId);
          return jsonResponse(history);
        }

        if (url.pathname === "/api/db/tables" && request.method === "GET") {
          const table = url.searchParams.get("table");
          const limitParam = Number(url.searchParams.get("limit") || "50");
          const dbInfo = await getDbTables(env.DB, table, Number.isFinite(limitParam) ? limitParam : 50);
          return jsonResponse(dbInfo);
        }

        if (url.pathname === "/api/incidents" && request.method === "GET") {
          const rawStatus = url.searchParams.get("status");
          const statusFilter = rawStatus === "open" || rawStatus === "resolved" ? rawStatus : "all";
          const limitParam = Number(url.searchParams.get("limit") || "100");
          const list = await getIncidentsList(env.DB, statusFilter, Number.isFinite(limitParam) ? limitParam : 100);
          return jsonResponse(list);
        }

        if (url.pathname === "/api/cron/run" && request.method === "POST") {
          if (!isSameOriginPost(request, url)) {
            console.warn("auth_denied code=CSRF_ORIGIN_MISMATCH");
            return jsonResponse({ error: "Forbidden" }, 403);
          }
          const cooldown = await tryAcquireManualCronCooldown(env.DB, nowSec);
          if (!cooldown.allowed) {
            return jsonResponse(
              {
                error: `Manual probe cooldown active; retry in ${cooldown.retryAfterSec}s`,
                retryAfterSec: cooldown.retryAfterSec,
              },
              429,
              { "Retry-After": String(cooldown.retryAfterSec) },
            );
          }
          await runScheduledTasks(env, nowSec, true);
          const overview = await getOverview(env, user.email, nowSec, true);
          return jsonResponse(overview);
        }

        return jsonResponse({ error: "Not found" }, 404);
      }

      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error("Unhandled worker error:", err instanceof Error ? err.message : "Unknown error");
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1000);
    ctx.waitUntil(runScheduledTasks(env, nowSec, false));
  },
};

