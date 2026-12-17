/**
 * Gemini structured slot filler (experiment).
 *
 * One `generateContent` call with `responseMimeType: 'application/json'`,
 * `responseJsonSchema`, `temperature: 0`, and configurable `thinkingLevel`
 * extracts only the slots stated in the user's message. Deterministic code
 * owns the Istanbul calendar anchor, place hierarchy, and v1 hard/soft plan
 * composition.
 */
import { placeOf } from '../../contracts/location.ts';
import { withDeadline } from './deadline.ts';
import { validateSearchPlan } from './plan-evidence.ts';
import type {
  Atom,
  BudgetBasis,
  Category,
  Comparison,
  Condition,
  Operation,
  Order,
  ParserInput,
  Plan,
} from '../parser/contract.ts';
import { DISTRICTS, fold, NEIGHBORHOODS, TOPIC_TERMS } from '../parser/lexicon.ts';
import type { Debug, ParseResult } from '../parser/parse-core.ts';
import { applyOperations } from '../parser/state.ts';

export const GEMINI_SLOT_FILLER_VERSION = 'gemini-slots-v1';
export const DEFAULT_GEMINI_SLOT_MODEL = 'gemini-3.5-flash-lite';
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

const UNAVAILABLE = 'Gemini slot filler unavailable.';
const MAX_REQUEST_BYTES = 50_000;
const MAX_RESPONSE_BYTES = 200_000;
const DEFAULT_TIMEOUT_MS = 10_000;

const DECLINE_REASON_MAP: Record<string, string> = {
  other_city: 'unsupported outside_location',
  past_date: 'past date',
  beyond_window: 'unreadable date',
  invalid_date: 'unreadable date',
  unsupported_currency: 'unsupported currency',
  out_of_scope: 'out of scope',
};

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(UNAVAILABLE);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error(UNAVAILABLE);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

const CATEGORY_VALUES = [
  'concert',
  'theatre',
  'standup',
  'workshop',
  'exhibition',
  'festival',
  'sport',
  'cinema',
  'talk',
  'dance',
  'show',
  'course',
  'tour',
  'museum',
] as const satisfies readonly Category[];

const TOPIC_VALUES = Object.keys(TOPIC_TERMS);

const EXPERIENCE_VALUES = [
  'outdoors',
  'seated',
  'wheelchair_accessible',
  'quiet',
  'family_friendly',
  'uncrowded',
  'romantic',
  'beginner_friendly',
] as const;

const CHECKABLE_EXPERIENCES = new Set<string>([
  'outdoors',
  'seated',
  'wheelchair_accessible',
]);

const EXCLUSION_ONLY_TOPICS = new Set<string>([
  'kids',
  'comedy',
  'nightclub',
  'bar',
  'tasting',
  'food',
  'animation',
  'horror',
  'dancing',
]);

const CONTENT_VALUES = ['profanity', 'sexual_content'] as const;
const MOOD_VALUES = ['calm', 'intimate'] as const;
const COMPANION_VALUES = ['children', 'family', 'partner', 'friends'] as const;
const DECLINE_REASONS = [
  'other_city',
  'past_date',
  'beyond_window',
  'invalid_date',
  'unsupported_currency',
  'out_of_scope',
] as const;

const PERIODS = {
  morning: ['06:00', '11:59'],
  afternoon: ['12:00', '17:59'],
  evening: ['18:00', '23:59'],
} as const;

const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAYS_TR = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'] as const;
const WEEKDAYS_FULL = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;
const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export interface GeminiSlotExtraction {
  outcome: 'search' | 'decline';
  declineReason?: (typeof DECLINE_REASONS)[number];
  date?: {
    kind: 'single' | 'range' | 'alternatives';
    from?: string;
    to?: string;
    dates?: string[];
    excludeDates?: string[];
    optional?: boolean;
  };
  time?: {
    period?: keyof typeof PERIODS;
    from?: string;
    to?: string;
    fromExclusive?: boolean;
    toExclusive?: boolean;
    optional?: boolean;
  };
  places?: Array<{
    name: string;
    districtHint?: string;
    role: 'hard' | 'prefer' | 'exclude';
  }>;
  categories?: Array<{
    value: Category;
    role: 'hard' | 'prefer' | 'exclude';
  }>;
  topics?: Array<{
    value: string;
    role: 'hard' | 'prefer' | 'exclude';
  }>;
  experiences?: Array<{
    value: (typeof EXPERIENCE_VALUES)[number];
    role: 'hard' | 'prefer';
  }>;
  excludeContent?: Array<(typeof CONTENT_VALUES)[number]>;
  moods?: Array<(typeof MOOD_VALUES)[number]>;
  companions?: Array<(typeof COMPANION_VALUES)[number]>;
  partySize?: number;
  attendeeAges?: number[];
  budget?: {
    kind:
      | 'free'
      | 'lte'
      | 'lt'
      | 'gte'
      | 'gt'
      | 'between'
      | 'approx'
      | 'cheap_no_amount';
    amount?: number;
    maxAmount?: number;
    basis?: BudgetBasis;
    optional?: boolean;
  };
  order?: 'none' | 'soonest' | 'cheapest';
  /** 2-6 Turkish catalog retrieval keywords (genre, topic, format, vibe, artist); never negated items. */
  searchKeywords?: string[];
  /** False only when exact hard filters fully capture the request (no mood, vibe, named artist/title, or open-ended activity). */
  needsRerank?: boolean;
}

