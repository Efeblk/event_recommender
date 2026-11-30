/**
 * Gemini slot reader (experiment). One structured Gemini call answers the same
 * candidate questions as reader v3: code still proposes the calendar, places,
 * number occurrences and topic keys, and `composeReader` still owns calendar
 * math, place hierarchy and the hard/soft plan contract. Only the extraction
 * step changes: one compact call instead of many Jev judgments.
 */
import type { ParserInput } from './contract.ts';
import type { Answer, JevResponse, Question } from './parse-core.ts';
import { buildReaderRequest, type ReaderRequest } from './reader-v3.ts';

export const GEMINI_READER_VERSION = 'gemini-slots-2';

const DAY_KEY = /^d\d+$/u;

const SYSTEM = [
  'You read one request for events to attend in Istanbul.',
  'Fill every field of the response schema. Each field is a separate question; its description says what to judge.',
  'Answer only from what the message states. Do not guess conditions the message does not state.',
  'Use `calendar` for every date: answer with a calendar key such as "d3", or "none".',
  '`numbersInMessage[i]` is the number that `number_role_<i>` asks about.',
  'One phrase can answer several fields: "bu akşam" / "tonight" sets the date (today) and time = evening; "cumartesi gecesi" sets the date and time = evening.',
  'A side of Istanbul alone ("Avrupa yakasında", "on the Asian side") is a wanted place: place = in, side = europe or asia, district = none.',
  'ITEM ROLES. Fields that ask how the message treats an item (category_*, topic_*, experience_*, content_*, mood_*) use four options:',
  'no = the message does not name the item itself; related, broader or narrower items, and words with another meaning, do not count.',
  'want = the message asks for it, or accepts it as one of its options (for experience_*: also when it rules out its opposite).',
  'optional = the message names it only as a possibility or preference ("olabilir", "tercihen", "ideally").',
  'exclude = the message names the item itself and rules it out ("olmasın", "hariç", "dışında", "istemiyorum", "no", "except"). A negation that names a different item does not exclude it, and "it does not have to be" ("illa ... olmasın", "şart değil") is not an exclusion.',
  'For topic_* fields only: want = the events must be of this genre or topic, because the message names it as what the event is ("caz konseri", "a pottery workshop", "rock dinletisi") or as one of such options; optional = only a vibe, mood, style or wish, not what the event must be ("caz barı havası", "jazzy", "-vari", "olabilir", "tercihen", "ideally").',
  'When a field has an `Evidence` clause, judge only that clause: it is the complete clause for this item. A negation in another clause does not reach it; a trailing negation applies to every item of its own coordinated phrase ("A veya B olmasın" excludes both).',
].join(' ');

const CONTEXT =
  'The message is a request for events to attend in Istanbul; answer only from what it states.';
const ITEM_ROLES = ['no', 'want', 'optional', 'exclude'];
const isItem = (keys: string[]) =>
  keys.length === ITEM_ROLES.length && ITEM_ROLES.every((role) => keys.includes(role));

function instructionText(question: Question): string {
  const instructions = question.instructions as unknown;
  // The system instruction states the shared context once.
  if (typeof instructions === 'string') return instructions.replace(CONTEXT, '').trim();
  if (instructions && typeof instructions === 'object') {
    const { evidence, question: text } = instructions as { evidence?: string; question?: string };
    return `${text ?? ''} Evidence: "${evidence ?? ''}"`.trim();
  }
  return '';
}

/** One schema property for one reader question. */
function property(question: Question): Record<string, unknown> {
  const text = instructionText(question);
  if (question.type === 'noul')
    return { type: 'boolean', description: `${text} Answer true or false.` };
  const keys = Object.keys(question.criteria);
  // Item roles are defined once in the system instruction.
  if (isItem(keys))
    return { type: 'string', enum: ITEM_ROLES, description: `${text} Options: ITEM ROLES.` };
  const days = keys.filter((key) => DAY_KEY.test(key));
  const listed = keys
    .filter((key) => !DAY_KEY.test(key))
    .map((key) => [key, question.criteria[key]] as const)
    // Hour and minute options describe themselves.
    .filter(([key, meaning]) => meaning !== key && meaning !== `:${key}`)
    .map(([key, meaning]) => `- ${key}: ${meaning}`);
  const dayNote = days.length ? `\nOr a calendar key d0-d${days.length - 1}.` : '';
  return {
    type: 'string',
    enum: keys,
    description: `${text}${listed.length ? `\nOptions:\n${listed.join('\n')}` : ''}${dayNote}`,
  };
}

export function buildGeminiReaderRequest(input: ParserInput) {
  const built = buildReaderRequest(input);
  const ids = Object.keys(built.questions);
  const schema = {
    type: 'object',
    properties: Object.fromEntries(ids.map((id) => [id, property(built.questions[id])])),
    required: ids,
    propertyOrdering: ids,
  };
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(built.state) }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
      thinkingConfig: { thinkingLevel: 'minimal' },
    },
  };
  return { built, body };
}

export interface GeminiUsage {
  input_tokens: number;
  /** Output and thinking tokens; both are billed as output. */
  output_tokens: number;
}

/**
 * Converts Gemini's slot answers to the Jev answer shape that `composeReader`
 * reads. A chosen option has probability 1; a boolean is 1 or 0. Returns null
 * when any answer is missing or outside its options.
 */
export function slotAnswersToJev(
  built: ReaderRequest,
  slots: unknown,
  model: string,
  usage: GeminiUsage,
): JevResponse | null {
  if (!slots || typeof slots !== 'object' || Array.isArray(slots)) return null;
  const values = slots as Record<string, unknown>;
  const answers: Record<string, Answer> = {};
  for (const [id, question] of Object.entries(built.questions)) {
    const value = values[id];
    if (question.type === 'noul') {
      if (typeof value !== 'boolean') return null;
      answers[id] = { type: 'noul', noul: value ? 1 : 0 };
      continue;
    }
    if (typeof value !== 'string' || !Object.hasOwn(question.criteria, value)) return null;
    answers[id] = { type: 'choice', choice: value, confidence: 1, probabilities: { [value]: 1 } };
  }
  return { model, answers, usage };
}

/** Reads the JSON text and billed tokens of one generateContent response. */
export function parseGeminiResponse(value: unknown): { slots: unknown; usage: GeminiUsage } | null {
  if (!value || typeof value !== 'object') return null;
  const response = value as {
    candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  };
  const candidate = response.candidates?.[0];
  if (!candidate || candidate.finishReason !== 'STOP') return null;
  const text = (candidate.content?.parts ?? [])
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
  const meta = response.usageMetadata ?? {};
  const usage = {
    input_tokens: meta.promptTokenCount ?? 0,
    output_tokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
  };
  try {
    return { slots: JSON.parse(text), usage };
  } catch {
    return null;
  }
}
