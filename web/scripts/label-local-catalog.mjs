import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { buildSearchCatalog, searchCatalogCandidates } from '../lib/materialized-catalog.ts';
import { labelHash, validLabels } from '../lib/event-labels.ts';
import { labelEventsBatchWithGemini } from '../lib/gemini-event-labeler.ts';
import { emptyFilters } from '../lib/types.ts';

const webRoot = resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: {
    events: { type: 'string', default: 'work/phase-one/artifact/collector/state/events.json' },
    out: { type: 'string', default: 'work/local-event-labels.json' },
    'batch-size': { type: 'string', default: '30' },
    'budget-usd': { type: 'string', default: '0.45' },
    'pace-ms': { type: 'string', default: '4200' },
    'ref-date': { type: 'string', default: '' },
    'prioritize-after': { type: 'string', default: '2026-12-01T00:00:00Z' },
    'max-batches': { type: 'string', default: '0' },
  },
});

let envFile = {};
try {
  envFile = parseEnv(readFileSync(resolve(webRoot, '.env.local'), 'utf8'));
} catch {
  // Optional when GEMINI_API_KEY is already in process.env.
}
const apiKey = process.env.GEMINI_API_KEY || envFile.GEMINI_API_KEY;
if (!apiKey) throw new Error('GEMINI_API_KEY is required in environment or web/.env.local.');

const batchSize = Math.max(1, Math.min(30, Number(values['batch-size']) || 30));
const budgetCapUsd = Math.max(0.01, Number(values['budget-usd']) || 0.45);
const paceMs = Math.max(0, Number(values['pace-ms']) || 4200);
const maxBatches = Math.max(0, Number(values['max-batches']) || 0);
const eventsPath = resolve(webRoot, values.events);
const outPath = resolve(webRoot, values.out);

const raw = JSON.parse(readFileSync(eventsPath, 'utf8'));
const allRaw = Array.isArray(raw) ? raw : raw.events ?? raw.records ?? [];
const goldenRef = JSON.parse(readFileSync(resolve(webRoot, 'fixtures/golden-v1.json'), 'utf8')).referenceTime;
const refNow = new Date(values['ref-date'] || goldenRef);
const catalog = buildSearchCatalog(allRaw, refNow);
const eligible = searchCatalogCandidates(catalog, emptyFilters, refNow);

// Load existing cache (resumable across runs).
const cache = new Map();
let priorSpendUsd = 0;
if (existsSync(outPath)) {
  const existing = JSON.parse(readFileSync(outPath, 'utf8'));
  const entries = existing.labels ?? existing;
  for (const [h, v] of Object.entries(entries)) {
    if (validLabels(v)) cache.set(h, v);
  }
  priorSpendUsd = Number(existing.meta?.totalSpendUsd || 0);
}

// Deduplicate eligible events by labelHash; prioritize active upcoming shows first.
const priorityCutoff = Date.parse(values['prioritize-after']);
const uniquePending = [];
const seenHash = new Set();
for (const ev of eligible) {
  const h = await labelHash(ev);
  if (cache.has(h) || seenHash.has(h)) continue;
  seenHash.add(h);
  const priority = Number.isFinite(priorityCutoff) && Date.parse(ev.startsAt) >= priorityCutoff ? 0 : 1;
  uniquePending.push({ hash: h, event: ev, priority });
}
uniquePending.sort((a, b) => a.priority - b.priority || a.event.startsAt.localeCompare(b.event.startsAt));

const priorityCount = uniquePending.filter((x) => x.priority === 0).length;
console.log(
  `Eligible sessions: ${eligible.length} | Cached hashes: ${cache.size} | Pending unique: ${uniquePending.length} (post-Dec priority: ${priorityCount}) | Budget cap: $${budgetCapUsd.toFixed(3)}`,
);

const costOf = (u) => {
  const freshIn = Math.max(0, u.inputTokens - u.cachedTokens);
  const outTotal = u.outputTokens + u.thinkingTokens;
  return (freshIn * 0.25 + u.cachedTokens * 0.025 + outTotal * 1.5) / 1_000_000;
};

const saveState = (sessionSpendUsd, batchesDone, stoppedReason) => {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        meta: {
          updatedAt: new Date().toISOString(),
          model: 'gemini-3.5-flash-lite',
          labeledHashes: cache.size,
          sessionSpendUsd: Number(sessionSpendUsd.toFixed(5)),
          totalSpendUsd: Number((priorSpendUsd + sessionSpendUsd).toFixed(5)),
          batchesDone,
          stoppedReason,
        },
        labels: Object.fromEntries(cache),
      },
      null,
      2,
    ),
  );
};

let sessionSpend = 0;
let batchesDone = 0;
let stoppedReason = 'complete';
let totalCachedTokens = 0;

for (let i = 0; i < uniquePending.length; i += batchSize) {
  if (sessionSpend >= budgetCapUsd) {
    stoppedReason = 'budget_cap';
    break;
  }
  if (maxBatches > 0 && batchesDone >= maxBatches) {
    stoppedReason = 'max_batches';
    break;
  }
  if (batchesDone > 0 && paceMs > 0) {
    await new Promise((r) => setTimeout(r, paceMs));
  }
  const slice = uniquePending.slice(i, i + batchSize);
  let res;
  try {
    res = await labelEventsBatchWithGemini(
      { apiKey, model: 'gemini-3.5-flash-lite', thinkingLevel: 'low' },
      slice.map((x) => x.event),
      { batchSize, cache },
    );
  } catch (err) {
    stoppedReason = `provider_error: ${err instanceof Error ? err.message : String(err)}`;
    saveState(sessionSpend, batchesDone, stoppedReason);
    console.error(`Stopped at batch ${batchesDone + 1}: ${stoppedReason}`);
    break;
  }
  for (const [h, lbl] of res.labelsByHash) cache.set(h, lbl);
  const batchCost = costOf(res.usage);
  sessionSpend += batchCost;
  totalCachedTokens += res.usage.cachedTokens;
  batchesDone++;
  saveState(sessionSpend, batchesDone, 'in_progress');
  const pct = (((i + slice.length) / uniquePending.length) * 100).toFixed(1);
  console.log(
    `Batch ${String(batchesDone).padStart(3)} | +${slice.length} (total ${cache.size}, ${pct}%) | in=${res.usage.inputTokens} (cached=${res.usage.cachedTokens}) out=${res.usage.outputTokens} | $${batchCost.toFixed(5)} (sum $${sessionSpend.toFixed(4)})`,
  );
}

saveState(sessionSpend, batchesDone, stoppedReason);
console.log(
  `\nDONE (${stoppedReason}): labeledHashes=${cache.size} | batches=${batchesDone} | sessionSpend=$${sessionSpend.toFixed(5)} | cachedTokens=${totalCachedTokens}`,
);