export const GEMINI_SLOT_SCHEMA = {
  type: 'object',
  properties: {
    outcome: {
      type: 'string',
      enum: ['search', 'decline'],
      description:
        'Use "search" for any Istanbul event request (even vague/moody). Use "decline" only when out of scope, outside Istanbul, past/impossible/beyond-window date, or foreign currency.',
    },
    declineReason: {
      type: 'string',
      enum: [...DECLINE_REASONS],
    },
    date: {
      type: 'object',
      description: 'Omit if no date, day, week, month or season is stated.',
      properties: {
        kind: { type: 'string', enum: ['single', 'range', 'alternatives'] },
        from: {
          type: 'string',
          description: 'YYYY-MM-DD (single day or range start).',
        },
        to: {
          type: 'string',
          description: 'YYYY-MM-DD (range end; omit for single day).',
        },
        dates: {
          type: 'array',
          items: { type: 'string' },
          description: 'YYYY-MM-DD list for kind="alternatives" (e.g. Tuesday or Thursday).',
        },
        excludeDates: {
          type: 'array',
          items: { type: 'string' },
          description: 'Excluded YYYY-MM-DD dates ("except Monday", "pazartesi hariç").',
        },
        optional: {
          type: 'boolean',
          description: 'True only if stated as optional/preferred ("tercihen", "ideally").',
        },
      },
      required: ['kind'],
    },
    time: {
      type: 'object',
      description: 'Omit if no time of day or clock time is stated.',
      properties: {
        period: {
          type: 'string',
          enum: ['morning', 'afternoon', 'evening'],
          description:
            'Use when no clock time is given: morning (sabah), afternoon (öğlen/öğleden sonra), evening (akşam/gece/tonight/night/after work).',
        },
        from: { type: 'string', description: 'Earliest Istanbul HH:MM (24-hour).' },
        to: { type: 'string', description: 'Latest Istanbul HH:MM (24-hour).' },
        fromExclusive: {
          type: 'boolean',
          description: 'True for strict "after" / "sonra" ("19:00\'dan sonra").',
        },
        toExclusive: {
          type: 'boolean',
          description: 'True for strict "before" / "önce" ("21:00\'den önce").',
        },
        optional: { type: 'boolean' },
      },
    },
    places: {
      type: 'array',
      description:
        'Istanbul places mentioned. Omit if only "Istanbul" in general is mentioned.',
      items: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Canonical Istanbul district, neighborhood, or side ("avrupa" or "anadolu"). Correct obvious typos.',
          },
          districtHint: {
            type: 'string',
            description:
              'If name is a neighborhood, its canonical Istanbul district (e.g. "Beşiktaş" for Levent).',
          },
          role: { type: 'string', enum: ['hard', 'prefer', 'exclude'] },
        },
        required: ['name', 'role'],
      },
    },
    categories: {
      type: 'array',
      description:
        'Event categories explicitly named or ruled out. Never infer categories from mood words.',
      items: {
        type: 'object',
        properties: {
          value: { type: 'string', enum: [...CATEGORY_VALUES] },
          role: { type: 'string', enum: ['hard', 'prefer', 'exclude'] },
        },
        required: ['value', 'role'],
      },
    },
    topics: {
      type: 'array',
      description:
        'Canonical topics explicitly named as the event subject/genre (hard), vibe/wish (prefer), or ruled out (exclude).',
      items: {
        type: 'object',
        properties: {
          value: { type: 'string', enum: TOPIC_VALUES },
          role: { type: 'string', enum: ['hard', 'prefer', 'exclude'] },
        },
        required: ['value', 'role'],
      },
    },
    experiences: {
      type: 'array',
      description: 'Venue format or outing quality explicitly stated.',
      items: {
        type: 'object',
        properties: {
          value: { type: 'string', enum: [...EXPERIENCE_VALUES] },
          role: { type: 'string', enum: ['hard', 'prefer'] },
        },
        required: ['value', 'role'],
      },
    },
    excludeContent: {
      type: 'array',
      items: { type: 'string', enum: [...CONTENT_VALUES] },
      description: 'Content explicitly ruled out (profanity / sexual content).',
    },
    moods: {
      type: 'array',
      items: { type: 'string', enum: [...MOOD_VALUES] },
      description: 'Calm or intimate mood when stated (preferences only).',
    },
    companions: {
      type: 'array',
      items: { type: 'string', enum: [...COMPANION_VALUES] },
      description:
        'Who attends or who the event is for. Keep "children" and "family" distinct.',
    },
    partySize: {
      type: 'integer',
      description:
        'Number of attendees or tickets when stated ("tek başıma"/"solo" = 1, "2 kişiyiz" = 2, "3 tickets" = 3).',
    },
    attendeeAges: {
      type: 'array',
      items: { type: 'integer' },
      description:
        'Exact ages of people who will attend. NEVER put venue age limits or rules (e.g. "+18", "under 21 allowed", "under 12 accepted").',
    },
    budget: {
      type: 'object',
      description: 'Omit if no price or budget is mentioned.',
      properties: {
        kind: {
          type: 'string',
          enum: [
            'free',
            'lte',
            'lt',
            'gte',
            'gt',
            'between',
            'approx',
            'cheap_no_amount',
          ],
          description:
            'lte (<=): "not over", "at most", "up to", "max", "en fazla", "aşmadan", "geçmesin". lt (<): "under", "below", "less than", "altı", "altında", "ucuz". approx (~): "around", "civarı", "yaklaşık". cheap_no_amount: cheap/affordable with no number.',
        },
        amount: {
          type: 'number',
          description: 'Price amount in TRY (omit for free or cheap_no_amount).',
        },
        maxAmount: {
          type: 'number',
          description: 'Upper price amount in TRY (only for kind="between").',
        },
        basis: {
          type: 'string',
          enum: ['per_ticket', 'per_person', 'group_total'],
          description:
            '"group_total" only when stated as total for the group ("toplam", "total"). Otherwise "per_ticket" or "per_person".',
        },
        optional: { type: 'boolean' },
      },
      required: ['kind'],
    },
    order: {
      type: 'string',
      enum: ['none', 'soonest', 'cheapest'],
      description: 'Explicit sort preference ("en ucuz" -> cheapest, "en yakın/soonest" -> soonest).',
    },
    searchKeywords: {
      type: 'array',
      items: { type: 'string' },
      description:
        '2-6 concise Turkish catalog search keywords for retrieval: named artist/title/venue, positive genre/topic/activity in Turkish, and for mood/vibe or English requests, Turkish event-format terms that match (e.g. calm/intimate -> akustik, oda müziği, resital, caz, sinema; pottery -> seramik, çömlek; dancing -> dans, parti, dj). Never include excluded/negated items, dates, prices, or filler words.',
    },
    needsRerank: {
      type: 'boolean',
      description:
        'Set false ONLY when the user only states exact checkable filters (date, time, place, category, budget, exclusions, party, age) with NO mood/vibe, NO soft preference, NO named artist/show/venue, and NO open-ended activity. Otherwise true.',
    },
  },
  required: ['outcome'],
} as const;

