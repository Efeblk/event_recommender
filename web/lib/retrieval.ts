import type { EventRecord, Message } from './types.ts';
import {
  normalize,
  productionIdentity,
  rankEvents,
  uniqueEvents,
} from './search.ts';
import {
  categoryIntent,
  isAlternativesRequest,
  isFullPreferenceReset,
} from './intent.ts';
import type { Category } from './types.ts';
import {
  bm25ScoreEvents,
  hybridRank,
  type SemanticRanking,
} from './hybrid.ts';
import { displayShowIdentity } from './event-merge.ts';
import type { IntentState } from './input-state.ts';
import { retrievalQuery } from './input-retrieval.ts';
import {
  applySoftPreferences,
  type SoftPreferences,
} from './soft-preferences.ts';

/** This query is already resolved; never reinterpret it or historical user text. */
export interface ResolvedRetrievalContext {
  query: string;
  order: 'none' | 'soonest' | 'cheapest';
  /** Bounded soft location/budget nudges; never admission rules. */
  softPreferences?: SoftPreferences;
  /** Committed preferences; do not reconstruct them from superseded requests. */
  calmOptionalMood?: boolean;
  childAudienceRequested?: boolean;
  /** Explicitly negated terms that must not boost lexical matches. */
  excludedTerms?: string[];
}

export interface SearchContext {
  query: string;
  history: Message[];
  rejectedTerms: string[];
  reset: boolean;
  category: Category | null;
}

export { isAlternativesRequest };

/**
 * Removes repeated cards for a clearly identical show title across venues or
 * sessions. This is presentation-only: session and provider records stay
 * separate, and generic titles retain their normal production identity.
 */
