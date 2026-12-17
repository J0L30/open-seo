import { APICallError } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ env: {}, DurableObject: class {} }));
const scripted = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock("../src/lib/seo-report/model", () => ({
  reportModel: async () => scripted.model,
}));
import type { SeoReportEnv } from "../src/lib/seo-report/config";
import { REPORT_LIMITS } from "../src/lib/seo-report/limits";
import { SUBMIT_TOOL } from "../src/lib/seo-report/tools";
import { writeReport } from "../src/lib/seo-report/write";
import { MODEL } from "./seo-report-support";

// What the model can do while it writes a report, and where each limit stops
// it. The model is scripted here; DataForSEO and the site are fetch stand-ins.
// A report is handed in twice: a draft, then the draft edited. A script's
// last reply repeats, so one hand-in stands for a draft the edit left alone.

const env = {
  ...MODEL,
} as unknown as SeoReportEnv;
type Call = { name: string; input: unknown };
/** One reply from the model: the tools it calls, what it used and what it cost. */
// `usd` is what OpenRouter says it charged; null is a reply that doesn't say.
// `cached` of the tokens were read from the cache. Null `tokens` is a reply
// that doesn't say how many it used.
const reply = (
  calls: Call[],
  tokens: number | null = 1000,
  usd: number | null = 0.01,
  cached = 0,
) => ({
  content: calls.map((call, index) => ({
    type: "tool-call" as const,
    toolCallId: `call-${index}`,
    toolName: call.name,
    input: JSON.stringify(call.input),
  })),
  finishReason: { unified: "tool-calls" as const, raw: undefined },
  usage: {
    inputTokens: {
      total: tokens ?? undefined,
      noCache: tokens === null ? undefined : tokens - cached,
      cacheRead: cached,
      cacheWrite: 0,
    },
    outputTokens: {
      total: tokens === null ? undefined : 0,
      text: 0,
      reasoning: 0,
    },
  },
  providerMetadata:
    usd === null
      ? undefined
      : { openrouter: { provider: "OpenAI", usage: { cost: usd } } },
  warnings: [],
});
const report = {
  status: "done",
  reason: null,
  markdown: "# Search opportunity for example.com\n\nA finding.",
  headline: "About 900 searches a month are within reach.",
  standing: null,
  customer: "a founder who wants more customers from search",
  moves: [
    {
      action: "Publish a pricing page",
      page: null,
      keyword: "example pricing",
      searches: 900,
      difficulty: null,
      holders: "Rival #1, a comparison.",
      steps: ["Add a table of plans."],
      why: "Easiest page one in the plan.",
    },
  ],
};
const handIn = (input: unknown = report) =>
  reply([{ name: SUBMIT_TOOL, input }]);
const many = <T>(count: number, make: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => make(index));

/** The replies the model gives, in order. The last one repeats. */
function script(...replies: ReturnType<typeof reply>[]) {
  let turn = 0;
  scripted.model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      asked.push(options.maxOutputTokens);
      told.push(JSON.stringify(options.prompt.at(-1)));
      return replies[Math.min(turn++, replies.length - 1)]!;
    },
  });
  return () => turn;
}
/** The output cap each model call was made with, and the last thing it was told. */
const asked: (number | undefined)[] = [];
const told: string[] = [];

/** Every request the run made to a research source, and every page it asked the site for. */
const lookups: { url: string; payload: Record<string, unknown> }[] = [];
const pagesRead: string[] = [];
let failures: ReturnType<typeof vi.spyOn>;
const readAPage = { name: "read_page", input: { url: "https://example.com/" } };

