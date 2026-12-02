import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildBatchLabelRequest,
  labelEventsBatchWithGemini,
  parseBatchLabelResponse,
} from '../lib/gemini-event-labeler.ts';
import { labelHash, validLabels, type EventLabels } from '../lib/event-labels.ts';
import { labelEventBatchWithGemini } from '../lib/event-label-index.ts';
import { createLocalStore } from '../lib/local-catalog.node.ts';
import type { ControlStore, HighLevelStore } from '../lib/storage-contract.ts';
import { emptyFilters, type EventRecord } from '../lib/types.ts';

const base: EventRecord = {
  id: 'ev-1',
  title: 'Ho Ho Ho! Müzikali',
  description: 'Ho Ho Ho Müzikali',
  startsAt: '2026-10-10T10:00:00.000Z',
  checkedAt: '2026-10-04T08:00:00.000Z',
  venue: 'Caddebostan Kültür Merkezi',
  city: 'İstanbul',
  district: 'Kadıköy',
  address: 'Bağdat Caddesi, Kadıköy',
  price: 600,
  currency: 'TRY',
  url: 'https://example.test/1',
  imageUrl: '',
  category: 'Tiyatro',
  availability: 'available',
};

void test('buildBatchLabelRequest packs batch with temperature 0 and structured schema', () => {
  const req = buildBatchLabelRequest([base], { model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' });
  assert.equal(req.generationConfig.temperature, 0);
  assert.equal(req.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(req.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
  assert.match(req.contents[0].parts[0].text, /Ho Ho Ho! Müzikali/u);
});

void test('parseBatchLabelResponse produces valid EventLabels and handles malformed bounds safely', () => {
  const events = [
    base,
    { ...base, id: 'ev-2', title: 'Anna Karenina', description: 'Etkinlikte 8 yaş sınırı vardır.' },
  ];
  const raw = JSON.stringify({
    items: [
      {
        i: 0,
        aud: 'children',
        cs: 0.95,
        min: 3,
        max: 10,
        pl: 'istanbul',
        dist: 'Kadıköy',
        cat: 'Tiyatro',
        ho: 0.1,
        out: 0,
        seat: 0.95,
        ev: 'Çocuk müzikali',
      },
      {
        i: 1,
        aud: 'general',
        cs: 0.4,
        min: 18,
        max: 8, // invalid min > max -> both reset to null
        pl: 'istanbul',
        dist: 'kadikoy',
        cat: 'Tiyatro',
        ho: 0,
        out: 0,
        seat: 1,
        ev: '8 yaş sınırı vardır',
      },
    ],
  });
  const parsed = parseBatchLabelResponse(raw, events);
  assert.equal(parsed.length, 2);
  assert.equal(validLabels(parsed[0]), true);
  assert.equal(parsed[0].audience, 'children');
  assert.equal(parsed[0].minAge, 3);
  assert.equal(parsed[0].maxAge, 10);
  assert.equal(parsed[0].district, 'Kadıköy');

  assert.equal(validLabels(parsed[1]), true);
  assert.equal(parsed[1].audience, 'general');
  assert.equal(parsed[1].minAge, null);
  assert.equal(parsed[1].maxAge, null);
  assert.equal(parsed[1].district, 'Kadıköy');
});

void test('labelEventsBatchWithGemini deduplicates sibling sessions and reuses cache without calling provider', async () => {
  const sessionA = { ...base, id: 's-1', startsAt: '2026-10-10T10:00:00.000Z' };
  const sessionB = { ...base, id: 's-2', startsAt: '2026-10-17T10:00:00.000Z' };
  const cachedEvent = { ...base, id: 's-3', title: 'Anna Karenina', description: '8 yaş sınırı.' };
  const cachedHash = await labelHash(cachedEvent);
  const preCached = parseBatchLabelResponse(
    JSON.stringify({
      items: [
        { i: 0, aud: 'general', cs: 0.4, min: 8, max: -1, pl: 'istanbul', dist: 'Kadıköy', cat: 'Tiyatro', ho: 0, out: 0, seat: 1 },
      ],
    }),
    [cachedEvent],
  )[0];

  let fetchCount = 0;
  let sentCount = 0;
  const result = await labelEventsBatchWithGemini(
    { apiKey: 'test-key', model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
    [sessionA, sessionB, cachedEvent],
    {
      cache: new Map([[cachedHash, preCached]]),
      fetcher: async (_url, init) => {
        fetchCount++;
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        const payload = JSON.parse(body.contents[0].parts[0].text);
        sentCount = payload.length;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [
                          {
                            i: 0,
                            aud: 'children',
                            cs: 0.95,
                            min: -1,
                            max: -1,
                            pl: 'istanbul',
                            dist: 'Kadıköy',
                            cat: 'Tiyatro',
                            ho: 0,
                            out: 0,
                            seat: 0.9,
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 60 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    },
  );

  assert.equal(fetchCount, 1);
  assert.equal(sentCount, 1); // sessionA & sessionB collapsed to 1 unique hash; s-3 came from cache
  assert.equal(result.cacheHits, 1);
  assert.equal(result.batches, 1);
  assert.equal(result.labelsByEventId.get('s-1')?.audience, 'children');
  assert.equal(result.labelsByEventId.get('s-2')?.audience, 'children');
  assert.equal(result.labelsByEventId.get('s-3')?.audience, 'general');
  assert.equal(result.labelsByEventId.get('s-3')?.minAge, 8);
});

void test('createLocalStore attaches valid cached EventLabels by labelHash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biplan-local-labels-'));
  try {
    const eventsPath = join(dir, 'events.json');
    const labelsPath = join(dir, 'labels.json');
    const now = new Date('2026-10-04T09:00:00.000Z');
    const ev = { ...base, id: 'ev-local-1', checkedAt: now.toISOString() };
    const hash = await labelHash(ev);
    const label = parseBatchLabelResponse(
      JSON.stringify({
        items: [
          {
            i: 0,
            aud: 'children',
            cs: 1,
            min: 3,
            max: 10,
            pl: 'istanbul',
            dist: 'Kadıköy',
            cat: 'Tiyatro',
            ho: 0,
            out: 0,
            seat: 1,
          },
        ],
      }),
      [ev],
    )[0];
    writeFileSync(eventsPath, JSON.stringify({ events: [ev] }));
    writeFileSync(
      labelsPath,
      JSON.stringify({
        schemaVersion: 1,
        labels: {
          [hash]: label,
          'bad-hash': { profile: 'invalid' },
        },
      }),
    );

    const store = createLocalStore({
      BIPLAN_LOCAL_EVENTS_PATH: eventsPath,
      BIPLAN_LOCAL_LABELS_PATH: labelsPath,
    });
    const candidates = await store.candidates(emptyFilters, now);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].labels?.audience, 'children');
    assert.equal(candidates[0].labels?.minAge, 3);
    assert.equal(candidates[0].labels?.district, 'Kadıköy');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('labelEventBatchWithGemini labels pending batch, updates ledger, and halts without retry on failure', async () => {
  const docs = new Map<string, unknown>();
  const control: ControlStore = {
    async get<T>(path: string) {
      return (docs.get(path) as T | undefined) ?? null;
    },
    async list() {
      return [];
    },
    async transaction<T>(fn: Parameters<ControlStore['transaction']>[0]) {
      const staged = new Map<string, unknown>();
      const deleted = new Set<string>();
      const out = await fn({
        get: async <U>(p: string) =>
          (deleted.has(p) ? null : staged.has(p) ? staged.get(p) : docs.get(p)) as U | null ?? null,
        set: (p: string, v: unknown) => {
          deleted.delete(p);
          staged.set(p, v);
        },
        delete: (p: string) => {
          staged.delete(p);
          deleted.add(p);
        },
      });
      for (const k of deleted) docs.delete(k);
      for (const [k, v] of staged) docs.set(k, v);
      return out as T;
    },
  };
  const savedLabels = new Map<string, EventLabels>();
  const ev1 = { ...base, id: 'g-1', title: 'Ho Ho Ho! Müzikali' };
  const ev2 = { ...base, id: 'g-2', title: 'Anna Karenina', description: '8 yaş sınırı.' };
  const store = {
    embeddingCandidates: async () => [ev1, ev2],
    eventLabelsByHash: async (hashes: string[]) =>
      new Map(hashes.flatMap((h) => (savedLabels.has(h) ? [[h, savedLabels.get(h)!] as const] : []))),
    saveEventLabels: async (entries: { hash: string; labels: EventLabels }[]) => {
      for (const e of entries) savedLabels.set(e.hash, e.labels);
    },
  } as unknown as HighLevelStore;

  const lease = { key: 'label_index_lock', token: 'tok', expiresAt: Date.now() + 180_000 };
  const res = await labelEventBatchWithGemini(
    { apiKey: 'gem-key', model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
    { tokenCap: 50_000, maxCalls: 2 },
    lease,
    {
      store,
      control,
      namespace: 'staging',
      fetcher: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [
                          { i: 0, aud: 'children', cs: 1, min: -1, max: -1, pl: 'istanbul', dist: 'Kadıköy', cat: 'Tiyatro', ho: 0, out: 0, seat: 1 },
                          { i: 1, aud: 'general', cs: 0.5, min: 8, max: -1, pl: 'istanbul', dist: 'Beyoğlu', cat: 'Tiyatro', ho: 0, out: 0, seat: 1 },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 120 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    },
  );
  assert.equal(res.outcome, 'complete');
  assert.equal(res.calls, 1);
  assert.equal(res.saved, 2);
  assert.equal(res.pending, 0);
  assert.equal(savedLabels.size, 2);

  // Verify halt without retry on provider failure.
  const ev3 = { ...base, id: 'g-3', title: 'Yeni Oyun', description: 'Yeni açıklama.' };
  let failCalls = 0;
  const failRes = await labelEventBatchWithGemini(
    { apiKey: 'gem-key', model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
    { tokenCap: 50_000, maxCalls: 2 },
    lease,
    {
      store: { ...store, embeddingCandidates: async () => [ev3] } as unknown as HighLevelStore,
      control,
      namespace: 'staging',
      fetcher: async () => {
        failCalls++;
        return new Response('overloaded', { status: 503 });
      },
    },
  );
  assert.equal(failCalls, 1);
  assert.equal(failRes.outcome, 'bounded-stop');
  assert.equal(failRes.reason, 'provider');
  const ledger = docs.get('biplan/staging/eventLabels/ledger') as { halted: boolean };
  assert.equal(ledger.halted, true);
});
