import { beforeEach, describe, expect, it, vi } from "vitest";

const bindings = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("cloudflare:workers", () => ({ env: bindings.value }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => options,
}));
import {
  chargeToolBudget,
  guardToolRequest,
  readToolBody,
} from "../src/lib/free-tools/server";

const request = (headers: Record<string, string> = {}) =>
  new Request("https://openseo.so/api/backlink-check", {
    method: "POST",
    headers: { "cf-connecting-ip": "203.0.113.1", ...headers },
  });
const guard = (turnstileToken: string | undefined = "token", headers = {}) =>
  guardToolRequest({
    tool: "backlink-checker",
    request: request(headers),
    turnstileToken,
  });
let fetchMock: ReturnType<typeof vi.fn>;
let limit: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.unstubAllGlobals();
  vi.stubEnv("DEV", false);
  for (const key of Object.keys(bindings.value)) delete bindings.value[key];
  limit = vi.fn().mockResolvedValue({ success: true });
  bindings.value.TURNSTILE_SECRET_KEY = "production-secret";
  bindings.value.FREE_TOOL_RATE_LIMIT = { limit };
  fetchMock = vi.fn().mockResolvedValue(
    Response.json({
      success: true,
      hostname: "openseo.so",
      action: "free_tool",
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
});

describe("public tool verification", () => {
  it.each(["TURNSTILE_SECRET_KEY", "FREE_TOOL_RATE_LIMIT"])(
    "fails closed without %s",
    async (key) => {
      delete bindings.value[key];
      expect((await guard())?.status).toBe(503);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it("rejects a production test secret", async () => {
    bindings.value.TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
    expect((await guard())?.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("requires Cloudflare's client IP in production", async () => {
    const req = request();
    req.headers.delete("cf-connecting-ip");
    expect(
      (
        await guardToolRequest({
          tool: "backlink-checker",
          request: req,
          turnstileToken: "token",
        })
      )?.status,
    ).toBe(503);
  });
  it("rejects a cross-site origin", async () => {
    expect(
      (
        await guardToolRequest({
          tool: "backlink-checker",
          request: new Request("https://openseo.so/api/backlink-check", {
            method: "POST",
            headers: {
              origin: "https://evil.example",
              "cf-connecting-ip": "1.2.3.4",
            },
          }),
          turnstileToken: "token",
        })
      )?.status,
    ).toBe(403);
  });
  it("lets a verified request through", async () => {
    expect(await guard()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    );
  });
});

describe("budget is reserved before the free source is called", () => {
  it("fails closed if budget coordination is missing or fails", async () => {
    const input = {
      tool: "backlink-checker" as const,
      request: request(),
      calls: 2,
    };
    expect((await chargeToolBudget(input))?.status).toBe(503);
    bindings.value.FREE_TOOL_BUDGET = {
      getByName: () => ({
        reserve: () => Promise.reject(new Error("unavailable")),
      }),
    };
    expect((await chargeToolBudget(input))?.status).toBe(503);
  });
  it("reserves the full run and hashes the IP before persistence", async () => {
    const reserve = vi.fn().mockResolvedValue("allowed");
    bindings.value.FREE_TOOL_BUDGET = { getByName: () => ({ reserve }) };
    expect(
      await chargeToolBudget({
        tool: "competitor-analysis",
        request: request(),
        calls: 5,
      }),
    ).toBeNull();
    expect(reserve.mock.calls[0][0]).toMatchObject({
      calls: 5,
      visitor: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    reserve.mockResolvedValue("daily");
    expect(
      (
        await chargeToolBudget({
          tool: "competitor-analysis",
          request: request(),
          calls: 5,
        })
      )?.status,
    ).toBe(429);
  });
});

describe("every free tool protects cache hits and provider calls", () => {
  const cases = [
    ["backlink-check", { target: "openseo.so" }],
    ["competitor-keyword-finder", { target: "openseo.so" }],
    ["keyword-generator", { keyword: "email marketing" }],
    ["website-traffic-checker", { target: "openseo.so" }],
    ["competitor-analysis", { competitor: "openseo.so" }],
    ["spam-score-checker", { target: "openseo.so" }],
  ] as const;
  it.each(cases)(
    "%s rejects missing verification before cache or free source",
    async (slug, body) => {
      const match = vi.fn();
      vi.stubGlobal("caches", { default: { match } });
      const { Route } = await import(`../src/routes/api/${slug}.ts`);
      const response = await Route.server.handlers.POST({
        request: new Request(`https://openseo.so/api/${slug}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.2",
          },
          body: JSON.stringify(body),
        }),
      });
      expect(response.status).toBe(403);
      expect(match).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it.each(cases)(
    "%s never calls the free source when the budget rejects a verified cache miss",
    async (slug, body) => {
      const reserve = vi.fn().mockResolvedValue("daily");
      bindings.value.FREE_TOOL_BUDGET = { getByName: () => ({ reserve }) };
      vi.stubGlobal("caches", {
        default: { match: vi.fn().mockResolvedValue(undefined) },
      });
      const { Route } = await import(`../src/routes/api/${slug}.ts`);
      const response = await Route.server.handlers.POST({
        request: new Request(`https://openseo.so/api/${slug}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.2",
          },
          body: JSON.stringify({ ...body, turnstileToken: "token" }),
        }),
      });
      expect(response.status).toBe(429);
      expect(reserve).toHaveBeenCalledTimes(1);
      // Turnstile siteverify is called once; the free source is not reached.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      );
    },
  );
  it("serves a verified cache hit without reserving budget or contacting the free source", async () => {
    const reserve = vi.fn();
    bindings.value.FREE_TOOL_BUDGET = { getByName: () => ({ reserve }) };
    vi.stubGlobal("caches", {
      default: {
        match: vi
          .fn()
          .mockResolvedValue(
            Response.json({ ok: true, data: { target: "openseo.so" } }),
          ),
      },
    });
    const module = await import("../src/routes/api/backlink-check");
    const route = module.Route as unknown as {
      server: {
        handlers: { POST: (args: { request: Request }) => Promise<Response> };
      };
    };
    const response = await route.server.handlers.POST({
      request: new Request("https://openseo.so/api/backlink-check", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.2",
        },
        body: JSON.stringify({ target: "openseo.so", turnstileToken: "token" }),
      }),
    });
    expect(response.status).toBe(200);
    expect(reserve).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain("/siteverify");
  });
});

describe("free sources are used instead of DataForSEO", () => {
  it("keyword-generator calls Google Suggest, not DataForSEO", async () => {
    const reserve = vi.fn().mockResolvedValue("allowed");
    bindings.value.FREE_TOOL_BUDGET = { getByName: () => ({ reserve }) };
    vi.stubGlobal("caches", {
      default: {
        match: vi.fn().mockResolvedValue(undefined),
        put: vi.fn().mockResolvedValue(undefined),
      },
    });
    // Google Suggest returns JSONP.
    // Mock fetch: Turnstile for verification, Google Suggest for keyword ideas.
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes("suggestqueries.google.com")) {
        return {
          ok: true,
          text: async () =>
            `window.google.ac.h(["email marketing",[["email marketing tools"],["email marketing examples"]]])`,
        };
      }
      return Response.json({
        success: true,
        hostname: "openseo.so",
        action: "free_tool",
      });
    });
    vi.stubGlobal("caches", {
      default: {
        match: vi.fn().mockResolvedValue(undefined),
        put: vi.fn().mockResolvedValue(undefined),
      },
    });
    const { Route } = await import("../src/routes/api/keyword-generator.ts");
    const response = await Route.server.handlers.POST({
      request: new Request("https://openseo.so/api/keyword-generator", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.2",
        },
        body: JSON.stringify({
          keyword: "email marketing",
          turnstileToken: "token",
        }),
      }),
    });
    // eslint-disable-next-line no-console
    const json = await response.json();
    expect(response.status).toBe(200);
    expect(
      fetchMock.mock.calls.some((c) =>
        String(c[0]).includes("suggestqueries.google.com"),
      ),
    ).toBe(true);
    expect(json.keywords.map((k: any) => k.keyword)).toEqual([
      "email marketing tools",
      "email marketing examples",
    ]);
    // All keywords have null volume/difficulty from free sources.
    expect(json.keywords.every((k: any) => k.searchVolume === null)).toBe(true);
    expect(json.keywords.every((k: any) => k.difficulty === null)).toBe(true);
    // Budget reserved before the free source was called.
    expect(reserve.mock.calls[0][0]).toMatchObject({
      tool: "keyword-generator",
      calls: 1,
    });
  });
});
