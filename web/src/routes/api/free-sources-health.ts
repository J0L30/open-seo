import { createFileRoute } from "@tanstack/react-router";
import { jsonResponse } from "@/lib/free-tools/server";
import { checkSourceHealth, circuitStates } from "@/lib/free-tools/free-fetch";

/**
 * GET /api/free-sources-health
 *
 * Reports whether each free data source (Google Suggest, DuckDuckGo HTML,
 * Common Crawl) is currently reachable, with latency and last error. Used by
 * monitoring and by the frontend to degrade gracefully when a source is down.
 * No auth, no rate limit: it only probes, it never calls the tools themselves.
 */
export const Route = createFileRoute("/api/free-sources-health")({
  server: {
    handlers: {
      GET: async () => {
        const [health, circuits] = await Promise.all([
          checkSourceHealth(),
          Promise.resolve(circuitStates()),
        ]);
        const allOk = health.every((h) => h.ok);
        return jsonResponse(
          {
            ok: allOk,
            sources: health,
            circuits,
            checkedAt: new Date().toISOString(),
          },
          allOk ? 200 : 503,
        );
      },
    },
  },
});
