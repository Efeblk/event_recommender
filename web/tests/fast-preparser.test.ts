import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fromGoldenFixture, scoreCase, validateHardFixture } from '../evals/plan-eval.ts';
import { tryFastPreparse } from '../lib/fast-preparser.ts';
import { interpretSpanInput } from '../lib/span-interpreter.ts';
import { istanbulReferenceDate } from '../scripts/plan-eval.ts';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

void test('tryFastPreparse has 100% precision on every claimed golden-v1 and hard-v1 case', () => {
  for (const file of ['fixtures/golden-v1.json', 'fixtures/hard-v1.json']) {
    const raw = JSON.parse(readFileSync(resolve(webRoot, file), 'utf8'));
    const fixture = validateHardFixture('catalog' in raw ? fromGoldenFixture(raw) : raw);
    const refDate = istanbulReferenceDate(fixture.referenceTime);
    let claimed = 0;
    for (const item of fixture.cases) {
      const parsed = tryFastPreparse({
        utterance: item.message,
        language: item.language,
        referenceDate: refDate,
        timezone: 'Europe/Istanbul',
        previousState: null,
      });
      if (!parsed) continue;
      claimed++;
      assert.equal(parsed.status, 'accepted');
      const score = scoreCase(
        item,
        { outcome: 'search', plan: parsed.resultingPlan },
        refDate,
      );
      assert.equal(
        score.pass,
        true,
        `Fast preparser mismatch on ${item.id} (${item.message}): missing=${score.missing.join(',')} extra=${score.extra.join(',')}`,
      );
    }
    if (file.includes('golden-v1')) {
      assert.ok(claimed >= 12, `Expected >=12 fast-preparse hits on golden-v1, got ${claimed}`);
    }
  }
});

void test('tryFastPreparse rejects negations, moods, named artists, outside cities, and foreign currency', () => {
  const rejectCases = [
    'Kadıköyde yarın Tarkan konseri',
    'Kadıköyde sakin bir tiyatro',
    'İstanbulda tiyatro ama çocuk oyunu olmasın',
    'Ankara yarın konser',
    'Theatre tomorrow under 20 USD',
    'Yarın 600 TL civarı stand-up',
    'Bu hafta sonu konser olabilir',
    '2 kişi toplam 1000 TL tiyatro',
  ];
  for (const utterance of rejectCases) {
    assert.equal(
      tryFastPreparse({
        utterance,
        language: 'tr',
        referenceDate: '2026-10-26',
        timezone: 'Europe/Istanbul',
        previousState: null,
      }),
      null,
      `Should defer to LLM: ${utterance}`,
    );
  }
});

void test('interpretSpanInput skips network calls on Tier-0 fast-preparse hit', async () => {
  let fetched = false;
  const result = await interpretSpanInput(
    {
      utterance: 'bu akşam Kadıköyde en fazla 500 TL stand-up',
      language: 'tr',
      referenceDate: '2026-10-04',
      timezone: 'Europe/Istanbul',
      previousState: null,
    },
    {
      config: null,
      geminiConfig: {
        apiKey: 'gem-key',
        model: 'gemini-3.5-flash-lite',
        thinkingLevel: 'low',
      },
      reader: 'gemini-slots',
      fetcher: async () => {
        fetched = true;
        throw new Error('network should not be called');
      },
    },
  );
  assert.equal(fetched, false);
  assert.equal(result.status, 'accepted');
  assert.equal(result.debug.answers.reader, 'fast-preparser');
  assert.equal(result.debug.answers.needs_rerank, 'false');
});
