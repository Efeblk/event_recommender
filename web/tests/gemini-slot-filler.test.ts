import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCalendarAnchor,
  buildSlotFillerRequest,
  interpretGeminiSlots,
  parseSlotFillerResponse,
  slotsToPlan,
} from '../lib/gemini-slot-filler.ts';
import { interpretSpanInput } from '../lib/span-interpreter.ts';
import { recommendRequest } from '../lib/recommend.ts';
import { buildReaderRequest } from '../parser/reader-v3.ts';
import type { EventRecord } from '../lib/types.ts';

void test('buildCalendarAnchor states Sunday weekend as today only', () => {
  const anchor = buildCalendarAnchor('2026-10-04');
  assert.match(anchor, /Today \(Istanbul\): 2026-10-04 \(Sunday\)/u);
  assert.match(anchor, /this weekend: 2026-10-04\.\.2026-10-04 \(today is Sunday\)/u);
  assert.match(anchor, /Next week: 2026-10-05\.\.2026-10-11/u);
});

void test('buildCalendarAnchor lists 21 days from Monday', () => {
  const anchor = buildCalendarAnchor('2026-10-26');
  assert.match(anchor, /Tomorrow: 2026-10-27 \(Tuesday\)/u);
  assert.match(anchor, /2026-10-30 Fri\/Cum/u);
  assert.match(anchor, /2026-10-31 Sat\/Cmt/u);
  assert.match(anchor, /2026-11-08 Sun\/Paz/u);
  assert.match(anchor, /Max bookable date \(\+119d\): 2027-02-22/u);
});

void test('buildSlotFillerRequest uses temperature 0, json schema and thinkingLevel', () => {
  const req = buildSlotFillerRequest(
    {
      utterance: 'Yarın akşam Beşiktaşta tiyatro',
      language: 'tr',
      referenceDate: '2026-10-26',
      timezone: 'Europe/Istanbul',
      previousState: null,
    },
    { thinkingLevel: 'low' },
  );
  assert.equal(req.generationConfig.temperature, 0);
  assert.equal(req.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(req.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
  assert.ok(JSON.stringify(req).length < 15_000);
});

void test('slotsToPlan clamps in-progress date ranges to referenceDate', () => {
  const result = slotsToPlan(
    {
      outcome: 'search',
      date: { kind: 'range', from: '2026-09-01', to: '2026-11-30' },
      partySize: 2,
      budget: { kind: 'lte', amount: 1000, basis: 'group_total' },
    },
    '2026-10-26',
  );
  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.plan.hard, {
    type: 'all',
    children: [
      { type: 'atom', atom: { kind: 'date', from: '2026-10-26', to: '2026-11-30' } },
      { type: 'atom', atom: { kind: 'party', count: 2 } },
      {
        type: 'atom',
        atom: {
          kind: 'budget',
          comparison: 'lte',
          amount: 1000,
          currency: 'TRY',
          basis: 'group_total',
        },
      },
    ],
  });
});

void test('slotsToPlan ignores excluded neighborhoods without excluding parent district', () => {
  const result = slotsToPlan(
    {
      outcome: 'search',
      places: [
        { name: 'Kadıköy', role: 'hard' },
        { name: 'Moda', districtHint: 'Kadıköy', role: 'exclude' },
      ],
      categories: [{ value: 'theatre', role: 'hard' }],
    },
    '2026-10-26',
  );
  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.plan.hard, {
    type: 'all',
    children: [
      { type: 'atom', atom: { kind: 'location', name: 'Kadıköy', precision: 'district' } },
      { type: 'atom', atom: { kind: 'category', value: 'theatre' } },
    ],
  });
});

void test('slotsToPlan resolves Levent via districtHint and Maslak via placeOf', () => {
  const result = slotsToPlan(
    {
      outcome: 'search',
      places: [
        { name: 'Levent', districtHint: 'Beşiktaş', role: 'hard' },
        { name: 'Maslak', role: 'hard' },
      ],
    },
    '2026-10-26',
  );
  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.plan.hard, {
    type: 'all',
    children: [
      {
        type: 'any',
        children: [
          { type: 'atom', atom: { kind: 'location', name: 'Beşiktaş', precision: 'district' } },
          { type: 'atom', atom: { kind: 'location', name: 'Sarıyer', precision: 'district' } },
        ],
      },
    ],
  });
});

