import { expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ env: {} }));
import {
  toolCallCeilingsPerDay,
  reservedMicroDollarsPerCall,
  SEO_REPORTS_PER_DAY,
} from "../src/lib/free-tools/spend";
import { TOOL_LIMITS } from "../src/lib/seo-report/tools";

// All research sources are now free (Google Suggest, DuckDuckGo HTML, Common
// Crawl), so one report reserves nothing. The per-tool call ceiling remains
// for abuse protection.

it("reserves nothing for a report: all sources are free", () => {
  expect(reservedMicroDollarsPerCall["seo-report"]).toBe(0);
  expect(toolCallCeilingsPerDay["seo-report"]).toBe(SEO_REPORTS_PER_DAY);
  // The six free research tools have call ceilings for abuse protection but
  // zero dollar cost (reservedMicroDollarsPerCall is 0 for all of them).
  const freeTools = [
    "backlink-checker",
    "competitor-keyword-finder",
    "keyword-generator",
    "website-traffic-checker",
    "competitor-analysis",
    "spam-score-checker",
  ];
  for (const slug of freeTools) {
    expect(toolCallCeilingsPerDay[slug]!).toBeGreaterThan(0);
    expect(reservedMicroDollarsPerCall[slug]).toBe(0);
  }
  // Tool limits still bound what a report may ask for.
  expect(TOOL_LIMITS.get_domain_overview.calls).toBe(1);
  expect(TOOL_LIMITS.research_keywords.calls).toBe(1);
  expect(TOOL_LIMITS.get_serp_results.calls).toBe(3);
});
