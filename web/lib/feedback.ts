/**
 * Phase 3 beta feedback contract. Stores only the independent search request,
 * parsed plan, returned record IDs, and the user's thumbs vote (on the whole
 * result list or one card). Never stores IP addresses, accounts, or personal data.
 */
export const FEEDBACK_VERSION = 'feedback.v1';
const MAX_REQUEST_TEXT = 1200;
const MAX_RETURNED_IDS = 50;
const MAX_ID_LENGTH = 100;
const MAX_PLAN_JSON_BYTES = 8_000;

export type FeedbackVote = 'up' | 'down';
export type FeedbackTarget = 'list' | 'card';

export interface FeedbackInput {
  vote: FeedbackVote;
  target: FeedbackTarget;
  requestText: string;
  plan: unknown;
  returnedIds: string[];
  cardId?: string;
}

export interface FeedbackEntry {
  version: typeof FEEDBACK_VERSION;
  id: string;
  at: string;
  deploymentSha: string | null;
  vote: FeedbackVote;
  target: FeedbackTarget;
  requestText: string;
  plan: unknown;
  returnedIds: string[];
  cardId: string | null;
}

const ALLOWED_KEYS = new Set([
  'vote',
  'target',
  'requestText',
  'plan',
  'returnedIds',
  'cardId',
]);

export function validateFeedbackInput(value: unknown): FeedbackInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Geri bildirim geçersiz.');
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error('Geri bildirim alanı geçersiz.');
    }
  }
  if (obj.vote !== 'up' && obj.vote !== 'down') {
    throw new Error('Oy değeri geçersiz.');
  }
  if (obj.target !== 'list' && obj.target !== 'card') {
    throw new Error('Geri bildirim hedefi geçersiz.');
  }
  if (typeof obj.requestText !== 'string') {
    throw new Error('Arama metni gerekli.');
  }
  const requestText = obj.requestText.trim();
  if (!requestText || requestText.length > MAX_REQUEST_TEXT) {
    throw new Error('Arama metni 1–1.200 karakter olmalı.');
  }
  if (!Array.isArray(obj.returnedIds) || obj.returnedIds.length > MAX_RETURNED_IDS) {
    throw new Error('Etkinlik listesi geçersiz.');
  }
  const returnedIds: string[] = [];
  for (const item of obj.returnedIds) {
    if (typeof item !== 'string' || !item.trim() || item.length > MAX_ID_LENGTH) {
      throw new Error('Etkinlik kimliği geçersiz.');
    }
    returnedIds.push(item.trim());
  }
  let cardId: string | undefined;
  if (obj.target === 'card') {
    if (typeof obj.cardId !== 'string' || !obj.cardId.trim() || obj.cardId.length > MAX_ID_LENGTH) {
      throw new Error('Kart kimliği gerekli.');
    }
    cardId = obj.cardId.trim();
  } else if (obj.cardId !== undefined && obj.cardId !== null) {
    throw new Error('Liste geri bildiriminde kart kimliği olmamalı.');
  }
  const plan = obj.plan ?? null;
  if (plan !== null && (typeof plan !== 'object' || Array.isArray(plan))) {
    throw new Error('Plan biçimi geçersiz.');
  }
  if (plan !== null && new TextEncoder().encode(JSON.stringify(plan)).byteLength > MAX_PLAN_JSON_BYTES) {
    throw new Error('Plan verisi çok büyük.');
  }
  return {
    vote: obj.vote,
    target: obj.target,
    requestText,
    plan,
    returnedIds,
    ...(cardId ? { cardId } : {}),
  };
}

export function feedbackEntry(options: {
  id: string;
  at: Date;
  deploymentSha?: string;
  input: FeedbackInput;
}): FeedbackEntry {
  return {
    version: FEEDBACK_VERSION,
    id: options.id,
    at: options.at.toISOString(),
    deploymentSha: options.deploymentSha ?? null,
    vote: options.input.vote,
    target: options.input.target,
    requestText: options.input.requestText,
    plan: options.input.plan,
    returnedIds: options.input.returnedIds,
    cardId: options.input.cardId ?? null,
  };
}

/** One immutable feedback object per vote, grouped by UTC day. */
export function feedbackKey(namespace: string, entry: FeedbackEntry): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(namespace) || !/^[a-f0-9-]{36}$/u.test(entry.id)) {
    throw new Error('Invalid feedback key');
  }
  return `biplan/${namespace}/feedback/${entry.at.slice(0, 10)}/${entry.at.replace(/[:.]/gu, '-')}-${entry.id}.json`;
}
