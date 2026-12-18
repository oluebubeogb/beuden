import { describe, it, expect } from "bun:test";
import {
  AiAbortedError,
  ReplicateClient,
  isModelUnavailableError,
  parseRetryAfterHeader,
  parseRetryDelayFromText,
  type AiRetryInfo,
} from "@beuden/ai-client";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function rateLimitDetail(perMinute: number, reset: string): string {
  return (
    `Request was throttled. Your rate limit for creating predictions is reduced to ${perMinute} requests per minute ` +
    `with a burst of 1 requests while you have less than $5.0 in credit. Your rate limit resets in ${reset}.`
  );
}

describe("Replicate client rate limit handling", () => {
  it("parses retry delays from rate limit text and Retry-After headers", () => {
    const parsed = parseRetryDelayFromText(rateLimitDetail(6, "~5s"));
    expect(parsed.retryAfterMs).toBe(5000);
    expect(parsed.intervalMs).toBe(10000);
    expect(parseRetryDelayFromText("Please try again in 250ms").retryAfterMs).toBe(250);
    expect(parseRetryDelayFromText("resets in ~1 minute").retryAfterMs).toBe(60_000);
    expect(parseRetryDelayFromText("no limit info")).toEqual({ retryAfterMs: null, intervalMs: null });
    expect(parseRetryAfterHeader("3")).toBe(3000);
    expect(parseRetryAfterHeader(null)).toBeNull();
  });

  it("waits for the reset and retries a 429 instead of failing", async () => {
    let creates = 0;
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/predictions")) {
        creates++;
        if (creates === 1) {
          return jsonResponse({ detail: rateLimitDetail(60, "~0.1s") }, 429);
        }
        return jsonResponse({ id: "p1", status: "succeeded", output: ["the answer is 42"] }, 201);
      }
      throw new Error("Unexpected request: " + url);
    }) as typeof fetch;

    const retries: AiRetryInfo[] = [];
    const client = new ReplicateClient({
      token: "test-token",
      baseUrl: "https://replicate.test",
      fetchImpl,
      pollIntervalMs: 5,
    });
    const started = Date.now();
    const text = await client.complete({
      role: "plan",
      system: "sys",
      prompt: "hi",
      onRetry: (info) => retries.push(info),
    });
    const elapsed = Date.now() - started;

    expect(text).toBe("the answer is 42");
    expect(creates).toBe(2);
    expect(retries.length).toBe(1);
    expect(retries[0].status).toBe(429);
    expect(retries[0].attempt).toBe(1);
    expect(retries[0].maxAttempts).toBe(6);
    expect(retries[0].delayMs).toBeGreaterThanOrEqual(800);
    // 60 requests per minute -> one prediction per second after a 429.
    expect(elapsed).toBeGreaterThanOrEqual(900);
  }, 10_000);

  it("lets a live instruction abort the wait before a rate limit retry", async () => {
    let creates = 0;
    const fetchImpl = (async (input: any, init?: any) => {
      if (init?.method === "GET") return jsonResponse({ detail: "Model not found." }, 404);
      creates++;
      return jsonResponse({ detail: rateLimitDetail(6, "~5s") }, 429);
    }) as unknown as typeof fetch;
    const client = new ReplicateClient({
      token: "test-token",
      baseUrl: "https://replicate.test",
      fetchImpl,
      pollIntervalMs: 5,
    });
    const controller = new AbortController();
    const started = Date.now();
    const promise = client.complete({
      role: "implement",
      system: "sys",
      prompt: "hi",
      signal: controller.signal,
      onRetry: () => {
        setTimeout(() => controller.abort(), 25);
      },
    });
    await expect(promise).rejects.toBeInstanceOf(AiAbortedError);
    expect(creates).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
  }, 10_000);

  it("fails with a clear message after repeated 429 responses", async () => {
    let creates = 0;
    const fetchImpl = (async (input: any, init?: any) => {
      if (init?.method === "GET") return jsonResponse({ detail: "Model not found." }, 404);
      creates++;
      return jsonResponse({ detail: rateLimitDetail(60000, "~0.01s") }, 429, { "Retry-After": "0.01" });
    }) as unknown as typeof fetch;
    const client = new ReplicateClient({
      token: "test-token",
      baseUrl: "https://replicate.test",
      fetchImpl,
      pollIntervalMs: 5,
      maxRateLimitRetries: 1,
    });
    let message = "";
    try {
      await client.complete({ role: "plan", system: "sys", prompt: "hi" });
    } catch (err: any) {
      message = err.message;
    }
    expect(creates).toBe(2);
    expect(message).toContain("Replicate rate limit (429) is still active after 1 retry");
    expect(message).toContain("bdn continue");
  }, 10_000);
});

