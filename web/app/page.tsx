'use client';
import Image from 'next/image';
import Link from 'next/link';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ArrowUp,
  CalendarDays,
  Check,
  Clock3,
  Compass,
  ExternalLink,
  LoaderCircle,
  MapPin,
  Search,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Ticket,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { IntentSummary } from '@/components/intent-summary';
import { PlanSummary } from '@/components/plan-summary';
import { groupFilterCount, groupFilterLabels } from '@/lib/ui-filters';
import { eventDateLabel } from '@/lib/event-date';
import {
  emptyFilters,
  type EventRecord,
  type SearchResult,
} from '@/lib/types';

type CatalogInfo = {
  status: 'ready' | 'stale' | 'empty';
  stored: number;
  eligible: number;
  lastCheckedAt: string | null;
  oldestCheckedAt: string | null;
  expiresAt: string | null;
};
type EventsResponse = {
  events: EventRecord[];
  total: number;
  checkedAt?: string;
  aiEnabled: boolean;
  catalog?: CatalogInfo;
};
type SearchAttempt = {
  query: string;
};
type SiteConfig = {
  donationUrl: string | null;
  requestLog?: boolean;
  inviteRequired?: boolean;
  inviteAuthorized?: boolean;
};
const formatShortDate = (date: string) =>
  new Intl.DateTimeFormat('tr-TR', {
    timeZone: 'Europe/Istanbul',
    day: 'numeric',
    month: 'short',
  }).format(new Date(date));