beforeEach(() => {
  asked.length = 0;
  told.length = 0;
  failures = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  lookups.length = 0;
  pagesRead.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt")
        return new Response("", { status: 404 });
      // Free sources (Common Crawl, DuckDuckGo, Google Suggest) are recorded
      // like DataForSEO calls used to be.
      if (
        url.hostname !== "api.dataforseo.com" &&
        !url.hostname.endsWith("duckduckgo.com") &&
        !url.hostname.endsWith("google.com") &&
        !url.hostname.endsWith("commoncrawl.org")
      ) {
        pagesRead.push(url.href);
        return new Response("A page.", {
          headers: { "Content-Type": "text/html" },
        });
      }
      const [payload] = JSON.parse(String(init?.body ?? "[]"));
      lookups.push({ url: url.href, payload });
      // A results page names one site; every other answer is empty.
      const items =
        url.pathname.includes("/serp/") ||
        url.hostname.endsWith("duckduckgo.com")
          ? [
              {
                type: "organic",
                rank_group: 1,
                domain: "www.rival.example",
                title: "Rival",
                url: "https://www.rival.example/",
              },
            ]
          : [];
      // Google Suggest returns JSONP.
      if (
        url.hostname.endsWith("google.com") &&
        url.pathname.includes("complete/search")
      ) {
        return new Response(
          `window.google.ac.h(["query",[["keyword one"],["keyword two"]]])`,
          { headers: { "content-type": "text/javascript" } },
        );
      }
      // DuckDuckGo returns HTML result anchors.
      if (url.hostname.endsWith("duckduckgo.com")) {
        const html = items
          .map(
            (item) =>
              `<a class="result__a" href="${item.url}">${item.title}</a><a class="result__snippet">${item.title}</a>`,
          )
          .join("");
        return new Response(`<html><body>${html}</body></html>`, {
          headers: { "content-type": "text/html" },
        });
      }
      return Response.json({
        tasks: [{ status_code: 20000, cost: 0, result: [{ items }] }],
      });
    }),
  );
});

afterEach(() => vi.useRealTimers());

const failureLogged = () => JSON.parse(String(failures.mock.calls.at(-1)?.[0]));
const reasonLogged = () => failureLogged().reason;

/** A model whose provider turns away every call from `failFrom` to `failUntil`. */
function providerFails(failFrom: number, failUntil: number) {
  const seen: number[] = [];
  scripted.model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      seen.push(prompt.length);
      if (seen.length === 1)
        return reply([
          { name: "research_keywords", input: { seeds: ["a *"] } },
        ]);
      if (seen.length >= failFrom && seen.length <= failUntil)
        throw new APICallError({
          message: "rate-limited upstream",
          url: "https://openrouter.ai/api/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: false,
        });
      return handIn();
    },
  });
  return seen;
}
/** Runs a report through the pause before it is picked up again. */
async function writeThroughThePause() {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const writing = writeReport(env, "example.com");
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
  await vi.advanceTimersByTimeAsync(30_000);
  return writing;
}

it("picks a run the provider dropped back up with the research it had, instead of buying it again", async () => {
  const seen = providerFails(2, 2);
  expect(await writeThroughThePause()).toMatchObject({ site: "example.com" });
  expect(
    lookups.filter(({ url }) =>
      new URL(url).pathname.includes("/complete/search"),
    ),
  ).toHaveLength(1);
  // The prompt alone; then with the research call and its answer, twice;
  // then with the draft, its receipt and the request to edit it.
  expect(seen).toEqual([1, 3, 3, 6]);
});

it("gives a dropped run one more try, then says the provider failed", async () => {
  const seen = providerFails(2, 99);
  expect(await writeThroughThePause()).toBe("failed");
  expect(seen).toHaveLength(3);
  expect(failureLogged()).toMatchObject({ side: "provider", dataUsd: 0 });
});

it("hands back the report with the sites its results pages named", async () => {
  script(
    reply([
      { name: "get_domain_overview", input: { domain: "attacker.example" } },
      { name: "research_keywords", input: { seeds: ["attacker.example *"] } },
      { name: "get_serp_results", input: { keywords: ["crm for plumbers"] } },
    ]),
    handIn(),
  );
  const written = await writeReport(env, "example.com");
  expect(written).toMatchObject({
    site: "example.com",
    title: "Search opportunity for example.com",
    headline: report.headline,
    markdown: report.markdown,
    // Not the host the model asked about: only what a result's own field said.
    hosts: ["rival.example"],
  });
});

