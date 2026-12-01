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
    // Turkish conversational filler, numbers, calendar words, scope, and negation markers
    'bir', 'biraz', 'icin', 'olsun', 'bana', 'gore', 'olan', 'var', 'varmi', 'neler',
    'ne', 'bu', 've', 'veya', 'yada', 'ile', 'ama', 'fakat', 'ancak', 'etkinlik',
    'etkinligi', 'etkinlikler', 'etkinlikleri', 'etkinliklerin', 'istiyorum', 'istiyoruz', 'ariyorum', 'plan', 'daha',
    'tl', 'lira', 'hafta', 'sonu', 'aksam', 'aksami', 'bugun', 'yarin', 'gun', 'gunu',
    'istanbul', 'istanbulda', 'tarafinda', 'civari', 'olabilir', 'tercihen', 'olmasin',
    'olmayan', 'haric', 'disinda', 'disindaki', 'istemiyorum', 'degil', 'fark', 'etmez',
    'gecirmek', 'yapalim', 'seyler', 'etmek', 'izlemek', 'gitmek', 'gidebilecegim',
    'uygun', 'fazla', 'alti', 'altinda', 'kadar', 'kisi', 'kisiyiz', 'kisilik', 'basi', 'basina',
    'toplam', 'butce', 'yakasi', 'yakasinda', 'avrupa', 'anadolu', 'yakin', 'tarih', 'tarihli',
    'ucuz', 'fiyatli', 'ucretsiz', 'bedava', 'iki', 'dort', 'bes', 'yedi', 'sekiz', 'dokuz',
    'sonunda', 'basinda', 'ortasinda', 'haftaya', 'gelecek', 'onumuzdeki', 'saat', 'sonra',
    'once', 'arasi', 'arasinda', 'yas', 'yasinda', 'yasindaki', 'tur', 'kategori', 'eslik',
    'deneyim', 'seviyesine', 'sevgilimle', 'arkadaslarla', 'ailemle',
    'ocak', 'subat', 'mart', 'nisan', 'mayis', 'haziran', 'temmuz', 'agustos', 'eylul',
    'ekim', 'kasim', 'aralik', 'pazartesi', 'sali', 'carsamba', 'persembe', 'cuma',
    'cumartesi', 'pazar',
    // English conversational filler, numbers, calendar words, scope, and negation markers
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'want', 'looking',
    'find', 'show', 'event', 'events', 'something', 'anything', 'some', 'any', 'but',
    'not', 'without', 'except', 'exclude', 'istanbul', 'tonight', 'today', 'tomorrow',
    'weekend', 'week', 'evening', 'night', 'afternoon', 'morning', 'under', 'over',
    'max', 'most', 'less', 'than', 'more', 'per', 'person', 'people', 'persons', 'ticket',
    'tickets', 'total', 'budget', 'try', 'ideally', 'preferably', 'side', 'european', 'asian',
    'suitable', 'where', 'can', 'good', 'nice', 'great', 'please', 'soonest', 'cheapest',
    'nearest', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'year', 'years', 'old', 'free', 'cheap', 'affordable', 'price', 'cost', 'between',
    'after', 'before', 'until', 'near', 'around', 'outside', 'within', 'only', 'just',
    'would', 'like', 'partner', 'friends', 'early', 'late', 'end', 'start', 'next',
    'coming', 'upcoming', 'january', 'february', 'march', 'april', 'may', 'june', 'july',
    'august', 'september', 'october', 'november', 'december', 'monday', 'tuesday',
    'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  ],
);

