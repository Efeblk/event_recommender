/**
 * Tier-0 coverage-verified deterministic pre-parser ($0.0000, <1 ms).
 *
 * Handles unambiguous simple factual Istanbul event queries (date/time,
 * district/side, single category, optional canonical genre topic, simple TRY
 * budget, sort order) ONLY when every non-filler word in the utterance is
 * explicitly consumed and no negation, ambiguity, mood, companion, age, party,
 * foreign currency, or out-of-Istanbul signal is present.
 *
 * Returns `null` on any doubt so Tier-1 (Gemini / Jev) handles the request.
 */
import { placeOf } from '../../contracts/location.ts';
import { validateSearchPlan } from './plan-evidence.ts';
import type {
  Atom,
  Category,
  Condition,
  Operation,
  Order,
  ParserInput,
  Plan,
} from '../parser/contract.ts';
import {
  DISTRICTS,
  fold,
  NEIGHBORHOODS,
  OUTSIDE_ISTANBUL,
} from '../parser/lexicon.ts';
import type { ParseResult } from '../parser/parse-core.ts';
import { applyOperations } from '../parser/state.ts';

const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (referenceDate: string, days: number): string => {
  const d = new Date(`${referenceDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return iso(d);
};

function thisWeekendRange(referenceDate: string): { from: string; to: string } {
  const d = new Date(`${referenceDate}T12:00:00Z`);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  if (dow === 0) return { from: referenceDate, to: referenceDate };
  const daysToSat = 6 - dow;
  return {
    from: addDays(referenceDate, daysToSat),
    to: addDays(referenceDate, daysToSat + 1),
  };
}

/** Reject immediately if any complex/ambiguous/out-of-scope cue appears. */
const DISQUALIFYING_PATTERNS: RegExp[] = [
  // Negation, contrast, coordination (allow "no more than <N>" / "not over <N>" budget phrases)
  /\b(?:olmasin|olmayan|haric|disinda|disindaki|istemiyorum|degil|yok|ama|fakat|ancak|veya|yada|ya|no(?!\s+more\s+than\s+\d)|not(?!\s+over\s+\d)|without|except|exclude|excluding|but|however|or|nor)\b/u,
  // Optionality / approximation / vibe / subjective
  /\b(?:olabilir|tercihen|mumkunse|civari|civarin|yaklasik|gibi|vibe|vibes|ideally|preferably|around|maybe|approx|approximately|chill|calm|cozy|intimate|romantic|fun|hype|quiet|loud|sakin|samimi|romantik|eglenceli|huzurlu|kalabalik|sessiz|oturmali|seated|acik|outdoor|outdoors|open|tekerlekli|wheelchair|step|beginner|baslangic|kufur|profanity|cinsel|sexual)\b/u,
  // Companions, ages, party sizes, group totals (allow "<N> tl alti" price ceiling)
  /\b(?:cocuk|cocugum|cocuklar|cocuklarla|aile|ailece|ailemle|sevgili|sevgilim|arkadas|arkadaslar|partner|wife|husband|date|family|child|children|kid|kids|toddler|yas|yasinda|yasindaki|age|aged|year|years|kisi|kisiyiz|kisilik|people|person|persons|adult|adults|yetiskin|toplam|total|bilet|ticket|tickets|tek|solo|alone|iki|uc|dort|bes|(?<!(?:tl|lira|try)\s)alti|two|three|four|five|six)\b/u,
  // Foreign currencies & symbols
  /(?:\$|€|£|\b(?:usd|eur|gbp|dolar|dollar|dollars|euro|euros|sterlin|pound|pounds)\b)/u,
  // Clock times, multi-clause punctuation, out-of-scope words
  /(?:\d{1,2}[:.]\d{2}|\b(?:saat|pm|am|sonra|once|after|before|between|arasinda|puan|rating|rated|review|rezervasyon|masa|restoran|restaurant|otel|hotel|gecen|dun|yesterday|last|next|gelecek|haftaya|ekim|kasim|aralik|ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|january|february|march|april|may|june|july|august|september|october|november|december|sonbahar|kis|ilkbahar|yaz|autumn|winter|spring|summer)\b)/u,
];

const OUTSIDE_PATTERNS = OUTSIDE_ISTANBUL.map(
  (city) => new RegExp(`\\b${escapeRe(fold(city).trim())}\\b`, 'u'),
);

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

interface MatchRule<T> {
  pattern: RegExp;
  value: T;
}

const SIDE_RULES: MatchRule<'Avrupa yakası' | 'Anadolu yakası'>[] = [
  {
    pattern: /\b(?:avrupa\s+yakasi(?:'?(?:nda|na|ndan))?|european\s+side)\b/gu,
    value: 'Avrupa yakası',
  },
  {
    pattern: /\b(?:anadolu\s+yakasi(?:'?(?:nda|na|ndan))?|(?:asian|anatolian)\s+side)\b/gu,
    value: 'Anadolu yakası',
  },
];

const DISTRICT_RULES: MatchRule<string>[] = [...DISTRICTS]
  .sort((a, b) => b.length - a.length)
  .map((name) => ({
    pattern: new RegExp(
      `\\b${escapeRe(fold(name).trim())}(?:'?(?:de|da|te|ta))?\\b`,
      'gu',
    ),
    value: name,
  }));