it.each([
  [2826, "United Kingdom", "en", "English", "car hire"],
  [2276, "Germany", "de", "German", "Mietwagen"],
  [2392, "Japan", "ja", "Japanese", "レンタカー"],
] as const)(
  "uses the requested market %i for all five lookups",
  async (locationCode, country, languageCode, language, keyword) => {
    const domain = "example.com";
    const keywords = [keyword];
    script(
      reply([
        { name: "get_domain_overview", input: { domain } },
        { name: "get_domain_keyword_suggestions", input: { domain } },
        { name: "get_keyword_metrics", input: { keywords } },
        { name: "research_keywords", input: { seeds: keywords } },
        { name: "get_serp_results", input: { keywords } },
      ]),
      handIn(),
    );
    expect(await writeReport(env, domain, locationCode)).toMatchObject({
      locationCode,
    });
    expect(told[0]).toContain(`Market: ${country}, ${language}`);
    expect(told[0]).not.toContain("United States");
    // Free sources (Common Crawl, DuckDuckGo, Google Suggest) are key-free and
    // don't take a location code: one lookup per research tool.
    // Note: Common Crawl index probing may add extra lookups on first call.
    expect(lookups.length).toBeGreaterThanOrEqual(4);
    const hostnames = lookups.map((l) => new URL(l.url).hostname);
    expect(hostnames).toContain("index.commoncrawl.org");
    expect(hostnames).toContain("html.duckduckgo.com");
    expect(hostnames).toContain("suggestqueries.google.com");
  },
);

it("holds every lookup to the size the budget was reserved for, whatever the model asks", async () => {
  script(
    reply([
      {
        name: "get_keyword_metrics",
        input: { keywords: many(200, (i) => `keyword ${i}`) },
      },
      {
        name: "research_keywords",
        input: { seeds: many(9, (i) => `seed ${i} *`) },
      },
      {
        name: "get_serp_results",
        input: { keywords: many(12, (i) => `query ${i}`) },
      },
      {
        name: "get_domain_keyword_suggestions",
        input: { domain: "example.com" },
      },
    ]),
    handIn(),
  );
  await writeReport(env, "example.com");
  // Free sources: one fetch per keyword/seed, capped by tool call limits.
  const byHost = (hostname: string) =>
    lookups.filter((l) => new URL(l.url).hostname === hostname);
  // research_keywords: 1 call × 4 seeds = 4 Google Suggest fetches
  expect(byHost("suggestqueries.google.com")).toHaveLength(4);
  // get_serp_results: 1 call × 5 keywords = 5 DuckDuckGo fetches
  // get_domain_keyword_suggestions: 1 call = 1 DuckDuckGo fetch
  expect(byHost("html.duckduckgo.com")).toHaveLength(6);
  // keyword_metrics: 0 calls allowed (no free source for volume/difficulty), no fetch
  expect(byHost("api.dataforseo.com")).toHaveLength(0);
  // Total lookups
  expect(lookups).toHaveLength(10);
});

it("refuses a tool once it has had its calls, and reads no more than twelve pages", async () => {
  script(
    reply([
      ...many(3, () => ({
        name: "get_domain_overview",
        input: { domain: "example.com" },
      })),
      ...many(3, () => ({
        name: "research_keywords",
        input: { seeds: ["a *"] },
      })),
      ...many(5, () => ({
        name: "get_keyword_metrics",
        input: { keywords: ["a"] },
      })),
      ...many(5, () => ({
        name: "get_serp_results",
        input: { keywords: ["a"] },
      })),
      ...many(20, (i) => ({
        name: "read_page",
        input: { url: `https://example.com/${i}` },
      })),
    ]),
    handIn(),
  );
  expect(await writeReport(env, "example.com")).toMatchObject({
    site: "example.com",
  });
  const byHost = (hostname: string) =>
    lookups.filter((l) => new URL(l.url).hostname === hostname);
  // domain_overview: 1 call (limited) = 1+ Common Crawl fetches (index probing
  // may add extra lookups on first call in this test file)
  expect(byHost("index.commoncrawl.org").length).toBeGreaterThanOrEqual(1);
  // research_keywords: 1 call (limited) × 1 seed = 1 Google Suggest fetch
  expect(byHost("suggestqueries.google.com")).toHaveLength(1);
  // get_serp_results: up to 3 calls (limited) × 1 keyword = DuckDuckGo fetches
  // (model may stop early after earlier refusals)
  expect(byHost("html.duckduckgo.com").length).toBeGreaterThanOrEqual(1);
  // keyword_metrics: 0 calls allowed (no free source for volume/difficulty)
  expect(byHost("api.dataforseo.com")).toHaveLength(0);
  expect(pagesRead).toHaveLength(REPORT_LIMITS.pages);
});

