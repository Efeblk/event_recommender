import { withDeadline } from './deadline.ts';
import { tryFastPreparse } from './fast-preparser.ts';
import {
  interpretGeminiSlots,
  type GeminiSlotConfig,
} from './gemini-slot-filler.ts';
import type { InputReader } from './interpreter-config.ts';
import type { JevConfig } from './jev.ts';
import type { ParserInput } from '../parser/contract.ts';
import { buildFieldRequest, composeFields } from '../parser/fields.ts';
import { buildReaderRequest, composeReader } from '../parser/reader-v3.ts';
import type { JevResponse, ParseResult } from '../parser/parse-core.ts';

const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const MAX_REQUEST_BYTES = 150_000;
const MAX_RESPONSE_BYTES = 200_000;
const UNAVAILABLE = 'Span interpreter unavailable.';

function hasValidEnvelope(value: unknown): value is JevResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const response = value as Partial<JevResponse>;
  const usage = response.usage;
  return (
    typeof response.model === 'string' &&
    /^jev-[a-z0-9.-]+$/u.test(response.model) &&
    Boolean(
      response.answers &&
      typeof response.answers === 'object' &&
      !Array.isArray(response.answers),
    ) &&
    Boolean(
      usage &&
      Number.isSafeInteger(usage.input_tokens) &&
      usage.input_tokens >= 0 &&
      Number.isSafeInteger(usage.output_tokens) &&
      usage.output_tokens >= 0,
    )
  );
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(UNAVAILABLE);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error(UNAVAILABLE);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function interpretSpanInput(
  input: ParserInput,
  options: {
    config: JevConfig | null;
    geminiConfig?: GeminiSlotConfig | null;
    fetcher?: typeof fetch;
    timeoutMs?: number;
    reader?: InputReader;
    /** Tier-0 deterministic fast path for unambiguous simple queries (default true for gemini-slots). */
    fastPreparse?: boolean;
  },
): Promise<ParseResult> {
  let fellBackToV3 = false;
  if (options.reader === 'gemini-slots') {
    if (options.fastPreparse !== false) {
      const fast = tryFastPreparse(input);
      if (fast) return fast;
    }
    if (options.geminiConfig?.apiKey.trim()) {
      try {
        return await interpretGeminiSlots(input, {
          config: options.geminiConfig,
          fetcher: options.fetcher,
          timeoutMs: options.timeoutMs,
        });
      } catch {
        if (!options.config?.apiKey.trim()) throw new Error(UNAVAILABLE);
        fellBackToV3 = true;
      }
    } else {
      if (!options.config?.apiKey.trim()) throw new Error(UNAVAILABLE);
      fellBackToV3 = true;
    }
  }
  const useV3 = options.reader === 'v3' || fellBackToV3;
  const built = useV3 ? buildReaderRequest(input) : buildFieldRequest(input);
  try {
    const config = options.config;
    if (!config?.apiKey.trim() || !/^jev-[a-z0-9.-]+$/u.test(config.model))
      throw new Error(UNAVAILABLE);
    const serialized = JSON.stringify({
      model: config.model,
      state: built.state,
      questions: built.questions,
    });
    if (new TextEncoder().encode(serialized).byteLength > MAX_REQUEST_BYTES)
      throw new Error(UNAVAILABLE);

    const value = await withDeadline(
      options.timeoutMs ?? 15_000,
      UNAVAILABLE,
      async (signal) => {
        const response = await (options.fetcher ?? fetch)(ENDPOINT, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: serialized,
          redirect: 'manual',
          signal,
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(UNAVAILABLE);
        }
        return readBoundedJson(response);
      },
    );
    if (!hasValidEnvelope(value)) throw new Error(UNAVAILABLE);
    const result = useV3
      ? composeReader(input, built as ReturnType<typeof buildReaderRequest>, value)
      : composeFields(input, built as ReturnType<typeof buildFieldRequest>, value);
    if (
      result.status === 'unsupported' &&
      result.reason === 'invalid or incomplete provider judgments'
    )
      throw new Error(UNAVAILABLE);
    if (fellBackToV3) {
      result.debug.answers.reader = 'v3-fallback';
    }
    return result;
  } catch {
    throw new Error(UNAVAILABLE);
  }
}
