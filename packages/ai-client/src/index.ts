export type AiRole = "plan" | "implement" | "fix" | "review";

export interface AiRetryInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  status?: number;
  reason: string;
}

export interface AiRequest {
  role: AiRole;
  system: string;
  prompt: string;
  signal?: AbortSignal;
  maxTokens?: number;
  temperature?: number;
  /** Called before the client waits and retries a rate-limited or failed request. */
  onRetry?: (info: AiRetryInfo) => void;
}

export interface AiClient {
  complete(req: AiRequest): Promise<string>;
}

export class MissingTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingTokenError";
  }
}

export class ReplicateError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "ReplicateError";
  }
}

export class AiAbortedError extends Error {
  constructor(message = "AI request aborted") {
    super(message);
    this.name = "AbortError";
  }
}

// Default daily-driver model is openai/gpt-4.1-mini. Old slugs such as
// deepseek-ai/deepseek-v3.1 and meta/meta-llama-3.1-8b-instruct are deprecated.
export const DEFAULT_MODEL = "openai/gpt-4.1-mini";
export const DEFAULT_QUALITY_MODEL = "openai/gpt-5.2";
export const DEFAULT_FAST_MODEL = "openai/gpt-5.6-luna";

export const DEFAULT_MODELS: Record<AiRole, string> = {
  plan: DEFAULT_MODEL,
  implement: DEFAULT_MODEL,
  fix: DEFAULT_MODEL,
  review: DEFAULT_QUALITY_MODEL,
};

export interface ReplicateOptions {
  token?: string;
  models?: Partial<Record<AiRole, string>>;
  baseUrl?: string;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  fetchImpl?: typeof fetch;
  /** How many times to retry a 429 rate limit (default 6). */
  maxRateLimitRetries?: number;
  /** How many times to retry 5xx and network errors (default 3). */
  maxTransientRetries?: number;
  /** Maximum wait for one retry, in milliseconds (default 90000). */
  maxRetryDelayMs?: number;
}

export interface Prediction {
  id?: string;
  status?: string;
  output?: unknown;
  error?: unknown;
  urls?: { get?: string; cancel?: string; web?: string };
}

type CreateOutcome =
  | { kind: "prediction"; prediction: Prediction }
  | { kind: "next-variant"; error: ReplicateError };

export function buildPredictionRequest(model: string, baseUrl = "https://api.replicate.com"): {
  url: string;
  version?: string;
} {
  const clean = model.trim();
  if (!clean) throw new ReplicateError("Model name is empty.");
  // owner/name:version or bare 64-char version id -> POST /v1/predictions
  if (clean.includes(":") || !clean.includes("/")) {
    return { url: `${baseUrl}/v1/predictions`, version: clean };
  }
  // official model slug owner/name -> POST /v1/models/{owner}/{name}/predictions
  const [owner, ...rest] = clean.split("/");
  const name = rest.join("/");
  return { url: `${baseUrl}/v1/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/predictions` };
}

/** True when Replicate says the model/deployment can no longer be used (deprecated, disabled, missing). */
export function isModelUnavailableError(status: number | undefined, detail: string): boolean {
  if (status === 410) return true;
  if (status !== 422 && status !== 400 && status !== 404) return false;
  return /deprecated|no longer available|deployment is currently disabled|model not found/i.test(String(detail ?? ""));
}

export function modelUnavailableMessage(model: string, status: number, detail: string): string {
  const hint =
    model === DEFAULT_MODEL
      ? `Choose another active model: \`bdn settings set model_default <owner/name>\` (for example openai/gpt-5.2).`
      : `Choose another active model with \`bdn settings set <model key> <owner/name>\` (for example openai/gpt-5.2).`;
  return `Replicate model "${model}" is not available (${status}): ${detail}\n${hint} List of active models: https://replicate.com/explore`;
}

