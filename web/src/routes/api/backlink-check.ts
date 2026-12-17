import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cacheableJson,
  chargeToolBudget,
  circuitStates,
  failureResponse,
  fetchFreeLinkingPages,
  fetchUrlhaus,
  guardToolRequest,
  jsonResponse,
  readToolBody,
  normalizeDomain,
  readCached,
  serviceUnavailable,
  writeCached,
} from "@/lib/free-tools/server";

const TOOL = "backlink-checker";
const CACHE_TTL_SECONDS = 86_400;
const TOP_BACKLINKS_LIMIT = 15;

const requestSchema = z.object({
  target: z.string().trim().min(1, "Enter a domain").max(300),
  turnstileToken: z.string().max(4096).optional(),
});

type BacklinkCheck = {
  target: string;
  summary: {
    rank: number | null;
    backlinks: number | null;
    referringDomains: number | null;
    brokenBacklinks: number | null;
  };
  urlhaus: { urlStatus: string | null; threat: string | null } | null;
  topBacklinks: Array<{
    domainFrom: string | null;
    urlFrom: string | null;
    urlTo: string | null;
    pageTitle: string | null;
    anchor: string | null;
    dofollow: boolean | null;
    domainRank: number | null;
  }>;
};

export const Route = createFileRoute("/api/backlink-check")({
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
        if (ccCircuit?.state === "open" && urlhausCircuit?.state === "open") {
          log("circuit_open", { sources: ["commoncrawl", "urlhaus"] });
          return serviceUnavailable(TOOL);
        }

        const blocked = await guardToolRequest({
          tool: TOOL,
          request,
          turnstileToken: parsed.data.turnstileToken,
        });
        if (blocked) return blocked;

        const cached = await readCached<BacklinkCheck>(TOOL, domain);
        if (cached) {
          return cached.ok
            ? cacheableJson(cached.data, CACHE_TTL_SECONDS)
            : failureResponse(cached.error);
        }

        // Common Crawl is free and needs no key: it can surface crawled pages
        // on other domains that reference the target. A true link graph needs
        // a paid index, so summary metrics stay null here.
        const overBudget = await chargeToolBudget({
          tool: TOOL,
          request,
          calls: 1,
        });
        if (overBudget) return overBudget;

        try {
          const urlhaus =
            urlhausCircuit?.state !== "open"
              ? await fetchUrlhaus(`https://${domain}`)
              : null;

          log("calling_source", { source: "commoncrawl", target: domain });
          const linking = await fetchFreeLinkingPages(
            domain,
            TOP_BACKLINKS_LIMIT,
          );
          const topBacklinks = linking.map((item) => ({
            domainFrom: item.domainFrom,
            urlFrom: item.url,
            urlTo: `https://${domain}`,
            pageTitle: null,
            anchor: null,
            dofollow: null,
            domainRank: null,
          }));

          const result: BacklinkCheck = {
            target: domain,
            summary: {
              rank: null,
              backlinks: null,
              referringDomains: null,
              brokenBacklinks: null,
            },
            urlhaus: urlhaus
              ? { urlStatus: urlhaus.urlStatus, threat: urlhaus.threat }
              : null,
            topBacklinks,
          };

          await writeCached(
            TOOL,
            domain,
            { ok: true, data: result },
            CACHE_TTL_SECONDS,
          );
          log("source_success", {
            source: "backlink-check",
            backlinkCount: topBacklinks.length,
            urlhaus: urlhaus?.urlStatus ?? null,
          });
          return cacheableJson(result, CACHE_TTL_SECONDS);
        } catch (err) {
          log("source_failure", { source: "commoncrawl", error: String(err) });
          const message = "Backlink check failed. Please try again.";
          await writeCached(TOOL, domain, { ok: false, error: message }, 120);
          return failureResponse(message);
        }
      },
    },
  },
});
