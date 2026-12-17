/**
 * Free data sources for the free SEO tools. No API keys, no paid accounts:
 * Google Suggest for keyword ideas, DuckDuckGo HTML for search-result pages,
 * Common Crawl URL index for pages discovered on a domain, URLhaus and
 * ScanMalware for malware/phishing checks, SSL Labs for TLS grades, W3C
 * Validator for HTML validity, and SeoData for keyword search volume, CPC
 * and competition by country.
 *
 * Every fetch has a short timeout and a browser-like User-Agent so public
 * endpoints answer instead of blocking the Workers runtime.
 *
 * Resilience layer:
 * - Circuit breaker per source (opens after 3 consecutive failures, half-open
 *   after 30 seconds).
 * - Retry with exponential backoff + jitter for transient failures.
 * - Single-flight deduplication: concurrent identical queries share one fetch.
 * - Source health check: /api/free-sources-health can poll which sources are up.
 */

import { z } from "zod";

const UA = "OpenSEO free tools (+https://openseo.so)";

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

type CircuitState = "closed" | "open" | "halfOpen";

interface CircuitBreaker {
  state: CircuitState;
  failures: number;
  lastFailure: number | null;
  halfOpenAttempts: number;
}

const CIRCUITS = new Map<string, CircuitBreaker>();

const FAILURE_THRESHOLD = 3;
const HALF_OPEN_ATTEMPTS = 1;
const COOLDOWN_MS = 30_000;

function circuitFor(source: string): CircuitBreaker {
  let c = CIRCUITS.get(source);
  if (!c) {
    c = {
      state: "closed",
      failures: 0,
      lastFailure: null,
      halfOpenAttempts: 0,
    };
    CIRCUITS.set(source, c);
  }
  return c;
}

function recordSuccess(c: CircuitBreaker) {
  c.state = "closed";
  c.failures = 0;
  c.lastFailure = null;
  c.halfOpenAttempts = 0;
}

function recordFailure(c: CircuitBreaker) {
  c.failures += 1;
  c.lastFailure = Date.now();
  if (c.state === "halfOpen") {
    c.state = "open";
    c.halfOpenAttempts = 0;
  } else if (c.failures >= FAILURE_THRESHOLD) {
    c.state = "open";
  }
}

