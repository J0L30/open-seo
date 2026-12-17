import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cacheableJson,
  chargeToolBudget,
  circuitStates,
  failureResponse,
  fetchFreeSerpResults,
  fetchSslLabs,
  fetchW3CValidator,
  guardToolRequest,
  jsonResponse,
  readToolBody,
  normalizeDomain,
  readCached,
  serviceUnavailable,
  writeCached,
} from "@/lib/free-tools/server";

const TOOL = "website-traffic-checker";
const CACHE_TTL_SECONDS = 86_400;
const ROW_LIMIT = 5;

const requestSchema = z.object({
  target: z.string().trim().min(1, "Enter a domain").max(300),
  compare: z.string().trim().max(300).optional(),
  turnstileToken: z.string().max(4096).optional(),
});

type RankedKeywordRow = {
  keyword: string | null;
  searchVolume: number | null;
  difficulty: number | null;
  position: number | null;
  url: string | null;
};

type RelevantPageRow = {
  url: string | null;
  traffic: number | null;
  keywords: number | null;
};

type DomainTraffic = {
  domain: string;
  organicTraffic: number | null;
  organicKeywords: number | null;
  trafficValue: number | null;
  sslGrade: string | null;
  htmlValid: boolean | null;
  topKeywords: RankedKeywordRow[];
  topPages: RelevantPageRow[];
  totalPages: number | null;
};

export const Route = createFileRoute("/api/website-traffic-checker")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const correlationId =
          request.headers.get("x-request-id") ?? crypto.randomUUID();
        const log = (message: string, extra?: Record<string, unknown>) =>
          console.log(
            JSON.stringify({
              event: "free_tool",
              tool: TOOL,
              correlationId,
              message,
              ...extra,
            }),
          );

        const body = await readToolBody(request);
        if (body instanceof Response) return body;
        const parsed = requestSchema.safeParse(body);
        if (!parsed.success) {
          log("invalid_request");
          return jsonResponse(
            { error: parsed.error.issues[0]?.message ?? "Invalid request" },
            400,
          );
        }

        const target = normalizeDomain(parsed.data.target);
        if (!target) {
          log("invalid_domain", { target: parsed.data.target });
          return jsonResponse(
            { error: "Enter a valid domain, like example.com" },
            400,
          );
        }

        const compareInput = parsed.data.compare?.trim();
        const compare = compareInput ? normalizeDomain(compareInput) : null;
        if (compareInput && !compare) {
          return jsonResponse(
            { error: "Enter a valid domain to compare, like example.com" },
            400,
          );
        }

        const serpCircuit = circuitStates().find(
          (c) => c.source === "duckduckgo",
        );
        const sslCircuit = circuitStates().find((c) => c.source === "ssllabs");
        const w3cCircuit = circuitStates().find(
          (c) => c.source === "w3c-validator",
        );
        if (
          serpCircuit?.state === "open" &&
          sslCircuit?.state === "open" &&
          w3cCircuit?.state === "open"
        ) {
          log("circuit_open", {
            sources: ["duckduckgo", "ssllabs", "w3c-validator"],
          });
          return serviceUnavailable(TOOL);
        }

        const blocked = await guardToolRequest({
          tool: TOOL,
          request,
          turnstileToken: parsed.data.turnstileToken,
        });
        if (blocked) return blocked;

        const domains =
          compare && compare !== target ? [target, compare] : [target];
        const cacheKeys = domains.map((domain) => `traffic-v1|${domain}`);
        const cachedEntries = await Promise.all(
          cacheKeys.map((key) => readCached<DomainTraffic>(TOOL, key)),
        );

        const failed = cachedEntries.find((entry) => entry && !entry.ok);
        if (failed && !failed.ok) return failureResponse(failed.error);

        const misses = domains.filter((_, index) => !cachedEntries[index]);
        // Reserve budget for each domain we actually need to fetch. A failed
        // fetch still consumes its reservation (abuse protection), but we
        // don't over-reserve for cache hits.
        const overBudget = await chargeToolBudget({
          tool: TOOL,
          request,
          calls: misses.length,
        });
        if (overBudget) return overBudget;

        try {
          const fetched = new Map<string, DomainTraffic>();
          await Promise.all(
            misses.map(async (domain) => {
              log("calling_source", {
                source: "duckduckgo",
                domain,
                query: `site:${domain}`,
              });
              const snapshot = await fetchDomainTraffic(domain);
              fetched.set(domain, snapshot);
              await writeCached(
                TOOL,
                `traffic-v1|${domain}`,
                { ok: true, data: snapshot },
                CACHE_TTL_SECONDS,
              );
              log("source_success", {
                source: "duckduckgo",
                domain,
                pageCount: snapshot.topPages.length,
              });
            }),
          );

          const results = domains.map((domain, index) => {
            const entry = cachedEntries[index];
            return entry?.ok ? entry.data : fetched.get(domain)!;
          });

          return cacheableJson(
            {
              primary: results[0],
              comparison: results[1] ?? null,
            },
            CACHE_TTL_SECONDS,
          );
        } catch (err) {
          log("source_failure", { error: String(err) });
          const message = "Traffic check failed. Please try again.";
          await Promise.all(
            misses.map((domain) =>
              writeCached(
                TOOL,
                `traffic-v1|${domain}`,
                { ok: false, error: message },
                120,
              ),
            ),
          );
          return failureResponse(message);
        }
      },
    },
  },
});

async function fetchDomainTraffic(domain: string): Promise<DomainTraffic> {
  // `site:domain` shows the pages a search engine has indexed: the closest
  // free equivalent to "top pages." Real traffic and keyword counts need a
  // paid SERP dataset, so they stay null.
  const [serpResults, sslResult, w3cResult] = await Promise.allSettled([
    fetchFreeSerpResults(`site:${domain}`, ROW_LIMIT),
    fetchSslLabs(domain),
    fetchW3CValidator(`https://${domain}`),
  ]);

  const results = serpResults.status === "fulfilled" ? serpResults.value : [];
  const topKeywords: Array<{
    keyword: string | null;
    searchVolume: number | null;
    difficulty: number | null;
    position: number | null;
    url: string | null;
  }> = results.map((result, index) => ({
    keyword: result.title ?? null,
    searchVolume: null,
    difficulty: null,
    position: index + 1,
    url: result.url,
  }));
  const topPages = results.map((result) => ({
    url: result.url,
    traffic: null,
    keywords: null,
  }));

  const sslGrade =
    sslResult.status === "fulfilled" && sslResult.value
      ? sslResult.value.grade
      : null;
  const htmlValid =
    w3cResult.status === "fulfilled" && w3cResult.value
      ? w3cResult.value.valid
      : null;

  return {
    domain,
    organicTraffic: null,
    organicKeywords: null,
    trafficValue: null,
    sslGrade,
    htmlValid,
    topKeywords,
    topPages,
    totalPages: topPages.length ?? null,
  };
}