const SYSTEM_INSTRUCTION = [
  'You extract structured search slots from one Turkish or English request for events in Istanbul.',
  'Omit every slot the message does not state. Answer strictly from what the message says.',
  '',
  'SCOPE (outcome="decline"):',
  '- Decline ONLY if: (1) requests events outside Istanbul (another city/country); (2) is not about attending events (restaurants, hotel/table booking, ratings/reviews/top-rated rankings, or uncheckable guarantees like "guaranteed entry"); (3) entire requested date is in the past, beyond the max bookable date, or an impossible calendar date; (4) budget is only in a foreign currency (USD, EUR, GBP) without TRY.',
  '- Never decline because of vague moods, vibes, slang, emojis, or typos.',
  '',
  'HARD vs PREFER vs EXCLUDE:',
  '- "hard": only a checkable requirement the user explicitly asks for.',
  '- "prefer" (or optional=true): wishes, possibilities, vibes, or styles ("olabilir", "tercihen", "mümkünse", "ideally", "preferably", "gibi", "vibe", "-vari").',
  '- "exclude": ONLY an item the user explicitly rules out by name ("olmasın", "hariç", "dışında", "istemiyorum", "no", "not", "except", "exclude", "without").',
  '- "illa X olmasın" / "doesn\'t have to be X" is NOT an exclusion.',
  '- Never turn mood/atmosphere words (calm, cozy, dark, fun, hype, nostalgic, whimsical, social, not loud, not crowded) into hard categories, hard topics, or hard exclusions.',
  '- Never exclude all other categories just because the user asks for one category.',
  '',
  'DATES & TIMES:',
  '- Use the provided Istanbul calendar anchor. Always output YYYY-MM-DD and 24-hour HH:MM.',
  '- Never omit a stated date or time phrase, even in a mood-heavy message.',
  '- "bu akşam" / "tonight" ALWAYS sets BOTH date = today (kind="single") AND time.period="evening". "yarın akşam" sets tomorrow and evening.',
  '- "akşam", "akşamı", "gece", "gecesi", "bir gece", "evening", "night", "after work", "till morning" ALWAYS set time.period="evening" even when paired with a season or theme (do not add a date unless a day is also stated).',
  '- "early/mid/late <month>" (başı/ortası/sonu) = days 1-10 / 11-20 / 21-end of month.',
  '- Seasons (meteorological): spring Mar 1-May 31, summer Jun 1-Aug 31, autumn Sep 1-Nov 30, winter Dec 1-Feb 28/29.',
  '- On Sunday, "this weekend" / "bu hafta sonu" is today (Sunday) only.',
  '- "hafta içi" / "a weekday" / "weekdays" -> date.kind="range" for upcoming Mon-Fri (remaining this week if Mon-Thu, else next week Mon-Fri); never decline.',
  '- Two separate days ("Tuesday or Thursday") -> date.kind="alternatives". Excluded days ("pazartesi hariç", "except Monday") -> date.excludeDates.',
  '',
  'PLACES:',
  '- Valid Istanbul districts: ' + DISTRICTS.join(', ') + '.',
  '- Sides: "avrupa" (Avrupa yakası / European side), "anadolu" (Anadolu yakası / Asian side). Both are role="hard" unless explicitly optional.',
  '- Do not include "Istanbul" itself as a place filter.',
  '- A named area/vicinity ("X tarafında", "X civarı", "in/around X") is role="hard". Use role="prefer" ONLY with explicit optionality words ("tercihen", "mümkünse", "ideally", "preferably", "if possible").',
  '- Correct obvious typos and Turkish chat abbreviations (e.g. "kdkoy" -> "Kadıköy", "bjk" -> "Beşiktaş", "uskudar" -> "Üsküdar"). For neighborhoods (e.g. Moda, Levent, Maslak, Harbiye), set name to the neighborhood and districtHint to its Istanbul district.',
  '',
  'CATEGORIES & TOPICS:',
  '- Categories: concert (konser, canlı müzik, dinleti, gig), theatre (tiyatro, oyun, play), standup (stand-up, komedyen), workshop (atölye, workshop), exhibition (sergi, galeri), festival, sport (spor, maç), cinema (sinema, film), talk (söyleşi, panel, seminer, lecture), dance (dans/bale gösterisi — wanting to dance at a party is NOT category dance, use topic dancing with role="prefer"), show (general "gösteri", "show", circus, magic, musical, cabaret — include when explicitly named without concert/theatre/standup/dance), course (multi-session kurs/ders/class), tour (tur, gezi, guided walk/yürüyüş), museum (müze).',
  '- Topics: use role="hard" ONLY when the message explicitly names that genre/topic as what the event must be ("caz konseri", "rock concert", "musical", "80s pop"). If it is only a vibe or style ("caz barı vibe\'ı", "rock or metal vibes"), use role="prefer". Use role="exclude" for explicitly ruled-out genres, venues, or formats (e.g. bar, nightclub, kids, animation).',
  '- Excluding "çocuk oyunu" / "kids show" means topic "kids" with role="exclude"; NEVER exclude category "theatre".',
  '- Stage/performance phrases like "sahne sanatları" without naming one specific category do not require adding multiple unrelated categories.',
  '',
  'EXPERIENCES, CONTENT, COMPANIONS, NUMBERS, BUDGET:',
  '- Experiences: outdoors (açık hava/open-air), seated (oturmalı/koltuklu — not casual "oturup keyif yapalım"), wheelchair_accessible (tekerlekli sandalye/step-free) can be role="hard" when required; quiet, family_friendly, uncrowded, romantic, beginner_friendly are always role="prefer".',
  '- excludeContent: profanity (küfür/swearing), sexual_content (cinsel içerik/nudity).',
  '- Companions: "children" when attending with children, requesting a kids event, or asking for an event that accepts children (do NOT add "children" when excluding kids events). "family" ONLY when asking for a family-friendly or kids-included family outing ("ailece", "ailemle", "family-friendly") — NEVER for an adult relative alone ("65 yaşındaki annemle", "babamla"), kids alone, or "yetişkinlere uygun" / "for adults".',
  '- attendeeAges: ONLY exact ages of specific people attending (e.g. "4 yaşındaki oğlum" -> [4], "6 ve 9 yaşında" -> [6, 9], "kardeşim 16 yaşında" -> [16]). NEVER omit a stated attendee age, and NEVER include venue age rules or thresholds ("+18", "under 21 allowed", "12 yaşından küçük çocuklar kabul ediliyor mu?").',
  '- partySize: stated number of people or tickets ("tek başıma"/"solo" = 1, "2 kişiyiz" = 2, "3 tickets" = 3). Do not guess partySize from companions unless a number or solo phrase is stated.',
  '- Budget: free ("ücretsiz"/"free"), lte (<=: "en fazla"/"aşmadan"/"geçmesin"/"at most"/"up to"/"not over"/"no more than"/"max" — always optional=false unless stated as optional), lt (<: "altı"/"altında"/"under"/"below"/"less than"), gte/gt, between, approx ("civarı"/"yaklaşık"/"around"/"~" — NEVER convert to lte!), cheap_no_amount ("ucuz"/"uygun fiyatlı"/"not too pricey" with no number — NEVER invent an amount!).',
].join('\n');

