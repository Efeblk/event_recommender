import { withDeadline } from './deadline.ts';
import type { ParserInput } from '../parser/contract.ts';
import type { ParseResult } from '../parser/parse-core.ts';
import {
  buildGeminiReaderRequest,
  parseGeminiResponse,
  slotAnswersToJev,
} from '../parser/reader-gemini.ts';
import { composeReader } from '../parser/reader-v3.ts';

export const DEFAULT_GEMINI_READER_MODEL = 'gemini-3.5-flash-lite';
const UNAVAILABLE = 'Gemini reader unavailable.';
const MAX_RESPONSE_BYTES = 200_000;

export interface GeminiReaderConfig {
  apiKey: string;
  model: string;
}

export function geminiReaderConfigFrom(env: {
  GEMINI_API_KEY?: string;
  GEMINI_READER_MODEL?: string;
}): GeminiReaderConfig | null {
  const apiKey = env.GEMINI_API_KEY?.trim();
  const model = env.GEMINI_READER_MODEL?.trim() || DEFAULT_GEMINI_READER_MODEL;
  if (!/^gemini-[a-z0-9.-]{1,60}$/u.test(model))
    throw new Error('Invalid Gemini reader model configuration.');
  return apiKey ? { apiKey, model } : null;
}

export function geminiEndpoint(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

/** Reads one request with one Gemini call; code composes the plan. */
export async function interpretGeminiInput(
  input: ParserInput,
  options: {
    config: GeminiReaderConfig | null;
    fetcher?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<ParseResult> {
  const config = options.config;
  if (!config?.apiKey.trim()) throw new Error(UNAVAILABLE);
  const { built, body } = buildGeminiReaderRequest(input);
  const value = await withDeadline(
    options.timeoutMs ?? 15_000,
    UNAVAILABLE,
    async (signal) => {
      const response = await (options.fetcher ?? fetch)(geminiEndpoint(config.model), {
        method: 'POST',
        // The key stays in a header: cache keys and logs use only the URL and body.
        headers: { 'x-goog-api-key': config.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(UNAVAILABLE);
      }
      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES) throw new Error(UNAVAILABLE);
      return JSON.parse(text) as unknown;
    },
  );
  const parsed = parseGeminiResponse(value);
  const jev = parsed && slotAnswersToJev(built, parsed.slots, config.model, parsed.usage);
  if (!jev) throw new Error(UNAVAILABLE);
  return composeReader(input, built, jev);
}