/** Flatten the many output shapes Replicate models return into text. */
export function extractOutput(output: unknown): string {
  if (output == null) return "";
  if (typeof output === "string") return output;
  if (typeof output === "number" || typeof output === "boolean") return String(output);
  if (Array.isArray(output)) return output.map((item) => extractOutput(item)).join("");
  if (typeof output === "object") {
    const obj = output as Record<string, any>;
    for (const key of ["text", "output", "content", "response", "completion", "generated_text"]) {
      if (key in obj) return extractOutput(obj[key]);
    }
    if (Array.isArray(obj.choices) && obj.choices[0]?.message?.content != null) {
      return extractOutput(obj.choices[0].message.content);
    }
    return JSON.stringify(output);
  }
  return String(output);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiAbortedError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(new AiAbortedError());
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(err: any): boolean {
  return err?.name === "AbortError" || err?.name === "TimeoutError" || err instanceof AiAbortedError;
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfterHeader(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

/** Read the retry delay and the per-minute spacing hint from a Replicate rate limit message. */
export function parseRetryDelayFromText(text: string): { retryAfterMs: number | null; intervalMs: number | null } {
  const detail = String(text ?? "");
  let retryAfterMs: number | null = null;
  const delayMatch =
    /(?:reset(?:s|ting)?|try again|retry|available)\s+in\s+~?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)/i.exec(
      detail,
    );
  if (delayMatch) {
    const amount = Number(delayMatch[1]);
    const unit = delayMatch[2].toLowerCase();
    if (unit === "ms" || unit.startsWith("milli")) retryAfterMs = amount;
    else if (unit === "m" || unit.startsWith("min")) retryAfterMs = amount * 60_000;
    else retryAfterMs = amount * 1000;
  }
  let intervalMs: number | null = null;
  const perMatch =
    /(\d+(?:\.\d+)?)\s*(?:requests?|predictions?)\s*(?:per|\/)\s*(minute|min|second|sec)/i.exec(detail);
  if (perMatch) {
    const count = Number(perMatch[1]);
    const windowMs = perMatch[2].toLowerCase().startsWith("m") ? 60_000 : 1000;
    if (count > 0) intervalMs = Math.ceil(windowMs / count);
  }
  return { retryAfterMs, intervalMs };
}

function waitForFetch(promise: Promise<Response>, signal?: AbortSignal): Promise<Response> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new AiAbortedError());
      return;
    }
    const onAbort = () => reject(new AiAbortedError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export class ReplicateClient implements AiClient {
  private readonly token: string;
  private readonly models: Record<AiRole, string>;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRateLimitRetries: number;
  private readonly maxTransientRetries: number;
  private readonly maxRetryDelayMs: number;
  private throttleIntervalMs = 0;
  private lastCreateAt = 0;
  private readonly inputFieldsCache = new Map<string, Record<string, any> | null>();

  constructor(opts: ReplicateOptions = {}) {
    const token = opts.token ?? process.env.REPLICATE_API_TOKEN ?? "";
    if (!token) {
      throw new MissingTokenError(
        "Replicate API token is missing. Set REPLICATE_API_TOKEN or run `bdn settings set replicate_token <token>`.\n" +
          "Get a token at https://replicate.com/account/api-tokens",
      );
    }
    this.token = token;
    this.models = { ...DEFAULT_MODELS, ...(opts.models ?? {}) };
    this.baseUrl = (opts.baseUrl ?? "https://api.replicate.com").replace(/\/$/, "");
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.maxWaitMs = opts.maxWaitMs ?? 10 * 60 * 1000;
    this.maxRateLimitRetries = Math.max(0, opts.maxRateLimitRetries ?? 6);
    this.maxTransientRetries = Math.max(0, opts.maxTransientRetries ?? 3);
    this.maxRetryDelayMs = Math.max(1000, opts.maxRetryDelayMs ?? 90_000);
    const f = opts.fetchImpl ?? globalThis.fetch;
    this.fetchImpl = ((input: any, init?: any) => f(input, init)) as typeof fetch;
  }

  modelFor(role: AiRole): string {
    return this.models[role] ?? this.models.implement ?? DEFAULT_MODEL;
  }

  private async requestJson(url: string, init: RequestInit, signal?: AbortSignal): Promise<{ res: Response; data: any; text: string }> {
    let res: Response;
    try {
      res = await waitForFetch(
        this.fetchImpl(url, {
          ...init,
          signal,
        }),
        signal,
      );
    } catch (err: any) {
      if (isAbortError(err) || signal?.aborted) throw new AiAbortedError();
      throw new ReplicateError(`Replicate network error: ${err?.message ?? err}`);
    }
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { res, data, text };
  }

  private async cancelPrediction(prediction: Prediction, signal?: AbortSignal): Promise<void> {
    if (!prediction?.urls?.cancel && !prediction?.id) return;
    const url = prediction.urls?.cancel ?? `${this.baseUrl}/v1/predictions/${prediction.id}/cancel`;
    try {
      await this.fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      /* best effort cancel */
    }
    if (signal?.aborted) return;
  }

  private buildInputVariants(req: AiRequest): Record<string, any>[] {
    const maxTokens = req.maxTokens ?? 16384;
    const temperature = req.temperature ?? 0.2;
    const combined = `${req.system}\n\n${req.prompt}`;
    return [
      { prompt: req.prompt, system_prompt: req.system, max_tokens: maxTokens, temperature },
      { prompt: combined, max_tokens: maxTokens, temperature },
      { prompt: combined },
      { prompt: req.prompt, system_prompt: req.system },
    ];
  }

  /** Read the model's input schema once so we send only fields it accepts (saves 422 attempts and rate limit). */
  private async getModelInputFields(model: string): Promise<Record<string, any> | null> {
    if (this.inputFieldsCache.has(model)) return this.inputFieldsCache.get(model) ?? null;
    let fields: Record<string, any> | null = null;
    const clean = model.trim();
    if (!clean.includes(":") && clean.includes("/")) {
      const [owner, ...rest] = clean.split("/");
      const name = rest.join("/");
      try {
        const res = await this.fetchImpl(
          `${this.baseUrl}/v1/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
          {
            method: "GET",
            headers: { Authorization: `Bearer ${this.token}` },
            signal: AbortSignal.timeout(8000),
          },
        );
        if (res.ok) {
          const data: any = await res.json();
          const props = data?.latest_version?.openapi_schema?.components?.schemas?.Input?.properties;
          if (props && typeof props === "object" && !Array.isArray(props)) fields = props as Record<string, any>;
        }
      } catch {
        fields = null;
      }
    }
    this.inputFieldsCache.set(model, fields);
    return fields;
  }

  /** Build one input object from the model's schema fields (prompt, system prompt, max tokens, temperature). */
  private buildSchemaInput(req: AiRequest, fields: Record<string, any>): Record<string, any> | null {
    if (!("prompt" in fields)) return null;
    const input: Record<string, any> = {};
    const systemField =
      "system_prompt" in fields ? "system_prompt" : "system_instruction" in fields ? "system_instruction" : null;
    if (systemField) {
      input.prompt = req.prompt;
      input[systemField] = req.system;
    } else {
      input.prompt = `${req.system}\n\n${req.prompt}`;
    }
    const tokenField = ["max_tokens", "max_completion_tokens", "max_output_tokens"].find((f) => f in fields);
    if (tokenField) {
      const schema = fields[tokenField] ?? {};
      let value = req.maxTokens ?? 16384;
      if (typeof schema.maximum === "number") value = Math.min(value, schema.maximum);
      if (typeof schema.minimum === "number") value = Math.max(value, schema.minimum);
      input[tokenField] = value;
    }
    if ("temperature" in fields) {
      const schema = fields.temperature ?? {};
      let value = req.temperature ?? 0.2;
      if (typeof schema.maximum === "number") value = Math.min(value, schema.maximum);
      if (typeof schema.minimum === "number") value = Math.max(value, schema.minimum);
      input.temperature = value;
    }
    return input;
  }

  /** After a 429, keep space between prediction creations so the low-credit limit is not hit again. */
  private async waitForCreateSlot(signal?: AbortSignal): Promise<void> {
    if (!this.throttleIntervalMs || !this.lastCreateAt) return;
    const waitMs = this.lastCreateAt + this.throttleIntervalMs - Date.now();
    if (waitMs > 0) await sleep(waitMs, signal);
  }

  private retryInfo(req: AiRequest, info: AiRetryInfo): void {
    try {
      req.onRetry?.(info);
    } catch {
      /* retry listeners must never break the request */
    }
  }

  private async createPrediction(
    model: string,
    target: { url: string; version?: string },
    input: Record<string, any>,
    req: AiRequest,
  ): Promise<CreateOutcome> {
    const body: Record<string, any> = { input };
    if (target.version) body.version = target.version;
    let lastError: ReplicateError | null = null;
    let rateRetries = 0;
    let transientRetries = 0;

    while (true) {
      if (req.signal?.aborted) throw new AiAbortedError();
      await this.waitForCreateSlot(req.signal);
      this.lastCreateAt = Date.now();
      try {
        const { res, data, text } = await this.requestJson(
          target.url,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.token}`,
              "Content-Type": "application/json",
              Prefer: "wait=60",
            },
            body: JSON.stringify(body),
          },
          req.signal,
        );
        if (res.ok) return { kind: "prediction", prediction: data as Prediction };
        const detail = data?.detail ?? data?.title ?? text.slice(0, 500);
        const detailText = typeof detail === "string" ? detail : JSON.stringify(detail);
        // Deprecated/disabled/missing models fail at once; trying other input variants cannot help.
        if (isModelUnavailableError(res.status, detailText)) {
          throw new ReplicateError(modelUnavailableMessage(model, res.status, detailText), res.status);
        }
        lastError = new ReplicateError(`Replicate API error (${res.status}): ${detailText}`, res.status);
        // 422/400 = input schema mismatch; try the next input variant.
        if (res.status === 422 || res.status === 400) return { kind: "next-variant", error: lastError };
        if (res.status === 401 || res.status === 403) {
          throw new ReplicateError(`Replicate authentication failed (${res.status}). Check REPLICATE_API_TOKEN.`, res.status);
        }
        if (res.status === 429) {
          const parsed = parseRetryDelayFromText(`${detailText} ${text}`);
          if (parsed.intervalMs) {
            this.throttleIntervalMs = Math.min(
              this.maxRetryDelayMs,
              Math.max(this.throttleIntervalMs, parsed.intervalMs),
            );
          }
          const headerDelay = parseRetryAfterHeader(res.headers?.get?.("retry-after"));
          const bodyDelay = typeof data?.retry_after === "number" ? Math.max(0, data.retry_after * 1000) : null;
          const fallbackDelay = Math.min(60_000, 5000 * 2 ** Math.min(rateRetries, 4));
          const baseDelay = headerDelay ?? bodyDelay ?? parsed.retryAfterMs ?? fallbackDelay;
          const delayMs = Math.min(this.maxRetryDelayMs, Math.max(250, baseDelay + 750));
          if (rateRetries >= this.maxRateLimitRetries) {
            throw new ReplicateError(
              `Replicate rate limit (429) is still active after ${rateRetries} ${
                rateRetries === 1 ? "retry" : "retries"
              }. Wait about ${Math.ceil(
                delayMs / 1000,
              )}s, then resume with \`bdn continue\` (or the Continue button in the web UI).\nLast error: ${detailText}`,
              429,
            );
          }
          rateRetries++;
          this.retryInfo(req, {
            attempt: rateRetries,
            maxAttempts: this.maxRateLimitRetries,
            delayMs,
            status: 429,
            reason: parsed.intervalMs
              ? `rate limit (about ${Math.max(1, Math.round(parsed.intervalMs / 1000))}s between predictions)`
              : "rate limit",
          });
          await sleep(delayMs, req.signal);
          continue;
        }
        if (res.status >= 500) {
          if (transientRetries >= this.maxTransientRetries) throw lastError;
          transientRetries++;
          const delayMs = Math.min(this.maxRetryDelayMs, 1000 * 2 ** (transientRetries - 1));
          this.retryInfo(req, {
            attempt: transientRetries,
            maxAttempts: this.maxTransientRetries,
            delayMs,
            status: res.status,
            reason: `server error (${res.status})`,
          });
          await sleep(delayMs, req.signal);
          continue;
        }
        throw lastError;
      } catch (err) {
        if (err instanceof AiAbortedError) throw err;
        // Errors with an HTTP status are final (auth, exhausted 429, other 4xx).
        if (err instanceof ReplicateError && err.status !== undefined) throw err;
        lastError =
          err instanceof ReplicateError
            ? err
            : new ReplicateError(`Replicate request failed: ${(err as Error)?.message ?? err}`);
        if (transientRetries >= this.maxTransientRetries) throw lastError;
        transientRetries++;
        const delayMs = Math.min(this.maxRetryDelayMs, 1000 * 2 ** (transientRetries - 1));
        this.retryInfo(req, {
          attempt: transientRetries,
          maxAttempts: this.maxTransientRetries,
          delayMs,
          reason: "network error",
        });
        await sleep(delayMs, req.signal);
      }
    }
  }

  private async getPredictionStatus(prediction: Prediction, req: AiRequest): Promise<Prediction> {
    const getUrl = prediction.urls?.get ?? `${this.baseUrl}/v1/predictions/${prediction.id}`;
    let retries = 0;
    while (true) {
      if (req.signal?.aborted) {
        await this.cancelPrediction(prediction, req.signal);
        throw new AiAbortedError();
      }
      try {
        const { res, data, text } = await this.requestJson(
          getUrl,
          { method: "GET", headers: { Authorization: `Bearer ${this.token}` } },
          req.signal,
        );
        if (res.ok) return data as Prediction;
        const error = new ReplicateError(
          `Could not fetch prediction status (${res.status}): ${text.slice(0, 300)}`,
          res.status,
        );
        if ((res.status === 429 || res.status >= 500) && retries < this.maxTransientRetries) {
          retries++;
          const parsed = parseRetryDelayFromText(text);
          const fallback = Math.min(30_000, 1000 * 2 ** (retries - 1));
          const baseDelay =
            parseRetryAfterHeader(res.headers?.get?.("retry-after")) ?? parsed.retryAfterMs ?? fallback;
          const delayMs = Math.min(this.maxRetryDelayMs, Math.max(250, baseDelay));
          this.retryInfo(req, {
            attempt: retries,
            maxAttempts: this.maxTransientRetries,
            delayMs,
            status: res.status,
            reason: "could not fetch prediction status",
          });
          await sleep(delayMs, req.signal);
          continue;
        }
        throw error;
      } catch (err) {
        if (err instanceof AiAbortedError) {
          await this.cancelPrediction(prediction, req.signal);
          throw err;
        }
        if (err instanceof ReplicateError && err.status !== undefined) throw err;
        if (retries >= this.maxTransientRetries) throw err;
        retries++;
        const delayMs = Math.min(this.maxRetryDelayMs, 1000 * 2 ** (retries - 1));
        this.retryInfo(req, {
          attempt: retries,
          maxAttempts: this.maxTransientRetries,
          delayMs,
          reason: "network error while polling",
        });
        await sleep(delayMs, req.signal);
      }
    }
  }

  async complete(req: AiRequest): Promise<string> {
    const model = this.modelFor(req.role);
    let prediction: Prediction | null = null;
    const target = buildPredictionRequest(model, this.baseUrl);
    const fields = await this.getModelInputFields(model);
    const schemaInput = fields ? this.buildSchemaInput(req, fields) : null;
    const variants = schemaInput ? [schemaInput] : this.buildInputVariants(req);
    let lastError: ReplicateError | null = null;

    for (const variant of variants) {
      const outcome = await this.createPrediction(model, target, variant, req);
      if (outcome.kind === "prediction") {
        prediction = outcome.prediction;
        break;
      }
      lastError = outcome.error;
    }

    if (!prediction) {
      throw lastError ?? new ReplicateError("Replicate did not accept the prediction request.");
    }

    // Poll until the prediction reaches a terminal state.
    const startedAt = Date.now();
    while (prediction.status && ["starting", "processing"].includes(prediction.status)) {
      if (req.signal?.aborted) {
        await this.cancelPrediction(prediction, req.signal);
        throw new AiAbortedError();
      }
      if (Date.now() - startedAt > this.maxWaitMs) {
        await this.cancelPrediction(prediction);
        throw new ReplicateError(`Replicate prediction timed out after ${Math.round(this.maxWaitMs / 1000)}s.`);
      }
      try {
        await sleep(this.pollIntervalMs, req.signal);
      } catch (err) {
        if (err instanceof AiAbortedError) {
          await this.cancelPrediction(prediction);
        }
        throw err;
      }
      prediction = await this.getPredictionStatus(prediction, req);
    }

    if (prediction.status === "failed") {
      const errObj = prediction.error;
      const msg = typeof errObj === "string" ? errObj : errObj ? JSON.stringify(errObj) : "unknown error";
      throw new ReplicateError(`Replicate prediction failed: ${msg}`);
    }
    if (prediction.status === "canceled") throw new AiAbortedError("Replicate prediction was canceled.");
    if (prediction.status !== "succeeded" && prediction.status !== undefined) {
      throw new ReplicateError(`Replicate prediction ended with unexpected status: ${prediction.status}`);
    }
    const text = extractOutput(prediction.output);
    if (!text.trim()) throw new ReplicateError("Replicate returned an empty response.");
    return text;
  }
}
