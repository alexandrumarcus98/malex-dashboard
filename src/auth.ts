import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env } from "./types";

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
let warnedUnsetAllowedEmails = false;

function getJwks(teamDomain: string): ReturnType<typeof createRemoteJWKSet> {
  let cached = jwksCache.get(teamDomain);
  if (!cached) {
    cached = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    jwksCache.set(teamDomain, cached);
  }
  return cached;
}

function isLocalhostBypass(request: Request, env: Env): boolean {
  if (env.LOCAL_DEV_BYPASS !== "true") {
    return false;
  }
  const host = new URL(request.url).hostname;
  return host === "localhost" || host === "127.0.0.1";
}

function parseAllowedEmails(raw?: string): Set<string> | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const emails = trimmed
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return emails.length > 0 ? new Set(emails) : null;
}

function authFailure(status: 403 | 500, code: string): { ok: false; status: 403 | 500; error: string } {
  console.warn(`auth_denied code=${code}`);
  return {
    ok: false,
    status,
    error: status === 500 ? "Unavailable" : "Forbidden",
  };
}

/** Verify an incoming request holds a valid Cloudflare Access user JWT. */
export async function verifyUserAccess(
  request: Request,
  env: Env,
): Promise<{ ok: true; email: string } | { ok: false; status: 403 | 500; error: string }> {
  if (isLocalhostBypass(request, env)) {
    return { ok: true, email: "local-dev@localhost" };
  }

  const jwt = request.headers.get("cf-access-jwt-assertion");
  if (!jwt) {
    return authFailure(403, "USER_MISSING_JWT");
  }

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.CF_ACCESS_AUD?.trim();
  if (!teamDomain || !audience) {
    return authFailure(500, "USER_MISSING_CONFIG");
  }

  try {
    const jwks = getJwks(teamDomain);
    const { payload } = await jwtVerify(jwt, jwks, {
      issuer: `https://${teamDomain}`,
      audience,
    });
    const rawEmail = typeof payload.email === "string" ? payload.email.trim() : "";
    const allowedEmails = parseAllowedEmails(env.ALLOWED_EMAILS);
    if (allowedEmails) {
      if (!rawEmail || !allowedEmails.has(rawEmail.toLowerCase())) {
        return authFailure(403, "USER_EMAIL_NOT_ALLOWED");
      }
    } else if (!warnedUnsetAllowedEmails) {
      warnedUnsetAllowedEmails = true;
      console.warn("auth_warning code=ALLOWED_EMAILS_UNSET");
    }

    const email = rawEmail || String(payload.sub ?? "authenticated");
    return { ok: true, email };
  } catch {
    return authFailure(403, "USER_INVALID_JWT");
  }
}

/** Constant-time string comparison using SHA-256 digests to avoid length leaks. */
export async function timingSafeSecretEqual(provided: string, expected: string): Promise<boolean> {
  if (!expected) {
    return false;
  }
  const encoder = new TextEncoder();
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const aBytes = new Uint8Array(aHash);
  const bBytes = new Uint8Array(bHash);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

/** Verify machine-to-machine ingest requests via Bearer secret plus Cloudflare Access JWT. */
export async function verifyIngestAuth(
  request: Request,
  env: Env,
): Promise<{ ok: true } | { ok: false; status: 403 | 500; error: string }> {
  const expectedSecret = env.INGEST_BEARER_TOKEN ?? "";
  const authHeader = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match) {
    return authFailure(403, "INGEST_MISSING_BEARER");
  }

  const secretValid = await timingSafeSecretEqual(match[1].trim(), expectedSecret);
  if (!secretValid) {
    return authFailure(403, "INGEST_INVALID_BEARER");
  }

  if (isLocalhostBypass(request, env)) {
    return { ok: true };
  }

  const jwt = request.headers.get("cf-access-jwt-assertion");
  if (!jwt) {
    return authFailure(403, "INGEST_MISSING_JWT");
  }

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim();
  if (!teamDomain) {
    return authFailure(500, "INGEST_MISSING_TEAM_DOMAIN");
  }

  const audience = env.CF_INGEST_ACCESS_AUD?.trim();
  if (!audience) {
    return authFailure(500, "INGEST_MISSING_AUD");
  }

  try {
    const jwks = getJwks(teamDomain);
    await jwtVerify(jwt, jwks, {
      issuer: `https://${teamDomain}`,
      audience,
    });
    return { ok: true };
  } catch {
    return authFailure(403, "INGEST_INVALID_JWT");
  }
}

/** Build a non-cacheable JSON response with baseline security headers. */
export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      "Permissions-Policy": "geolocation=(), camera=(), microphone=()",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      ...extraHeaders,
    },
  });
}