/**
 * General bilingual EN↔TR event concept groups. Each matched group shares one
 * IDF and counts at most once per document so expansion never inflates weights.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['standap', 'standup'],
  ['comedy', 'komedi'],
  ['pottery', 'ceramic', 'ceramics', 'seramik', 'comlek'],
  ['jazz', 'caz'],
  ['classical', 'klasik'],
  ['symphony', 'senfoni', 'filarmoni'],
  ['acoustic', 'akustik'],
  ['musical', 'musicals', 'muzikal'],
  ['ballet', 'bale'],
  ['concert', 'concerts', 'konser'],
  ['theatre', 'theater', 'play', 'plays', 'tiyatro'],
  ['workshop', 'workshops', 'atolye'],
  ['exhibition', 'exhibitions', 'gallery', 'sergi', 'galeri'],
  ['cinema', 'movie', 'movies', 'film', 'sinema'],
  ['museum', 'museums', 'muze'],
  ['dance', 'dancing', 'dans'],
  ['party', 'parti'],
  ['child', 'children', 'kids', 'cocuk', 'cocugum', 'cocugumla', 'minik', 'masal'],
  ['calm', 'quiet', 'peaceful', 'relaxing', 'sakin', 'huzurlu'],
  ['intimate', 'romantic', 'samimi', 'romantik'],
  ['painting', 'drawing', 'resim', 'cizim', 'suluboya'],
  ['cooking', 'culinary', 'yemek', 'mutfak', 'gastronomi'],
  ['cocktail', 'cocktails', 'kokteyl', 'miksoloji'],
  ['perfume', 'parfum'],
  ['candle', 'candlelight', 'mum'],
  ['photography', 'fotograf'],
  ['recital', 'resital'],
  ['piano', 'piyano'],
  ['violin', 'keman'],
  ['cello', 'viyolonsel'],
  ['outdoors', 'outdoor', 'openair', 'acikhava'],
  ['beginner', 'beginners', 'baslangic'],
  ['family', 'aile'],
  ['magic', 'sihirbaz', 'illuzyon'],
  ['circus', 'sirk'],
  ['puppet', 'kukla'],
  ['electronic', 'elektronik', 'techno', 'tekno'],
];

const SYNONYM_BY_TERM = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    if (!SYNONYM_BY_TERM.has(term)) SYNONYM_BY_TERM.set(term, group);
  }
}

function normalizedExcludeSet(excludedTerms?: string[]): Set<string> {
  const excluded = new Set<string>();
  if (!excludedTerms?.length) return excluded;
  for (const raw of excludedTerms) {
    for (const token of normalize(raw).split(/[^a-z0-9]+/)) {
      if (token.length > 2) {
        excluded.add(token);
        const group = SYNONYM_BY_TERM.get(token);
        if (group) for (const alt of group) excluded.add(alt);
      }
    }
  }
  return excluded;
}

function bm25QueryGroups(query: string, excludedTerms?: string[]): string[][] {
  const excluded = normalizedExcludeSet(excludedTerms);
  const rawTerms = [
    ...new Set(
      normalize(query)
        .split(/[^a-z0-9]+/)
        .filter(
          (word) =>
            word.length > 2 &&
            !/^\d+$/.test(word) &&
            !LEXICAL_STOP.has(word) &&
            !excluded.has(word),
        ),
    ),
  ];
  const groups: string[][] = [];
  const seenKeys = new Set<string>();
  for (const term of rawTerms) {
    const group = SYNONYM_BY_TERM.get(term);
    const expanded = group
      ? group.filter((alt) => !excluded.has(alt))
      : [term];
    if (!expanded.length) continue;
    const key = expanded.join('|');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    groups.push(expanded);
  }
  return groups;
}

function tokenizeField(text: string): string[] {
  // Prevent Turkish "sakın" ("don't") from folding into "sakin" ("calm").
  const disambiguated = text.replace(/\bsakın\b/giu, ' ');
  return normalize(disambiguated)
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

function groupMatchesToken(group: readonly string[], word: string): boolean {
  return group.some((term) => termMatchesToken(term, word));
}

function preparedLexicalTokens(event: EventRecord): string[] {
  const prepared = event.preparedSearch;
  const tokens =
    prepared?.version === 1 && Array.isArray(prepared.lexicalTokens)
      ? prepared.lexicalTokens
      : prepareLexicalDocumentTokens(event);
  // If raw text uses Turkish "sakın" ("don't") and never "sakin" ("calm"),
  // drop the folded "sakin" token so calm queries do not match imperative titles.
  if (
    tokens.includes('sakin') &&
    /\bsakın\b/iu.test(`${event.title} ${event.description}`) &&
    !/\bsakin\b/iu.test(`${event.title} ${event.description}`)
  ) {
    return tokens.filter((t) => t !== 'sakin');
  }
  return tokens;
}

/**
 * Field-weighted BM25 lexical ranking with Turkish prefix/stem matching,
 * bilingual EN↔TR concept expansion, sourceCategory indexing, and
 * non-discriminative filter-echo suppression.
 * Title matches weigh 3x, category/sourceCategory/venue 1.5x, body tokens 1x.
 */
