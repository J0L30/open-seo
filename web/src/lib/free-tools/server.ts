import { env } from "cloudflare:workers";
import { z } from "zod";
import { toolCallCeilingsPerDay } from "@/lib/free-tools/spend";
import type {
  FreeToolBudget,
  BudgetReservation,
} from "@/lib/free-tools/budget";
import type { FreeToolSlug } from "@/lib/free-tools/tool-pages";
import {
  checkSourceHealth,
  circuitStates,
  fetchCommonCrawlLinkingPages,
  fetchCommonCrawlPages,
  fetchDuckDuckGoResults,
  fetchGoogleSuggest,
  fetchScanMalware,
  fetchSeoData,
  fetchSslLabs,
  fetchUrlhaus,
  fetchW3CValidator,
} from "@/lib/free-tools/free-fetch";

/** Every free tool shares the same per-visitor rate limiter. */
type RateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

type Bindings = {
  TURNSTILE_SECRET_KEY?: string;
  FREE_TOOL_RATE_LIMIT?: RateLimiter;
  FREE_TOOL_BUDGET?: DurableObjectNamespace<FreeToolBudget>;
};

function bindings(): Bindings {
  return env as unknown as Bindings;
}

export function normalizeDomain(input: string): string | null {
  let hostname: string;
  try {
    hostname = new URL(input.includes("://") ? input : `https://${input}`)
      .hostname;
  } catch {
    return null;
  }
  const domain = hostname.replace(/^www\./, "").toLowerCase();
  const isValid =
    /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(
      domain,
    );
  return isValid ? domain : null;
}

export function jsonResponse(
  data: unknown,
  status = 200,
  headers?: HeadersInit,
) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      ...headers,
    },
  });
}

export function cacheableJson(data: unknown, maxAgeSeconds: number) {
  return jsonResponse(data, 200, {
    "Cache-Control": `public, max-age=${maxAgeSeconds}`,
  });
}

/** Shared 502 shape. Short max-age so a failing target isn't retried in a loop. */
export function failureResponse(message: string) {
  return jsonResponse({ error: message }, 502, {
    "Cache-Control": "public, max-age=120",
  });
}

export function serviceUnavailable(tool: string) {
  console.error(`Free data source failed for ${tool}`);
  return jsonResponse({ error: "Service temporarily unavailable" }, 503);
}

/** Keyword ideas from Google Suggest: free, no account. */
async function fetchFreeKeywordIdeas(query: string): Promise<string[]> {
  return fetchGoogleSuggest(query);
}

/** Organic search results scraped from DuckDuckGo HTML: free, no account. */
async function fetchFreeSerpResults(
  query: string,
  limit = 10,
): Promise<Array<{ url: string | null; title: string | null }>> {
  const results = await fetchDuckDuckGoResults(query, limit);
  return results.map((r) => ({ url: r.url, title: r.title }));
}

/** Crawled pages on a domain from Common Crawl: free, no account. */
async function fetchFreeDomainPages(
  domain: string,
  limit = 20,
): Promise<Array<{ url: string }>> {
  return fetchCommonCrawlPages(domain, limit);
}

/** Crawled pages on other domains that may link to the target: free, no account. */
async function fetchFreeLinkingPages(
  target: string,
  limit = 20,
): Promise<Array<{ url: string; domainFrom: string | null }>> {
  return fetchCommonCrawlLinkingPages(target, limit);
}

const UNAVAILABLE = "This tool is temporarily unavailable. Please try again.";
const turnstileResultSchema = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  action: z.string().optional(),
});

/** Bound the bytes read, including requests without Content-Length. */
export async function readToolBody(
  request: Request,
): Promise<unknown | Response> {
  if (
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    return jsonResponse({ error: "Send a JSON request" }, 415);
  }
  const reader = request.body?.getReader();
  if (!reader) return jsonResponse({ error: "Invalid request" }, 400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) {
        await reader.cancel();
        return jsonResponse({ error: "Request is too large" }, 413);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return jsonResponse({ error: "Invalid JSON request" }, 400);
  } finally {
    reader.releaseLock();
  }
}

