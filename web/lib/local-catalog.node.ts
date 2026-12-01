/**
 * Local file-backed HighLevelStore for offline/local product development
 * (`CATALOG_BACKEND=local`). Never used in staging or production snapshots.
 */
import { access, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSearchCatalog,
  searchCatalogCandidates,
  type SearchCatalog,
} from './materialized-catalog.ts';
import type { HighLevelStore } from './storage-contract.ts';
import { emptyFilters, type EventRecord, type Filters } from './types.ts';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const CANDIDATE_ROOTS = [
  resolve(moduleDir, '..'),
  process.cwd(),
  resolve(process.cwd(), '..'),
  resolve(process.cwd(), '../..'),
];
const RELATIVE_SNAPSHOT_PATHS = [
  'work/phase-one/artifact/collector/state/events.json',
  'data/events.json',
  'web/work/phase-one/artifact/collector/state/events.json',
  'web/data/events.json',
];

export interface LocalCatalogEnv {
  DEPLOYMENT_ENV?: string;
  BIPLAN_LOCAL_EVENTS_PATH?: string;
  BIPLAN_LOCAL_ALLOW_STALE_SNAPSHOT?: string;
}

async function resolveEventsFile(env: LocalCatalogEnv): Promise<string> {
  const configured = env.BIPLAN_LOCAL_EVENTS_PATH?.trim();
  if (configured) {
    for (const root of CANDIDATE_ROOTS) {
      const full = resolve(root, configured);
      try {
        await access(full);
        return full;
      } catch {
        // Try next root.
      }
    }
    throw new Error(`Local events snapshot not found: ${configured}`);
  }
  for (const rel of RELATIVE_SNAPSHOT_PATHS) {
    for (const root of CANDIDATE_ROOTS) {
      const candidate = resolve(root, rel);
      try {
        await access(candidate);
        return candidate;
      } catch {
        // Try next candidate.
      }
    }
  }
  throw new Error(
    'No local events snapshot found. Set BIPLAN_LOCAL_EVENTS_PATH or run the collector.',
  );
}

function extractRecords(raw: unknown): EventRecord[] {
  if (Array.isArray(raw)) return raw as EventRecord[];
  if (raw && typeof raw === 'object') {
    const obj = raw as { events?: unknown; records?: unknown };
    if (Array.isArray(obj.events)) return obj.events as EventRecord[];
    if (Array.isArray(obj.records)) return obj.records as EventRecord[];
  }
  throw new Error('Unsupported local events snapshot format.');
}

interface LoadedCatalog {
  sourcePath: string;
  catalog: SearchCatalog;
  storedCount: number;
  originalLatestCheckedAt: string | null;
  originalOldestCheckedAt: string | null;
}

export function createLocalStore(env: LocalCatalogEnv): HighLevelStore {
  if (env.DEPLOYMENT_ENV === 'staging' || env.DEPLOYMENT_ENV === 'production') {
    throw new Error('CATALOG_BACKEND=local is only permitted in local development.');
  }
  const allowStale = env.BIPLAN_LOCAL_ALLOW_STALE_SNAPSHOT === 'true';
  const limits = new Map<string, { count: number; expiresAt: number }>();
  let loaded: Promise<LoadedCatalog> | undefined;

  async function load(now = new Date()): Promise<LoadedCatalog> {
    if (loaded) return loaded;
    loaded = (async () => {
      const sourcePath = await resolveEventsFile(env);
      const raw = JSON.parse(await readFile(sourcePath, 'utf8')) as unknown;
      const all = extractRecords(raw);
      const cutoff = now.getTime() - 24 * 3_600_000;
      const upcoming = all.filter((event) => {
        const start = Date.parse(event.startsAt);
        return Number.isFinite(start) && start >= cutoff;
      });
      const checkedTimes = upcoming
        .map((event) => event.checkedAt)
        .filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)))
        .sort();
      const nowIso = now.toISOString();
      const prepared = allowStale
        ? upcoming.map((event) => ({ ...event, checkedAt: nowIso }))
        : upcoming;
      const catalog = buildSearchCatalog(prepared, now);
      return {
        sourcePath,
        catalog,
        storedCount: upcoming.length,
        originalLatestCheckedAt: checkedTimes.at(-1) ?? null,
        originalOldestCheckedAt: checkedTimes[0] ?? null,
      };
    })().catch((error) => {
      loaded = undefined;
      throw error;
    });
    return loaded;
  }

  return {
    async health() {
      await load();
    },
    async candidates(filters: Filters, now = new Date()) {
      const { catalog } = await load(now);
      const effectiveNow =
        now.getTime() < Date.parse(catalog.materializedAt)
          ? new Date(catalog.materializedAt)
          : now;
      return searchCatalogCandidates(catalog, filters, effectiveNow);
    },
    async embeddingCandidates(now = new Date()) {
      return this.candidates(emptyFilters, now);
    },
    async activateSearchCatalog() {
      return { activated: false, pending: 0 };
    },
    async catalogStatus(now = new Date()) {
      const state = await load(now);
      const effectiveNow =
        now.getTime() < Date.parse(state.catalog.materializedAt)
          ? new Date(state.catalog.materializedAt)
          : now;
      const eligible = searchCatalogCandidates(
        state.catalog,
        emptyFilters,
        effectiveNow,
      ).length;
      return {
        status: eligible > 0 ? 'ready' : state.storedCount > 0 ? 'stale' : 'empty',
        stored: state.storedCount,
        eligible,
        lastCheckedAt: state.originalLatestCheckedAt,
        oldestCheckedAt: state.originalOldestCheckedAt,
        expiresAt: new Date(effectiveNow.getTime() + 72 * 3_600_000).toISOString(),
      };
    },
    async consumeLimit(key: string, limit: number, expiresAt: number) {
      const now = Date.now();
      const entry = limits.get(key);
      if (!entry || entry.expiresAt <= now) {
        limits.set(key, { count: 1, expiresAt });
        return limit >= 1;
      }
      if (entry.count >= limit) return false;
      entry.count++;
      return true;
    },
    async acquireLease(key: string, ttlMs: number) {
      return { key, token: crypto.randomUUID(), expiresAt: Date.now() + ttlMs };
    },
    async releaseLease() {
      // No-op in local store.
    },
    async importPages() {
      throw new Error('Local snapshot store is read-only; run collector locally to refresh.');
    },
    async checkpointPointer() {
      return null;
    },
    async readCheckpoint() {
      return null;
    },
    async publishCheckpoint() {
      throw new Error('Local snapshot store is read-only.');
    },
    async checkpointExists() {
      return false;
    },
    async currentPublished(now = new Date()) {
      return { catalog: await this.catalogStatus(now), checkpoint: null };
    },
    async voyageVectorsByHash() {
      return new Map();
    },
    async saveVoyageVectors() {
      // No-op in local store.
    },
  };
}
