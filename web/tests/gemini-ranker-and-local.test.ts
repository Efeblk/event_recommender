import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGeminiRankRequest,
  parseGeminiRankResponse,
  rankWithGemini,
} from '../lib/gemini-ranker.ts';
import { bm25Rank } from '../lib/hybrid.ts';
import { createLocalStore } from '../lib/local-catalog.node.ts';
import { recommendRequest } from '../lib/recommend.ts';
import { shortlistEvents } from '../lib/retrieval.ts';
import { interpretSpanInput } from '../lib/span-interpreter.ts';
import { emptyFilters, type EventRecord } from '../lib/types.ts';

const now = new Date('2026-10-26T10:00:00.000Z');
const makeEvent = (id: string, overrides: Partial<EventRecord> = {}): EventRecord => ({
  id,
  title: `Event ${id}`,
  description: 'Akustik caz dinletisi, samimi akşam programı.',
  startsAt: '2026-10-27T17:00:00.000Z',
  checkedAt: now.toISOString(),
  venue: 'Kadıköy Sahne',
  city: 'İstanbul',
  district: 'Kadıköy',
  address: 'Kadıköy',
  price: 400,
  currency: 'TRY',
  category: 'Konser',
  availability: 'available',
  imageUrl: '',
  url: `https://biletinial.com/tr-tr/muzik/${id}`,
  attendanceTiming: {
    kind: 'timed_session',
    evidence: 'provider_sessions_and_source_text',
  },
  ...overrides,
});

void test('buildGeminiRankRequest requires programFit only when plan has mood preferences', () => {
  const events = [makeEvent('e1'), makeEvent('e2')];
  const noMood = buildGeminiRankRequest(
    {
      message: 'Kadıköyde konser',
      history: [],
      filters: emptyFilters,
      plan: { hard: { type: 'all', children: [] }, preferences: [], order: 'none' },
    },
    events,
  );
  assert.equal(noMood.requireProgramFit, false);
  assert.equal(noMood.body.generationConfig.temperature, 0);

  const withMood = buildGeminiRankRequest(
    {
      message: 'Sakin bir akşam',
      history: [],
      filters: emptyFilters,
      plan: {
        hard: { type: 'all', children: [] },
        preferences: [{ type: 'atom', atom: { kind: 'mood', value: 'calm' } }],
        order: 'none',
      },
    },
    events,
  );
  assert.equal(withMood.requireProgramFit, true);
});

void test('parseGeminiRankResponse validates complete scores and programFit', () => {
  const events = [makeEvent('e1'), makeEvent('e2')];
  const ranked = parseGeminiRankResponse(
    {
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [
              {
                text: JSON.stringify({
                  s: [3, 1],
                  f: [true, false],
                }),
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 40, thoughtsTokenCount: 10 },
    },
    events,
    'gemini-3.5-flash-lite',
    true,
  );
  assert.ok(ranked);
  assert.equal(ranked.usage.inputTokens, 1500);
  assert.equal(ranked.usage.outputTokens, 50);
  assert.equal(ranked.ranked[0].supportProbability, 1);
  assert.equal(ranked.ranked[0].programFitProbability, 1);
  assert.equal(ranked.ranked[1].supportProbability, 0);
  assert.equal(ranked.ranked[1].programFitProbability, 0);

  // Incomplete score list fails closed.
  const incomplete = parseGeminiRankResponse(
    {
      candidates: [
        {
          finishReason: 'STOP',
          content: { parts: [{ text: JSON.stringify({ s: [3] }) }] },
        },
      ],
    },
    events,
    'gemini-3.5-flash-lite',
    false,
  );
  assert.equal(incomplete, null);
});

void test('recommendRequest uses Gemini for both slot filling and reranking when only GEMINI_API_KEY is set', async () => {
  const events = [
    makeEvent('calm-jazz', { title: 'Akustik Caz Gecesi', description: 'Sakin akustik caz konseri.' }),
    makeEvent('loud-rave', { title: 'Mega Techno Rave', description: 'Sabaha kadar yüksek sesli DJ parti.' }),
  ];
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    calls.push(href);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    if (bodyText.includes('requireProgramFit')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      s: [3, 0],
                      f: [true, false],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 35 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    outcome: 'search',
                    moods: ['calm'],
                  }),
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 25 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const geminiConfig = {
    apiKey: 'gem-key',
    model: 'gemini-3.5-flash-lite',
    thinkingLevel: 'low' as const,
  };
  const result = await recommendRequest(
    { message: 'Sakin bir akşam geçirmek istiyorum' },
    {
      now,
      config: null,
      geminiConfig,
      inputInterpreter: 'span-v2',
      inputReader: 'gemini-slots',
      rankProvider: 'auto',
      candidates: async () => events,
      spanInterpret: (input, opts) => interpretSpanInput(input, { ...opts, fetcher }),
      geminiRank: (cfg, input, shortlist) => rankWithGemini(cfg, input, shortlist, fetcher),
    },
  );
  assert.equal(result.status, 'results');
  assert.equal(calls.length, 2);
  assert.equal(result.recommendations.length, 1);
  assert.equal(result.recommendations[0].event.id, 'calm-jazz');
});