/** Why a tool request was turned away before it reached the tool. */
export enum ToolGuard {
  CrossSite = "cross_site",
  RateLimited = "rate_limited",
  NotHuman = "not_human",
  /** Protection is missing or didn't answer. Never fail open. */
  Unavailable = "unavailable",
}

/**
 * Checks that a request is from a person on a site allowed to send it: its
 * origin, the per-visitor rate limit, then Turnstile. Answers with the
 * hostname Turnstile says the widget was solved on, or why it is refused.
 *
 * `partnerOrigins` are other sites whose forms may submit to this tool. They
 * are trusted for nothing else: the token must be for the same site the
 * request says it came from, and every later limit applies as usual.
 *
 * Production protection must be present; development bypass is build-time only.
 */
export async function verifyToolRequest(input: {
  tool: string;
  request: Request;
  turnstileToken?: string;
  partnerOrigins?: string[];
}): Promise<{ host: string } | { refused: ToolGuard }> {
  const { TURNSTILE_SECRET_KEY, FREE_TOOL_RATE_LIMIT } = bindings();
  const url = new URL(input.request.url);
  const allowed = [url.origin, ...(input.partnerOrigins ?? [])];
  const origin = input.request.headers.get("origin");
  if (origin && !allowed.includes(origin))
    return { refused: ToolGuard.CrossSite };
  const ip = input.request.headers.get("cf-connecting-ip");
  const secret = TURNSTILE_SECRET_KEY?.trim();
  if (
    !import.meta.env.DEV &&
    (!secret || /^[123]x0+/.test(secret) || !FREE_TOOL_RATE_LIMIT || !ip)
  ) {
    console.error(`Missing production abuse protection for ${input.tool}`);
    return { refused: ToolGuard.Unavailable };
  }
  // Across all tools, before Siteverify, so switching tools cannot reset the
  // allowance and invalid tokens cannot flood the verification service.
  if (FREE_TOOL_RATE_LIMIT) {
    try {
      const { success } = await FREE_TOOL_RATE_LIMIT.limit({
        key: `free-tools:${ip ?? "local"}`,
      });
      if (!success) return { refused: ToolGuard.RateLimited };
    } catch {
      return { refused: ToolGuard.Unavailable };
    }
  }
  const claimed = new URL(origin ?? url.origin).hostname;
  if (!secret && import.meta.env.DEV) return { host: claimed };
  if (!input.turnstileToken || input.turnstileToken.length > 2048)
    return { refused: ToolGuard.NotHuman };
  try {
    const body = new URLSearchParams({
      secret: secret!,
      response: input.turnstileToken,
    });
    if (ip) body.set("remoteip", ip);
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body,
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) return { refused: ToolGuard.Unavailable };
    const result = turnstileResultSchema.safeParse(await response.json());
    const host = result.success ? result.data.hostname : undefined;
    if (
      !result.success ||
      !result.data.success ||
      result.data.action !== "free_tool" ||
      !host ||
      !allowed.some((site) => new URL(site).hostname === host) ||
      // A token solved on one allowed site can't be spent from another.
      (origin !== null && host !== claimed)
    ) {
      return { refused: ToolGuard.NotHuman };
    }
    return { host };
  } catch {
    return { refused: ToolGuard.Unavailable };
  }
}

/** verifyToolRequest for this site's own tools, as the response to send when it refuses. */
export async function guardToolRequest(input: {
  tool: string;
  request: Request;
  turnstileToken?: string;
}): Promise<Response | null> {
  const verified = await verifyToolRequest(input);
  if (!("refused" in verified)) return null;
  switch (verified.refused) {
    case ToolGuard.CrossSite:
      return jsonResponse(
        { error: "Cross-site submissions are not allowed" },
        403,
      );
    case ToolGuard.RateLimited:
      return jsonResponse(
        { error: "Too many checks. Try again in a minute." },
        429,
        { "Retry-After": "60" },
      );
    case ToolGuard.NotHuman:
      return jsonResponse(
        { error: "Human verification failed. Refresh the page and try again." },
        403,
      );
    case ToolGuard.Unavailable:
      return jsonResponse({ error: UNAVAILABLE }, 503);
  }
}

