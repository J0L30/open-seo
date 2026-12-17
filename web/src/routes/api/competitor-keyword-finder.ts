import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cacheableJson,
  chargeToolBudget,
  circuitStates,
  failureResponse,
  fetchFreeSerpResults,
  guardToolRequest,
  jsonResponse,
  readToolBody,
  normalizeDomain,
  readCached,
  serviceUnavailable,
  writeCached,
} from "@/lib/free-tools/server";

const TOOL = "competitor-keyword-finder";
const TTL = 86_400;
const MAX_KEYWORDS = 20;

const requestSchema = z.object({
  target: z.string().trim().min(1).max(300),
  locationCode: z.number().int().optional(),
  turnstileToken: z.string().max(2048).optional(),
});

type RankedKeywordRow = {
  keyword: string | null;
  searchVolume: number | null;
  difficulty: number | null;
  position: number | null;
  url: string | null;
};

export const Route = createFileRoute("/api/competitor-keyword-finder")({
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
          return jsonResponse({ error: "Enter a valid domain" }, 400);
        }
        const value = normalizeDomain(parsed.data.target);
        if (!value) {
          log("invalid_domain", { target: parsed.data.target });
          return jsonResponse({ error: "Enter a valid domain" }, 400);
        }

        const serpCircuit = circuitStates().find(
          (c) => c.source === "duckduckgo",
        );
        if (serpCircuit?.state === "open") {
          log("circuit_open", { source: "duckduckgo" });
          return serviceUnavailable(TOOL);
        }

        const blocked = await guardToolRequest({
          tool: TOOL,
          request,
          turnstileToken: parsed.data.turnstileToken,
        });
        if (blocked) return blocked;
        const key = `site-v1|${value}`;
        const cached = await readCached<{
          target: string;
          keywords: RankedKeywordRow[];
        }>(TOOL, key);
        if (cached)
          return cached.ok
            ? cacheableJson(cached.data, TTL)
            : failureResponse(cached.error);
        const overBudget = await chargeToolBudget({
          tool: TOOL,
          request,
          calls: 1,
        });
        if (overBudget) return overBudget;
        try {
          log("calling_source", {
            source: "duckduckgo",
            query: `site:${value}`,
          });
          // `site:domain` surfaces the pages a search engine has indexed for
          // the competitor — their real, public footprint.
          const results = await fetchFreeSerpResults(
            `site:${value}`,
            MAX_KEYWORDS,
          );
          const keywords: RankedKeywordRow[] = results.map((result, index) => ({
            keyword: result.title ?? null,
            searchVolume: null,
            difficulty: null,
            position: index + 1,
            url: result.url,
          }));
          const result = { target: value, keywords };
          await writeCached(TOOL, key, { ok: true, data: result }, TTL);
          log("source_success", {
            source: "duckduckgo",
            keywordCount: keywords.length,
          });
          return cacheableJson(result, TTL);
        } catch (error) {
          log("source_failure", { source: "duckduckgo", error: String(error) });
          const message = "We couldn't load keywords. Please try again.";
          await writeCached(TOOL, key, { ok: false, error: message }, 120);
          return failureResponse(message);
        }
      },
    },
  },
});
