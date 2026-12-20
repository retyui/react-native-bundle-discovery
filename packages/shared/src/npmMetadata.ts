import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BundleReport, PackageMetadata, ReportPackage } from "./types";

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CONCURRENCY = 8;
/** `latest` and `deprecated` change over time, so cached entries are refetched after a day */
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Entries not used for this long are removed from the cache */
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
/** Part of the cache folder name */
const CACHE_FORMAT_VERSION = 2;
/** After this many failed requests in a row the registry is considered unreachable */
const MAX_CONSECUTIVE_FAILURES = 3;

interface Packument {
  "dist-tags"?: Record<string, string>;
  time?: Record<string, string>;
  versions?: Record<string, { deprecated?: string }>;
}

/** Only what's needed from a packument: full packuments can be tens of MB */
interface PackageSummary {
  latestVersion: string | null;
  versions: Record<
    string,
    { createdAt: string | null; deprecated: string | false }
  >;
}

interface CacheEntry {
  fetchedAt: number;
  /** `null` when the package/version is not in the registry */
  metadata: PackageMetadata | null;
}

export interface PackagesMetadataOptions {
  registry?: string;
  timeoutMs?: number;
  concurrency?: number;
  /** Cached entries older than this are refetched. Defaults to 24 hours. */
  maxAgeMs?: number;
  /** No network requests: only the cache and the metadata already in the report are used */
  offline?: boolean;
  /** Folder of the cache, `null` disables the disk cache. Defaults to `~/.cache/react-native-bundle-discovery/npm-metadata-v2` */
  cacheDir?: string | null;
}

export interface PackagesMetadataResult {
  /** Number of packages without fresh data because a registry request failed */
  failed: number;
  /** Error of the first failed request */
  firstError: Error | null;
  /** The registry looked unreachable, so the remaining requests were skipped */
  stoppedEarly: boolean;
}

export function getDefaultCacheDir(): string {
  const cacheHome =
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(
    cacheHome,
    "react-native-bundle-discovery",
    `npm-metadata-v${CACHE_FORMAT_VERSION}`,
  );
}

/**
 * One file per entry (`${registry}|${name}@${version}`): a process only ever replaces whole
 * entries, so processes running in parallel can't drop each other's data and no lock is needed.
 */
function getEntryFile(cacheDir: string, key: string): string {
  // Hashed: keys have `/` and `:`, and package names that differ only by case exist
  const hash = createHash("sha1").update(key).digest("hex");
  return path.join(cacheDir, `${hash}.json`);
}

function readEntry(
  cacheDir: string | null,
  key: string,
): CacheEntry | undefined {
  if (!cacheDir) {
    return undefined;
  }
  try {
    return JSON.parse(
      fs.readFileSync(getEntryFile(cacheDir, key), "utf8"),
    ) as CacheEntry;
  } catch {
    return undefined;
  }
}

/** Best effort: the cache is only an optimization */
function writeEntries(
  cacheDir: string | null,
  updates: Record<string, CacheEntry>,
): void {
  if (!cacheDir || Object.keys(updates).length === 0) {
    return;
  }
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    for (const [key, entry] of Object.entries(updates)) {
      const file = getEntryFile(cacheDir, key);
      // Write + rename, so a parallel reader never sees a half written file
      const tmpFile = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(entry));
      fs.renameSync(tmpFile, file);
    }
    const now = Date.now();
    for (const name of fs.readdirSync(cacheDir)) {
      const file = path.join(cacheDir, name);
      const stats = fs.statSync(file, { throwIfNoEntry: false });
      if (stats && now - stats.mtimeMs > PRUNE_AFTER_MS) {
        fs.rmSync(file, { force: true });
      }
    }
  } catch {
    // Read-only home folder, etc.
  }
}

/**
 * `@babel/runtime` -> `@babel%2fruntime`
 */
function encodePackageName(name: string): string {
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : name;
}

/**
 * The version manifest (`/<name>/<version>`) has no publish date, so the packument is fetched
 * and only the given versions are kept.
 */
async function fetchPackageSummary(
  name: string,
  versions: Set<string>,
  registry: string,
  timeoutMs: number,
): Promise<PackageSummary | null> {
  const url = `${registry}/${encodePackageName(name)}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText} (${url})`);
  }
  const packument = (await res.json()) as Packument;
  const summary: PackageSummary = {
    latestVersion: packument["dist-tags"]?.latest ?? null,
    versions: {},
  };
  for (const version of versions) {
    const manifest = packument.versions?.[version];
    if (manifest) {
      summary.versions[version] = {
        createdAt: packument.time?.[version] ?? null,
        deprecated: manifest.deprecated || false,
      };
    }
  }
  return summary;
}

