export type InputInterpreter = 'rules' | 'jev-v1' | 'span-v2';
export type InputReader = 'fields' | 'v3' | 'gemini-slots';
export type RankProvider = 'auto' | 'jev' | 'gemini';

/** The structured span parser is the default whenever Jev or Gemini is
 * configured. It cannot read requests without a provider, so it falls back to
 * the rules interpreter, which needs no provider. */
export function inputInterpreterFrom(
  env: { INPUT_INTERPRETER?: string },
  structuredConfigured: boolean,
): InputInterpreter {
  const configured = env.INPUT_INTERPRETER?.trim() || 'span-v2';
  if (
    configured !== 'rules' &&
    configured !== 'jev-v1' &&
    configured !== 'span-v2'
  )
    throw new Error('Invalid input interpreter configuration.');
  return configured === 'span-v2' && !structuredConfigured
    ? 'rules'
    : configured;
}

/** Uses Gemini slot filling by default when GEMINI_API_KEY is configured, and
 * falls back to Jev reader v3 when unavailable or unconfigured. */
export function inputReaderFrom(
  env: { INPUT_READER?: string },
  geminiConfigured = false,
): InputReader {
  const configured =
    env.INPUT_READER?.trim() || (geminiConfigured ? 'gemini-slots' : 'v3');
  if (
    configured !== 'fields' &&
    configured !== 'v3' &&
    configured !== 'gemini-slots'
  )
    throw new Error('Invalid input reader configuration.');
  return configured;
}

export function rankProviderFrom(env: { RANK_PROVIDER?: string }): RankProvider {
  const configured = env.RANK_PROVIDER?.trim() || 'auto';
  if (configured !== 'auto' && configured !== 'jev' && configured !== 'gemini')
    throw new Error('Invalid rank provider configuration.');
  return configured;
}