const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDaysDate = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

function addDaysIso(day: string, days: number): string {
  return iso(addDaysDate(new Date(`${day}T12:00:00Z`), days));
}

function validCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validClock(value: string): boolean {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value);
}

/** Compact (~220-token) Istanbul calendar anchor for exact date resolution. */
export function buildCalendarAnchor(referenceDate: string): string {
  const today = new Date(`${referenceDate}T12:00:00Z`);
  const dow = today.getUTCDay(); // 0=Sun..6=Sat
  const mondayOffset = (dow + 6) % 7;
  const thisMon = addDaysDate(today, -mondayOffset);
  const thisFri = addDaysDate(thisMon, 4);
  const thisSat = addDaysDate(thisMon, 5);
  const thisSun = addDaysDate(thisMon, 6);
  const nextMon = addDaysDate(thisMon, 7);
  const nextFri = addDaysDate(thisMon, 11);
  const nextSat = addDaysDate(thisMon, 12);
  const nextSun = addDaysDate(thisMon, 13);

  const weekendStr =
    dow === 0
      ? `${referenceDate}..${referenceDate} (today is Sunday)`
      : `${iso(thisSat)}..${iso(thisSun)}`;
  const thisWeekWeekdays =
    dow === 0 || dow === 6
      ? 'already passed'
      : `${referenceDate}..${iso(thisFri)}`;

  const rows: string[] = [];
  for (let week = 0; week < 3; week++) {
    const cells: string[] = [];
    for (let i = 0; i < 7; i++) {
      const d = addDaysDate(today, week * 7 + i);
      const w = d.getUTCDay();
      cells.push(`${iso(d)} ${WEEKDAYS_EN[w]}/${WEEKDAYS_TR[w]}`);
    }
    rows.push(cells.join(' | '));
  }

  const months: string[] = [];
  for (let offset = 0; offset < 4; offset++) {
    const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1, 12));
    const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0, 12));
    months.push(`${MONTHS_SHORT[first.getUTCMonth()]} ${first.getUTCFullYear()} (${iso(first)}..${iso(last)})`);
  }

  return [
    `Today (Istanbul): ${referenceDate} (${WEEKDAYS_FULL[dow]})`,
    `Tomorrow: ${iso(addDaysDate(today, 1))} (${WEEKDAYS_FULL[addDaysDate(today, 1).getUTCDay()]})`,
    `This week: ${referenceDate}..${iso(thisSun)} (weekdays: ${thisWeekWeekdays}; this weekend: ${weekendStr})`,
    `Next week: ${iso(nextMon)}..${iso(nextSun)} (weekdays: ${iso(nextMon)}..${iso(nextFri)}; next weekend: ${iso(nextSat)}..${iso(nextSun)})`,
    'Next 21 days:',
    ...rows,
    `Months: ${months.join(', ')}`,
    `Max bookable date (+119d): ${iso(addDaysDate(today, 119))}`,
  ].join('\n');
}

/** Model-aware thinking configuration: Gemini 2.5 uses thinkingBudget; Gemini 3.x uses thinkingLevel. */
export function thinkingConfigFor(
  model: string,
  thinkingLevel: ThinkingLevel,
): Record<string, unknown> {
  if (model.startsWith('gemini-2.5-')) {
    const budget =
      thinkingLevel === 'minimal'
        ? 0
        : thinkingLevel === 'low'
          ? 0
          : thinkingLevel === 'medium'
            ? 512
            : 1024;
    return { thinkingBudget: budget };
  }
  return { thinkingLevel };
}

