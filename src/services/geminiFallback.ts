import { mergeAbortSignals, raceAbort, throwIfAborted } from "@/utils/abort";
import { rotationOrder } from "@/utils/geminiRotation";

/**
 * Models tried in order for document extraction. All accept PDF and image input.
 * Checked against the Gemini API model list and deprecations page (2026-12-15):
 * gemini-2.0-flash is shut down, and gemini-2.5-flash is only an alias to
 * gemini-3.5-flash-lite, so neither is used here.
 */
export const GEMINI_EXTRACTION_MODELS: readonly string[] = [
  "gemini-2.5-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
];

export const GEMINI_BUSY_MESSAGE = "The AI service is busy right now. Please try again in a minute.";

/** Every attempt failed because Gemini was overloaded, down, or too slow. */
export class GeminiBusyError extends Error {
  constructor(message = "Gemini is overloaded: all models and keys failed") {
    super(message);
    this.name = "GeminiBusyError";
  }
}

export type GeminiErrorClass =
  | "quota"
  | "invalid_key"
  | "overloaded"
  | "server_error"
  | "network"
  | "timeout"
  | "fatal";

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function httpStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return status;
  const match = errorMessage(error).match(/"code"\s*:\s*(\d{3})/);
  return match ? Number(match[1]) : undefined;
}

function isRateLimitError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes("429") ||
    message.includes("quota") ||
    message.includes("rate limit") ||
    message.includes("resource exhausted") ||
    message.includes("resource_exhausted") ||
    message.includes("too many requests")
  );
}

function isInvalidKeyError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes("api key not valid") ||
    message.includes("api_key_invalid") ||
    message.includes("invalid api key")
  );
}

/** Puts an error in one class. Only the class is logged, never the message. */
export function classifyGeminiError(error: unknown): GeminiErrorClass {
  if (isRateLimitError(error)) return "quota";
  if (isInvalidKeyError(error)) return "invalid_key";

  const status = httpStatus(error);
  // A known 4xx (bad prompt, safety, bad model) is never worth retrying.
  if (status !== undefined && status >= 400 && status < 500) return "fatal";
  const message = errorMessage(error).toLowerCase();
  if (
    status === 503 ||
    message.includes("unavailable") ||
    message.includes("overloaded") ||
    message.includes("high demand")
  ) {
    return "overloaded";
  }
  if (status === 500 || (status === undefined && /\b500\b/.test(message)) || message.includes("internal")) {
    return "server_error";
  }
  if (message.includes("fetch failed") || message.includes("econnreset")) return "network";
  return "fatal";
}

/** Continue the key ring for quota and dead keys; fail fast on prompt/model errors. */
export function isRotatableKeyError(error: unknown): boolean {
  const kind = classifyGeminiError(error);
  return kind === "quota" || kind === "invalid_key";
}

function isTransient(kind: GeminiErrorClass): boolean {
  return kind === "overloaded" || kind === "server_error" || kind === "network" || kind === "timeout";
}

export interface FallbackAttempt {
  model: string;
  keyIndex: number;
  signal: AbortSignal;
}

export interface FallbackOptions<T> {
  keyCount: number;
  preferredKeyIndex?: number;
  models: readonly string[];
  /** Runs one request. Must stop when `signal` aborts. */
  attempt: (attempt: FallbackAttempt) => Promise<T>;
  /** Overall abort signal for the whole request. */
  signal?: AbortSignal;
  /** Per-attempt timeout: first model, then every later model. */
  attemptTimeoutMs?: { first: number; rest: number };
  /** Wait before a retry after the 1st, then every later, transient failure. */
  backoffMs?: { first: number; rest: number };
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  log?: (line: string) => void;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return raceAbort(new Promise<void>((resolve) => setTimeout(resolve, ms)), signal);
}

/**
 * For each model in order, tries each key in order. Quota and dead keys move to
 * the next key at once. Overload, server and network errors and timeouts wait a
 * short jittered delay first. Anything else (bad prompt, safety) fails fast.
 */
export async function runWithFallback<T>(
  options: FallbackOptions<T>
): Promise<T & { model: string; keyIndex: number }> {
  const {
    keyCount,
    preferredKeyIndex = 0,
    models,
    attempt,
    signal,
    attemptTimeoutMs = { first: 35_000, rest: 25_000 },
    backoffMs = { first: 500, rest: 1500 },
    sleep = abortableSleep,
    random = Math.random,
    log = (line) => console.log(line),
  } = options;

  if (keyCount <= 0) throw new Error("No Gemini API keys configured");

  const keyOrder = rotationOrder(keyCount, preferredKeyIndex);
  const plan = models.flatMap((model, modelIndex) => keyOrder.map((keyIndex) => ({ model, keyIndex, modelIndex })));
  let transientFailures = 0;
  let lastError: Error | null = null;

  for (let n = 0; n < plan.length; n++) {
    const { model, keyIndex, modelIndex } = plan[n];
    throwIfAborted(signal);

    const attemptController = new AbortController();
    const timer = setTimeout(
      () => attemptController.abort(),
      modelIndex === 0 ? attemptTimeoutMs.first : attemptTimeoutMs.rest
    );
    const attemptSignal = mergeAbortSignals(signal, attemptController.signal) as AbortSignal;

    try {
      const value = await raceAbort(attempt({ model, keyIndex, signal: attemptSignal }), attemptSignal);
      log(`[GeminiClient] model=${model} key=${keyIndex + 1}/${keyCount} ok`);
      return { ...value, model, keyIndex };
    } catch (error) {
      // The caller gave up (client left or overall budget spent): stop, no more tries.
      throwIfAborted(signal);

      lastError = error instanceof Error ? error : new Error(String(error));
      const kind: GeminiErrorClass = attemptController.signal.aborted ? "timeout" : classifyGeminiError(error);
      log(`[GeminiClient] model=${model} key=${keyIndex + 1}/${keyCount} failed class=${kind}`);

      if (kind === "fatal") throw lastError;
      if (isTransient(kind)) {
        transientFailures++;
        if (n < plan.length - 1) {
          const base = transientFailures === 1 ? backoffMs.first : backoffMs.rest;
          await sleep(Math.round(base * (0.75 + random() * 0.5)), signal);
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if (transientFailures > 0) throw new GeminiBusyError();
  throw new Error("All API keys exhausted after retry. Please try again later.");
}
