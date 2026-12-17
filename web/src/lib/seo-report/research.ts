import { z } from "zod";
import {
  fetchFreeDomainPages,
  fetchFreeKeywordIdeas,
  fetchFreeSerpResults,
} from "@/lib/free-tools/server";

// The search data a report is written from, asked of free, key-free sources:
// Google Suggest for keyword ideas, DuckDuckGo HTML for search results and
// the Common Crawl index for pages discovered on a domain. No API key, no
// per-call charge — every lookup is free.
//
// These replace the five paid lookups the customer-keywords skill named,
// answered in the same columns OpenSEO's own tools answer in.

const DOMAIN_KEYWORDS = 100;
const SEED_KEYWORDS = 150;
const SERP_ROWS = 20;

/** No charge any more: every source is free. */
type Charge = () => void;
type Lookup = {
  charge: Charge;
  locationCode: number;
  languageCode: string;
};

async function ask(
  lookup: Lookup,
  source: "suggest" | "serp" | "domain",
  value: string,
) {
  lookup.charge();
  if (source === "suggest") return fetchFreeKeywordIdeas(value);
  if (source === "serp") return fetchFreeSerpResults(value, SERP_ROWS);
  return fetchFreeDomainPages(value, DOMAIN_KEYWORDS);
}

type Cell = string | number | null | undefined;
/** Rows as lines of cells, one header line first. A missing value is a dash. */
function table(headers: string[], rows: Cell[][]): string {
  const line = (cells: Cell[]) =>
    cells
      .map((cell) => (cell == null ? "—" : String(cell).replaceAll("|", "/")))
      .join(" | ");
  return [line(headers), ...rows.map(line)].join("\n");
}

const keywordSchema = z.looseObject({
  keyword: z.string().nullish(),
  keyword_info: z
    .looseObject({
      search_volume: z.number().nullish(),
      cpc: z.number().nullish(),
      competition: z.number().nullish(),
    })
    .nullish(),
  keyword_properties: z
    .looseObject({ keyword_difficulty: z.number().nullish() })
    .nullish(),
  search_intent_info: z
    .looseObject({ main_intent: z.string().nullish() })
    .nullish(),
});
const KEYWORD_HEADERS = [
  "keyword",
  "volume",
  "KD",
  "CPC",
  "competition",
  "intent",
];
const KEYWORD_COLUMNS =
  'Columns: volume = monthly searches, KD = keyword difficulty (0-100), CPC in USD, competition = paid competition (0-1), intent = funnel stage; "—" = unavailable.';
function keywordRow(input: unknown): Cell[] {
  const item = keywordSchema.parse(input);
  return [
    item.keyword,
    item.keyword_info?.search_volume,
    item.keyword_properties?.keyword_difficulty,
    item.keyword_info?.cpc,
    item.keyword_info?.competition,
    item.search_intent_info?.main_intent,
  ];
}
const itemsOf = (result: unknown) =>
  z.looseObject({ items: z.array(z.unknown()).nullish() }).parse(result ?? {})
    .items ?? [];

/** A site's estimated monthly organic traffic and how many keywords it ranks for. */
export async function domainOverview(lookup: Lookup, domain: string) {
  const pages = await ask(lookup, "domain", domain);
  const lines = [
    `Target: ${domain}`,
    `Indexed pages found: ${pages.length}`,
    "Organic traffic and keyword counts are not available from free sources.",
  ];
  if (!pages.length)
    lines.push("No pages found for this domain in this market.");
  return lines.join("\n");
}

/** The keywords a site ranks for, with positions, most traffic first. */
export async function domainKeywords(lookup: Lookup, domain: string) {
  const results = await ask(lookup, "serp", `site:${domain}`);
  const rows = results.map((input, index) => [
    input.title ?? null,
    index + 1,
    null, // volume — not available free
    null, // KD — not available free
    null, // traffic — not available free
  ]);
  if (!rows.length) return `No ranked keywords found for ${domain}.`;
  return `Keywords for ${domain} (${rows.length}). Columns: position = order in the site: search; volume, KD and traffic are not available from free sources.\n${table(["keyword", "position", "volume", "KD", "traffic"], rows)}`;
}

