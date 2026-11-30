import assert from 'node:assert/strict';
import test from 'node:test';
import { geminiReaderConfigFrom, interpretGeminiInput } from '../lib/gemini-reader.ts';
import type { ParserInput } from '../parser/contract.ts';
import { buildGeminiReaderRequest, slotAnswersToJev } from '../parser/reader-gemini.ts';

const input = (utterance: string): ParserInput => ({
  utterance,
  language: 'tr',
  referenceDate: '2026-10-26',
  timezone: 'Europe/Istanbul',
  previousState: null,
});

/** Neutral answers for every question, with `picks` overriding some. */
function slots(utterance: string, picks: Record<string, string | boolean> = {}) {
  const { built } = buildGeminiReaderRequest(input(utterance));
  return Object.fromEntries(
    Object.entries(built.questions).map(([id, question]) => {
      if (id in picks) return [id, picks[id]];
      if (question.type === 'noul') return [id, false];
      const keys = Object.keys(question.criteria);
      const neutral = ['none', 'no', 'unstated', 'events', 'whole', 'other', '00'].find((key) => keys.includes(key));
      return [id, neutral ?? keys[0]];
    }),
  );
}

function geminiResponse(answers: unknown, finishReason = 'STOP') {
  return new Response(
    JSON.stringify({
      candidates: [{ finishReason, content: { parts: [{ text: JSON.stringify(answers) }] } }],
      usageMetadata: { promptTokenCount: 9000, candidatesTokenCount: 700, thoughtsTokenCount: 100 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

void test('the Gemini schema asks every reader question with closed options', () => {
  const { built, body } = buildGeminiReaderRequest(input('Kadıköy veya Beşiktaş cumartesi caz konseri, rock olmasın'));
  const schema = body.generationConfig.responseJsonSchema;
  assert.deepEqual(schema.required, Object.keys(built.questions));
  const concert = schema.properties.category_concert as { enum: string[]; description: string };
  assert.deepEqual(concert.enum, ['no', 'want', 'optional', 'exclude']);
  assert.match(concert.description, /ITEM ROLES/);
  assert.ok('topic_jazz' in schema.properties && 'topic_rock' in schema.properties);
  const day = schema.properties.day_single as { enum: string[] };
  assert.equal(day.enum.length, 121);
  // The shared context is stated once, not in each field.
  assert.doesNotMatch(JSON.stringify(schema), /The message is a request for events/);
});

void test('slot answers outside their options are rejected', () => {
  const message = 'yarın konser';
  const { built } = buildGeminiReaderRequest(input(message));
  const usage = { input_tokens: 1, output_tokens: 1 };
  assert.ok(slotAnswersToJev(built, slots(message), 'gemini-test', usage));
  assert.equal(slotAnswersToJev(built, slots(message, { category_concert: 'maybe' }), 'gemini-test', usage), null);
  const missing = slots(message);
  delete (missing as Record<string, unknown>).order;
  assert.equal(slotAnswersToJev(built, missing, 'gemini-test', usage), null);
});

void test('code composes the Gemini slots into the reader v3 plan contract', async () => {
  const message = 'Kadıköy veya Beşiktaş cumartesi caz konseri, rock olmasın, kişi başı 500 TL altı';
  const answers = slots(message, {
    date_shape: 'single',
    day_single: 'd5',
    place: 'either',
    district: 'Kadıköy',
    district_2: 'Beşiktaş',
    category_concert: 'want',
    topic_jazz: 'want',
    topic_rock: 'exclude',
    budget: 'under',
    budget_basis: 'per_person',
    number_role_0: 'price_amount',
  });
  let calledUrl = '';
  let sentKeyInBody = false;
  const result = await interpretGeminiInput(input(message), {
    config: { apiKey: 'test-key', model: 'gemini-test' },
    fetcher: (async (url: string, init: RequestInit) => {
      calledUrl = url;
      sentKeyInBody = String(init.body).includes('test-key');
      return geminiResponse(answers);
    }) as typeof fetch,
  });
  assert.equal(result.status, 'accepted');
  assert.match(calledUrl, /models\/gemini-test:generateContent$/);
  assert.equal(sentKeyInBody, false);
  if (result.status !== 'accepted') return;
  const hard = JSON.stringify(result.resultingPlan.hard);
  assert.match(hard, /"kind":"date","from":"2026-10-31","to":"2026-10-31"/);
  assert.match(hard, /"name":"Kadıköy"/);
  assert.match(hard, /"name":"Beşiktaş"/);
  assert.match(hard, /"kind":"category","value":"concert"/);
  assert.match(hard, /"kind":"topic","value":"jazz"/);
  assert.match(hard, /"type":"not","child":\{"type":"atom","atom":\{"kind":"topic","value":"rock"/);
  assert.match(hard, /"kind":"budget","comparison":"lt","amount":500/);
  assert.deepEqual(result.debug.usage, { input_tokens: 9000, output_tokens: 800 });
});

void test('an unfinished or invalid Gemini response is unavailable, not a plan', async () => {
  const message = 'yarın konser';
  for (const response of [geminiResponse(slots(message), 'MAX_TOKENS'), geminiResponse({ order: 'none' })])
    await assert.rejects(
      interpretGeminiInput(input(message), {
        config: { apiKey: 'k', model: 'gemini-test' },
        fetcher: (async () => response) as typeof fetch,
      }),
      /unavailable/,
    );
});

void test('Gemini reader configuration needs a key and a plain model name', () => {
  assert.equal(geminiReaderConfigFrom({}), null);
  assert.deepEqual(geminiReaderConfigFrom({ GEMINI_API_KEY: ' k ' }), { apiKey: 'k', model: 'gemini-3.5-flash-lite' });
  assert.throws(() => geminiReaderConfigFrom({ GEMINI_API_KEY: 'k', GEMINI_READER_MODEL: '../x' }));
});