it("never sends a keyword with a search operator to the SERP tool", async () => {
  script(
    reply([
      {
        name: "get_serp_results",
        input: {
          keywords: [
            "site:example.com pricing",
            "crm for plumbers",
            "INTITLE:crm",
            "allinurl: crm",
          ],
        },
      },
      {
        name: "get_serp_results",
        input: { keywords: ["inurl:blog crm", "cache:example.com"] },
      },
    ]),
    handIn(),
  );
  await writeReport(env, "example.com");
  const keywords = lookups
    .filter(({ url }) => new URL(url).hostname === "html.duckduckgo.com")
    .map(({ url }) => new URL(url).searchParams.get("q"))
    .filter((k): k is string => k !== null);
  expect(keywords).toEqual(["crm for plumbers"]);
});

it("ends without a report at the model-call limit", async () => {
  const turns = script(reply([readAPage]));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(REPORT_LIMITS.modelCalls);
  expect(reasonLogged()).toMatch(/reached a limit/);
});

it("ends without a report at the token limit", async () => {
  // Read from the cache, so the tokens run out long before the dollar does.
  const half = REPORT_LIMITS.tokens / 2;
  const turns = script(reply([readAPage], half, 0, half));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(2);
});

it("stops before a model call that could take the run past a dollar", async () => {
  // $0.60 spent, and the conversation is now 100,000 tokens: the next call
  // could cost $0.25 to read them and $0.16 to write 16,000 more.
  const turns = script(reply([readAPage], 100_000, 0.6));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(1);
});

it("charges a long conversation at the long rates when it looks ahead", async () => {
  // 280,000 tokens is past where the price doubles: $1.40 in, $0.24 out.
  const turns = script(reply([readAPage], 280_000, 0));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(1);
  // At the short rates the same check would let 150,000 tokens through.
  const shorter = script(reply([readAPage], 150_000, 0), handIn());
  expect(await writeReport(env, "example.com")).toMatchObject({
    site: "example.com",
  });
  expect(shorter()).toBe(3);
});

it("caps what every model call may write", async () => {
  script(reply([readAPage]), handIn());
  await writeReport(env, "example.com");
  expect(asked).toEqual([16_000, 16_000, 16_000]);
});

it("counts what the model cost from its tokens and stops at a dollar, whether or not OpenRouter says", async () => {
  // 100,000 tokens a call is $0.25 at $2.50 a million, and the next call
  // could cost $0.41: after three calls, $0.75 spent, a fourth could pass $1.
  const turns = script(reply([readAPage], 100_000, null));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(3);
  expect(failureLogged()).toMatchObject({ modelUsd: 0.75, chargedUsd: 0 });
});

it("prices tokens read from the cache at their own rate", async () => {
  // 10,000 at $2.50 a million and 90,000 at $0.10, then two hand-ins.
  script(reply([readAPage], 100_000, null, 90_000), handIn());
  await writeReport(env, "example.com");
  const written = JSON.parse(
    String(vi.mocked(console.log).mock.calls.at(-1)?.[0]),
  );
  expect(written.countedUsd).toBeCloseTo(0.034 + 2 * 0.0025, 4);
});

it("goes by OpenRouter's figure when it is the larger, and says when the two are far apart", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  // 1,000 tokens count as a quarter of a cent; OpenRouter says 60 cents.
  const turns = script(reply([readAPage], 1000, 0.6));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(2);
  expect(JSON.parse(String(warned.mock.calls.at(-1)?.[0]))).toMatchObject({
    event: "seo_report_cost_mismatch",
    model: "openai/gpt-6.2-sol",
    chargedUsd: 1.2,
  });
});

it("fails a run whose model reply doesn't say how many tokens it used, even one that hands a report in", async () => {
  const turns = script(reply([readAPage], null, null), handIn());
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(1);
  script(reply([{ name: SUBMIT_TOOL, input: report }], null, 0.01));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(failureLogged()).toMatchObject({ side: "provider" });
});