/** Search volume, difficulty and intent for keywords already in hand. */
export async function keywordMetrics(lookup: Lookup, keywords: string[]) {
  // No free source publishes search volume, difficulty, CPC or intent.
  const header =
    `Fetched metrics for 0 keywords. ${KEYWORD_COLUMNS}` +
    ` ${keywords.length} requested keywords have no free metrics available.`;
  return header;
}

const escapeLike = (term: string) =>
  term.replace(/[\\%_]/g, (match) => `\\${match}`);

/**
 * Keyword ideas for one seed. "best * for dogs" asks for keywords containing
 * the longest literal stretch ("for dogs") and keeps only those that match
 * the whole pattern, pinned to word boundaries so "seo" can't match "seoul".
 */
async function seedIdeas(lookup: Lookup, seed: string): Promise<string> {
  const wildcard = seed.includes("*");
  const literals = seed
    .split("*")
    .map((part) => part.trim().replace(/\s+/g, " "));
  const anchor = literals.reduce((longest, part) =>
    part.length > longest.length ? part : longest,
  );
  if (!anchor) return `## "${seed}"\nRefused: add at least one word besides *.`;
  const query = wildcard ? anchor : seed;
  const ideas = await ask(lookup, "suggest", query);
  const rows = ideas
    .slice(0, SEED_KEYWORDS)
    .map((keyword) => [keyword, null, null, null, null, null]);
  const header = `## "${seed}" — ${rows.length} keywords`;
  return rows.length
    ? `${header}\n${table(KEYWORD_HEADERS, rows)}`
    : `${header}\n(no keywords returned) Try a shorter, broader seed.`;
}

/** Keyword ideas for a few seeds at once. One bad seed doesn't fail the others. */
export async function keywordIdeas(lookup: Lookup, seeds: string[]) {
  const sections = await Promise.all(
    seeds.map((seed) =>
      seedIdeas(lookup, seed).catch(
        () => `## "${seed}"\nThis seed's lookup failed.`,
      ),
    ),
  );
  return `${KEYWORD_COLUMNS}\n\n${sections.join("\n\n")}`;
}

const serpItemSchema = z.looseObject({
  type: z.string(),
  rank_group: z.number().nullish(),
  domain: z.string().nullish(),
  title: z.string().nullish(),
  url: z.string().nullish(),
  description: z.string().nullish(),
  breadcrumb: z.string().nullish(),
});
type SerpItem = z.infer<typeof serpItemSchema>;

const hostOf = (address: string) => {
  try {
    return new URL(address).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
};

/**
 * DuckDuckGo doesn't wrap results in redirects, so the domain comes straight
 * from the result URL.
 */
function siteOf(item: SerpItem): string | null {
  return item.url ? hostOf(item.url) : null;
}

async function resultsFor(lookup: Lookup, keyword: string) {
  const results = await ask(lookup, "serp", keyword).catch(() => []);
  if (!results.length)
    return {
      text: `## ${keyword}\nThis results page couldn't be read.`,
      hosts: [],
    };
  const items = results
    .map((input) => {
      const item = serpItemSchema.safeParse({
        type: "organic",
        rank_group: null,
        domain: null,
        title: input.title,
        url: input.url,
        description: input.snippet,
        breadcrumb: null,
      });
      return item.success ? item.data : null;
    })
    .filter((item): item is SerpItem => item !== null)
    .slice(0, SERP_ROWS);
  const rows = items.map((item) => [
    item.rank_group,
    item.type,
    siteOf(item),
    item.title,
    item.url,
    item.description?.slice(0, 120),
  ]);
  return {
    text: `## ${keyword}\n${table(
      ["position", "type", "domain", "title", "url", "description"],
      rows,
    )}`,
    hosts: items
      .flatMap((item) => (item.type === "organic" ? [siteOf(item)] : []))
      .filter((h): h is string => h !== null),
  };
}

/** Who is on page one for a few keywords, and the sites those pages named. */
export async function searchResults(lookup: Lookup, keywords: string[]) {
  const pages = await Promise.all(
    keywords.map((keyword) => resultsFor(lookup, keyword)),
  );
  return {
    text: `Rows are in page order, and \`position\` is a site's organic position. A null \`domain\` is usually a forum thread: name it by its title.\n\n${pages.map((page) => page.text).join("\n\n")}`,
    hosts: pages.flatMap((page) => page.hosts),
  };
}
