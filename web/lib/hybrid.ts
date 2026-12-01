import { cosine, normalize } from './search.ts';
import type { EventRecord, Message } from './types.ts';
import { prepareLexicalDocumentTokens, searchTokens } from '../../contracts/search.ts';
export { prepareLexicalDocumentTokens } from '../../contracts/search.ts';

export interface SemanticRanking {
  queryVector: number[];
  vectors: Map<string, number[]>;
  /** Pre-ranked dense IDs, for stores that compute cosine similarity themselves. */
  denseOrder?: string[];
}

const LEXICAL_STOP = new Set(
  [
    // Turkish conversational filler, scope, and negation markers
    'bir', 'biraz', 'icin', 'olsun', 'bana', 'gore', 'olan', 'var', 'varmi', 'neler',
    'ne', 'bu', 've', 'veya', 'yada', 'ile', 'ama', 'fakat', 'ancak', 'etkinlik',
    'etkinligi', 'etkinlikler', 'etkinlikleri', 'etkinliklerin', 'istiyorum', 'istiyoruz', 'ariyorum', 'plan', 'daha',
    'tl', 'lira', 'hafta', 'sonu', 'aksam', 'aksami', 'bugun', 'yarin', 'gun', 'gunu',
    'istanbul', 'istanbulda', 'tarafinda', 'civari', 'olabilir', 'tercihen', 'olmasin',
    'olmayan', 'haric', 'disinda', 'disindaki', 'istemiyorum', 'degil', 'fark', 'etmez',
    'gecirmek', 'yapalim', 'seyler', 'etmek', 'izlemek', 'gitmek', 'gidebilecegim',
    'uygun', 'fazla', 'alti', 'altinda', 'kadar', 'kisi', 'kisiyiz', 'toplam', 'butce',
    'yakasi', 'yakasinda', 'avrupa', 'anadolu', 'yakin', 'tarih', 'tarihli', 'ucuz',
    'fiyatli',
    // English conversational filler, scope, and negation markers
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'want', 'looking',
    'find', 'show', 'event', 'events', 'something', 'anything', 'some', 'any', 'but',
    'not', 'without', 'except', 'exclude', 'istanbul', 'tonight', 'today', 'tomorrow',
    'weekend', 'week', 'evening', 'night', 'afternoon', 'morning', 'under', 'over',
    'max', 'most', 'less', 'than', 'more', 'per', 'person', 'ticket', 'tickets',
    'total', 'budget', 'try', 'ideally', 'preferably', 'side', 'european', 'asian',
    'suitable', 'where', 'can', 'good', 'nice', 'great', 'please', 'soonest',
    'cheapest', 'nearest',
  ],
);

function bm25QueryTerms(query: string): string[] {
  return [
    ...new Set(
      normalize(query)
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 2 && !LEXICAL_STOP.has(word)),
    ),
  ];
}

function tokenizeField(text: string): string[] {
  return normalize(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2);
}

/** Exact match, or Turkish suffix/prefix match when stem is at least 4 chars. */
function termMatchesToken(term: string, word: string): boolean {
  if (word === term) return true;
  if (term.length >= 4 && word.startsWith(term) && word.length <= term.length + 5) {
    return true;
  }
  if (word.length >= 4 && term.startsWith(word) && term.length <= word.length + 5) {
    return true;
  }
  return false;
}

function preparedLexicalTokens(event: EventRecord): string[] {
  const prepared = event.preparedSearch;
  return prepared?.version === 1 && Array.isArray(prepared.lexicalTokens)
    ? prepared.lexicalTokens
    : prepareLexicalDocumentTokens(event);
}

/**
 * Field-weighted BM25 lexical ranking with Turkish prefix/stem matching.
 * Title matches weigh 3x, category/venue 1.5x, description tokens 1x.
 */