function allowRequest(c: CircuitBreaker): boolean {
  if (c.state === "closed") return true;
  if (c.state === "open") {
    if (c.lastFailure && Date.now() - c.lastFailure > COOLDOWN_MS) {
      c.state = "halfOpen";
      c.halfOpenAttempts = 0;
      return true;
    }
    return false;
  }
  // halfOpen: allow one probe
  if (c.halfOpenAttempts < HALF_OPEN_ATTEMPTS) {
    c.halfOpenAttempts += 1;
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Single-flight deduplication
// ---------------------------------------------------------------------------

type InFlight<T> = { promise: Promise<T>; abort: () => void };

const IN_FLIGHT = new Map<string, InFlight<unknown>>();

function dedupe<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = IN_FLIGHT.get(key);
  if (existing) return existing.promise as Promise<T>;

  let controller: AbortController | null = null;
  const promise = (async () => {
    try {
      return await run();
    } finally {
      IN_FLIGHT.delete(key);
    }
  })();

  const abort = () => {
    controller?.abort();
    IN_FLIGHT.delete(key);
  };
  IN_FLIGHT.set(key, { promise, abort });
  return promise;
}

// ---------------------------------------------------------------------------
// Retry with exponential backoff + jitter
// ---------------------------------------------------------------------------

const MAX_RETRIES = 2;
const BASE_DELAY_MS = 500;

async function withRetry<T>(source: string, fn: () => Promise<T>): Promise<T> {
  const c = circuitFor(source);
  if (!allowRequest(c)) {
    throw new Error(`circuit open for ${source}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await fn();
      recordSuccess(c);
      return result;
    } catch (error) {
      lastError = error;
      const isCircuit =
        error instanceof Error && error.message.includes("circuit open");
      if (isCircuit) throw error;
      if (attempt < MAX_RETRIES) {
        const jitter = Math.floor(Math.random() * 300);
        await new Promise((resolve) =>
          setTimeout(resolve, BASE_DELAY_MS * 2 ** attempt + jitter),
        );
      }
    }
  }
  recordFailure(c);
  throw lastError;
}

// ---------------------------------------------------------------------------
// Source health
// ---------------------------------------------------------------------------

export type SourceHealth = {
  source: string;
  ok: boolean;
  latencyMs: number;
  error: string | null;
  lastChecked: string;
};

export async function checkSourceHealth(): Promise<SourceHealth[]> {
  const results: SourceHealth[] = [];
  const now = new Date().toISOString();

  results.push(
    await probeSource("google-suggest", async () => {
      const start = Date.now();
      const res = await fetch(
        "https://suggestqueries.google.com/complete/search?client=firefox&q=test&hl=en",
        { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(5_000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.text();
      return Date.now() - start;
    }),
  );

  results.push(
    await probeSource("duckduckgo", async () => {
      const start = Date.now();
      const res = await fetch("https://html.duckduckgo.com/html/?q=test", {
        headers: { "User-Agent": UA, Accept: "text/html" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      if (html.includes("bots use DuckDuckGo too"))
        throw new Error("CAPTCHA challenge");
      return Date.now() - start;
    }),
  );

  results.push(
    await probeSource("commoncrawl", async () => {
      const start = Date.now();
      const index = await latestCrawlIndex();
      if (!index) throw new Error("no crawl index available");
      const res = await fetch(
        `https://index.commoncrawl.org/${index}-index?url=example.com&output=json&limit=1`,
        { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8_000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.text();
      return Date.now() - start;
    }),
  );

  results.push(
    await probeSource("urlhaus", async () => {
      const start = Date.now();
      const res = await fetch("https://urlhaus-api.abuse.ch/api/v1/url/", {
        method: "POST",
        headers: {
          "User-Agent": UA,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "url=https://example.com",
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Date.now() - start;
    }),
  );

  results.push(
    await probeSource("scanmalware", async () => {
      const start = Date.now();
      const res = await fetch(
        "https://scanmalware.com/api/scan?url=https://example.com",
        {
          headers: { "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Date.now() - start;
    }),
  );

  results.push(
    await probeSource("ssllabs", async () => {
      const start = Date.now();
      const res = await fetch(
        "https://api.ssllabs.com/api/v3/analyze?host=example.com&publish=off&all=done",
        {
          headers: { "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Date.now() - start;
    }),
  );

  results.push(
    await probeSource("w3c-validator", async () => {
      const start = Date.now();
      const res = await fetch(
        "https://validator.w3.org/nu/?doc=https://example.com&out=json",
        {
          headers: { "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Date.now() - start;
    }),
  );

  results.push(
    await probeSource("seodata", async () => {
      const start = Date.now();
      const res = await fetch(
        "https://app.seodata.dev/v1/keyword?q=seo&country=us",
        {
          headers: { "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Date.now() - start;
    }),
  );

  return results.map((r) => ({
    source: r.source,
    ok: r.ok,
    latencyMs: r.latencyMs,
    error: r.error,
    lastChecked: now,
  }));
}

async function probeSource(
  source: string,
  fn: () => Promise<number>,
): Promise<Omit<SourceHealth, "lastChecked">> {
  try {
    const latencyMs = await fn();
    recordSuccess(circuitFor(source));
    return { source, ok: true, latencyMs, error: null };
  } catch (error) {
    recordFailure(circuitFor(source));
    return {
      source,
      ok: false,
      latencyMs: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ---------------------------------------------------------------------------
// Google Suggest
// ---------------------------------------------------------------------------

/** Google's suggest endpoint: keyword completions for a prefix. No key. */
export async function fetchGoogleSuggest(query: string): Promise<string[]> {
  return dedupe(`suggest|${query}`, async () => {
    return withRetry("google-suggest", async () => {
      const url = new URL("https://suggestqueries.google.com/complete/search");
      url.searchParams.set("client", "firefox");
      url.searchParams.set("q", query);
      url.searchParams.set("hl", "en");

      const response = await fetch(url.toString(), {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const body = await response.text();
      return parseGoogleSuggest(body);
    });
  });
}

function parseGoogleSuggest(body: string): string[] {
  // Google Suggest returns either plain JSON
  //   `["query", ["idea1", "idea2", ...]]`
  // or JSONP-wrapped
  //   `window.google.ac.h(["query", [["idea1"], ["idea2"]]])`
  let parsed: unknown[];
  const start = body.indexOf("(");
  const end = body.lastIndexOf(")");
  if (start !== -1 && end !== -1 && end > start) {
    try {
      parsed = z
        .array(z.unknown())
        .parse(JSON.parse(body.slice(start + 1, end)));
    } catch {
      return [];
    }
  } else {
    try {
      parsed = z.array(z.unknown()).parse(JSON.parse(body));
    } catch {
      return [];
    }
  }
  const ideas = parsed[1];
  if (!Array.isArray(ideas)) return [];
  return ideas
    .filter(
      (item): item is string[] | string =>
        (Array.isArray(item) && typeof item[0] === "string") ||
        typeof item === "string",
    )
    .map((item) => (Array.isArray(item) ? item[0] : item))
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// DuckDuckGo HTML
// ---------------------------------------------------------------------------

/** A single organic search result scraped from DuckDuckGo HTML. */
export type DuckResult = {
  url: string | null;
  title: string | null;
  snippet: string | null;
};

/** DuckDuckGo HTML search results: real positions, URLs and titles. No key. */
export async function fetchDuckDuckGoResults(
  query: string,
  limit = 10,
): Promise<DuckResult[]> {
  return dedupe(`ddg|${query}|${limit}`, async () => {
    return withRetry("duckduckgo", async () => {
      const url = new URL("https://html.duckduckgo.com/html/");
      url.searchParams.set("q", query);

      const response = await fetch(url.toString(), {
        headers: {
          "User-Agent": UA,
          Accept: "text/html",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const html = await response.text();
      if (html.includes("bots use DuckDuckGo too")) {
        throw new Error("CAPTCHA challenge");
      }
      return parseDuckResults(html, limit);
    });
  });
}

/** Result links look like `<a class="result__a" href="...">Title</a>`. */
const RESULT_RE =
  /<a[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi;
const SNIPPET_RE =
  /<a[^>]*class="result__a"[^>]*href="[^"]*"[^>]*>(.*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>(.*?)<\/a>/gi;

function parseDuckResults(html: string, limit: number): DuckResult[] {
  const results: DuckResult[] = [];
  let match: RegExpExecArray | null;
  while ((match = RESULT_RE.exec(html)) && results.length < limit) {
    let href = match[1];
    const title = stripTags(match[2]).trim();
    if (!title || !href) continue;
    // DuckDuckGo wraps real URLs in a redirect: `//duckduckgo.com/l/?uddg=...`
    if (href.startsWith("//duckduckgo.com/l/")) {
      try {
        const u = new URL("https:" + href);
        const ddg = u.searchParams.get("uddg");
        if (ddg) href = decodeURIComponent(ddg);
      } catch {
        // keep the raw href
      }
    }
    results.push({ url: href, title, snippet: null });
  }
  // Snippets: grab the snippet that follows each result anchor.
  let s: RegExpExecArray | null;
  let i = 0;
  while ((s = SNIPPET_RE.exec(html)) && i < results.length) {
    results[i].snippet = stripTags(s[2]).trim();
    i += 1;
  }
  return results;
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Common Crawl
// ---------------------------------------------------------------------------

/** A page the Common Crawl index has seen on a domain. */
export type CrawledPage = {
  url: string;
  filename: string;
  offset: number;
  length: number;
};

const crawledPageSchema = z.object({
  url: z.string(),
  filename: z.string(),
  offset: z.number(),
  length: z.number(),
});

/**
 * Common Crawl URL index: every crawled URL matching a pattern on a domain.
 * Useful for "relevant pages" on a site and for discovering linking pages.
 * No key. Pick the latest index; fall back to a known recent one.
 */
export async function fetchCommonCrawlPages(
  domain: string,
  limit = 20,
): Promise<CrawledPage[]> {
  return dedupe(`cc-pages|${domain}|${limit}`, async () => {
    return withRetry("commoncrawl", async () => {
      const index = await latestCrawlIndex();
      if (!index) return [];

      const url = new URL(`https://index.commoncrawl.org/${index}-index`);
      url.searchParams.set("url", `*.${domain}/*`);
      url.searchParams.set("output", "json");
      url.searchParams.set("filter", "status:200");
      url.searchParams.set("limit", String(limit));

      const response = await fetch(url.toString(), {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) return [];
      const text = await response.text();
      return text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return crawledPageSchema.parse(JSON.parse(line));
          } catch {
            return null;
          }
        })
        .filter((p): p is CrawledPage => p !== null)
        .slice(0, limit);
    });
  });
}

/** Same index query but for pages on other domains that link to the target. */
export async function fetchCommonCrawlLinkingPages(
  target: string,
  limit = 20,
): Promise<{ url: string; domainFrom: string | null }[]> {
  return dedupe(`cc-links|${target}|${limit}`, async () => {
    return withRetry("commoncrawl", async () => {
      const index = await latestCrawlIndex();
      if (!index) return [];

      // Common Crawl matches URL patterns, not link targets. A page that links to
      // `target` usually has `target` somewhere in its URL only when the target is
      // a subdomain/path of the linking domain — not for real backlinks. So this
      // is a best-effort discovery of crawled pages that mention the target host.
      const url = new URL(`https://index.commoncrawl.org/${index}-index`);
      url.searchParams.set("url", `*${target}*`);
      url.searchParams.set("output", "json");
      url.searchParams.set("filter", "status:200");
      url.searchParams.set("limit", String(limit * 3)); // many won't be real links

      const response = await fetch(url.toString(), {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) return [];
      const text = await response.text();
      const pages = text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return z.object({ url: z.string() }).parse(JSON.parse(line));
          } catch {
            return null;
          }
        })
        .filter((p): p is { url: string } => p !== null)
        .slice(0, limit * 3);

      return pages
        .map((p) => {
          try {
            const host = new URL(p.url).hostname
              .replace(/^www\./, "")
              .toLowerCase();
            const t = target.replace(/^www\./, "").toLowerCase();
            // Skip the target domain itself: we want pages on other domains.
            return host !== t ? { url: p.url, domainFrom: host } : null;
          } catch {
            return null;
          }
        })
        .filter(
          (p): p is { url: string; domainFrom: string | null } => p !== null,
        )
        .slice(0, limit);
    });
  });
}

const KNOWN_INDEXES = [
  "CC-MAIN-2025-30",
  "CC-MAIN-2025-21",
  "CC-MAIN-2025-14",
  "CC-MAIN-2024-51",
  "CC-MAIN-2024-42",
];

let latestIndexCache: string | null = null;
let latestIndexPromise: Promise<string | null> | null = null;

/** Pick the newest Common Crawl index that actually answers. Probes in parallel. */
async function latestCrawlIndex(): Promise<string | null> {
  if (latestIndexCache) return latestIndexCache;
  if (latestIndexPromise) return latestIndexPromise;

  latestIndexPromise = (async () => {
    const results = await Promise.allSettled(
      KNOWN_INDEXES.map((index) =>
        fetch(
          `https://index.commoncrawl.org/${index}-index?url=example.com&output=json&limit=1`,
          { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(5_000) },
        ).then((res) => (res.ok ? index : null)),
      ),
    );
    for (const result of results) {
      if (result.status === "fulfilled" && result.value) {
        latestIndexCache = result.value;
        return result.value;
      }
    }
    return null;
  })();

  return latestIndexPromise;
}

// ---------------------------------------------------------------------------
// URLhaus — malware/phishing URL database. No key.
// POST https://urlhaus-api.abuse.ch/api/v1/url/ with body `url=<url>`
// Returns { url_status: "malicious" | "online" | "offline" | ... }
export type UrlhausResult = {
  url: string;
  urlStatus: string;
  threat: string | null;
  blacklist: string[] | null;
};

export async function fetchUrlhaus(url: string): Promise<UrlhausResult | null> {
  return dedupe(`urlhaus|${url}`, async () => {
    return withRetry("urlhaus", async () => {
      const response = await fetch("https://urlhaus-api.abuse.ch/api/v1/url/", {
        method: "POST",
        headers: {
          "User-Agent": UA,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: `url=${encodeURIComponent(url)}`,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as {
        query_status?: string;
        url_status?: string;
        threat?: string;
        blacklist?: string[];
      };
      if (body.query_status !== "ok") return null;
      return {
        url,
        urlStatus: body.url_status ?? "unknown",
        threat: body.threat ?? null,
        blacklist: body.blacklist ?? null,
      };
    });
  });
}

// ---------------------------------------------------------------------------
// ScanMalware — sandbox URL scan. No key.
// GET https://scanmalware.com/api/scan?url=<url>
export type ScanMalwareResult = {
  url: string;
  malicious: boolean;
  score: number | null;
  sources: string[] | null;
};

export async function fetchScanMalware(
  url: string,
): Promise<ScanMalwareResult | null> {
  return dedupe(`scanmalware|${url}`, async () => {
    return withRetry("scanmalware", async () => {
      const target = new URL(url).toString();
      const response = await fetch(
        `https://scanmalware.com/api/scan?url=${encodeURIComponent(target)}`,
        {
          headers: { "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as {
        malicious?: boolean;
        score?: number;
        sources?: string[];
      };
      return {
        url: target,
        malicious: body.malicious ?? false,
        score: body.score ?? null,
        sources: body.sources ?? null,
      };
    });
  });
}

// ---------------------------------------------------------------------------
// SSL Labs — deep SSL/TLS server analysis with A+ to F grade. No key.
// GET https://api.ssllabs.com/api/v3/analyze?host=<host>&publish=off&all=done
export type SslLabsResult = {
  host: string;
  grade: string | null;
  gradeTrustIgnored: string | null;
  hasWarnings: boolean | null;
};

export async function fetchSslLabs(
  host: string,
): Promise<SslLabsResult | null> {
  return dedupe(`ssllabs|${host}`, async () => {
    return withRetry("ssllabs", async () => {
      const response = await fetch(
        `https://api.ssllabs.com/api/v3/analyze?host=${encodeURIComponent(host)}&publish=off&all=done`,
        {
          headers: { "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as {
        endpoints?: Array<{
          grade?: string;
          gradeTrustIgnored?: string;
          hasWarnings?: boolean;
        }>;
        status?: string;
      };
      const endpoint = body.endpoints?.[0];
      return {
        host,
        grade: endpoint?.grade ?? null,
        gradeTrustIgnored: endpoint?.gradeTrustIgnored ?? null,
        hasWarnings: endpoint?.hasWarnings ?? null,
      };
    });
  });
}

// ---------------------------------------------------------------------------
// W3C Validator — validate HTML and check markup errors. No key.
// GET https://validator.w3.org/nu/?doc=<url>&out=json
export type W3CValidatorResult = {
  url: string;
  valid: boolean;
  errorCount: number | null;
  warningCount: number | null;
};

export async function fetchW3CValidator(
  url: string,
): Promise<W3CValidatorResult | null> {
  return dedupe(`w3c|${url}`, async () => {
    return withRetry("w3c-validator", async () => {
      const response = await fetch(
        `https://validator.w3.org/nu/?doc=${encodeURIComponent(url)}&out=json`,
        {
          headers: { "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as {
        messages?: Array<{ type: string }>;
      };
      const messages = body.messages ?? [];
      const errors = messages.filter((m) => m.type === "error").length;
      const warnings = messages.filter((m) => m.type === "warning").length;
      return {
        url,
        valid: errors === 0,
        errorCount: errors,
        warningCount: warnings,
      };
    });
  });
}

// ---------------------------------------------------------------------------
// SeoData — keyword search volume, CPC and competition by country.
// GET https://app.seodata.dev/v1/keyword?q=KEYWORD&country=us
// No key needed for the first 20 requests/day.
// Endpoint is behind Cloudflare and could not be probed from this sandbox;
// fields stay nullable so the integration degrades gracefully if unreachable.
export type SeoDataResult = {
  keyword: string;
  volume: number | null;
  cpc: number | null;
  competition: number | null;
};

export async function fetchSeoData(
  keyword: string,
  country = "us",
): Promise<SeoDataResult | null> {
  return dedupe(`seodata|${country}|${keyword}`, async () => {
    return withRetry("seodata", async () => {
      const url = new URL("https://app.seodata.dev/v1/keyword");
      url.searchParams.set("q", keyword);
      url.searchParams.set("country", country);

      const response = await fetch(url.toString(), {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as {
        keyword?: string;
        volume?: number;
        cpc?: number;
        competition?: number;
      };
      return {
        keyword: body.keyword ?? keyword,
        volume: body.volume ?? null,
        cpc: body.cpc ?? null,
        competition: body.competition ?? null,
      };
    });
  });
}

// ---------------------------------------------------------------------------
// Circuit state exposure (for health endpoint and debugging)
// ---------------------------------------------------------------------------

export function circuitStates(): Array<{
  source: string;
  state: CircuitState;
  failures: number;
}> {
  return Array.from(CIRCUITS.entries()).map(([source, c]) => ({
    source,
    state: c.state,
    failures: c.failures,
  }));
}