export function diverseEvents(events: EventRecord[], limit = 5): EventRecord[] {
  const seen = new Set<string>();
  return events
    .filter((event) => {
      // A deployment can reuse a snapshot prepared with older alias rules.
      // Its unversioned saved key must not override today's display identity.
      const key =
        displayShowIdentity(event) ??
        event.canonicalShowKey ??
        productionIdentity(event);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, Math.max(0, limit));
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function positiveCategories(message: string) {
  return categoryIntent(message).requestedCategories;
}

function isPreferenceReset(message: string) {
  const q = normalize(message);
  return (
    isFullPreferenceReset(message) ||
    /\b(?:her (?:tur|kategori)|kategori(?:yi)? (?:kaldir|fark etmez|onemli degil)|bastan basla|tercihleri kaldir)\b/.test(
      q,
    )
  );
}

export function searchContext(
  message: string,
  history: Message[],
): SearchContext {
  const allRecent = history.filter(({ role }) => role === 'user').slice(-6);
  const latestReset = allRecent.findLastIndex(({ content }) =>
    isPreferenceReset(content),
  );
  const recent =
    latestReset >= 0
      ? allRecent.slice(
          latestReset +
            (isFullPreferenceReset(allRecent[latestReset].content) ? 0 : 1),
        )
      : allRecent;
  let latestCategorySwitch = -1;
  let previousCategories: Category[] = [];
  for (const [index, turn] of recent.entries()) {
    const categories = positiveCategories(turn.content);
    if (!categories.length) continue;
    if (
      previousCategories.length &&
      categories.every((category) => !previousCategories.includes(category))
    )
      latestCategorySwitch = index;
    previousCategories = categories;
  }
  const persistentRecent =
    latestCategorySwitch >= 0 ? recent.slice(latestCategorySwitch) : recent;
  const reset = isPreferenceReset(message);
  const currentCategories = positiveCategories(message);
  const latestCategories =
    persistentRecent
      .toReversed()
      .map(({ content }) => positiveCategories(content))
      .find((categories) => categories.length > 0) ?? [];
  const categorySwitch =
    currentCategories.length > 0 &&
    latestCategories.length > 0 &&
    currentCategories.every((category) => !latestCategories.includes(category));
  const relevantHistory = reset || categorySwitch ? [] : persistentRecent;

  const rejected = new Set<string>();
  for (const turn of [
    ...relevantHistory.map(({ content }) => content),
    message,
  ]) {
    const intent = categoryIntent(turn);
    for (const term of intent.rejectedTerms) rejected.add(term);
    const currentRejected = new Set(intent.rejectedTerms);
    const positiveText = normalize(intent.positiveText);
    for (const term of rejected) {
      if (
        rejectedTermCategory(term) &&
        intent.requestedCategories.includes(rejectedTermCategory(term)!)
      ) {
        rejected.delete(term);
        continue;
      }
      if (
        !currentRejected.has(term) &&
        new RegExp(`\\b${escapeRegExp(term)}\\b`).test(positiveText)
      )
        rejected.delete(term);
    }
  }

  const query = [
    message,
    message,
    message,
    ...relevantHistory.map((m) => m.content),
  ].join('\n');
  return {
    query,
    history: relevantHistory,
    rejectedTerms: [...rejected],
    reset: reset || categorySwitch,
    category: inheritedCategory(
      currentCategories,
      latestCategories,
      rejected,
      reset,
    ),
  };
}

function inheritedCategory(
  current: Category[],
  latest: Category[],
  rejected: Set<string>,
  reset: boolean,
): Category | null {
  const candidate =
    current.length === 1
      ? current[0]
      : current.length === 0 && !reset && latest.length === 1
        ? latest[0]
        : null;
  if (!candidate) return null;
  return [...rejected].some((term) => rejectedTermCategory(term) === candidate)
    ? null
    : candidate;
}

const rejectedCategoryCache = new Map<string, Category | null>();
function rejectedTermCategory(term: string): Category | null {
  if (rejectedCategoryCache.has(term)) return rejectedCategoryCache.get(term)!;
  const categories = categoryIntent(`${term} istemiyorum`).excludedCategories;
  const category = categories.length === 1 ? categories[0] : null;
  rejectedCategoryCache.set(term, category);
  return category;
}

function eventText(event: EventRecord) {
  return normalize(
    `${event.title} ${event.description} ${event.category} ${event.venue}`,
  );
}

function requestsCalmOptionalMood(message: string, history: Message[]) {
  const turns = [
    message,
    ...history
      .filter(({ role }) => role === 'user')
      .toReversed()
      .map(({ content }) => content),
  ];
  for (const turn of turns) {
    const text = normalize(turn);
    if (
      /\b(?:sakin(?:les(?:mek|ebilecegim|ebilecegimiz))?|huzurlu|dinlendirici|calm|relaxed|relaxing|quiet)\b[^.!?]{0,24}\b(?:istemiyorum|istemem|olmasin|degil|is not|isn't)\b/.test(
        text,
      ) ||
      /\b(?:not|no|don't want|do not want)\s+(?:a\s+)?(?:calm|relaxed|relaxing|quiet)\b/.test(
        text,
      )
    )
      return false;
    if (
      /\b(?:sakin(?:les(?:mek|ebilecegim|ebilecegimiz))?|huzurlu|dinlendirici|yoruldum|yorgunum|rahat(?:\s+bir)?\s+aksam|calm|relaxed|relaxing|tired|exhausted)\b/.test(
        text,
      )
    )
      return true;
  }
  return false;
}

/**
 * These are sourced program/format signals, not claims that an event is quiet.
 * They reserve a little shortlist coverage so Jev can judge a calm optional
 * mood against the actual description instead of seeing only generic nightlife.
 */
function calmFormatTags(event: EventRecord) {
  const title = normalize(event.title);
  const description = normalize(event.description);
  const sourceCategory = normalize(event.sourceCategory ?? '');
  const text = `${title} ${description}`;
  const tags: string[] = [];
  const highEnergy =
    /\b(?:yuksek sesli|enerjik\s+(?:rock|metal)|hard rock|heavy metal|techno|rave|clubbing|after\s*party|dj\s+set)\b/.test(
      text,
    );
  if (
    /\b(?:akustik|acoustic)\b/.test(text) &&
    !/\b(?:akustik|acoustic)\b[^.!?]{0,20}\b(?:degil|olmayan|yok|not)\b/.test(text)
  )
    tags.push('acoustic');
  const stringProgram =
    /\b(?:viyolonsel|cello|yayli|strings?|kuartet|quartet|keman|violin|oda muzigi|chamber)\b[^.!?]{0,64}\b(?:konser|program|performans|resital|eser|muzik|aksam|aksami|mozart|vivaldi|bach|chopin|beethoven)\b/.test(
      text,
    ) ||
    /\b(?:konser|program|performans|resital|eser|muzik|aksam|aksami|mozart|vivaldi|bach|chopin|beethoven)\b[^.!?]{0,64}\b(?:viyolonsel|cello|yayli|strings?|kuartet|quartet|keman|violin|oda muzigi|chamber)\b/.test(
      text,
    ) ||
    /\b(?:viyolonsel|cello|yayli|strings?|kuartet|quartet|keman|violin|oda muzigi|chamber)\b/.test(
      title,
    );
  if (stringProgram && !highEnergy) tags.push('chamber-strings');
  if (
    !highEnergy &&
    (/\b(?:piyano resitali|piano recital|klasik muzik|classical|resital|recital)\b/.test(
      text,
    ) ||
      /\b(?:klasik|classical)\b/.test(sourceCategory))
  )
    tags.push('recital-classical');
  if (
    !highEnergy &&
    event.category === 'Konser' &&
    (/\b(?:caz|jazz)\b/.test(title) || /\b(?:caz|jazz)\b/.test(sourceCategory))
  )
    tags.push('jazz-intimate');
  if (/\b(?:candle|candlelight|mum isigi|mum isiginda)\b/.test(text))
    tags.push('candle-format');
  return tags;
}

function calmMoodShortlistCoverage(
  ranked: EventRecord[],
  message: string,
  history: Message[],
  limit: number,
  intent?: IntentState,
  resolved?: ResolvedRetrievalContext,
) {
  const calm = resolved
    ? resolved.calmOptionalMood === true
    : intent
    ? intent.preferences.mood === 'calm'
    : requestsCalmOptionalMood(message, history);
  if (!calm || limit < 2) return null;
  const requestedChildEvent = resolved
    ? resolved.childAudienceRequested === true
    : intent
    ? intent.requirements.some(
        (requirement) =>
          requirement.kind === 'audience' &&
          requirement.policy === 'require_support' &&
          requirement.value
            .split('|')
            .some(
              (value) =>
                value === 'children' ||
                value === 'family_friendly' ||
                value.startsWith('age:'),
            ),
      )
    : /\bcocuk(?:lar|lara|larin)?\b/.test(normalize(message));
  const tagCounts = new Map<string, number>();
  const supplements: EventRecord[] = [];
  const maxPerTag = 2;
  const maxSupplements = Math.min(8, limit);
  for (const event of ranked) {
    if (!requestedChildEvent && hasChildAudienceEvidence(event)) continue;
    const tag = calmFormatTags(event).find(
      (item) => (tagCounts.get(item) ?? 0) < maxPerTag,
    );
    if (!tag) continue;
    tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    supplements.push(event);
    if (supplements.length === maxSupplements) break;
  }
  if (!supplements.length) return null;
  const supplementalIds = new Set(supplements.map(({ id }) => id));
  const selected = ranked
    .filter(({ id }) => !supplementalIds.has(id))
    .slice(0, limit - supplements.length);
  selected.push(...supplements);
  const selectedIds = new Set(selected.map(({ id }) => id));
  for (const event of ranked) {
    if (selected.length === limit) break;
    if (!selectedIds.has(event.id)) {
      selected.push(event);
      selectedIds.add(event.id);
    }
  }
  // Coverage may change membership, never the underlying hybrid order.
  return ranked.filter(({ id }) => selectedIds.has(id)).slice(0, limit);
}

function eligibleForContext(event: EventRecord, context: SearchContext) {
  if (context.category && event.category !== context.category) return false;
  if (!context.rejectedTerms.length) return true;
  const text = eventText(event);
  return !context.rejectedTerms.some((term) => {
    if (term === 'cocuk') return hasChildAudienceEvidence(event);
    if (term === 'konser' || term === 'muzik')
      return event.category === 'Konser';
    if (term === 'tiyatro') return event.category === 'Tiyatro';
    if (term === 'stand-up' || term === 'stand up')
      return event.category === 'Stand-up';
    const matches = [
      ...text.matchAll(new RegExp(`\\b${escapeRegExp(term)}\\b`, 'g')),
    ];
    return matches.some((match) => {
      const after = text.slice(
        (match.index ?? 0) + match[0].length,
        (match.index ?? 0) + match[0].length + 24,
      );
      return !/^\s+(?:degil(?:dir)?|icermez|yok)\b/.test(after);
    });
  });
}

export function hasChildAudienceEvidence(event: EventRecord) {
  if (event.labels?.audience === 'children') return true;
  if (/\b(?:cocuk|kids?|children)\b/.test(normalize(event.sourceCategory ?? '')))
    return true;
  const withoutNegatedChildClaims = [event.title, event.description]
    .map((value) =>
      normalize(value).replace(
        /\b(?:cocuk(?:lar|lara|larin)?|children|kids?)\b[^.!?\n]{0,36}\b(?:degil(?:dir)?|degildir|icermez|yok|not|isn't|is not)\b/g,
        ' ',
      ),
    )
    .join(' ');
  return (
    /\b(?:cocuk(?:lar|lara|larin)?\s+(?:icin|oyun[a-z]*|tiyatro[a-z]*|muzikal[a-z]*|bale[a-z]*|sirk[a-z]*|gosteri[a-z]*|atolye[a-z]*|konser[a-z]*|etkinli[a-z]*|senli[a-z]*|festival[a-z]*|stand[ -]?up)|cocuklara\s+(?:yonelik|ozel)|cocuklar\s+ile\s+bulus[a-z]*|(?:anne|ebeveynli)\s*[–-]?\s*cocuk|kukla(?:li)?\s+(?:oyun|tiyatro|gosteri)[a-z]*|(?:children|kids?)['’s]*\s+(?:show|play|theatre|theater|musical|ballet|circus|comedy|workshop|concert)|(?:show|play|theatre|theater|musical|ballet|circus|comedy|workshop)\s+for\s+(?:children|kids?))\b/.test(
      withoutNegatedChildClaims,
    ) ||
    /\b\d{1,2}\s*[–-]\s*\d{1,2}\s*yas\b[^.!?\n]{0,40}\bcocuk(?:lar|lara|larin)?\b/.test(
      withoutNegatedChildClaims,
    ) ||
    /\b(?:[1-5]\s*[–-]\s*(?:[4-9]|1[0-2])\s*yas|yas\s+grubu\s*:?\s*[1-9]\s*[–-]\s*(?:[4-9]|1[0-4])|[234]\s*yas\s*(?:ve\s*)?uzeri\s*(?:icin\s*uygun[a-z]*|cocuk[a-z]*))\b/.test(
      withoutNegatedChildClaims,
    ) ||
    /\bcocuk(?:lar|lara|larin)?\b[^.!?\n]{0,32}\b(?:aileleri|aileler)\b[^.!?\n]{0,16}\bicin\b/.test(
      withoutNegatedChildClaims,
    ) ||
    /\b(?:merhaba\s+cocuklar|minikler(?:e|le|\s+icin)|pedagog(?:\s+onayli)?|cocuk\s+akli|(?:cocuklar|minik\s+(?:seyirci|izleyici|kalpler|dostlar)[a-z]*)[^.!?\n]{0,64}(?:davet|bekliyor|bulusuyor|katil))\b/.test(
      withoutNegatedChildClaims,
    )
  );
}

function requestsChildAudience(intent: IntentState) {
  return intent.requirements.some(
    (requirement) =>
      requirement.kind === 'audience' &&
      requirement.policy === 'require_support' &&
      requirement.value
        .split('|')
        .some(
          (value) =>
            value === 'children' ||
            value === 'family_friendly' ||
            value.startsWith('age:'),
        ),
  );
}

/**
 * A partner outing is a soft relevance signal. Keep every eligible event, but
 * place programs whose source description explicitly targets children after
 * the other ranked options unless the request itself asks for children.
 */
function demoteChildDirectedPartnerResults(
  ranked: EventRecord[],
  intent?: IntentState,
  resolved?: ResolvedRetrievalContext,
) {
  const demoteForResolved =
    Boolean(resolved) && resolved?.childAudienceRequested === false;
  const demoteForLegacy =
    intent?.preferences.companion === 'partner' && !requestsChildAudience(intent);
  if (!demoteForResolved && !demoteForLegacy) return ranked;
  const adultOrUnspecified: EventRecord[] = [];
  const childDirected: EventRecord[] = [];
  for (const event of ranked)
    (hasChildAudienceEvidence(event) ? childDirected : adultOrUnspecified).push(
      event,
    );
  return [...adultOrUnspecified, ...childDirected];
}

/**
 * Cheap, deterministic event-level signals computed strictly from existing
 * catalog fields (no AI). Unknown fields stay neutral (0), never penalized.
 * Returns a bounded [0, 1] tie-breaker so genuine lexical relevance always wins.
 */
export function eventSignalScore(
  event: EventRecord,
  venueCounts: Map<string, number>,
): number {
  let score = 0;
  // Multi-provider or merged recurring offers indicate established listings.
  const offerCount = event.offers?.length ?? 0;
  const mergedCount = event.mergedIds?.length ?? 0;
  if (offerCount > 1) score += 0.35;
  else if (mergedCount > 1) score += 0.15;
  // Completeness signals (missing values contribute 0, never negative).
  const descLen = event.description.trim().length;
  const titleLen = event.title.trim().length;
  if (descLen > titleLen + 60) score += 0.25;
  if (event.imageUrl.trim()) score += 0.15;
  if (event.price !== null) score += 0.1;
  const venueKey = normalize(event.venue);
  if (venueKey) {
    score += 0.05;
    if ((venueCounts.get(venueKey) ?? 0) >= 5) score += 0.1;
  }
  return Math.min(1, score);
}

function rankedCandidates(
  events: EventRecord[],
  message: string,
  history: Message[],
  semantic?: SemanticRanking,
  intent?: IntentState,
  resolved?: ResolvedRetrievalContext,
) {
  const context: SearchContext = resolved
    ? {
        query: resolved.query,
        history: [],
        rejectedTerms: [],
        reset: false,
        category: null,
      }
    : intent
      ? {
          query: retrievalQuery(intent),
          history: [],
          rejectedTerms: [],
          reset: false,
          category: null,
        }
      : searchContext(message, history);
  // Rank sessions before selecting a representative for each production.
  // The structured path has already applied validated filters and source
  // requirements. Do not infer constraints again from its query or old turns.
  const allowed =
    intent || resolved
      ? events
      : events.filter((event) => eligibleForContext(event, context));
  let baseRanked: EventRecord[];
  let hasLexicalSignal = false;
  if (semantic) {
    baseRanked = hybridRank(allowed, context.query, semantic, resolved?.excludedTerms);
  } else if (resolved) {
    const scored = bm25ScoreEvents(allowed, context.query, resolved.excludedTerms);
    hasLexicalSignal = scored.some((item) => item.score > 0);
    const venueCounts = new Map<string, number>();
    if (resolved.order === 'none') {
      for (const event of allowed) {
        const key = normalize(event.venue);
        if (key) venueCounts.set(key, (venueCounts.get(key) ?? 0) + 1);
      }
    }
    baseRanked = scored
      .map((item) => ({
        event: item.event,
        score:
          item.score +
          (resolved.order === 'none'
            ? eventSignalScore(item.event, venueCounts) * 0.015
            : 0),
      }))
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.event.startsAt.localeCompare(b.event.startsAt) ||
          a.event.id.localeCompare(b.event.id),
      )
      .map((item) => item.event);
  } else {
    baseRanked = rankEvents(allowed, context.query);
  }
  return {
    context,
    allowed,
    hasLexicalSignal,
    ranked: uniqueEvents(
      demoteChildDirectedPartnerResults(
        applySoftPreferences(baseRanked, resolved?.softPreferences),
        intent,
        resolved,
      ),
      allowed.length,
    ),
  };
}

function soonestProductionRepresentatives(
  events: EventRecord[],
  intent?: IntentState,
  resolved?: ResolvedRetrievalContext,
) {
  return diverseEvents(
    uniqueEvents(
      demoteChildDirectedPartnerResults(
        [...events].sort(
          (a, b) =>
            a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id),
        ),
        intent,
        resolved,
      ),
      events.length,
    ),
    events.length,
  );
}

function interleaveSoonestCoverage(
  chronological: EventRecord[],
  relevant: EventRecord[],
  limit: number,
) {
  const selected: EventRecord[] = [];
  const seenProductions = new Set<string>();
  const seenShows = new Set<string>();
  const add = (event: EventRecord | undefined) => {
    if (!event) return;
    const production = productionIdentity(event);
    const show = event.canonicalShowKey ?? displayShowIdentity(event) ?? production;
    if (seenProductions.has(production) || seenShows.has(show)) return;
    seenProductions.add(production);
    seenShows.add(show);
    selected.push(event);
  };
  let earliestIndex = 0,
    relevanceIndex = 0;
  while (
    selected.length < limit &&
    (earliestIndex < chronological.length || relevanceIndex < relevant.length)
  ) {
    add(chronological[earliestIndex++]);
    if (selected.length < limit) add(relevant[relevanceIndex++]);
  }
  return selected;
}

function mapRelevanceToEarliest(
  relevant: EventRecord[],
  chronological: EventRecord[],
) {
  const byProduction = new Map(
    chronological.map((event) => [productionIdentity(event), event]),
  );
  const byShow = new Map(
    chronological.flatMap((event) => {
      const show = event.canonicalShowKey ?? displayShowIdentity(event);
      return show ? [[show, event] as const] : [];
    }),
  );
  return relevant.map((event) => {
    const show = event.canonicalShowKey ?? displayShowIdentity(event);
    return (
      byProduction.get(productionIdentity(event)) ??
      (show ? byShow.get(show) : undefined) ??
      event
    );
  });
}

export function shortlistEvents(
  events: EventRecord[],
  message: string,
  history: Message[],
  limit = 16,
  semantic?: SemanticRanking,
  intent?: IntentState,
  resolved?: ResolvedRetrievalContext,
): EventRecord[] {
  if (limit <= 0) return [];
  const { context, allowed, hasLexicalSignal, ranked } = rankedCandidates(
    events,
    message,
    history,
    semantic,
    intent,
    resolved,
  );
  const diverseRanked = diverseEvents(ranked, ranked.length);
  const calmCoverage = calmMoodShortlistCoverage(
    diverseRanked,
    message,
    context.history,
    limit,
    intent,
    resolved,
  );
  const relevanceCovered = calmCoverage ??
    (semantic && !resolved ? diverseRanked.slice(0, limit) : diverseRanked);
  if (resolved?.order === 'cheapest') {
    const cheapest = diverseEvents(
      uniqueEvents(
        demoteChildDirectedPartnerResults(
          [...allowed].sort(
            (a, b) =>
              (a.price ?? Infinity) - (b.price ?? Infinity) ||
              a.startsAt.localeCompare(b.startsAt),
          ),
          intent,
          resolved,
        ),
        allowed.length,
      ),
      allowed.length,
    );
    return interleaveSoonestCoverage(
      cheapest,
      mapRelevanceToEarliest(relevanceCovered, cheapest),
      limit,
    );
  }
  if (
    intent?.preferences.order === 'soonest' ||
    resolved?.order === 'soonest'
  ) {
    const chronological = soonestProductionRepresentatives(
      allowed,
      intent,
      resolved,
    );
    return interleaveSoonestCoverage(
      chronological,
      mapRelevanceToEarliest(relevanceCovered, chronological),
      limit,
    );
  }
  if (semantic || calmCoverage || (resolved && hasLexicalSignal))
    return relevanceCovered.slice(0, limit);
  const selected: EventRecord[] = [];
  const seenProductions = new Set<string>();
  const seenCategories = new Set<string>();
  for (const event of diverseRanked) {
    if (seenCategories.has(event.category)) continue;
    selected.push(event);
    seenCategories.add(event.category);
    seenProductions.add(productionIdentity(event));
    if (selected.length === limit) return selected;
  }
  for (const event of diverseRanked) {
    const key = productionIdentity(event);
    if (seenProductions.has(key)) continue;
    selected.push(event);
    seenProductions.add(key);
    if (selected.length === limit) break;
  }
  return selected;
}

export function fallbackEvents(
  events: EventRecord[],
  message: string,
  history: Message[],
  limit = 5,
  semantic?: SemanticRanking,
  intent?: IntentState,
  resolved?: ResolvedRetrievalContext,
): EventRecord[] {
  if (limit <= 0) return [];
  const candidates = rankedCandidates(
    events,
    message,
    history,
    semantic,
    intent,
    resolved,
  );
  if (resolved?.order === 'cheapest')
    return diverseEvents(
      uniqueEvents(
        [...candidates.allowed].sort(
          (a, b) =>
            (a.price ?? Infinity) - (b.price ?? Infinity) ||
            a.startsAt.localeCompare(b.startsAt),
        ),
        candidates.allowed.length,
      ),
      limit,
    );
  return intent?.preferences.order === 'soonest' ||
    resolved?.order === 'soonest'
    ? soonestProductionRepresentatives(
        candidates.allowed,
        intent,
        resolved,
      ).slice(0, limit)
    : diverseEvents(candidates.ranked, limit);
}