const NEIGHBORHOOD_RULES: MatchRule<{ name: string; district: string }>[] = [
  ...NEIGHBORHOODS,
]
  .map((name) => {
    const place = placeOf(fold(name).trim());
    const district = place?.district
      ? DISTRICTS.find((d) => fold(d) === place.district) ?? null
      : null;
    return district ? { name, district } : null;
  })
  .filter((x): x is { name: string; district: string } => x !== null)
  .sort((a, b) => b.name.length - a.name.length)
  .map((entry) => ({
    pattern: new RegExp(
      `\\b${escapeRe(fold(entry.name).trim())}(?:'?(?:de|da|te|ta))?\\b`,
      'gu',
    ),
    value: entry,
  }));

const CATEGORY_RULES: MatchRule<Category>[] = [
  {
    pattern: /\b(?:stand[\s-]?up(?:\s+gosteri(?:si)?)?|standap|stendap)\b/gu,
    value: 'standup',
  },
  {
    pattern: /\b(?:canli\s+muzik|live\s+music|konser(?:i|ler|leri)?|concerts?)\b/gu,
    value: 'concert',
  },
  {
    pattern: /\b(?:tiyatro\s+oyun(?:u|lari)?|tiyatro(?:su)?|theatres?|theaters?|plays?)\b/gu,
    value: 'theatre',
  },
  {
    pattern: /\b(?:atolye(?:si|ler|leri)?|workshops?)\b/gu,
    value: 'workshop',
  },
  {
    pattern: /\b(?:sergi(?:si|ler|leri)?|exhibitions?)\b/gu,
    value: 'exhibition',
  },
  {
    pattern: /\b(?:muze(?:si|ler|leri)?|museums?)\b/gu,
    value: 'museum',
  },
  {
    pattern: /\b(?:festival(?:i|ler|leri)?)\b/gu,
    value: 'festival',
  },
  {
    pattern: /\b(?:sinema|cinema|film)\b/gu,
    value: 'cinema',
  },
  {
    pattern: /\b(?:gosteri(?:si|ler|leri)?)\b/gu,
    value: 'show',
  },
];

const TOPIC_RULES: MatchRule<string>[] = [
  { pattern: /\b(?:caz|jazz)\b/gu, value: 'jazz' },
  { pattern: /\b(?:rock)\b/gu, value: 'rock' },
  { pattern: /\b(?:klasik\s+muzik|classical(?:\s+music)?)\b/gu, value: 'classical' },
  { pattern: /\b(?:blues)\b/gu, value: 'blues' },
  { pattern: /\b(?:opera)\b/gu, value: 'opera' },
  { pattern: /\b(?:muzikal(?:i|ler)?|musicals?)\b/gu, value: 'musical' },
  { pattern: /\b(?:elektronik(?:\s+muzik)?|electronic(?:\s+music)?|techno|tekno)\b/gu, value: 'electronic' },
];

const SAFE_FILLER_WORDS = new Set([
  // Turkish
  'istanbul',
  'istanbulda',
  'bir',
  'icin',
  'olsun',
  'var',
  'mi',
  'mu',
  'varmi',
  'istiyorum',
  'istiyoruz',
  'ariyorum',
  'izlemek',
  'gitmek',
  'etkinlik',
  'etkinligi',
  'etkinlikler',
  'etkinlikleri',
  'bu',
  've',
  'ile',
  'bana',
  'goster',
  'oner',
  'oneri',
  // English
  'a',
  'an',
  'the',
  'in',
  'on',
  'at',
  'for',
  'of',
  'to',
  'show',
  'me',
  'find',
  'please',
  'want',
  'see',
  'go',
  'is',
  'are',
  'there',
  'any',
  'event',
  'events',
  'with',
]);

function blankSpan(text: string, start: number, end: number): string {
  return text.slice(0, start) + ' '.repeat(end - start) + text.slice(end);
}