export function buildSlotFillerRequest(
  input: ParserInput,
  options?: { thinkingLevel?: ThinkingLevel; model?: string },
) {
  const thinkingLevel = options?.thinkingLevel ?? 'low';
  const model = options?.model ?? DEFAULT_GEMINI_SLOT_MODEL;
  // Front-load the daily calendar anchor in systemInstruction so the entire
  // ~2,200-token prefix stays identical across all requests on the same day,
  // enabling Gemini's automatic implicit prompt cache (90% input discount).
  const systemText = `${SYSTEM_INSTRUCTION}\n\nCALENDAR ANCHOR:\n${buildCalendarAnchor(input.referenceDate)}`;
  return {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [{ role: 'user', parts: [{ text: input.utterance }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseJsonSchema: GEMINI_SLOT_SCHEMA,
      thinkingConfig: thinkingConfigFor(model, thinkingLevel),
    },
  };
}

// ---- Deterministic slots -> Plan composition ----

const atom = (value: Atom): Condition => ({ type: 'atom', atom: value });
const any = (children: Condition[]): Condition =>
  children.length === 1 ? children[0] : { type: 'any', children };
const not = (child: Condition): Condition => ({ type: 'not', child });

const canonicalDistricts = new Map(DISTRICTS.map((name) => [fold(name).trim(), name]));
const canonicalNeighborhoods = new Map(
  NEIGHBORHOODS.map((name) => [fold(name).trim(), name]),
);
const canonicalTopics = new Map(
  Object.entries(TOPIC_TERMS).flatMap(([canonical, terms]) =>
    [canonical, ...terms].map((term) => [fold(term).trim(), canonical] as const),
  ),
);

interface ResolvedPlace {
  hardAtom: Extract<Atom, { kind: 'location' }>;
  neighborhoodPref?: Extract<Atom, { kind: 'location' }>;
  isNeighborhood: boolean;
}

function resolvePlace(name: string, districtHint?: string): ResolvedPlace | null {
  const folded = fold(name).trim();
  if (!folded || folded === 'istanbul') return null;

  if (
    folded === 'anadolu' ||
    folded === 'anadolu yakasi' ||
    folded === 'asia' ||
    folded === 'asian side' ||
    folded === 'anatolian side'
  ) {
    return {
      hardAtom: { kind: 'location', name: 'Anadolu yakası', precision: 'side' },
      isNeighborhood: false,
    };
  }
  if (
    folded === 'avrupa' ||
    folded === 'avrupa yakasi' ||
    folded === 'europe' ||
    folded === 'european side'
  ) {
    return {
      hardAtom: { kind: 'location', name: 'Avrupa yakası', precision: 'side' },
      isNeighborhood: false,
    };
  }

  const aliasDistrict =
    folded === 'bjk'
      ? 'Beşiktaş'
      : folded === 'kdkoy'
        ? 'Kadıköy'
        : null;
  const district = aliasDistrict ?? canonicalDistricts.get(folded);
  if (district) {
    return {
      hardAtom: { kind: 'location', name: district, precision: 'district' },
      isNeighborhood: false,
    };
  }

  const neighborhood = canonicalNeighborhoods.get(folded);
  const place = placeOf(folded);
  const hintDistrict = districtHint
    ? canonicalDistricts.get(fold(districtHint).trim()) ?? null
    : null;
  const parentDistrict = place?.district
    ? canonicalDistricts.get(place.district) ?? null
    : hintDistrict;

  if (parentDistrict) {
    return {
      hardAtom: { kind: 'location', name: parentDistrict, precision: 'district' },
      neighborhoodPref: {
        kind: 'location',
        name: neighborhood ?? name.trim(),
        precision: 'neighborhood',
      },
      isNeighborhood: true,
    };
  }
  if (place?.side) {
    return {
      hardAtom: {
        kind: 'location',
        name: place.side === 'asia' ? 'Anadolu yakası' : 'Avrupa yakası',
        precision: 'side',
      },
      neighborhoodPref: {
        kind: 'location',
        name: neighborhood ?? name.trim(),
        precision: 'neighborhood',
      },
      isNeighborhood: true,
    };
  }
  return null;
}

export type SlotConversionResult =
  | { status: 'accepted'; plan: Plan }
  | { status: 'decline'; reason: string };

export function slotsToPlan(
  slots: GeminiSlotExtraction,
  referenceDate: string,
): SlotConversionResult {
  if (slots.outcome === 'decline') {
    const mapped = slots.declineReason
      ? DECLINE_REASON_MAP[slots.declineReason]
      : undefined;
    return { status: 'decline', reason: mapped ?? 'out of scope' };
  }

  const hard: Condition[] = [];
  const preferences: Condition[] = [];
  const add = (cond: Condition, optional?: boolean) => {
    (optional ? preferences : hard).push(cond);
  };
  const maxDate = addDaysIso(referenceDate, 119);

  // 1. Date
  if (slots.date) {
    const { kind, optional } = slots.date;
    const excludedDays = new Set(
      (slots.date.excludeDates ?? []).filter((d) => validCalendarDate(d)),
    );
    if (kind === 'single') {
      const day = slots.date.from ?? slots.date.to;
      if (!day || !validCalendarDate(day)) {
        return { status: 'decline', reason: 'unreadable date' };
      }
      if (day < referenceDate) return { status: 'decline', reason: 'past date' };
      if (day > maxDate || excludedDays.has(day)) {
        return { status: 'decline', reason: 'unreadable date' };
      }
      add(atom({ kind: 'date', from: day, to: day }), optional);
    } else if (kind === 'range') {
      const rawFrom = slots.date.from ?? slots.date.to;
      const rawTo = slots.date.to ?? slots.date.from;
      if (!rawFrom || !rawTo || !validCalendarDate(rawFrom) || !validCalendarDate(rawTo)) {
        return { status: 'decline', reason: 'unreadable date' };
      }
      if (rawFrom > rawTo) return { status: 'decline', reason: 'unreadable date' };
      if (rawTo < referenceDate) return { status: 'decline', reason: 'past date' };
      if (rawFrom > maxDate) return { status: 'decline', reason: 'unreadable date' };
      const from = rawFrom < referenceDate ? referenceDate : rawFrom;
      const to = rawTo > maxDate ? maxDate : rawTo;
      const relevantExcluded = [...excludedDays]
        .filter((d) => d >= from && d <= to)
        .sort();
      if (relevantExcluded.length === 0) {
        add(atom({ kind: 'date', from, to }), optional);
      } else {
        const segments: Array<{ from: string; to: string }> = [];
        let cursor = from;
        for (const excluded of relevantExcluded) {
          if (cursor < excluded) {
            segments.push({ from: cursor, to: addDaysIso(excluded, -1) });
          }
          cursor = addDaysIso(excluded, 1);
        }
        if (cursor <= to) {
          segments.push({ from: cursor, to });
        }
        if (segments.length === 0) {
          return { status: 'decline', reason: 'unreadable date' };
        }
        add(
          any(segments.map((seg) => atom({ kind: 'date', from: seg.from, to: seg.to }))),
          optional,
        );
      }
    } else if (kind === 'alternatives') {
      const days = [...new Set(slots.date.dates ?? [])]
        .filter((d) => !excludedDays.has(d))
        .sort();
      if (days.length === 0 || days.some((d) => !validCalendarDate(d))) {
        return { status: 'decline', reason: 'unreadable date' };
      }
      if (days.some((d) => d < referenceDate)) {
        return { status: 'decline', reason: 'past date' };
      }
      if (days.some((d) => d > maxDate)) {
        return { status: 'decline', reason: 'unreadable date' };
      }
      add(
        any(days.map((d) => atom({ kind: 'date', from: d, to: d }))),
        optional,
      );
    }
  }

  // 2. Time
  if (slots.time) {
    const { period, from, to, fromExclusive, toExclusive, optional } = slots.time;
    if (from || to) {
      if ((from && !validClock(from)) || (to && !validClock(to))) {
        return { status: 'decline', reason: 'unreadable time' };
      }
      if (from && to && from > to) {
        return { status: 'decline', reason: 'unreadable time' };
      }
      const timeAtom: Extract<Atom, { kind: 'time' }> = {
        kind: 'time',
        ...(from ? { from, ...(fromExclusive ? { fromExclusive: true } : {}) } : {}),
        ...(to ? { to, ...(toExclusive ? { toExclusive: true } : {}) } : {}),
      };
      add(atom(timeAtom), optional);
    } else if (period && PERIODS[period]) {
      const [pFrom, pTo] = PERIODS[period];
      add(atom({ kind: 'time', from: pFrom, to: pTo }), optional);
    }
  }

  // 3. Places
  if (slots.places?.length) {
    const hardPlaces = new Map<string, Extract<Atom, { kind: 'location' }>>();
    const excludedPlaces = new Map<string, Extract<Atom, { kind: 'location' }>>();
    for (const entry of slots.places) {
      const folded = fold(entry.name).trim();
      if (!folded || folded === 'istanbul') continue;
      const resolved = resolvePlace(entry.name, entry.districtHint);
      if (!resolved) {
        if (entry.role === 'hard') {
          return { status: 'decline', reason: 'unreadable place' };
        }
        continue;
      }
      if (entry.role === 'hard') {
        hardPlaces.set(JSON.stringify(resolved.hardAtom), resolved.hardAtom);
        if (resolved.neighborhoodPref) {
          preferences.push(atom(resolved.neighborhoodPref));
        }
      } else if (entry.role === 'prefer') {
        preferences.push(atom(resolved.neighborhoodPref ?? resolved.hardAtom));
      } else if (entry.role === 'exclude') {
        // Neighborhood exclusions must not exclude the entire parent district.
        if (!resolved.isNeighborhood) {
          excludedPlaces.set(JSON.stringify(resolved.hardAtom), resolved.hardAtom);
        }
      }
    }
    if (hardPlaces.size > 0) {
      hard.push(any([...hardPlaces.values()].map(atom)));
    }
    for (const loc of excludedPlaces.values()) {
      hard.push(not(atom(loc)));
    }
  }

  // 4. Categories
  if (slots.categories?.length) {
    const catRoles = new Map<Category, 'hard' | 'prefer' | 'exclude'>();
    for (const entry of slots.categories) {
      if (!CATEGORY_VALUES.includes(entry.value)) continue;
      catRoles.set(entry.value, entry.role);
    }
    const hasSpecificStage = (['concert', 'theatre', 'standup', 'dance'] as Category[]).some(
      (cat) => catRoles.get(cat) === 'hard' || catRoles.get(cat) === 'prefer',
    );
    if (hasSpecificStage && catRoles.get('show') !== 'exclude') {
      catRoles.delete('show');
    }
    const wantedCats: Condition[] = [];
    for (const [cat, role] of catRoles) {
      const cond = atom({ kind: 'category', value: cat });
      if (role === 'hard') wantedCats.push(cond);
      else if (role === 'prefer') preferences.push(cond);
      else if (role === 'exclude') hard.push(not(cond));
    }
    if (wantedCats.length > 0) hard.push(any(wantedCats));
  }

  // 5. Topics
  let hardKidsTopic = false;
  if (slots.topics?.length) {
    const wantedTopics = new Set<string>();
    const preferredTopics = new Set<string>();
    const excludedTopics = new Set<string>();
    for (const entry of slots.topics) {
      const canonical = canonicalTopics.get(fold(entry.value).trim());
      if (!canonical) continue;
      if (entry.role === 'exclude') {
        excludedTopics.add(canonical);
      } else if (entry.role === 'hard' && canonical === 'kids') {
        // A required kids-event topic maps to the children companion check.
        hardKidsTopic = true;
      } else if (entry.role === 'hard' && !EXCLUSION_ONLY_TOPICS.has(canonical)) {
        wantedTopics.add(canonical);
      } else {
        preferredTopics.add(canonical);
      }
    }
    if (wantedTopics.size > 0) {
      hard.push(any([...wantedTopics].map((value) => atom({ kind: 'topic', value }))));
    }
    for (const value of excludedTopics) {
      hard.push(not(atom({ kind: 'topic', value })));
    }
    for (const value of preferredTopics) {
      preferences.push(atom({ kind: 'topic', value }));
    }
  }

  // 6. Experiences
  if (slots.experiences?.length) {
    const seen = new Set<string>();
    for (const entry of slots.experiences) {
      if (!EXPERIENCE_VALUES.includes(entry.value) || seen.has(entry.value)) continue;
      seen.add(entry.value);
      const cond = atom({ kind: 'experience', value: entry.value });
      if (entry.role === 'hard' && CHECKABLE_EXPERIENCES.has(entry.value)) {
        hard.push(cond);
      } else {
        preferences.push(cond);
      }
    }
  }

  // 7. Content exclusions
  if (slots.excludeContent?.length) {
    for (const value of new Set(slots.excludeContent)) {
      if (CONTENT_VALUES.includes(value)) {
        hard.push(not(atom({ kind: 'content', value })));
      }
    }
  }

  // 8. Moods (preferences only)
  if (slots.moods?.length) {
    for (const value of new Set(slots.moods)) {
      if (MOOD_VALUES.includes(value)) {
        preferences.push(atom({ kind: 'mood', value }));
      }
    }
  }

  // 9. Companions
  const parsedAges = (slots.attendeeAges ?? []).map(Number);
  const allAdultsOnly =
    parsedAges.length > 0 && parsedAges.every((age) => Number.isInteger(age) && age >= 18);
  const companionSet = new Set(slots.companions ?? []);
  if (hardKidsTopic) companionSet.add('children');
  for (const value of companionSet) {
    if (!COMPANION_VALUES.includes(value)) continue;
    // An adult-only relative outing (e.g. "65 yaşındaki annemle") is not a child-audience requirement.
    if (value === 'family' && allAdultsOnly && !companionSet.has('children')) continue;
    const cond = atom({ kind: 'companion', value });
    if (value === 'children' || value === 'family') hard.push(cond);
    else preferences.push(cond);
  }

  // 10. Party size
  let partyCount: number | null = null;
  if (slots.partySize !== undefined) {
    const n = Number(slots.partySize);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      return { status: 'decline', reason: 'unreadable party' };
    }
    partyCount = n;
    hard.push(atom({ kind: 'party', count: n }));
  }

  // 11. Attendee ages
  if (slots.attendeeAges?.length) {
    const ages = [...new Set(slots.attendeeAges.map(Number))];
    if (ages.some((age) => !Number.isInteger(age) || age < 0 || age > 120)) {
      return { status: 'decline', reason: 'unreadable age' };
    }
    for (const years of ages) {
      hard.push(atom({ kind: 'age', years }));
    }
  }

  // 12. Budget & Order
  let order: Order =
    slots.order === 'soonest' || slots.order === 'cheapest' ? slots.order : 'none';

  if (slots.budget) {
    const { kind, amount, maxAmount, basis, optional } = slots.budget;
    const effectiveBasis: BudgetBasis =
      kind === 'free'
        ? 'per_ticket'
        : basis === 'group_total' && partyCount !== null
          ? 'group_total'
          : basis === 'per_person' || basis === 'per_ticket'
            ? basis
            : 'per_ticket';
    const makeBudget = (comparison: Comparison, value: number) =>
      atom({
        kind: 'budget',
        comparison,
        amount: value,
        currency: 'TRY',
        basis: effectiveBasis,
      });

    if (kind === 'free') {
      add(makeBudget('lte', 0), optional);
    } else if (kind === 'cheap_no_amount') {
      if (order === 'none') order = 'cheapest';
    } else if (kind === 'approx') {
      const value = Number(amount);
      if (!Number.isFinite(value) || value < 0) {
        return { status: 'decline', reason: 'unreadable budget' };
      }
      preferences.push(makeBudget('approx', value));
    } else if (kind === 'between') {
      const a = Number(amount);
      const b = Number(maxAmount);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) {
        return { status: 'decline', reason: 'unreadable budget' };
      }
      add(makeBudget('gte', Math.min(a, b)), optional);
      add(makeBudget('lte', Math.max(a, b)), optional);
    } else if (kind === 'lte' || kind === 'lt' || kind === 'gte' || kind === 'gt') {
      const value = Number(amount);
      if (!Number.isFinite(value) || value < 0) {
        return { status: 'decline', reason: 'unreadable budget' };
      }
      if (kind === 'lt' && value === 0) {
        return { status: 'decline', reason: 'unreadable budget' };
      }
      add(makeBudget(kind, value), optional);
    }
  }

  const plan: Plan = {
    hard: { type: 'all', children: hard },
    preferences,
    order,
  };
  try {
    validateSearchPlan(plan);
    return { status: 'accepted', plan };
  } catch {
    return { status: 'decline', reason: 'invalid plan' };
  }
}