export function bm25ScoreEvents(
  events: EventRecord[],
  query: string,
): Array<{ event: EventRecord; score: number }> {
  const queryTerms = bm25QueryTerms(query);
  if (!queryTerms.length || !events.length) {
    return events.map((event) => ({ event, score: 0 }));
  }
  const docs = events.map((event) => ({
    title: tokenizeField(event.title),
    meta: tokenizeField(`${event.category} ${event.venue}`),
    body: preparedLexicalTokens(event),
  }));
  const averageLength =
    docs.reduce((sum, doc) => sum + doc.body.length, 0) /
      Math.max(1, docs.length) || 1;

  const dfMap = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const doc of docs) {
      if (
        doc.title.some((w) => termMatchesToken(term, w)) ||
        doc.meta.some((w) => termMatchesToken(term, w)) ||
        doc.body.some((w) => termMatchesToken(term, w))
      ) {
        df++;
      }
    }
    dfMap.set(term, df);
  }

  return events.map((event, index) => {
    const doc = docs[index];
    let score = 0;
    for (const term of queryTerms) {
      const df = dfMap.get(term) ?? 0;
      if (!df) continue;
      let titleHits = 0;
      for (const w of doc.title) if (termMatchesToken(term, w)) titleHits++;
      let metaHits = 0;
      for (const w of doc.meta) if (termMatchesToken(term, w)) metaHits++;
      let bodyHits = 0;
      for (const w of doc.body) if (termMatchesToken(term, w)) bodyHits++;
      const weightedTf = titleHits * 3 + metaHits * 1.5 + bodyHits;
      if (weightedTf <= 0) continue;
      const idf = Math.log(1 + (events.length - df + 0.5) / (df + 0.5));
      const normLen = 0.25 + (0.75 * doc.body.length) / averageLength;
      score += (idf * weightedTf * 2.2) / (weightedTf + 1.2 * normLen);
    }
    return { event, score };
  });
}

export function bm25Rank(events: EventRecord[], query: string): EventRecord[] {
  return bm25ScoreEvents(events, query)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.event.startsAt.localeCompare(b.event.startsAt) ||
        a.event.id.localeCompare(b.event.id),
    )
    .map((item) => item.event);
}

// Keep searchTokens imported/re-usable for callers.
void searchTokens;

// One current request, with bounded relevant history. Do not embed the repeated
// lexical query or assistant-generated claims as if they were user preferences.
export function semanticQuery(message: string, history: Message[]) {
  return [
    ...history
      .filter((item) => item.role === 'user')
      .slice(-3)
      .map((item) => `Önceki istek: ${item.content.slice(0, 1200)}`),
    `Güncel istek: ${message}`,
  ].join('\n');
}

export function hybridRank(
  events: EventRecord[],
  query: string,
  semantic: SemanticRanking,
): EventRecord[] {
  const denseIds = semantic.denseOrder ?? events
    .filter((event) => semantic.vectors.has(event.id))
    .map((event) => ({
      event,
      score: cosine(semantic.queryVector, semantic.vectors.get(event.id)!),
    }))
    .sort((a, b) => b.score - a.score)
    .map(({ event }) => event.id);
  return hybridRankFromDenseOrder(events, query, denseIds);
}

export function hybridRankFromDenseOrder(
  events: EventRecord[],
  query: string,
  denseIds: string[],
): EventRecord[] {
  const lexical = bm25ScoreEvents(events, query)
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
  const byId = new Map(events.map((event) => [event.id, event]));
  const seenDense = new Set<string>();
  const dense = denseIds.flatMap((id) => {
    const event = byId.get(id);
    if (!event || seenDense.has(id)) return [];
    seenDense.add(id);
    return [{ event }];
  });
  if (!dense.length) return bm25Rank(events, query);
  const scores = new Map<string, number>();
  // Reciprocal rank fusion avoids mixing incomparable raw cosine/BM25 scores.
  // Zero-keyword matches do not receive an arbitrary chronological ranking boost.
  for (const ranking of [lexical, dense])
    ranking.forEach(({ event }, index) => {
      scores.set(event.id, (scores.get(event.id) ?? 0) + 1 / (60 + index + 1));
    });
  return [...events].sort(
    (a, b) =>
      (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) ||
      a.startsAt.localeCompare(b.startsAt) ||
      a.id.localeCompare(b.id),
  );
}
