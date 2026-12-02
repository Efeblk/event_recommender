import assert from 'node:assert/strict';
import test from 'node:test';
import { bm25Rank, bm25ScoreEvents } from '../lib/hybrid.ts';
import {
  eventSignalScore,
  hasChildAudienceEvidence,
  shortlistEvents,
} from '../lib/retrieval.ts';
import { planExcludedTerms } from '../lib/plan-query.ts';
import type { EventRecord } from '../lib/types.ts';
import type { Plan } from '../parser/contract.ts';

const base: EventRecord = {
  id: 'base',
  title: 'Etkinlik',
  description: 'İstanbul genel etkinlik programı ve sahne detayları.',
  startsAt: '2026-10-10T18:00:00.000Z',
  checkedAt: '2026-10-04T08:00:00.000Z',
  venue: 'Moda Sahnesi',
  city: 'İstanbul',
  district: 'Kadıköy',
  address: 'Kadıköy',
  price: 400,
  currency: 'TRY',
  url: 'https://example.test/base',
  imageUrl: 'https://example.test/img.jpg',
  category: 'Tiyatro',
  availability: 'available',
};

const make = (id: string, patch: Partial<EventRecord>): EventRecord => ({
  ...base,
  id,
  url: `https://example.test/${id}`,
  canonicalProductionKey: `prod-${id}`,
  ...patch,
});

void test('bilingual EN-TR BM25 matches pottery to seramik, jazz to sourceCategory Caz, and blocks sakın/sakin collision', () => {
  const seramik = make('seramik', {
    title: 'Seramik Atölyesi',
    category: 'Workshop',
    description: 'Başlangıç seviyesi el yapımı çömlek ve kil çalışması.',
  });
  const resim = make('resim', {
    title: 'Resim Atölyesi',
    category: 'Workshop',
    description: 'Akrilik boya ile tuval çalışması.',
  });
  const potteryRanked = bm25Rank([resim, seramik], 'A pottery workshop for beginners');
  assert.equal(potteryRanked[0].id, 'seramik');

  const jazz = make('jazz', {
    title: 'Gece Performansı',
    category: 'Konser',
    sourceCategory: 'Caz',
    description: 'Canlı dörtlü müzik gecesi.',
  });
  const pop = make('pop', {
    title: 'Gece Performansı Pop',
    category: 'Konser',
    sourceCategory: 'Pop',
    description: 'Popüler şarkılar.',
  });
  const jazzRanked = bm25Rank([pop, jazz], 'jazz concert');
  assert.equal(jazzRanked[0].id, 'jazz');

  const sakinTrap = make('sakin-trap', {
    title: 'Sakın Yalan Söyleme',
    description: 'Sakın kaçırmayın, tempolu komedi oyunu.',
  });
  const realCalm = make('real-calm', {
    title: 'Sakin Akşam Dinletisi',
    description: 'Sakin ve huzurlu bir piyano gecesi.',
  });
  const scored = bm25ScoreEvents([sakinTrap, realCalm], 'sakin akşam');
  assert.equal(scored.find((x) => x.event.id === 'sakin-trap')?.score, 0);
  assert.ok((scored.find((x) => x.event.id === 'real-calm')?.score ?? 0) > 0);
});

void test('planExcludedTerms strips negated locations and topics from BM25 boosting', () => {
  const plan: Plan = {
    hard: {
      type: 'all',
      children: [
        { type: 'atom', atom: { kind: 'category', value: 'theatre' } },
        {
          type: 'not',
          child: {
            type: 'atom',
            atom: { kind: 'location', precision: 'district', name: 'Kadıköy' },
          },
        },
        {
          type: 'not',
          child: { type: 'atom', atom: { kind: 'topic', value: 'rap' } },
        },
      ],
    },
    preferences: [],
    order: 'none',
  };
  const excluded = planExcludedTerms(plan);
  assert.ok(excluded.includes('Kadıköy'));
  assert.ok(excluded.includes('rap'));

  const mentionsKadikoy = make('mentions', {
    title: 'Kadıköy Hatırası',
    district: 'Beşiktaş',
    description: 'Kadıköy anıları üzerine sahne oyunu.',
  });
  const cleanPlay = make('clean', {
    title: 'Gece Oyunu',
    district: 'Beşiktaş',
    description: 'Çağdaş dram oyunu.',
  });
  const withoutExcluded = bm25ScoreEvents(
    [mentionsKadikoy, cleanPlay],
    'Kadıköy dışında tiyatro',
  );
  const withExcluded = bm25ScoreEvents(
    [mentionsKadikoy, cleanPlay],
    'Kadıköy dışında tiyatro',
    excluded,
  );
  assert.ok(withoutExcluded[0].score > withoutExcluded[1].score);
  assert.ok(withExcluded[0].score <= withExcluded[1].score);
});