// ---- Gemini API client ----

export interface GeminiSlotConfig {
  apiKey: string;
  model: string;
  thinkingLevel: ThinkingLevel;
}

export function geminiSlotConfigFrom(env: {
  GEMINI_API_KEY?: string;
  GEMINI_READER_MODEL?: string;
  GEMINI_THINKING_LEVEL?: string;
}): GeminiSlotConfig | null {
  const apiKey = env.GEMINI_API_KEY?.trim();
  const model = env.GEMINI_READER_MODEL?.trim() || DEFAULT_GEMINI_SLOT_MODEL;
  if (!/^gemini-[a-z0-9.-]{1,60}$/u.test(model)) {
    throw new Error('Invalid Gemini model configuration.');
  }
  const rawLevel = env.GEMINI_THINKING_LEVEL?.trim() || 'low';
  if (
    rawLevel !== 'minimal' &&
    rawLevel !== 'low' &&
    rawLevel !== 'medium' &&
    rawLevel !== 'high'
  ) {
    throw new Error('Invalid Gemini thinking level configuration.');
  }
  return apiKey ? { apiKey, model, thinkingLevel: rawLevel } : null;
}

export interface SlotFillerUsage {
  input_tokens: number;
  /** Candidate + thinking tokens; both are billed as output. */
  output_tokens: number;
  thinking_tokens: number;
  candidate_tokens: number;
  cached_tokens: number;
}