/** Reserve the entire uncached run before the first paid call. Never fail open. */
export async function chargeToolBudget(input: {
  tool: FreeToolSlug;
  request: Request;
  calls: number;
}): Promise<Response | null> {
  const ceiling = toolCallCeilingsPerDay[input.tool];
  if (ceiling === null || input.calls <= 0) return null;
  const namespace = bindings().FREE_TOOL_BUDGET;
  if (!namespace) return jsonResponse({ error: UNAVAILABLE }, 503);
  try {
    const day = new Date().toISOString().slice(0, 10);
    const ip = input.request.headers.get("cf-connecting-ip") ?? "local";
    // Date-scoped hash avoids storing raw IPs; it is not an anonymity guarantee.
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${day}:${ip}`),
    );
    const visitor = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const decision = await namespace.getByName(day).reserve({
      tool: input.tool as BudgetReservation["tool"],
      calls: input.calls,
      visitor,
      day,
    });
    if (decision === "allowed") return null;
    const message =
      decision === "visitor"
        ? "You've hit today's free limit. Sign up for the full workspace."
        : "This free tool has reached today's limit. Try again tomorrow, or sign up for OpenSEO to keep researching.";
    return jsonResponse({ error: message }, 429);
  } catch (err) {
    console.error(`Free tool budget unavailable (${input.tool}):`, err);
    return jsonResponse({ error: UNAVAILABLE }, 503);
  }
}

// ---------------------------------------------------------------------------
// Per-key result cache (Cloudflare Cache API, per colo). Stores parsed results
// and short-lived failures so repeated lookups avoid another provider call.
// ---------------------------------------------------------------------------

type CachedEnvelope<T> = { ok: true; data: T } | { ok: false; error: string };

function cacheStore(): Cache | null {
  try {
    return (caches as unknown as { default: Cache })?.default ?? null;
  } catch {
    return null;
  }
}

function cacheHost(): string {
  const url = new URL(env.FREE_TOOL_API_HOST ?? "https://openseo.so");
  return url.origin;
}

function cacheRequest(tool: string, key: string): Request {
  return new Request(`${cacheHost()}/api/${tool}/${encodeURIComponent(key)}`);
}

export async function readCached<T>(
  tool: string,
  key: string,
): Promise<CachedEnvelope<T> | null> {
  const store = cacheStore();
  if (!store) return null;
  const hit = await store.match(cacheRequest(tool, key));
  if (!hit) return null;
  return (await hit.json().catch(() => null)) as CachedEnvelope<T> | null;
}

export async function writeCached(
  tool: string,
  key: string,
  envelope: CachedEnvelope<unknown>,
  ttlSeconds: number,
): Promise<void> {
  const store = cacheStore();
  if (!store) return;
  const body = jsonResponse(envelope, 200, {
    "Cache-Control": `public, max-age=${ttlSeconds}`,
  });
  await store.put(cacheRequest(tool, key), body).catch((err) => {
    console.warn(`Cache write failed for ${tool}:${key}`, err);
  });
}

// ---------------------------------------------------------------------------
// Free data sources: Google Suggest, DuckDuckGo HTML, Common Crawl index.
// No API keys, no paid accounts. See free-fetch.ts.
// ---------------------------------------------------------------------------

export {
  fetchFreeDomainPages,
  fetchFreeKeywordIdeas,
  fetchFreeLinkingPages,
  fetchFreeSerpResults,
  fetchScanMalware,
  fetchSeoData,
  fetchSslLabs,
  fetchUrlhaus,
  fetchW3CValidator,
  checkSourceHealth,
  circuitStates,
};
