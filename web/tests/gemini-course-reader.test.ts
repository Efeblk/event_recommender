import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCourseRequest,
  parseCourseResponse,
  slotsToPlan,
} from '../lib/gemini-course-reader.ts';

const now = new Date('2026-10-25T21:10:00.000Z'); // 26 October, 00:10 in Istanbul

void test('course slots become a checked hard plan', () => {
  const result = slotsToPlan(
    {
      dateFrom: '2026-10-31',
      places: ['Moda', 'avrupa'],
      categories: ['concert'],
      topics: ['caz'],
      maxPrice: 500,
      maxPriceExclusive: true,
      budgetBasis: 'per_ticket',
    },
    now,
  );
  assert.equal(result.status, 'accepted');
  if (result.status !== 'accepted') return;
  assert.deepEqual(result.plan.hard, {
    type: 'all',
    children: [
      { type: 'atom', atom: { kind: 'date', from: '2026-10-31', to: '2026-10-31' } },
      {
        type: 'any',
        children: [
          { type: 'atom', atom: { kind: 'location', name: 'Kadıköy', precision: 'district' } },
          { type: 'atom', atom: { kind: 'location', name: 'Avrupa yakası', precision: 'side' } },
        ],
      },
      { type: 'atom', atom: { kind: 'category', value: 'concert' } },
      { type: 'atom', atom: { kind: 'topic', value: 'jazz' } },
      { type: 'atom', atom: { kind: 'budget', comparison: 'lt', amount: 500, currency: 'TRY', basis: 'per_ticket' } },
    ],
  });
});

void test('unclear or invalid slots need input', () => {
  assert.deepEqual(slotsToPlan({ maxPrice: 700, budgetBasis: 'group_total' }, now), { status: 'needs_input', reason: 'party_size_required' });
  assert.deepEqual(slotsToPlan({ dateFrom: '2026-10-20' }, now), { status: 'needs_input', reason: 'past_date' });
  assert.deepEqual(slotsToPlan({ places: ['Ankara'] }, now), { status: 'needs_input', reason: 'unknown_place' });
});

void test('a function call and a text reply are read with billed tokens', () => {
  const usageMetadata = { promptTokenCount: 2900, candidatesTokenCount: 60, thoughtsTokenCount: 20 };
  const call = parseCourseResponse({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'search_events', args: { request: 'r', categories: ['concert'] } } }] } }],
    usageMetadata,
  });
  assert.deepEqual(call, { kind: 'search', slots: { categories: ['concert'] }, calls: 1, usage: { input_tokens: 2900, output_tokens: 80 } });
  const reply = parseCourseResponse({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Hangi gün?' }] } }],
    usageMetadata,
  });
  assert.deepEqual(reply, { kind: 'reply', text: 'Hangi gün?', usage: { input_tokens: 2900, output_tokens: 80 } });
});

void test('the request states the Istanbul time and keeps the key out of the body', () => {
  const body = JSON.stringify(buildCourseRequest('bu akşam konser', now));
  assert.match(body, /Monday, 26 October 2026 at 00:10/u);
  assert.doesNotMatch(body, /api[_-]?key/iu);
});