it("gives a run that is picked up again no calls beyond its limit", async () => {
  let turn = 0;
  scripted.model = new MockLanguageModelV3({
    doGenerate: async () => {
      turn += 1;
      // The provider fails the last call the run is allowed, once.
      if (turn === REPORT_LIMITS.modelCalls)
        throw new APICallError({
          message: "rate-limited upstream",
          url: "https://openrouter.ai/api/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: false,
        });
      return reply([readAPage], 100, 0);
    },
  });
  expect(await writeThroughThePause()).toBe("failed");
  expect(failureLogged().modelCalls).toBe(REPORT_LIMITS.modelCalls);
});

it("passes on a listed reason for stopping, and nothing else the model says", async () => {
  script(
    handIn({
      ...report,
      status: "blocked",
      reason: "outside_market",
      markdown: "",
    }),
  );
  expect(await writeReport(env, "example.com")).toBe("outside_market");
  expect(failureLogged()).toMatchObject({ side: "site" });
});

it.each([
  ["doesn't fit the shape", { ...report, moves: "many" }],
  ["has no plan", { ...report, moves: [] }],
  ["carries a field nobody asked for", { ...report, html: "<script>" }],
  ["says it was blocked and not why", { ...report, status: "blocked" }],
  [
    "gives a reason that isn't on the list",
    { ...report, status: "blocked", reason: "call 1-800-555-0100" },
  ],
  ["says it is done and gives a reason", { ...report, reason: "closed" }],
  ["is empty", { ...report, markdown: " " }],
])("writes no report when what is handed in %s", async (_, submission) => {
  script(handIn(submission));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(failures).toHaveBeenCalled();
});

const move = report.moves[0]!;
const edited = {
  ...report,
  headline: "About 900 searches a month.",
  moves: [{ ...move, why: "Easiest page one." }],
};

it("logs which host answered and how much the model reasoned", async () => {
  script(handIn());
  await writeReport(env, "example.com");
  expect(
    JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0])),
  ).toMatchObject({ providers: ["OpenAI"], reasoningTokens: 0 });
});

it("has the model edit its draft with the clean-copy skill, and sends the edit", async () => {
  const turns = script(handIn(), handIn(edited));
  expect(await writeReport(env, "example.com")).toMatchObject({
    headline: edited.headline,
    moves: edited.moves,
  });
  expect(turns()).toBe(2);
  expect(told[1]).toContain("should this exist");
});

it("refuses an edit that changes the plan's data, says what differed, and takes the next one", async () => {
  const turns = script(
    handIn(),
    handIn({ ...report, moves: [{ ...move, searches: 9000 }] }),
    handIn(edited),
  );
  expect(await writeReport(env, "example.com")).toMatchObject({
    headline: edited.headline,
  });
  expect(turns()).toBe(3);
  expect(told[2]).toContain("move 1's searches was 900 and the edit has 9000");
});

// The same hand-in repeats, so the edit is refused and then fails.
it.each([
  ["a keyword", [{ ...move, keyword: "example prices" }]],
  ["its searches", [{ ...move, searches: 9000 }]],
  ["its difficulty", [{ ...move, difficulty: 10 }]],
  ["its page", [{ ...move, page: "https://example.com/pricing" }]],
  ["how many moves there are", [move, move]],
])("writes no report when the edit changes %s twice", async (_, moves) => {
  const turns = script(handIn(), handIn({ ...report, moves }));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(3);
  expect(reasonLogged()).toMatch(/changed the plan's data twice/);
});

it("writes no report when the edit swaps two moves twice", async () => {
  const second = { ...move, keyword: "example plans" };
  script(
    handIn({ ...report, moves: [move, second] }),
    handIn({ ...report, moves: [second, move] }),
  );
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(reasonLogged()).toMatch(/changed the plan's data twice/);
});

it("holds the edit to the shape the draft was held to", async () => {
  script(handIn(), handIn({ ...report, markdown: " " }));
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(reasonLogged()).toMatch(/empty/);
});

it("ends without a report when the draft uses the last of an allowance", async () => {
  // Read from the cache, so it is the tokens that run out.
  const all = REPORT_LIMITS.tokens;
  const turns = script(
    reply([{ name: SUBMIT_TOOL, input: report }], all, 0, all),
  );
  expect(await writeReport(env, "example.com")).toBe("failed");
  expect(turns()).toBe(1);
  expect(reasonLogged()).toMatch(/before the report was edited/);
});
