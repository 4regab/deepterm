import { GoogleGenAI, Type } from "@google/genai";
import type { Schema } from "@google/genai";
import { runWithFallback } from "@/services/geminiFallback";

// Re-export Type for use in API routes
export { Type };
export type { Schema };
export { isRotatableKeyError } from "@/services/geminiFallback";

/** Loads GEMINI_API_KEY plus GEMINI_API_KEY_1…5, skipping duplicates. */
export function loadApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    keys.push(value);
  };
  add(env.GEMINI_API_KEY);
  for (let i = 1; i <= 5; i++) {
    add(env[`GEMINI_API_KEY_${i}`]);
  }
  return keys;
}

const API_KEYS = loadApiKeys();

if (API_KEYS.length === 0) {
  console.error("[GeminiClient] No API keys found. Set GEMINI_API_KEY_1 through GEMINI_API_KEY_5");
}

console.log(`[GeminiClient] Loaded ${API_KEYS.length} API key(s)`);

export interface GeminiRequestOptions {
  /** One model, or several tried in order when a model is overloaded or too slow. */
  model: string | readonly string[];
  contents: Array<{
    role: string;
    parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }>;
  }>;
  config: {
    systemInstruction?: string;
    temperature?: number;
    maxOutputTokens?: number;
    responseMimeType?: string;
    responseSchema?: Schema;
  };
  preferredKeyIndex?: number;
  signal?: AbortSignal;
}

export async function generateContentWithRotation(
  options: GeminiRequestOptions
): Promise<{ text: string; keyIndex: number; model: string }> {
  if (API_KEYS.length === 0) {
    throw new Error("No Gemini API keys configured");
  }

  const { preferredKeyIndex, signal, model, ...request } = options;
  const models = typeof model === "string" ? [model] : model;

  // Per-attempt timeouts and backoff are set in runWithFallback.
  return runWithFallback({
    keyCount: API_KEYS.length,
    preferredKeyIndex,
    models,
    signal,
    attempt: async ({ model: attemptModel, keyIndex, signal: attemptSignal }) => {
      const ai = new GoogleGenAI({ apiKey: API_KEYS[keyIndex] });
      const response = await ai.models.generateContent({
        ...request,
        model: attemptModel,
        config: { ...request.config, abortSignal: attemptSignal },
      });
      return { text: response.text || "" };
    },
  });
}

export function getApiKeyCount(): number {
  return API_KEYS.length;
}