const formatMoney = (price: number, currency = 'TRY') =>
  new Intl.NumberFormat('tr-TR', {
    style: 'currency',
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(price);
const sourceName = (source: EventRecord['source']) =>
  source === 'bubilet'
    ? 'Bubilet'
    : source === 'biletix'
      ? 'Biletix'
      : source === 'biletinial'
        ? 'Biletinial'
        : 'Bilet sitesi';
const sourceLinkLabel = (source: EventRecord['source']) =>
  source === 'biletinial'
    ? `${sourceName(source)}’de aç`
    : source === 'bubilet' || source === 'biletix'
      ? `${sourceName(source)}’te aç`
      : 'Bilet sitesinde aç';
function EventCard({
  event,
  vote,
  onVote,
}: {
  event: EventRecord;
  vote?: 'up' | 'down';
  onVote?: (vote: 'up' | 'down') => void;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const offers = event.offers ?? [];
  const hasMultipleOffers = offers.length > 1;
  const displayPrice = event.price ?? event.advertisedPrice?.amount ?? null;
  const displayCurrency = event.price === null ? event.advertisedPrice?.currency ?? event.currency : event.currency;
  return (
    <article className="event-card">
      <div className="event-poster">
        {event.imageUrl && !imageFailed ? (
          <Image
            unoptimized
            fill
            referrerPolicy="no-referrer"
            sizes="(max-width: 700px) 32vw, (max-width: 1100px) 25vw, 260px"
            src={event.imageUrl}
            alt={`${event.title} afişi`}
            onError={() => setImageFailed(true)}
          />
        ) : (
          <div className="poster-fallback" aria-hidden="true">
            <Ticket />
            <span>bi’ plan</span>
          </div>
        )}
        <span className="category-tag">{event.category}</span>
      </div>
      <div className="event-copy">
        <div className="event-date">
          <CalendarDays size={14} /> {eventDateLabel(event)}
        </div>
        <h3>{event.title}</h3>
        <p className="venue">
          <MapPin size={14} />
          <span>
            {event.venue}
            {event.district ? ` · ${event.district}` : ''}
          </span>
        </p>
        {hasMultipleOffers ? (
          <div className="event-actions event-offers">
            <span className="offers-label">Bilet seçenekleri</span>
            <ul aria-label={`${event.title} için bilet seçenekleri`}>
              {offers.map((offer) => {
                const priceLabel =
                  offer.price === null
                    ? 'Fiyat bilgisi yok'
                    : offer.price === 0
                      ? 'Ücretsiz'
                      : formatMoney(offer.price, offer.currency);
                const isCheapest =
                  offers.every(
                    (item) =>
                      item.price !== null && item.currency === event.currency,
                  ) &&
                  offer.price !== null &&
                  offer.price === event.price;
                return (
                  <li key={offer.id}>
                    <a
                      href={offer.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`${sourceName(offer.source)}: ${priceLabel}; ${event.title} biletlerini yeni sekmede aç`}
                    >
                      <span className="offer-source">
                        {sourceName(offer.source)}
                      </span>
                      <span className="offer-price">
                        {priceLabel}
                        {offer.price !== null && offer.price > 0
                          ? ' başlangıç'
                          : ''}
                        {isCheapest && <small>en düşük</small>}
                      </span>
                      <ExternalLink size={14} aria-hidden="true" />
                    </a>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : (
          <div className="event-actions">
            <div className="event-price">
              <span>
                {displayPrice === null
                  ? 'Fiyat bilgisi yok'
                  : displayPrice === 0
                    ? (event.advertisedPrice && !event.advertisedPrice.feesKnown ? '₺0 bilet fiyatı' : 'Ücretsiz')
                    : formatMoney(displayPrice, displayCurrency)}
              </span>
              {displayPrice !== null && displayPrice > 0 && (
                <small>{event.advertisedPrice
                  ? event.price !== null ? 'doğrulanmış bilet toplamı' : event.advertisedPrice.kind === 'starting_at' ? 'başlangıç fiyatı · ek ücretler bilinmiyor' : 'bilet fiyatı · ek ücretler bilinmiyor'
                  : 'bilet başlangıç fiyatı'}</small>
              )}
            </div>
            <a
              href={event.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${sourceLinkLabel(event.source)}: ${event.title}; yeni sekmede açılır`}
            >
              {sourceLinkLabel(event.source)}{' '}
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          </div>
        )}
        {onVote && (
          <div className="card-feedback">
            <span>{vote ? 'Geri bildirimin kaydedildi' : 'İlgili mi?'}</span>
            <div className="feedback-buttons">
              <button
                type="button"
                className={`feedback-btn${vote === 'up' ? ' is-active' : ''}`}
                aria-label={`${event.title} faydalı`}
                aria-pressed={vote === 'up'}
                onClick={() => onVote('up')}
              >
                <ThumbsUp size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`feedback-btn${vote === 'down' ? ' is-active' : ''}`}
                aria-label={`${event.title} ilgisiz`}
                aria-pressed={vote === 'down'}
                onClick={() => onVote('down')}
              >
                <ThumbsDown size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}

function LoadingCards({ announce = false }: { announce?: boolean }) {
  return (
    <div
      className="events-grid"
      role={announce ? 'status' : undefined}
      aria-label={announce ? 'Etkinlikler yükleniyor' : undefined}
      aria-hidden={announce ? undefined : true}
    >
      {[0, 1, 2, 3, 4, 5].map((item) => (
        <div className="event-card event-skeleton" key={item}>
          <div className="event-poster" />
          <div className="event-copy">
            <i />
            <b />
            <i />
          </div>
        </div>
      ))}
    </div>
  );
}

// React uses the server snapshot until hydration attaches the search handlers.
const subscribeToHydration = () => () => {};
const hydratedSnapshot = () => true;
const serverHydrationSnapshot = () => false;

export default function Home() {
  const [message, setMessage] = useState('');
  const [lastRequest, setLastRequest] = useState('');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [listVote, setListVote] = useState<'up' | 'down' | null>(null);
  const [cardVotes, setCardVotes] = useState<Record<string, 'up' | 'down'>>({});
  const filters = result?.filters ?? emptyFilters;
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [catalog, setCatalog] = useState<CatalogInfo | null>(null);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [eventsLoadFailed, setEventsLoadFailed] = useState(false);
  const hydrated = useSyncExternalStore(
    subscribeToHydration,
    hydratedSnapshot,
    serverHydrationSnapshot,
  );
  const [busy, setBusy] = useState(false);
  const [eventsError, setEventsError] = useState('');
  const [searchError, setSearchError] = useState('');
  const [rateLimited, setRateLimited] = useState(false);
  const [searchRetryAction, setSearchRetryAction] =
    useState<SearchAttempt | null>(null);
  const [donationUrl, setDonationUrl] = useState<string | null>(null);
  const [requestLog, setRequestLog] = useState(false);
  const [inviteRequired, setInviteRequired] = useState(false);
  const [inviteAuthorized, setInviteAuthorized] = useState(true);
  const [inviteCodeInput, setInviteCodeInput] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const eventsController = useRef<AbortController | null>(null);
  const searchGeneration = useRef(0);
  const searchBusy = useRef(false);
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const resultsRef = useRef<HTMLElement | null>(null);
  const activeFilterCount =
    [
      filters.dateFrom,
      filters.dateTo,
      filters.maxPrice,
      filters.category,
      filters.district,
      filters.startTimeFrom,
      filters.startTimeTo,
    ].filter((value) => value != null).length +
    (filters.categories?.length ? 1 : 0) +
    (filters.excludedCategories?.length ?? 0) +
    groupFilterCount(filters);
  const hasFilters = activeFilterCount > 0;
  const catalogLabel = useMemo(() => {
    if (catalog?.status === 'stale') return 'Katalog yenilenmeyi bekliyor';
    if (catalog?.status === 'empty') return 'Katalog henüz hazır değil';
    if (catalog?.lastCheckedAt)
      return `Son kontrol ${formatShortDate(catalog.lastCheckedAt)}`;
    return total ? `${total} güncel kayıt` : 'Canlı etkinlik kataloğu';
  }, [catalog, total]);

  function applyEvents(data: EventsResponse) {
    setEvents(data.events);
    setTotal(data.total);
    setAiEnabled(data.aiEnabled);
    setCatalog(data.catalog ?? null);
  }
  async function loadEvents(abort = new AbortController()) {
    if (abort.signal.aborted) return;
    eventsController.current?.abort();
    eventsController.current = abort;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      abort.abort(new DOMException('Etkinlik yükleme zaman aşımı.', 'TimeoutError'));
    }, 15_000);
    setInitialLoading(true);
    setEventsLoadFailed(false);
    try {
      const response = await fetch('/api/events', { signal: abort.signal });
      if (response.status === 401) {
        setInviteRequired(true);
        setInviteAuthorized(false);
        setEventsError('');
        return;
      }
      if (!response.ok) throw new Error();
      applyEvents((await response.json()) as EventsResponse);
      setEventsError('');
    } catch {
      if (abort.signal.aborted && !timedOut) return;
      setEventsLoadFailed(true);
      setEventsError(
        'Etkinlikler şu an yüklenemedi. Bağlantını kontrol edip tekrar dene.',
      );
    } finally {
      window.clearTimeout(timeout);
      if (eventsController.current === abort) {
        eventsController.current = null;
        if (!abort.signal.aborted || timedOut) setInitialLoading(false);
      }
    }
  }
  useEffect(() => {
    const abort = new AbortController();
    void Promise.resolve().then(() => loadEvents(abort));
    return () => {
      abort.abort();
      eventsController.current?.abort();
      controller.current?.abort();
    };
  }, []);
  async function submitInviteCode(codeToSubmit: string) {
    const trimmed = codeToSubmit.trim();
    if (!trimmed || inviteBusy) return;
    setInviteBusy(true);
    setInviteError('');
    try {
      const response = await fetch('/api/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: trimmed }),
      });
      const body = (await response.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
      } | null;
      if (!response.ok || !body?.ok) {
        setInviteError(
          body?.error ?? 'Davet kodu geçersiz. Lütfen tekrar dene.',
        );
        return;
      }
      setInviteAuthorized(true);
      setInviteCodeInput('');
      setInviteError('');
      void loadEvents();
    } catch {
      setInviteError('Bağlantı hatası. Lütfen tekrar dene.');
    } finally {
      setInviteBusy(false);
    }
  }
  useEffect(() => {
    const abort = new AbortController();
    const params = new URLSearchParams(window.location.search);
    const urlInvite = params.get('invite');
    const urlInviteError = params.get('invite_error');
    if (urlInviteError) {
      params.delete('invite_error');
      const cleaned = params.toString();
      window.history.replaceState(
        null,
        '',
        cleaned ? `${window.location.pathname}?${cleaned}` : window.location.pathname,
      );
    }
    void fetch('/api/site', { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const data = (await response.json()) as SiteConfig;
        setDonationUrl(data.donationUrl);
        setRequestLog(data.requestLog === true);
        const required = data.inviteRequired === true;
        const authorized = required ? data.inviteAuthorized === true : true;
        setInviteRequired(required);
        setInviteAuthorized(authorized);
        if (urlInviteError && required && !authorized) {
          setInviteError('Davet bağlantısı geçersiz. Lütfen doğru kodu gir.');
        }
        if (required && !authorized && urlInvite) {
          params.delete('invite');
          const cleaned = params.toString();
          window.history.replaceState(
            null,
            '',
            cleaned
              ? `${window.location.pathname}?${cleaned}`
              : window.location.pathname,
          );
          const unlockRes = await fetch('/api/invite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: urlInvite.trim() }),
            signal: abort.signal,
          });
          if (unlockRes.ok) {
            setInviteAuthorized(true);
            setInviteError('');
            void fetch('/api/events', { signal: abort.signal })
              .then(async (evRes) => {
                if (!evRes.ok) return;
                const evData = (await evRes.json()) as EventsResponse;
                setEvents(evData.events);
                setTotal(evData.total);
                setAiEnabled(evData.aiEnabled);
                setCatalog(evData.catalog ?? null);
                setEventsError('');
              })
              .catch(() => undefined);
          } else {
            setInviteError(
              'Davet bağlantısı geçersiz. Lütfen doğru kodu gir.',
            );
          }
        }
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, []);

  function editRequest() {
    setMessage(lastRequest);
    textarea.current?.focus();
    textarea.current?.scrollIntoView({ block: 'center' });
  }

  function submitFeedback(
    target: 'list' | 'card',
    vote: 'up' | 'down',
    cardId?: string,
  ) {
    if (!result || !lastRequest.trim()) return;
    if (target === 'list') {
      if (listVote === vote) return;
      setListVote(vote);
    } else if (cardId) {
      if (cardVotes[cardId] === vote) return;
      setCardVotes((prev) => ({ ...prev, [cardId]: vote }));
    }
    void fetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vote,
        target,
        requestText: lastRequest,
        plan: result.planState?.plan ?? null,
        returnedIds: result.recommendations.map((item) => item.event.id),
        ...(target === 'card' && cardId ? { cardId } : {}),
      }),
    }).catch(() => undefined);
  }

  async function search(queryText = message, retryAttempt?: SearchAttempt) {
    if (searchBusy.current) return;
    const query = retryAttempt?.query ?? queryText.trim();
    if (!query) {
      textarea.current?.focus();
      return;
    }
    const attempt: SearchAttempt = { query };
    controller.current?.abort();
    const generation = ++searchGeneration.current;
    const abort = new AbortController();
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      abort.abort(
        new DOMException('Arama zaman aşımına uğradı.', 'TimeoutError'),
      );
    }, 40_000);
    controller.current = abort;
    searchBusy.current = true;
    setBusy(true);
    setResult(null);
    setListVote(null);
    setCardVotes({});
    setLastRequest(query);
    setSearchError('');
    setRateLimited(false);
    setSearchRetryAction(null);
    try {
      const response = await fetch('/api/recommend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: abort.signal,
        body: JSON.stringify({ message: query }),
      });
      const parsed = (await response.json().catch(() => null)) as
        | (SearchResult & { error?: unknown })
        | null;
      const responseError =
        typeof parsed?.error === 'string' ? parsed.error : null;
      if (generation !== searchGeneration.current) return;
      if (response.status === 429) {
        setSearchError(
          responseError ||
            'Arama sınırına ulaşıldı. Lütfen daha sonra yeniden dene.',
        );
        setRateLimited(true);
        setSearchRetryAction(null);
        return;
      }
      if (!response.ok)
        throw new Error(responseError || 'Arama tamamlanamadı.');
      if (!parsed || !Array.isArray(parsed.recommendations))
        throw new Error('Arama tamamlanamadı.');
      const data = parsed;
      if (data.pendingInput?.reason === 'interpreter_unavailable') {
        setSearchError(
          data.notice ||
            'Araman şu anda yorumlanamadı. Birazdan tekrar deneyebilirsin.',
        );
        setSearchRetryAction(attempt);
        return;
      }
      setResult(data);
      const needsRevision =
        data.status === 'needs_input' || data.status === 'unsupported_location';
      setLastRequest(query);
      setMessage(needsRevision ? query : '');
      requestAnimationFrame(() => {
        if (generation !== searchGeneration.current) return;
        const reduceMotion = window.matchMedia(
          '(prefers-reduced-motion: reduce)',
        ).matches;
        resultsRef.current?.scrollIntoView({
          behavior: reduceMotion ? 'auto' : 'smooth',
          block: 'start',
        });
      });
    } catch (reason) {
      if (generation !== searchGeneration.current) return;
      if (timedOut) {
        setSearchError(
          'Arama 40 saniye içinde tamamlanamadı. Tekrar deneyebilirsin.',
        );
        setSearchRetryAction(attempt);
        return;
      }
      if (reason instanceof Error && reason.name === 'AbortError') return;
      setSearchError(
        reason instanceof Error
          ? reason.message
          : 'Bir sorun oluştu. Tekrar dene.',
      );
      setSearchRetryAction(attempt);
    } finally {
      window.clearTimeout(timeout);
      if (
        controller.current === abort &&
        generation === searchGeneration.current
      ) {
        searchBusy.current = false;
        setBusy(false);
      }
    }
  }

  function reset() {
    searchGeneration.current += 1;
    controller.current?.abort();
    controller.current = null;
    setMessage('');
    setLastRequest('');
    setResult(null);
    setListVote(null);
    setCardVotes({});
    setBusy(false);
    searchBusy.current = false;
    setEventsError('');
    setSearchError('');
    setRateLimited(false);
    setSearchRetryAction(null);
    if (eventsLoadFailed) void loadEvents();
    const reduceMotion = window.matchMedia(
      '(prefers-reduced-motion: reduce)',
    ).matches;
    window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
  }
  const displayedEvents = result
    ? result.recommendations.map((item) => item.event)
    : events;
  const visibleError = searchError || (!lastRequest ? eventsError : '');

  return (
    <div className="site-shell">
      <header className="site-header">
        <Link
          href="/"
          className="brand"
          onClick={reset}
          aria-label="Bi’ Plan ana sayfa"
        >
          bi’ plan<span>✳</span>
        </Link>
        <nav aria-label="Ana menü">
          <a href="#etkinlikler">Etkinlikler</a>
          <a href="#destek">Destek ol</a>
        </nav>
        <div className="header-city">
          <MapPin size={14} /> İstanbul
        </div>
      </header>
      <main>
        {inviteRequired && !inviteAuthorized ? (
          <section className="hero" aria-labelledby="invite-title">
            <div className="hero-copy">
              <p className="kicker">
                <span /> Özel beta
              </p>
              <h1 id="invite-title">
                Bi’ Plan <em>davetiyeli</em> erişim
              </h1>
              <p className="hero-intro">
                Bu sürüm şu an yalnızca davet bağlantısına veya davet koduna
                sahip test kullanıcılarına açık. / This private beta requires an
                invite link or access code.
              </p>
              <div className="chat-panel">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitInviteCode(inviteCodeInput);
                  }}
                >
                  <label className="sr-only" htmlFor="beta-invite-code">
                    Davet kodu
                  </label>
                  <input
                    id="beta-invite-code"
                    type="password"
                    autoComplete="off"
                    value={inviteCodeInput}
                    onChange={(e) => setInviteCodeInput(e.target.value)}
                    placeholder="Davet kodunu gir…"
                    style={{
                      width: '100%',
                      background: 'transparent',
                      border: 'none',
                      outline: 'none',
                      padding: '12px 14px',
                      fontSize: '1rem',
                    }}
                  />
                  <div className="chat-actions">
                    <span>
                      {inviteError ||
                        'Kişisel veri saklanmaz; yalnızca tarayıcı oturumu açılır.'}
                    </span>
                    <Button
                      type="submit"
                      disabled={!hydrated || inviteBusy || !inviteCodeInput.trim()}
                    >
                      {inviteBusy ? 'Kontrol ediliyor…' : 'Giriş yap'}
                    </Button>
                  </div>
                </form>
              </div>
            </div>
          </section>
        ) : (
        <>
        <section className="hero" id="plan" aria-labelledby="hero-title">
          <div className="hero-copy">
            <p className="kicker">
              <span /> İstanbul’da bugün
            </p>
            <h1 id="hero-title">
              Bu akşam ne <em>yapsak?</em>
            </h1>
            <p className="hero-intro">
              Nasıl bir plan istediğini anlat; İstanbul’daki güncel etkinlikler
              arasından sana uygun seçenekleri bulalım.
            </p>
            <div className="catalog-status">
              <Check size={13} /> {catalogLabel}
            </div>
            <div className="chat-panel">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void search();
                }}
              >
                <label className="sr-only" htmlFor="plan-message">
                  Planını anlat
                </label>
                <Textarea
                  id="plan-message"
                  ref={textarea}
                  value={message}
                  maxLength={1200}
                  disabled={!hydrated || busy}
                  placeholder={
                    aiEnabled
                      ? 'Örn. Cumartesi iki kişilik, sakin ama sıkıcı olmayan bir akşam…'
                      : 'Örn. Cumartesi 1.000 TL altında canlı müzik…'
                  }
                  onChange={(e) => setMessage(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing
                    ) {
                      e.preventDefault();
                      void search();
                    }
                  }}
                />
                <div className="chat-actions">
                  <span>
                    {aiEnabled
                      ? requestLog
                        ? 'Mesajın öneri üretmek için AI sağlayıcısına gönderilir. Test süresince aramalar, aramayı iyileştirmek için kaydedilir.'
                        : 'Mesajın öneri üretmek için AI sağlayıcısına gönderilir.'
                      : 'Şimdilik güncel katalogda arama yapar. AI desteği yakında.'}
                  </span>
                  <Button
                    type="submit"
                    size="icon"
                    disabled={!hydrated || busy}
                    aria-label="Planımı bul"
                  >
                    {busy ? <LoaderCircle className="spin" /> : <ArrowUp />}
                  </Button>
                </div>
              </form>
            </div>
            <div className="prompt-chips" aria-label="Örnek istekler">
              {[
                'Bu hafta sonu bir konser',
                'İki kişilik tiyatro akşamı',
                'Uygun fiyatlı stand-up',
              ].map((prompt) => (
                <button
                  type="button"
                  key={prompt}
                  disabled={!hydrated || busy}
                  onClick={() => void search(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
            <p className="recommendation-hint">
              Her arama bağımsızdır. Tüm koşullarını tek mesajda yaz.
            </p>
            {result && hasFilters && !result.intentState && !result.planState && (
              <div className="active-filters" aria-label="Etkin filtreler">
                {filters.dateFrom && <span>{filters.dateFrom}</span>}
                {filters.dateTo && <span>{filters.dateTo}</span>}
                {filters.maxPrice !== null && (
                  <span>
                    {filters.maxPriceExclusive
                      ? `${formatMoney(filters.maxPrice)} altı`
                      : `En fazla ${formatMoney(filters.maxPrice)}`}{' '}
                    (kişi başı)
                  </span>
                )}
                {filters.category && <span>{filters.category}</span>}
                {!!filters.categories?.length && (
                  <span>{filters.categories.join(' veya ')}</span>
                )}
                {groupFilterLabels(filters, (value) => formatMoney(value)).map(
                  (label) => (
                    <span key={label}>{label}</span>
                  ),
                )}
                {filters.district && <span>{filters.district}</span>}
                {filters.startTimeFrom && (
                  <span>
                    {filters.startTimeFrom}
                    {filters.startTimeFromExclusive
                      ? ' sonrası'
                      : ' ve sonrası'}{' '}
                    (İstanbul)
                  </span>
                )}
                {filters.startTimeTo && (
                  <span>
                    {filters.startTimeTo}
                    {filters.startTimeToExclusive
                      ? ' öncesi'
                      : ' ve öncesi'}{' '}
                    (İstanbul)
                  </span>
                )}
                {filters.excludedCategories?.map((category) => (
                  <span key={category}>{category} hariç</span>
                ))}
                <button type="button" onClick={reset}>
                  <X size={13} /> Temizle ({activeFilterCount})
                </button>
              </div>
            )}
          </div>
        </section>

        {visibleError && (
          <div className="error-banner" role="alert">
            <span>{visibleError}</span>
            {!rateLimited && (
              <Button
                variant="ghost"
                disabled={busy || initialLoading}
                onClick={() => {
                  if (searchError && searchRetryAction)
                    void search('', searchRetryAction);
                  else void loadEvents();
                }}
              >
                Yeniden dene
              </Button>
            )}
          </div>
        )}
        {catalog?.status === 'stale' && (
          <div className="catalog-warning">
            <Clock3 size={16} />
            <p>
              <strong>Etkinlik verilerinin yenilenmesi gerekiyor.</strong> Eski
              kayıtları sonuç gibi göstermiyoruz.
            </p>
          </div>
        )}

        <output className="sr-only">
          {busy
            ? 'Sana uygun etkinlikler aranıyor.'
            : result
              ? `${result.recommendations.length} öneri gösteriliyor.`
              : ''}
        </output>
        <section
          className="events-section"
          id="etkinlikler"
          ref={resultsRef}
          aria-busy={busy || initialLoading}
        >
          <div className="section-heading">
            <div>
              <p className="kicker">
                <Compass size={13} />{' '}
                {result ? 'Senin için öneriler' : 'Yakında İstanbul’da'}
              </p>
              <h2>
                {result ? lastRequest || 'Etkinlik araması' : 'Şehirde ne var?'}
              </h2>
            </div>
            <div className="result-meta">
              {result && (
                <span className="mode-badge">
                  {result.mode === 'jev' ? 'Akıllı sıralama' : 'Temel arama'}
                </span>
              )}
              <span>
                {result
                  ? `${result.recommendations.length} öneri gösteriliyor`
                  : total
                    ? `${total} kayıt içinden seçki`
                    : catalogLabel}
              </span>
            </div>
          </div>
          {result?.planState && (
            <PlanSummary
              state={result.planState}
              disabled={busy}
              onEdit={editRequest}
              onReset={reset}
            />
          )}
          {result?.intentState && !result.planState && (
            <IntentSummary
              state={result.intentState}
              disabled={busy}
              onEdit={editRequest}
              onReset={reset}
            />
          )}
          {result?.notice && result.status === 'results' && (
            <output className="result-notice">
              <Search size={16} aria-hidden="true" />
              <p>{result.notice}</p>
            </output>
          )}
          {busy && (
            <output className="searching-status">
              <LoaderCircle className="spin" size={18} aria-hidden="true" />
              Uygun etkinlikler aranıyor…
            </output>
          )}
          {busy ? (
            <LoadingCards />
          ) : initialLoading ? (
            <LoadingCards announce />
          ) : eventsLoadFailed && !result ? null : displayedEvents.length ? (
            <div className="events-grid">
              {result
                ? result.recommendations.map((item) => (
                    <EventCard
                      key={item.event.id}
                      event={item.event}
                      vote={cardVotes[item.event.id]}
                      onVote={(vote) =>
                        submitFeedback('card', vote, item.event.id)
                      }
                    />
                  ))
                : events
                    .slice(0, 6)
                    .map((event) => <EventCard key={event.id} event={event} />)}
            </div>
          ) : (
            <div className="empty-state">
              <Compass size={34} />
              <h3>
                {catalog?.status === 'stale'
                  ? 'Etkinlik verileri yenilenmeli.'
                  : result?.status === 'needs_input'
                    ? 'Aramanı biraz netleştir.'
                    : result?.status === 'unsupported_location'
                      ? 'Şimdilik yalnızca İstanbul’dayız.'
                      : 'Koşullarına uyan seçenekleri doğrulayamadık.'}
              </h3>
              <p>
                {catalog?.status === 'stale'
                  ? 'Eski etkinlikleri önermemek için sonuçları göstermiyoruz.'
                  : result?.status === 'needs_input'
                    ? result.notice ||
                      'Tarih, etkinlik türü veya bütçe gibi bir ayrıntı ekleyebilirsin.'
                    : result?.status === 'unsupported_location'
                      ? result.notice ||
                        'İstanbul için yeni bir arama yapabilirsin.'
                      : result?.notice ||
                        'Tarihi, bütçeyi veya etkinlik türünü değiştirip yeniden deneyebilirsin.'}
              </p>
              {result?.status === 'needs_input' ||
              result?.status === 'unsupported_location' ? (
                <div className="result-tools">
                  <Button
                    variant="outline"
                    onClick={editRequest}
                  >
                    Aramayı düzenle
                  </Button>
                  <Button variant="ghost" onClick={reset}>
                    Yeni arama
                  </Button>
                </div>
              ) : (
                <Button variant="outline" onClick={reset}>
                  Filtreleri kaldır
                </Button>
              )}
            </div>
          )}
          {result?.recommendations.length ? (
            <div className="result-tools">
              <div className="list-feedback">
                <span>
                  {listVote
                    ? 'Geri bildirimin için teşekkürler.'
                    : 'Bu sonuç listesi işine yaradı mı?'}
                </span>
                <div className="feedback-buttons">
                  <button
                    type="button"
                    className={`feedback-btn${listVote === 'up' ? ' is-active' : ''}`}
                    aria-label="Sonuç listesi faydalı"
                    aria-pressed={listVote === 'up'}
                    onClick={() => submitFeedback('list', 'up')}
                  >
                    <ThumbsUp size={15} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={`feedback-btn${listVote === 'down' ? ' is-active' : ''}`}
                    aria-label="Sonuç listesi ilgisiz"
                    aria-pressed={listVote === 'down'}
                    onClick={() => submitFeedback('list', 'down')}
                  >
                    <ThumbsDown size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>
              <Button variant="ghost" onClick={reset}>
                Yeni arama
              </Button>
            </div>
          ) : null}
        </section>
        <aside
          className="ad-slot ad-wide"
          data-ad-slot="after-events"
          aria-label="Reklam alanı"
        >
          <span>Reklam alanı</span>
          <p>Bu alan reklamlar için ayrıldı.</p>
        </aside>
        <section className="donation-section" id="destek">
          <div>
            <p className="kicker">
              <Sparkles size={13} /> Bağımsız proje
            </p>
            <h2>Bi’ Plan’a destek ol.</h2>
            <p>
              Bu proje İstanbul’daki etkinlikleri daha kolay keşfedebilmek için
              bağımsız olarak geliştiriliyor.
            </p>
          </div>
          {donationUrl ? (
            <a
              className="donation-link"
              href={donationUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Projeye destek ol <ExternalLink size={16} />
            </a>
          ) : (
            <span className="donation-pending">Destek bağlantısı yakında</span>
          )}
        </section>
        <aside
          className="ad-slot ad-compact"
          data-ad-slot="footer"
          aria-label="Reklam alanı"
        >
          <span>Reklam alanı</span>
        </aside>
        </>
        )}
      </main>
      <footer>
        <div className="brand">
          bi’ plan<span>✳</span>
        </div>
        <p>İstanbul’u yeniden keşfet.</p>
        <div className="footer-notes">
          <small>
            Fiyat ve uygunluk değişebilir. Son durumu etkinliğin bilet
            sayfasından kontrol et.
          </small>
          <details className="privacy-details">
            <summary>Veriler nasıl kullanılıyor?</summary>
            <div>
              <p>
                Yalnızca o an gönderdiğin arama mesajı, öneri üretmek için AI
                araması etkin olduğunda Google Gemini, Voyage AI ve TypeSafe
                AI’a gönderilir. Etkinlik bilgileri de eşleştirme ve sıralama
                için bu servislere gönderilebilir. Kart veya liste üzerindeki
                beğeni geri bildirimleri yalnızca arama metni, çıkarılan plan ve
                dönen etkinlik kimlikleriyle kaydedilir; kişisel veri saklanmaz.
              </p>
              <p>
                Her arama bağımsızdır. Önceki isteklerin yeni aramaya eklenmez.
                Bi’ Plan sohbet geçmişi oluşturmaz. Onaylı test dönemlerinde,
                sayfadaki bildirim açıkken, bağımsız aramalar değerlendirme için
                kaydedilebilir.
                İstek sınırlandırması için ham IP adresi yerine türetilmiş bir
                anahtar ve süre sonu bilgisi saklanır. Süresi geçen sayaçlar
                istek sınırı hesabında kullanılmaz.
              </p>
              <p>
                Etkinlik afişleri bilet sağlayıcılarının veya görsel dağıtım
                servislerinin adreslerinden yüklenebilir. Tarayıcın bu
                görselleri getirirken ilgili üçüncü tarafla doğrudan bağlantı
                kurar; Bi’ Plan sayfa adresini bu görsel istekleriyle göndermez.
              </p>
            </div>
          </details>
        </div>
      </footer>
    </div>
  );
}