void test('hasChildAudienceEvidence detects inflected Turkish child markers without flagging adult age floors', () => {
  const kidsCases = [
    make('k1', { title: 'Timecraft Çocuk Tiyatro Oyunu', description: 'Timecraft Çocuk Tiyatro Oyunu' }),
    make('k2', { title: 'Kuromi Partisi', description: 'Doğum Günü başlıklı çocuk oyununda eğlence.' }),
    make('k3', { title: 'Kedi Çocuk', description: 'PEDAGOG ONAYLI VE CANLI PERFORMANSTIR.' }),
    make('k4', { title: 'Kümes Müzikali', description: 'Yaş Sınırı: 4 yaş üzeri için uygundur.' }),
    make('k5', { title: 'Çizmeli Kedi', description: '2 yaş üzeri çocuklar bilete tabidir.' }),
    make('k6', { title: 'Huhu Şov', description: 'Çocuk Aklı ile bilimsel gösteri.' }),
    make('k7', { title: 'Masal', sourceCategory: 'Çocuk Tiyatrosu', description: 'Sahne programı.' }),
    make('k8', { title: 'Dokulu Tuval Çalışması Yaş Grubu:5-9', description: 'Atölye.' }),
    make('k9', { title: 'Uyuyan Güzel Çocuk Balesi', description: 'Klasik bale uyarlaması.' }),
  ];
  for (const ev of kidsCases) {
    assert.equal(hasChildAudienceEvidence(ev), true, `expected child evidence for ${ev.id}`);
  }

  const adultCases = [
    make('a1', { title: 'Anna Karenina', description: 'Etkinlikte 8 yaş sınırı vardır.' }),
    make('a2', { title: 'Konser', description: '6 yaş ve üzeri bilete tabidir.' }),
    make('a3', { title: 'İllüzyon Gösterisi', description: 'Her yaştan izleyici bilete tabidir.' }),
    make('a4', { title: 'Savaş ve Barış', description: 'Klasik roman uyarlaması.' }),
    make('a5', { title: 'Müze Giriş', description: '0-2 yaş ücretsizdir. Müze ziyareti.' }),
  ];
  for (const ev of adultCases) {
    assert.equal(hasChildAudienceEvidence(ev), false, `unexpected child evidence for ${ev.id}`);
  }
});

void test('calmMoodShortlistCoverage surfaces acoustic and classical events without Voyage vectors', () => {
  const fillers = Array.from({ length: 20 }, (_, i) =>
    make(`filler-${i}`, {
      title: `Genel Etkinlik ${i}`,
      category: i % 2 === 0 ? 'Tiyatro' : 'Stand-up',
      description: 'Standart sahne gösterisi.',
      startsAt: `2026-10-${String(5 + (i % 10)).padStart(2, '0')}T18:00:00.000Z`,
    }),
  );
  const acoustic = make('acoustic', {
    title: 'Akustik Canlı Performans',
    category: 'Konser',
    description: 'Sade akustik konser.',
    startsAt: '2026-10-25T18:00:00.000Z',
  });
  const chamber = make('chamber', {
    title: 'Nova Strings ile Mozart Akşamı',
    category: 'Konser',
    sourceCategory: 'Klasik',
    description: 'Yaylı kuartet klasik müzik konseri.',
    startsAt: '2026-10-26T18:00:00.000Z',
  });
  const shortlist = shortlistEvents(
    [...fillers, acoustic, chamber],
    'Something calm and intimate with my partner in the evening',
    [],
    16,
    undefined,
    undefined,
    {
      query: 'sakin samimi',
      order: 'none',
      calmOptionalMood: true,
      childAudienceRequested: false,
    },
  );
  assert.ok(shortlist.some((e) => e.id === 'acoustic'));
  assert.ok(shortlist.some((e) => e.id === 'chamber'));
});

void test('eventSignalScore breaks ties toward complete multi-offer listings without overriding lexical hits', () => {
  const venueCounts = new Map([['zorlu psm', 10]]);
  const stub = make('stub', {
    title: 'Kısa İlan',
    description: 'Kısa İlan',
    imageUrl: '',
    price: null,
    venue: 'Küçük Salon',
    startsAt: '2026-10-05T18:00:00.000Z',
  });
  const rich = make('rich', {
    title: 'Büyük Sahne Prodüksiyonu',
    description:
      'Ödüllü yönetmen ve geniş oyuncu kadrosuyla İstanbul sahnesinde tek perdelik çağdaş tiyatro oyunu.',
    imageUrl: 'https://example.test/poster.jpg',
    price: 450,
    venue: 'Zorlu PSM',
    offers: [
      {
        id: 'o1',
        url: 'https://a.test/1',
        price: 450,
        currency: 'TRY',
        checkedAt: base.checkedAt,
        category: 'Tiyatro',
        venue: 'Zorlu PSM',
        availability: 'available',
      },
      {
        id: 'o2',
        url: 'https://b.test/1',
        price: 470,
        currency: 'TRY',
        checkedAt: base.checkedAt,
        category: 'Tiyatro',
        venue: 'Zorlu PSM',
        availability: 'available',
      },
    ],
    startsAt: '2026-10-08T18:00:00.000Z',
  });
  assert.ok(eventSignalScore(rich, venueCounts) > eventSignalScore(stub, venueCounts));

  const tied = shortlistEvents([stub, rich], 'tiyatro', [], 2, undefined, undefined, {
    query: '',
    order: 'none',
    childAudienceRequested: false,
  });
  assert.equal(tied[0].id, 'rich');

  // Direct lexical match must still beat a richer non-matching event.
  const lexicalMatch = make('lexical', {
    title: 'Flamenko Gecesi',
    description: 'Flamenko',
    imageUrl: '',
    price: null,
    venue: 'Küçük Salon',
  });
  const matched = shortlistEvents([rich, lexicalMatch], 'flamenko', [], 2, undefined, undefined, {
    query: 'flamenko',
    order: 'none',
    childAudienceRequested: false,
  });
  assert.equal(matched[0].id, 'lexical');
});