export function bm25ScoreEvents(
  events: EventRecord[],
  query: string,
  excludedTerms?: string[],
): Array<{ event: EventRecord; score: number }> {
  const queryGroups = bm25QueryGroups(query, excludedTerms);
  if (!queryGroups.length || !events.length) {
    return events.map((event) => ({ event, score: 0 }));
  }
  const docs = events.map((event) => ({
    title: tokenizeField(event.title),
    meta: tokenizeField(
      `${event.category} ${event.sourceCategory ?? ''} ${event.venue}`,
    ),
    body: preparedLexicalTokens(event),
  }));
  const averageLength =
    docs.reduce((sum, doc) => sum + doc.body.length, 0) /
      Math.max(1, docs.length) || 1;

  const dfList = queryGroups.map((group) => {
    let df = 0;
    for (const doc of docs) {
      if (
        doc.title.some((w) => groupMatchesToken(group, w)) ||
        doc.meta.some((w) => groupMatchesToken(group, w)) ||
        doc.body.some((w) => groupMatchesToken(group, w))
      ) {
        df++;
      }
    }
    return df;
  });

  return events.map((event, index) => {
    const doc = docs[index];
    let score = 0;
    for (let g = 0; g < queryGroups.length; g++) {
      const df = dfList[g];
      if (!df) continue;
      const group = queryGroups[g];
      let titleHits = 0;
      for (const w of doc.title) if (groupMatchesToken(group, w)) titleHits++;
      let metaHits = 0;
      for (const w of doc.meta) if (groupMatchesToken(group, w)) metaHits++;
      let bodyHits = 0;
      for (const w of doc.body) if (groupMatchesToken(group, w)) bodyHits++;
      const highDfEcho = events.length >= 10 && df / events.length > 0.5;
      const weightedTf = highDfEcho
        ? titleHits + metaHits + bodyHits
        : titleHits * 3 + metaHits * 1.5 + bodyHits;
      if (weightedTf <= 0) continue;
      const idf = Math.log(1 + (events.length - df + 0.5) / (df + 0.5));
      const normLen = 0.25 + (0.75 * doc.body.length) / averageLength;
      score += (idf * weightedTf * 2.2) / (weightedTf + 1.2 * normLen);
    }
    return { event, score };
  });
}

export function bm25Rank(
  events: EventRecord[],
  query: string,
  excludedTerms?: string[],
): EventRecord[] {
  return bm25ScoreEvents(events, query, excludedTerms)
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
  excludedTerms?: string[],
): EventRecord[] {
  const denseIds = semantic.denseOrder ?? events
    .filter((event) => semantic.vectors.has(event.id))
    .map((event) => ({
      event,
      score: cosine(semantic.queryVector, semantic.vectors.get(event.id)!),
    }))
    .sort((a, b) => b.score - a.score)
    .map(({ event }) => event.id);
  return hybridRankFromDenseOrder(events, query, denseIds, excludedTerms);
}

export function hybridRankFromDenseOrder(
  events: EventRecord[],
  query: string,
  denseIds: string[],
  excludedTerms?: string[],
): EventRecord[] {
  const lexical = bm25ScoreEvents(events, query, excludedTerms)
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
  if (!dense.length) return bm25Rank(events, query, excludedTerms);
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