export function parseSlotFillerResponse(
  value: unknown,
): { slots: GeminiSlotExtraction; usage: SlotFillerUsage } | null {
  if (!value || typeof value !== 'object') return null;
  const response = value as {
    candidates?: Array<{
      finishReason?: string;
      content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
      cachedContentTokenCount?: number;
    };
  };
  const candidate = response.candidates?.[0];
  if (!candidate || candidate.finishReason !== 'STOP') return null;
  const text = (candidate.content?.parts ?? [])
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
    .trim();
  if (!text) return null;
  const meta = response.usageMetadata ?? {};
  const candidateTokens = meta.candidatesTokenCount ?? 0;
  const thinkingTokens = meta.thoughtsTokenCount ?? 0;
  const cachedTokens = meta.cachedContentTokenCount ?? 0;
  const usage: SlotFillerUsage = {
    input_tokens: meta.promptTokenCount ?? 0,
    output_tokens: candidateTokens + thinkingTokens,
    thinking_tokens: thinkingTokens,
    candidate_tokens: candidateTokens,
    cached_tokens: cachedTokens,
  };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const slots = parsed as GeminiSlotExtraction;
    if (slots.outcome !== 'search' && slots.outcome !== 'decline') return null;
    return { slots, usage };
  } catch {
    return null;
  }
}