void test('createLocalStore refuses staging/production and loads local events snapshot', async () => {
  assert.throws(() => createLocalStore({ DEPLOYMENT_ENV: 'staging' }));
  assert.throws(() => createLocalStore({ DEPLOYMENT_ENV: 'production' }));

  const store = createLocalStore({
    BIPLAN_LOCAL_EVENTS_PATH: 'data/events.json',
    BIPLAN_LOCAL_ALLOW_STALE_SNAPSHOT: 'true',
  });
  const status = await store.catalogStatus(new Date('2026-12-01T12:00:00Z'));
  assert.equal(status.status, 'ready');
  assert.ok(status.eligible > 100);
});

void test('bm25Rank weights title + Turkish prefixes and shortlistEvents demotes child shows for non-child plans', () => {
  const kidsMusical = makeEvent('kids-m', {
    title: 'Palyaçolar Sirki Çocuk Müzikali',
    description: 'Çocuk oyunu, 4-8 yaş arası çocuklar için.',
    category: 'Tiyatro',
    startsAt: '2026-10-27T11:00:00.000Z',
  });
  const adultMusical = makeEvent('adult-m', {
    title: 'Gırgıriye Müzikali',
    description: 'İstanbul sahnesinde canlı orkestralı müzikal.',
    category: 'Tiyatro',
    startsAt: '2026-10-28T18:00:00.000Z',
  });
  const unrelated = makeEvent('other', {
    title: 'Genel Sahne',
    description: 'İstanbul akşam programı.',
    category: 'Tiyatro',
    startsAt: '2026-10-27T17:00:00.000Z',
  });

  const ranked = bm25Rank([unrelated, adultMusical], 'müzikal izlemek istiyorum');
  assert.equal(ranked[0].id, 'adult-m');

  const sl = shortlistEvents(
    [kidsMusical, adultMusical, unrelated],
    'bir müzikal izlemek istiyorum',
    [],
    16,
    undefined,
    undefined,
    { query: 'müzikal', order: 'none', childAudienceRequested: false },
  );
  assert.equal(sl[0].id, 'adult-m');
  assert.equal(sl.at(-1)?.id, 'kids-m');
});

void test('needsRerank=false skips ranker call for pure filter queries without flexible windows', async () => {
  const events = [makeEvent('e1', { category: 'Tiyatro' })];
  let rankCalled = false;
  const fetcher: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    outcome: 'search',
                    categories: [{ value: 'theatre', role: 'hard' }],
                    needsRerank: false,
                  }),
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 25 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  const geminiConfig = {
    apiKey: 'gem-key',
    model: 'gemini-2.5-flash-lite',
    thinkingLevel: 'low' as const,
  };
  const result = await recommendRequest(
    { message: 'Kadıköyde tiyatro' },
    {
      now,
      config: null,
      geminiConfig,
      inputInterpreter: 'span-v2',
      inputReader: 'gemini-slots',
      rankProvider: 'gemini',
      candidates: async () => events,
      spanInterpret: (input, opts) => interpretSpanInput(input, { ...opts, fetcher }),
      geminiRank: async () => {
        rankCalled = true;
        throw new Error('should not be called');
      },
    },
  );
  assert.equal(rankCalled, false);
  assert.equal(result.status, 'results');
  assert.equal(result.recommendations.length, 1);
});
