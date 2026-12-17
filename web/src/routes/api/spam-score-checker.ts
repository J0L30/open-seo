import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cacheableJson,
  chargeToolBudget,
  circuitStates,
  failureResponse,
  fetchFreeLinkingPages,
  guardToolRequest,
  jsonResponse,
  readToolBody,
  normalizeDomain,
  readCached,
  serviceUnavailable,
  writeCached,
} from "@/lib/free-tools/server";

const TOOL = "spam-score-checker";
const CACHE_TTL_SECONDS = 86_400;
const WORST_BACKLINKS_LIMIT = 10;

const requestSchema = z.object({
  target: z.string().trim().min(1, "Enter a domain").max(300),
  turnstileToken: z.string().max(4096).optional(),
});

type SpamCheck = {
  target: string;
  spamScore: number | null;
  targetSpamScore: number | null;
  rank: number | null;
  backlinks: number | null;
  referringDomains: number | null;
  worstBacklinks: Array<{
    domainFrom: string | null;
    urlFrom: string | null;
    anchor: string | null;
    dofollow: boolean | null;
    domainRank: number | null;
    spamScore: number | null;
  }>;
};

export const Route = createFileRoute("/api/spam-score-checker")({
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

        const domain = normalizeDomain(parsed.data.target);
        if (!domain) {
          log("invalid_domain", { target: parsed.data.target });
          return jsonResponse(
            { error: "Enter a valid domain, like example.com" },
            400,
          );
        }

        const ccCircuit = circuitStates().find(
          (c) => c.source === "commoncrawl",
        );
        if (ccCircuit?.state === "open") {
          log("circuit_open", { source: "commoncrawl" });
          return serviceUnavailable(TOOL);
        }

        const blocked = await guardToolRequest({
          tool: TOOL,
          request,
          turnstileToken: parsed.data.turnstileToken,
        });
        if (blocked) return blocked;

        const cached = await readCached<SpamCheck>(TOOL, domain);
        if (cached) {
          return cached.ok
            ? cacheableJson(cached.data, CACHE_TTL_SECONDS)
            : failureResponse(cached.error);
        }

        // Common Crawl is free: best-effort discovery of pages on other
        // domains that reference the target. A real spam score needs a link
        // graph with toxicity signals, which no free source provides, so the
        // score stays null and the worst links are what Common Crawl can see.
        const overBudget = await chargeToolBudget({
          tool: TOOL,
          request,
          calls: 1,
        });
        if (overBudget) return overBudget;

        try {
          log("calling_source", { source: "commoncrawl", target: domain });
          const linking = await fetchFreeLinkingPages(
            domain,
            WORST_BACKLINKS_LIMIT,
          );
          const worstBacklinks = linking.map((item) => ({
            domainFrom: item.domainFrom,
            urlFrom: item.url,
            anchor: null,
            dofollow: null,
            domainRank: null,
            spamScore: null,
          }));

          const result: SpamCheck = {
            target: domain,
            spamScore: null,
            targetSpamScore: null,
            rank: null,
            backlinks: null,
            referringDomains: null,
            worstBacklinks,
          };

          await writeCached(
            TOOL,
            domain,
            { ok: true, data: result },
            CACHE_TTL_SECONDS,
          );
          log("source_success", {
            source: "commoncrawl",
            linkCount: worstBacklinks.length,
          });
          return cacheableJson(result, CACHE_TTL_SECONDS);
        } catch (err) {
          log("source_failure", { source: "commoncrawl", error: String(err) });
          const message = "Spam score check failed. Please try again.";
          await writeCached(TOOL, domain, { ok: false, error: message }, 120);
          return failureResponse(message);
        }
      },
    },
  },
});