describe("Replicate client model handling", () => {
  it("sends only the input fields the model schema accepts", async () => {
    const posts: any[] = [];
    let schemaReads = 0;
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      if (init?.method === "GET" && url.endsWith("/v1/models/openai/gpt-4.1-mini")) {
        schemaReads++;
        return jsonResponse({
          latest_version: {
            openapi_schema: {
              components: {
                schemas: {
                  Input: {
                    properties: {
                      prompt: { type: "string" },
                      system_prompt: { type: "string" },
                      reasoning_effort: { type: "string" },
                      max_completion_tokens: { type: "integer", minimum: 1 },
                    },
                  },
                },
              },
            },
          },
        });
      }
      if (init?.method === "POST" && url.endsWith("/v1/models/openai/gpt-4.1-mini/predictions")) {
        posts.push(JSON.parse(init.body));
        return jsonResponse({ id: "p1", status: "succeeded", output: ["ok"] }, 201);
      }
      throw new Error("Unexpected request: " + url);
    }) as typeof fetch;

    const client = new ReplicateClient({ token: "test-token", baseUrl: "https://replicate.test", fetchImpl });
    const text = await client.complete({ role: "plan", system: "sys", prompt: "hi", maxTokens: 256 });
    expect(text).toBe("ok");
    expect(posts.length).toBe(1);
    expect(posts[0].input).toEqual({ prompt: "hi", system_prompt: "sys", max_completion_tokens: 256 });
    expect("max_tokens" in posts[0].input).toBe(false);
    expect("temperature" in posts[0].input).toBe(false);

    await client.complete({ role: "plan", system: "sys", prompt: "again", maxTokens: 256 });
    expect(posts.length).toBe(2);
    expect(schemaReads).toBe(1);
  }, 10_000);

  it("fails fast with a clear message when the model is deprecated or disabled", async () => {
    let creates = 0;
    const detail =
      "This deployment is currently disabled:\n- This model has been deprecated and is no longer available on Replicate. " +
      "Choose another supported model explicitly. No replacement is selected automatically.";
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      if (init?.method === "GET" && url.includes("/v1/models/")) {
        return jsonResponse({ detail: "Model not found." }, 404);
      }
      if (init?.method === "POST" && url.includes("/predictions")) {
        creates++;
        return jsonResponse({ detail }, 422);
      }
      throw new Error("Unexpected request: " + url);
    }) as typeof fetch;

    const client = new ReplicateClient({ token: "test-token", baseUrl: "https://replicate.test", fetchImpl });
    let message = "";
    try {
      await client.complete({ role: "plan", system: "sys", prompt: "hi" });
    } catch (err: any) {
      message = err.message;
    }
    // Only one create call: no extra attempts with other input variants.
    expect(creates).toBe(1);
    expect(message).toContain('Replicate model "openai/gpt-4.1-mini" is not available (422)');
    expect(message).toContain("deprecated");
    expect(message).toContain("bdn settings set model_default");
    expect(isModelUnavailableError(410, "google/gemini-2.5-flash is no longer available.")).toBe(true);
    expect(isModelUnavailableError(422, detail)).toBe(true);
    expect(isModelUnavailableError(422, "Input validation failed: max_tokens is not allowed")).toBe(false);
  }, 10_000);
});