/**
 * Attempts a zero-cost, 100%-precision deterministic parse for simple factual
 * queries. Returns `null` whenever any token or structure cannot be proven.
 */
export function tryFastPreparse(input: ParserInput): ParseResult | null {
  if (input.previousState !== null) return null;
  const raw = input.utterance.trim();
  if (!raw || raw.length > 140) return null;

  // Normalize punctuation (keep apostrophes for Turkish locatives, spaces elsewhere).
  let work = fold(raw).replace(/[?!.,;:"()[\]{}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  // Remove Turkish apostrophe before suffixes ("kadikoy'de" -> "kadikoyde", "istanbul'da" -> "istanbulda").
  const withoutApostrophes = work.replace(/'/gu, '');

  for (const re of DISQUALIFYING_PATTERNS) {
    if (re.test(withoutApostrophes)) return null;
  }
  for (const re of OUTSIDE_PATTERNS) {
    if (re.test(withoutApostrophes)) return null;
  }

  work = withoutApostrophes;

  const hard: Condition[] = [];
  const preferences: Condition[] = [];
  let order: Order = 'none';

  const consumeFirst = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = 0;
    const match = re.exec(work);
    if (!match) return null;
    // Reject if a second occurrence exists (e.g. multiple dates/prices).
    if (re.exec(work)) return null;
    work = blankSpan(work, match.index, match.index + match[0].length);
    return match;
  };

  // 1. Date + Time (longest phrases first).
  let dateSet = false;
  const dateTimePatterns: Array<{
    re: RegExp;
    apply: () => void;
  }> = [
    {
      re: /\b(?:bu\s+aksam|tonight)\b/gu,
      apply: () => {
        hard.push({
          type: 'atom',
          atom: { kind: 'date', from: input.referenceDate, to: input.referenceDate },
        });
        hard.push({
          type: 'atom',
          atom: { kind: 'time', from: '18:00', to: '23:59' },
        });
      },
    },
    {
      re: /\b(?:yarin\s+aksam(?:i)?|tomorrow\s+(?:evening|night))\b/gu,
      apply: () => {
        const tom = addDays(input.referenceDate, 1);
        hard.push({ type: 'atom', atom: { kind: 'date', from: tom, to: tom } });
        hard.push({
          type: 'atom',
          atom: { kind: 'time', from: '18:00', to: '23:59' },
        });
      },
    },
    {
      re: /\b(?:bu\s+hafta\s+sonu|hafta\s+sonu|this\s+weekend)\b/gu,
      apply: () => {
        const wk = thisWeekendRange(input.referenceDate);
        hard.push({ type: 'atom', atom: { kind: 'date', from: wk.from, to: wk.to } });
      },
    },
    {
      re: /\b(?:bugun|today)\b/gu,
      apply: () => {
        hard.push({
          type: 'atom',
          atom: { kind: 'date', from: input.referenceDate, to: input.referenceDate },
        });
      },
    },
    {
      re: /\b(?:yarin|tomorrow)\b/gu,
      apply: () => {
        const tom = addDays(input.referenceDate, 1);
        hard.push({ type: 'atom', atom: { kind: 'date', from: tom, to: tom } });
      },
    },
  ];
  for (const rule of dateTimePatterns) {
    if (dateSet) break;
    if (consumeFirst(rule.re)) {
      rule.apply();
      dateSet = true;
    }
  }

  // 2. Budget (TRY per_ticket only; reject multiple budgets).
  let budgetSet = false;
  const freeMatch = consumeFirst(/\b(?:ucretsiz|bedava|free)\b/gu);
  if (freeMatch) {
    hard.push({
      type: 'atom',
      atom: {
        kind: 'budget',
        comparison: 'lte',
        amount: 0,
        currency: 'TRY',
        basis: 'per_ticket',
      },
    });
    budgetSet = true;
  }
  if (!budgetSet) {
    const lteMatch =
      consumeFirst(
        /\b(?:en\s+fazla|maksimum|max|up\s+to|at\s+most|not\s+over|no\s+more\s+than)\s+(\d{1,6})(?:\s*(?:tl|lira|try))?\b/gu,
      ) ??
      consumeFirst(
        /\b(\d{1,6})\s*(?:tl|lira|try)\s+(?:ve\s+alti|gecmesin|asmadan)\b/gu,
      );
    if (lteMatch) {
      const amount = Number(lteMatch[1]);
      if (!Number.isSafeInteger(amount) || amount < 0) return null;
      hard.push({
        type: 'atom',
        atom: {
          kind: 'budget',
          comparison: 'lte',
          amount,
          currency: 'TRY',
          basis: 'per_ticket',
        },
      });
      budgetSet = true;
    }
  }
  if (!budgetSet) {
    const ltMatch =
      consumeFirst(/\b(\d{1,6})\s*(?:tl|lira|try)\s+(?:alti|altinda)\b/gu) ??
      consumeFirst(/\b(?:under|below|less\s+than)\s+(\d{1,6})(?:\s*(?:tl|lira|try))?\b/gu);
    if (ltMatch) {
      const amount = Number(ltMatch[1]);
      if (!Number.isSafeInteger(amount) || amount <= 0) return null;
      hard.push({
        type: 'atom',
        atom: {
          kind: 'budget',
          comparison: 'lt',
          amount,
          currency: 'TRY',
          basis: 'per_ticket',
        },
      });
      budgetSet = true;
    }
  }

  // 3. Order.
  if (consumeFirst(/\b(?:en\s+ucuz|cheapest)\b/gu)) {
    order = 'cheapest';
  } else if (consumeFirst(/\b(?:en\s+yakin|soonest)\b/gu)) {
    order = 'soonest';
  }

  // 4. Location (at most 1 side, district, or neighborhood).
  let locationSet = false;
  for (const rule of SIDE_RULES) {
    if (consumeFirst(rule.pattern)) {
      if (locationSet) return null;
      hard.push({
        type: 'atom',
        atom: { kind: 'location', name: rule.value, precision: 'side' },
      });
      locationSet = true;
    }
  }
  if (!locationSet) {
    for (const rule of DISTRICT_RULES) {
      if (consumeFirst(rule.pattern)) {
        if (locationSet) return null;
        hard.push({
          type: 'atom',
          atom: { kind: 'location', name: rule.value, precision: 'district' },
        });
        locationSet = true;
      }
    }
  }
  if (!locationSet) {
    for (const rule of NEIGHBORHOOD_RULES) {
      if (consumeFirst(rule.pattern)) {
        if (locationSet) return null;
        hard.push({
          type: 'atom',
          atom: { kind: 'location', name: rule.value.district, precision: 'district' },
        });
        preferences.push({
          type: 'atom',
          atom: { kind: 'location', name: rule.value.name, precision: 'neighborhood' },
        });
        locationSet = true;
      }
    }
  }

  // 5. Category (at most 1 explicit category).
  let matchedCategory: Category | null = null;
  for (const rule of CATEGORY_RULES) {
    if (consumeFirst(rule.pattern)) {
      if (matchedCategory) return null;
      matchedCategory = rule.value;
    }
  }
  if (matchedCategory) {
    hard.push({ type: 'atom', atom: { kind: 'category', value: matchedCategory } });
  }

  // 6. Topic (at most 1 unambiguous canonical topic).
  let matchedTopic: string | null = null;
  for (const rule of TOPIC_RULES) {
    if (consumeFirst(rule.pattern)) {
      if (matchedTopic) return null;
      matchedTopic = rule.value;
    }
  }
  if (matchedTopic) {
    hard.push({ type: 'atom', atom: { kind: 'topic', value: matchedTopic } });
  }

  // Must extract at least one real condition or order.
  if (hard.length === 0 && order === 'none') return null;

  // COVERAGE PROOF: every remaining token must be a known safe filler word.
  const remaining = work
    .split(/\s+/u)
    .map((t) => t.trim())
    .filter(Boolean);
  for (const token of remaining) {
    if (!SAFE_FILLER_WORDS.has(token)) return null;
  }

  const plan: Plan = {
    hard: { type: 'all', children: hard },
    preferences,
    order,
  };
  try {
    validateSearchPlan(plan);
  } catch {
    return null;
  }

  const operations: Operation[] = [];
  for (const cond of hard) {
    operations.push({ op: 'add', strength: 'hard', condition: cond });
  }
  for (const cond of preferences) {
    operations.push({ op: 'add', strength: 'preferred', condition: cond });
  }
  if (order !== 'none') {
    operations.push({ op: 'order', value: order });
  }
  const resultingPlan = applyOperations(null, operations);

  const searchKeywords = hard
    .map((c) => {
      if (c.type !== 'atom') return '';
      const a: Atom = c.atom;
      if (a.kind === 'topic') return a.value;
      if (a.kind === 'category') return a.value;
      return '';
    })
    .filter(Boolean)
    .join(' ');

  return {
    status: 'accepted',
    operations,
    resultingPlan,
    debug: {
      mentions: [],
      answers: {
        reader: 'fast-preparser',
        needs_rerank: 'false',
        ...(searchKeywords ? { search_keywords: searchKeywords } : {}),
      },
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  };
}
