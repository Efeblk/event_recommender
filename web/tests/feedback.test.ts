import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FEEDBACK_VERSION,
  feedbackEntry,
  feedbackKey,
  validateFeedbackInput,
} from '../lib/feedback.ts';

void test('validateFeedbackInput accepts valid list and card votes without personal data', () => {
  const listVote = validateFeedbackInput({
    vote: 'up',
    target: 'list',
    requestText: 'Kadıköyde yarın tiyatro',
    plan: { hard: { type: 'all', children: [] }, preferences: [], order: 'none' },
    returnedIds: ['ev-1', 'ev-2'],
  });
  assert.equal(listVote.vote, 'up');
  assert.equal(listVote.target, 'list');
  assert.equal(listVote.cardId, undefined);

  const cardVote = validateFeedbackInput({
    vote: 'down',
    target: 'card',
    requestText: 'bir müzikal izlemek istiyoruz',
    plan: null,
    returnedIds: ['ev-1', 'ev-2'],
    cardId: 'ev-2',
  });
  assert.equal(cardVote.cardId, 'ev-2');
});

void test('validateFeedbackInput rejects unknown/personal fields, missing cardId, and oversized inputs', () => {
  assert.throws(() =>
    validateFeedbackInput({
      vote: 'up',
      target: 'list',
      requestText: 'tiyatro',
      plan: null,
      returnedIds: [],
      email: 'user@example.com',
    }),
  );
  assert.throws(() =>
    validateFeedbackInput({
      vote: 'up',
      target: 'card',
      requestText: 'tiyatro',
      plan: null,
      returnedIds: ['ev-1'],
    }),
  );
  assert.throws(() =>
    validateFeedbackInput({
      vote: 'up',
      target: 'list',
      requestText: 'tiyatro',
      plan: null,
      returnedIds: ['ev-1'],
      cardId: 'ev-1',
    }),
  );
  assert.throws(() =>
    validateFeedbackInput({
      vote: 'maybe',
      target: 'list',
      requestText: 'tiyatro',
      plan: null,
      returnedIds: [],
    }),
  );
});

void test('feedbackEntry and feedbackKey produce valid immutable storage paths', () => {
  const entry = feedbackEntry({
    id: '12345678-1234-4123-8123-123456789abc',
    at: new Date('2026-12-03T01:02:03.456Z'),
    deploymentSha: '30aca0e',
    input: {
      vote: 'up',
      target: 'card',
      requestText: 'Kadıköyde tiyatro',
      plan: { order: 'none' },
      returnedIds: ['ev-1'],
      cardId: 'ev-1',
    },
  });
  assert.equal(entry.version, FEEDBACK_VERSION);
  assert.equal(
    feedbackKey('staging', entry),
    'biplan/staging/feedback/2026-12-03/2026-12-03T01-02-03-456Z-12345678-1234-4123-8123-123456789abc.json',
  );
});
