import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cacheableJson,
  chargeToolBudget,
  circuitStates,
  failureResponse,
  fetchFreeKeywordIdeas,
  fetchSeoData,
  guardToolRequest,
  jsonResponse,
  readToolBody,
  readCached,
  serviceUnavailable,
  writeCached,
} from "@/lib/free-tools/server";

const TOOL = "keyword-generator";
const TTL = 86_400;
const MAX_KEYWORDS = 20;

const requestSchema = z.object({
  keyword: z.string().trim().min(1).max(100),
  locationCode: z.number().int().optional(),
  turnstileToken: z.string().max(2048).optional(),
});

type KeywordIdea = {
  keyword: string;
  searchVolume: number | null;
  difficulty: number | null;
};

export const Route = createFileRoute("/api/keyword-generator")({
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
          return jsonResponse({ error: "Enter a valid topic" }, 400);
        }
        const value = parsed.data.keyword.toLowerCase().replace(/\s+/g, " ");

        // Fail fast if the Google Suggest circuit is open: don't spend budget
        // or user time on a source we know is down.
        const suggestCircuit = circuitStates().find(
          (c) => c.source === "google-suggest",
        );
        const seodataCircuit = circuitStates().find(
          (c) => c.source === "seodata",
        );
        if (
          suggestCircuit?.state === "open" &&
          seodataCircuit?.state === "open"
        ) {
          log("circuit_open", { sources: ["google-suggest", "seodata"] });
          return serviceUnavailable(TOOL);
        }

        const blocked = await guardToolRequest({
          tool: TOOL,
          request,
          turnstileToken: parsed.data.turnstileToken,
        });
        if (blocked) return blocked;

        const key = `suggest-v1|${value}`;
        const cached = await readCached<{
          keyword: string;
          keywords: KeywordIdea[];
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
          log("calling_source", { source: "google-suggest" });
          const ideas = await fetchFreeKeywordIdeas(value);

          // SeoData gives search volume, CPC and competition per keyword.
          // Difficulty isn't published by any free source, so it stays null.
          const keywordEntries = await Promise.allSettled(
            ideas.slice(0, MAX_KEYWORDS).map((keyword) =>
              seodataCircuit?.state !== "open"
                ? fetchSeoData(keyword).then((r) => ({
                    keyword,
                    searchVolume: r?.volume ?? null,
                    difficulty: null,
                  }))
                : Promise.resolve({
                    keyword,
                    searchVolume: null,
                    difficulty: null,
                  }),
            ),
          );

          const keywords: KeywordIdea[] = [];
          for (const entry of keywordEntries) {
            if (entry.status === "fulfilled") {
              keywords.push(entry.value);
            }
          }

          const result = { keyword: value, keywords };
          await writeCached(TOOL, key, { ok: true, data: result }, TTL);
          log("source_success", {
            source: "google-suggest",
            keywordCount: keywords.length,
          });
          return cacheableJson(result, TTL);
        } catch (error) {
          log("source_failure", {
            source: "google-suggest",
            error: String(error),
          });
          const message = "We couldn't load keywords. Please try again.";
          await writeCached(TOOL, key, { ok: false, error: message }, 120);
          return failureResponse(message);
        }
      },
    },
  },
});