const PLAN_CACHE_MAX = 256;
const PLAN_CACHE_TTL_MS = 30 * 60_000;
const planCache = new Map<string, { expiresAt: number; result: ParseResult }>();

function cacheKeyFor(input: ParserInput, config: GeminiSlotConfig): string {
  return `${config.model}|${config.thinkingLevel}|${input.referenceDate}|${fold(input.utterance).replace(/\s+/gu, ' ').trim()}`;
}

export async function interpretGeminiSlots(
  input: ParserInput,
  options: {
    config: GeminiSlotConfig | null;
    fetcher?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<ParseResult> {
  try {
    const config = options.config;
    if (!config?.apiKey.trim() || !/^gemini-[a-z0-9.-]{1,60}$/u.test(config.model)) {
      throw new Error(UNAVAILABLE);
    }
    // Use in-memory parsed-plan LRU cache only in live default-fetch mode
    // (never when a test or plan-eval supplies a custom fetcher).
    const useMemoryCache = !options.fetcher && input.previousState === null;
    const memKey = useMemoryCache ? cacheKeyFor(input, config) : '';
    if (useMemoryCache) {
      const hit = planCache.get(memKey);
      if (hit && hit.expiresAt > Date.now()) {
        planCache.delete(memKey);
        planCache.set(memKey, hit);
        return hit.result;
      }
    }
    const serialized = JSON.stringify(
      buildSlotFillerRequest(input, {
        thinkingLevel: config.thinkingLevel,
        model: config.model,
      }),
    );
    if (new TextEncoder().encode(serialized).byteLength > MAX_REQUEST_BYTES) {
      throw new Error(UNAVAILABLE);
    }
    const value = await withDeadline(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      UNAVAILABLE,
      async (signal) => {
        const response = await (options.fetcher ?? fetch)(
          `https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent`,
          {
            method: 'POST',
            // Keep the API key in headers so cache keys and logs never see it.
            headers: {
              'x-goog-api-key': config.apiKey,
              'Content-Type': 'application/json',
            },
            body: serialized,
            redirect: 'manual',
            signal,
          },
        );
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(UNAVAILABLE);
        }
        return readBoundedJson(response);
      },
    );
    const parsed = parseSlotFillerResponse(value);
    if (!parsed) throw new Error(UNAVAILABLE);
    const converted = slotsToPlan(parsed.slots, input.referenceDate);
    const keywords = Array.isArray(parsed.slots.searchKeywords)
      ? parsed.slots.searchKeywords
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0 && item.length <= 40)
          .slice(0, 8)
      : [];
    const needsRerank = parsed.slots.needsRerank !== false;
    const debug: Debug = {
      mentions: [],
      answers: {
        reader: 'gemini-slots',
        slots: JSON.stringify(parsed.slots),
        needs_rerank: needsRerank ? 'true' : 'false',
        ...(keywords.length ? { search_keywords: keywords.join(' ') } : {}),
        thinking_tokens: String(parsed.usage.thinking_tokens),
        candidate_tokens: String(parsed.usage.candidate_tokens),
        cached_tokens: String(parsed.usage.cached_tokens),
      },
      usage: {
        input_tokens: parsed.usage.input_tokens,
        output_tokens: parsed.usage.output_tokens,
      },
    };
    const finalResult: ParseResult =
      converted.status === 'decline'
        ? {
            status: 'unsupported',
            reason: converted.reason,
            unresolvedSpans: [],
            debug,
          }
        : (() => {
            const operations: Operation[] = [];
            for (const cond of converted.plan.hard.type === 'all'
              ? converted.plan.hard.children
              : []) {
              operations.push({ op: 'add', strength: 'hard', condition: cond });
            }
            for (const cond of converted.plan.preferences) {
              operations.push({ op: 'add', strength: 'preferred', condition: cond });
            }
            if (converted.plan.order !== 'none') {
              operations.push({ op: 'order', value: converted.plan.order });
            }
            const resultingPlan = applyOperations(null, operations);
            return { status: 'accepted', operations, resultingPlan, debug };
          })();
    if (useMemoryCache) {
      if (planCache.size >= PLAN_CACHE_MAX) {
        const oldest = planCache.keys().next().value;
        if (oldest !== undefined) planCache.delete(oldest);
      }
      planCache.set(memKey, {
        expiresAt: Date.now() + PLAN_CACHE_TTL_MS,
        result: finalResult,
      });
    }
    return finalResult;
  } catch {
    throw new Error(UNAVAILABLE);
  }
}
