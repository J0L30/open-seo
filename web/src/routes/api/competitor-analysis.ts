import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cacheableJson,
  chargeToolBudget,
  circuitStates,
  failureResponse,
  fetchFreeDomainPages,
  fetchFreeSerpResults,
  guardToolRequest,
  jsonResponse,
  readToolBody,
  normalizeDomain,
  readCached,
  serviceUnavailable,
  writeCached,
} from "@/lib/free-tools/server";
import { freeTools } from "@/lib/free-tools/tool-pages";

const TOOL = freeTools["competitor-analysis"];
const CACHE_TTL_SECONDS = 86_400;
const KEYWORD_LIMIT = 20;
const PAGE_LIMIT = 10;

const requestSchema = z.object({
  competitor: z.string().trim().min(1, "Enter a competitor domain").max(300),
  yourDomain: z.string().trim().max(300).optional(),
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

type OrganicMetrics = {
  organicTraffic: number | null;
  organicKeywords: number | null;
  trafficValue: number | null;
};

type GapRow = {
  keyword: string | null;
  searchVolume: number | null;
  difficulty: number | null;
  position: number | null;
  url: string | null;
  traffic: number | null;
};

type CompetitorAnalysis = {
  competitor: string;
  yourDomain: string | null;
  keywords: RankedKeywordRow[];
  totalKeywords: number | null;
  pages: RelevantPageRow[];
  totalPages: number | null;
  comparison: {
    competitor: OrganicMetrics;
    you: OrganicMetrics;
  } | null;
  gap: GapRow[] | null;
  gapFailed: boolean;
};

export const Route = createFileRoute("/api/competitor-analysis")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const correlationId =
          request.headers.get("x-request-id") ?? crypto.randomUUID();
        const log = (message: string, extra?: Record<string, unknown>) =>
          console.log(
            JSON.stringify({
              event: "free_tool",
              tool: TOOL.slug,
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

        const competitor = normalizeDomain(parsed.data.competitor);
        if (!competitor) {
          log("invalid_domain", { competitor: parsed.data.competitor });
          return jsonResponse(
            { error: "Enter a valid competitor domain, like example.com" },
            400,
          );
        }

        const yourInput = parsed.data.yourDomain?.trim();
        const yourDomain = yourInput ? normalizeDomain(yourInput) : null;
        if (yourInput && !yourDomain) {
          return jsonResponse(
            { error: "Enter a valid domain of your own, like example.com" },
            400,
          );
        }
        if (yourDomain && yourDomain === competitor) {
          return jsonResponse(
            { error: "Enter two different domains to compare" },
            400,
          );
        }

        const serpCircuit = circuitStates().find(
          (c) => c.source === "duckduckgo",
        );
        const ccCircuit = circuitStates().find(
          (c) => c.source === "commoncrawl",
        );
        if (serpCircuit?.state === "open" && ccCircuit?.state === "open") {
          log("circuit_open", { sources: ["duckduckgo", "commoncrawl"] });
          return serviceUnavailable(TOOL.slug);
        }

        const blocked = await guardToolRequest({
          tool: TOOL.slug,
          request,
          turnstileToken: parsed.data.turnstileToken,
        });
        if (blocked) return blocked;

        const cacheKey = `organic-v1|${competitor}|${yourDomain ?? "-"}`;
        const cached = await readCached<CompetitorAnalysis>(
          TOOL.slug,
          cacheKey,
        );
        if (cached) {
          return cached.ok
            ? cacheableJson(cached.data, CACHE_TTL_SECONDS)
            : failureResponse(cached.error);
        }

        // One paid-equivalent call replaced by free sources: `site:competitor`
        // surfaces the competitor's indexed pages; no traffic or gap data is
        // available without a paid SEO dataset.
        const overBudget = await chargeToolBudget({
          tool: TOOL.slug,
          request,
          calls: 1,
        });
        if (overBudget) return overBudget;

        try {
          log("calling_source", {
            source: "duckduckgo",
            query: `site:${competitor}`,
          });
          const results = await fetchFreeSerpResults(
            `site:${competitor}`,
            KEYWORD_LIMIT,
          );
          const keywords: RankedKeywordRow[] = results.map((result, index) => ({
            keyword: result.title ?? null,
            searchVolume: null,
            difficulty: null,
            position: index + 1,
            url: result.url,
          }));

          const pages: RelevantPageRow[] = results.map((result) => ({
            url: result.url,
            traffic: null,
            keywords: null,
          }));

          // Fall back to the Common Crawl index when the SERP returns nothing:
          // it lists crawled pages on the domain.
          let pageList = pages;
          if (pageList.length === 0 && ccCircuit?.state !== "open") {
            log("fallback_source", {
              source: "commoncrawl",
              domain: competitor,
            });
            const crawled = await fetchFreeDomainPages(competitor, PAGE_LIMIT);
            pageList = crawled.map((p) => ({
              url: p.url,
              traffic: null,
              keywords: null,
            }));
          }

          const result: CompetitorAnalysis = {
            competitor,
            yourDomain,
            keywords,
            totalKeywords: keywords.length ?? null,
            pages: pageList,
            totalPages: pageList.length ?? null,
            comparison: null,
            gap: null,
            gapFailed: false,
          };

          await writeCached(
            TOOL.slug,
            cacheKey,
            { ok: true, data: result },
            CACHE_TTL_SECONDS,
          );
          log("source_success", {
            source: "duckduckgo",
            keywordCount: keywords.length,
            pageCount: pageList.length,
          });
          return cacheableJson(result, CACHE_TTL_SECONDS);
        } catch (err) {
          log("source_failure", { error: String(err) });
          const message = "Competitor analysis failed. Please try again.";
          await writeCached(
            TOOL.slug,
            cacheKey,
            { ok: false, error: message },
            120,
          );
          return failureResponse(message);
        }
      },
    },
  },
});
