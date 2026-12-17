import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cacheableJson,
  chargeToolBudget,
  circuitStates,
  failureResponse,
  fetchFreeLinkingPages,
  fetchScanMalware,
  fetchUrlhaus,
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
  urlhaus: { urlStatus: string | null; threat: string | null } | null;
  scanMalware: { malicious: boolean | null; score: number | null } | null;
  worstBacklinks: Array<{
    domainFrom: string | null;
    urlFrom: string | null;
    anchor: null;
    dofollow: null;
    domainRank: null;
    spamScore: null;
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
        const urlhausCircuit = circuitStates().find(
          (c) => c.source === "urlhaus",
        );
        const scanMalwareCircuit = circuitStates().find(
          (c) => c.source === "scanmalware",
        );
        if (
          ccCircuit?.state === "open" &&
          urlhausCircuit?.state === "open" &&
          scanMalwareCircuit?.state === "open"
        ) {
          log("circuit_open", {
            sources: ["commoncrawl", "urlhaus", "scanmalware"],
          });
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
          const [urlhausResult, scanMalwareResult] = await Promise.allSettled([
            urlhausCircuit?.state !== "open"
              ? fetchUrlhaus(`https://${domain}`).then((r) => r ?? null)
              : null,
            scanMalwareCircuit?.state !== "open"
              ? fetchScanMalware(`https://${domain}`).then((r) => r ?? null)
              : null,
          ]);

          const urlhaus =
            urlhausResult.status === "fulfilled" && urlhausResult.value
              ? {
                  urlStatus: urlhausResult.value.urlStatus,
                  threat: urlhausResult.value.threat,
                }
              : null;
          const scanMalware =
            scanMalwareResult.status === "fulfilled" && scanMalwareResult.value
              ? {
                  malicious: scanMalwareResult.value.malicious,
                  score: scanMalwareResult.value.score,
                }
              : null;

          // Derive a spam score from the free signals: URLhaus malicious
          // status, ScanMalware malicious flag/score. Null when no signal.
          let spamScore: number | null = null;
          if (urlhaus?.urlStatus === "malicious") spamScore = 100;
          else if (scanMalware?.malicious) spamScore = 75;
          else if (urlhaus?.threat) spamScore = 50;
          else if (scanMalware?.score != null && scanMalware.score > 50)
            spamScore = Math.round(scanMalware.score);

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
            spamScore,
            targetSpamScore: null,
            rank: null,
            backlinks: null,
            referringDomains: null,
            urlhaus,
            scanMalware,
            worstBacklinks,
          };

          await writeCached(
            TOOL,
            domain,
            { ok: true, data: result },
            CACHE_TTL_SECONDS,
          );
          log("source_success", {
            source: "spam-score",
            linkCount: worstBacklinks.length,
            spamScore,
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