void test('slotsToPlan keeps around budget, moods, and exclusion-only positive topics out of hard', () => {
  const result = slotsToPlan(
    {
      outcome: 'search',
      categories: [
        { value: 'concert', role: 'hard' },
        { value: 'show', role: 'hard' },
      ],
      topics: [
        { value: 'bar', role: 'hard' },
        { value: 'horror', role: 'exclude' },
      ],
      experiences: [
        { value: 'outdoors', role: 'hard' },
        { value: 'quiet', role: 'hard' },
      ],
      excludeContent: ['profanity'],
      moods: ['calm'],
      budget: { kind: 'approx', amount: 600 },
    },
    '2026-10-26',
  );
  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.plan.hard, {
    type: 'all',
    children: [
      { type: 'atom', atom: { kind: 'category', value: 'concert' } },
      { type: 'not', child: { type: 'atom', atom: { kind: 'topic', value: 'horror' } } },
      { type: 'atom', atom: { kind: 'experience', value: 'outdoors' } },
      { type: 'not', child: { type: 'atom', atom: { kind: 'content', value: 'profanity' } } },
    ],
  });
  assert.equal(result.plan.preferences.length, 4);
});

void test('slotsToPlan maps cheap_no_amount to order cheapest without inventing a cap', () => {
  const result = slotsToPlan(
    {
      outcome: 'search',
      categories: [{ value: 'exhibition', role: 'hard' }],
      budget: { kind: 'cheap_no_amount' },
    },
    '2026-10-26',
  );
  assert.equal(result.status, 'accepted');
  assert.equal(result.plan.order, 'cheapest');
  assert.deepEqual(result.plan.hard, {
    type: 'all',
    children: [{ type: 'atom', atom: { kind: 'category', value: 'exhibition' } }],
  });
});