function toMetadata(
  summary: PackageSummary | null,
  version: string,
): PackageMetadata | null {
  const info = summary?.versions[version];
  if (!summary || !info) {
    return null;
  }
  return {
    createdAt: info.createdAt,
    deprecated: info.deprecated,
    isLatest: summary.latestVersion === version,
    latestVersion: summary.latestVersion,
  };
}

async function forEachWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  async function worker() {
    while (index < items.length) {
      await fn(items[index++]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
}

/**
 * Sets `metadata` (publish date, deprecation, latest version from the npm registry)
 * of every package of the report and `packagesMetadataDate` (when the oldest of them was fetched).
 *
 * Fresh cached data is used as is. When the registry can't be reached, stale cached data
 * or the metadata already saved in the report (older reports) is kept.
 *
 * Mutates the report in place.
 */
export async function withPackagesMetadata(
  report: Pick<BundleReport, "packages" | "date" | "packagesMetadataDate">,
  {
    registry = DEFAULT_REGISTRY,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    concurrency = DEFAULT_CONCURRENCY,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    offline = false,
    cacheDir = getDefaultCacheDir(),
  }: PackagesMetadataOptions = {},
): Promise<PackagesMetadataResult> {
  const now = Date.now();
  const updates: Record<string, CacheEntry> = {};
  // name -> one request shared by all versions of the package
  const summaries = new Map<string, Promise<PackageSummary | null>>();
  const result: PackagesMetadataResult = {
    failed: 0,
    firstError: null,
    stoppedEarly: false,
  };
  let consecutiveFailures = 0;
  // When the metadata saved in the report was fetched (older reports)
  const reportDate = typeof report.date === "number" ? report.date : null;

  // `${name}@${version}` -> resolved entry, so copies of the same version share one lookup
  const resolved = new Map<string, CacheEntry | null>();
  const lookups = new Map<string, ReportPackage>();
  // name -> versions used in the report
  const versionsByName = new Map<string, Set<string>>();
  for (const pkg of report.packages) {
    if (pkg.version) {
      lookups.set(`${pkg.name}@${pkg.version}`, pkg);
      const versions = versionsByName.get(pkg.name) ?? new Set();
      versions.add(pkg.version);
      versionsByName.set(pkg.name, versions);
    }
  }

  // Lookups skipped while the registry looked unreachable
  let skipped: { id: string; fallback: CacheEntry | null }[] = [];
  const lookup = async ([id, pkg]: [string, ReportPackage]) => {
    const key = `${registry}|${id}`;
    const cached = readEntry(cacheDir, key);
    if (cached && now - cached.fetchedAt < maxAgeMs) {
      resolved.set(id, cached);
      return;
    }

    const fallback =
      cached ??
      (pkg.metadata !== undefined && reportDate !== null
        ? { fetchedAt: reportDate, metadata: pkg.metadata }
        : null);
    if (offline) {
      resolved.set(id, fallback);
      return;
    }

    let summary = summaries.get(pkg.name);
    if (!summary && consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      // Don't wait for a timeout on every package when the registry is down.
      // Retried below if a request still in flight succeeds.
      skipped.push({ id, fallback });
      return;
    }

    try {
      if (!summary) {
        summary = fetchPackageSummary(
          pkg.name,
          versionsByName.get(pkg.name) ?? new Set(),
          registry,
          timeoutMs,
        ).then(
          (value) => {
            consecutiveFailures = 0;
            return value;
          },
          (error: unknown) => {
            // Counted once per request, not per version that waits for it
            consecutiveFailures++;
            throw error;
          },
        );
        summaries.set(pkg.name, summary);
      }
      const entry = {
        fetchedAt: Date.now(),
        metadata: toMetadata(await summary, pkg.version),
      };
      updates[key] = entry;
      resolved.set(id, entry);
    } catch (error) {
      result.failed++;
      result.firstError ??= error as Error;
      resolved.set(id, fallback);
    }
  };

  let pending = [...lookups];
  for (;;) {
    skipped = [];
    await forEachWithConcurrency(pending, concurrency, lookup);
    if (skipped.length === 0) {
      break;
    }
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      // Still unreachable after all the requests in flight settled
      result.stoppedEarly = true;
      for (const { id, fallback } of skipped) {
        result.failed++;
        resolved.set(id, fallback);
      }
      break;
    }
    // The registry answered again: the first retried lookup sends a request, so this ends
    const retryIds = new Set(skipped.map(({ id }) => id));
    pending = pending.filter(([id]) => retryIds.has(id));
  }

  writeEntries(cacheDir, updates);

  let oldest: number | null = null;
  for (const pkg of report.packages) {
    const entry = pkg.version
      ? resolved.get(`${pkg.name}@${pkg.version}`)
      : null;
    pkg.metadata = entry?.metadata ?? null;
    if (entry?.metadata) {
      oldest = Math.min(oldest ?? entry.fetchedAt, entry.fetchedAt);
    }
  }
  report.packagesMetadataDate = oldest;

  return result;
}