void test('parseSlotFillerResponse separates thought and candidate tokens', () => {
  const parsed = parseSlotFillerResponse({
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          parts: [
            { text: 'thinking...', thought: true },
            { text: '{"outcome":"search","partySize":2}' },
          ],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 1800,
      candidatesTokenCount: 25,
      thoughtsTokenCount: 150,
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.slots.partySize, 2);
  assert.deepEqual(parsed.usage, {
    input_tokens: 1800,
    output_tokens: 175,
    thinking_tokens: 150,
    candidate_tokens: 25,
    cached_tokens: 0,
  });
});

void test('slotsToPlan maps hard kids topic to children companion and maps decline reasons', () => {
  const kids = slotsToPlan(
    {
      outcome: 'search',
      topics: [{ value: 'kids', role: 'hard' }],
      places: [{ name: 'Bakırköy', role: 'hard' }],
    },
    '2026-10-26',
  );
  assert.equal(kids.status, 'accepted');
  assert.deepEqual(kids.plan.hard, {
    type: 'all',
    children: [
      { type: 'atom', atom: { kind: 'location', name: 'Bakırköy', precision: 'district' } },
      { type: 'atom', atom: { kind: 'companion', value: 'children' } },
    ],
  });
  assert.deepEqual(
    slotsToPlan({ outcome: 'decline', declineReason: 'other_city' }, '2026-10-26'),
    { status: 'decline', reason: 'unsupported outside_location' },
  );
  assert.deepEqual(
    slotsToPlan({ outcome: 'decline', declineReason: 'past_date' }, '2026-10-26'),
    { status: 'decline', reason: 'past date' },
  );
});

void test('interpretGeminiSlots rejects oversized responses and hides secrets on HTTP 503', async () => {
  const input = {
    utterance: 'Yarın akşam tiyatro',
    language: 'tr' as const,
    referenceDate: '2026-10-26',
    timezone: 'Europe/Istanbul' as const,
    previousState: null,
  };
  await assert.rejects(
    () =>
      interpretGeminiSlots(input, {
        config: { apiKey: 'secret-key-123', model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
        fetcher: async () =>
          new Response('secret-key-123 backend failure', { status: 503 }),
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'Gemini slot filler unavailable.');
      assert.ok(!err.message.includes('secret-key-123'));
      return true;
    },
  );
  await assert.rejects(
    () =>
      interpretGeminiSlots(input, {
        config: { apiKey: 'secret-key-123', model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
        fetcher: async () => new Response('x'.repeat(250_000), { status: 200 }),
      }),
    /Gemini slot filler unavailable\./u,
  );
});

function geminiOkResponse(slots: unknown) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          finishReason: 'STOP',
          content: { parts: [{ text: JSON.stringify(slots) }] },
        },
      ],
      usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 40 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function jevV3TheatreResponse(input: Parameters<typeof buildReaderRequest>[0]) {
  const built = buildReaderRequest(input);
  const answers: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(built.questions)) {
    if (q.type === 'noul') {
      answers[id] = { type: 'noul', noul: 0 };
    } else if (id === 'scope') {
      answers[id] = { type: 'choice', choice: 'events', confidence: 1, probabilities: { events: 1 } };
    } else if (id === 'category_theatre') {
      answers[id] = { type: 'choice', choice: 'want', confidence: 1, probabilities: { want: 1 } };
    } else if (id.startsWith('number_role_')) {
      answers[id] = { type: 'choice', choice: 'other', confidence: 1, probabilities: { other: 1 } };
    } else {
      const first = Object.keys(q.criteria)[0];
      answers[id] = { type: 'choice', choice: first, confidence: 1, probabilities: { [first]: 1 } };
    }
  }
  return new Response(
    JSON.stringify({
      model: 'jev-1.13.0',
      answers,
      usage: { input_tokens: 1000, output_tokens: 0 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  return typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

void test('interpretSpanInput uses Gemini primary and falls back to Jev v3 on Gemini 503', async () => {
  const input = {
    utterance: 'İstanbulda sakin bir tiyatro',
    language: 'tr' as const,
    referenceDate: '2026-10-26',
    timezone: 'Europe/Istanbul' as const,
    previousState: null,
  };
  const calls: string[] = [];
  const primary = await interpretSpanInput(input, {
    config: { apiKey: 'jev-key', model: 'jev-1.13.0' },
    geminiConfig: { apiKey: 'gem-key', model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
    reader: 'gemini-slots',
    fetcher: async (url) => {
      const href = requestUrl(url);
      calls.push(href);
      return geminiOkResponse({
        outcome: 'search',
        categories: [{ value: 'theatre', role: 'hard' }],
      });
    },
  });
  assert.equal(primary.status, 'accepted');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /generativelanguage\.googleapis\.com/u);
  assert.equal(primary.debug.answers.reader, 'gemini-slots');

  const fallbackCalls: string[] = [];
  const fallback = await interpretSpanInput(input, {
    config: { apiKey: 'jev-key', model: 'jev-1.13.0' },
    geminiConfig: { apiKey: 'gem-key', model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
    reader: 'gemini-slots',
    fetcher: async (url) => {
      const href = requestUrl(url);
      fallbackCalls.push(href);
      if (href.includes('generativelanguage.googleapis.com')) {
        return new Response('unavailable', { status: 503 });
      }
      return jevV3TheatreResponse(input);
    },
  });
  assert.equal(fallback.status, 'accepted');
  assert.equal(fallbackCalls.length, 2);
  assert.match(fallbackCalls[0], /generativelanguage\.googleapis\.com/u);
  assert.match(fallbackCalls[1], /api\.typesafe\.ai/u);
  assert.equal(fallback.debug.answers.reader, 'v3-fallback');
});

void test('recommendRequest runs end-to-end with gemini-slots primary and falls back on 503', async () => {
  const now = new Date('2026-10-26T10:00:00.000Z');
  const candidate: EventRecord = {
    id: 'ev-1',
    title: 'Kadıköy Tiyatro Oyunu',
    description: 'İstanbul Kadıköy sahnesinde akşam tiyatro oyunu.',
    startsAt: '2026-10-27T17:00:00.000Z',
    checkedAt: now.toISOString(),
    venue: 'Kadıköy Sahne',
    city: 'İstanbul',
    district: 'Kadıköy',
    address: 'Kadıköy',
    price: 350,
    currency: 'TRY',
    category: 'Tiyatro',
    availability: 'available',
    imageUrl: '',
    url: 'https://biletinial.com/tr-tr/tiyatro/kadikoy-oyunu',
    attendanceTiming: {
      kind: 'timed_session',
      evidence: 'provider_sessions_and_source_text',
    },
  };

  const result = await recommendRequest(
    { message: 'Kadıköyde tiyatro' },
    {
      now,
      config: { apiKey: 'jev-key', model: 'jev-1.13.0' },
      geminiConfig: { apiKey: 'gem-key', model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
      inputInterpreter: 'span-v2',
      inputReader: 'gemini-slots',
      candidates: async () => [candidate],
      spanInterpret: (input, opts) =>
        interpretSpanInput(input, {
          ...opts,
          fastPreparse: false,
          fetcher: async (url) => {
            if (requestUrl(url).includes('generativelanguage.googleapis.com')) {
              return new Response('overloaded', { status: 503 });
            }
            return jevV3TheatreResponse(input);
          },
        }),
      rank: async (_cfg, _input, events) => ({
        model: 'jev-1.13.0',
        usage: { inputTokens: 100, outputTokens: 0 },
        ranked: events.map((event) => ({
          event,
          score: 3,
          confidence: 0.9,
          probabilities: [0, 0, 0.1, 0.9] as const,
          supportProbability: 1,
        })),
      }),
    },
  );
  assert.equal(result.status, 'results');
  assert.equal(result.recommendations.length, 1);
  assert.equal(result.recommendations[0].event.id, 'ev-1');
});

void test('slotsToPlan resolves bjk and kdkoy chat abbreviations to canonical districts', () => {
  const converted = slotsToPlan(
    {
      outcome: 'search',
      places: [
        { name: 'bjk', role: 'hard' },
        { name: 'kdkoy', role: 'hard' },
      ],
    },
    '2026-10-26',
  );
  assert.equal(converted.status, 'accepted');
  assert.match(JSON.stringify(converted.plan.hard), /Beşiktaş/u);
  assert.match(JSON.stringify(converted.plan.hard), /Kadıköy/u);
});

void test('slotsToPlan drops hard family companion when only adult attendee ages are stated', () => {
  const adultOnly = slotsToPlan(
    {
      outcome: 'search',
      categories: [{ value: 'concert', role: 'hard' }],
      companions: ['family'],
      attendeeAges: [65],
    },
    '2026-12-18',
  );
  assert.equal(adultOnly.status, 'accepted');
  assert.doesNotMatch(JSON.stringify(adultOnly.plan.hard), /"companion"/u);
  assert.match(JSON.stringify(adultOnly.plan.hard), /"years":65/u);

  const withChild = slotsToPlan(
    {
      outcome: 'search',
      companions: ['family'],
      attendeeAges: [8, 40],
    },
    '2026-12-18',
  );
  assert.equal(withChild.status, 'accepted');
  assert.match(JSON.stringify(withChild.plan.hard), /"value":"family"/u);
});

void test('slotsToPlan removes excluded dates from range and alternative date windows', () => {
  const trimStart = slotsToPlan(
    {
      outcome: 'search',
      date: {
        kind: 'range',
        from: '2026-12-21',
        to: '2026-12-27',
        excludeDates: ['2026-12-21'],
      },
    },
    '2026-12-18',
  );
  assert.equal(trimStart.status, 'accepted');
  assert.deepEqual(trimStart.plan.hard, {
    type: 'all',
    children: [
      {
        type: 'atom',
        atom: { kind: 'date', from: '2026-12-22', to: '2026-12-27' },
      },
    ],
  });

  const splitMiddle = slotsToPlan(
    {
      outcome: 'search',
      date: {
        kind: 'range',
        from: '2026-12-21',
        to: '2026-12-27',
        excludeDates: ['2026-12-23'],
      },
    },
    '2026-12-18',
  );
  assert.equal(splitMiddle.status, 'accepted');
  assert.deepEqual(splitMiddle.plan.hard, {
    type: 'all',
    children: [
      {
        type: 'any',
        children: [
          {
            type: 'atom',
            atom: { kind: 'date', from: '2026-12-21', to: '2026-12-22' },
          },
          {
            type: 'atom',
            atom: { kind: 'date', from: '2026-12-24', to: '2026-12-27' },
          },
        ],
      },
    ],
  });

  const filteredAlts = slotsToPlan(
    {
      outcome: 'search',
      date: {
        kind: 'alternatives',
        dates: ['2026-12-21', '2026-12-22', '2026-12-23'],
        excludeDates: ['2026-12-21'],
      },
    },
    '2026-12-18',
  );
  assert.equal(filteredAlts.status, 'accepted');
  assert.doesNotMatch(JSON.stringify(filteredAlts.plan.hard), /2026-12-21/u);
  assert.match(JSON.stringify(filteredAlts.plan.hard), /2026-12-22/u);
  assert.match(JSON.stringify(filteredAlts.plan.hard), /2026-12-23/u);
});
