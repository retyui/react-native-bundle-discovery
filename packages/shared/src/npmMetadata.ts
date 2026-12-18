import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BundleReport, PackageMetadata, ReportPackage } from "./types";

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CONCURRENCY = 8;
/** `latest` and `deprecated` change over time, so cached entries are refetched after a day */
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Entries not used for this long are removed from the cache file */
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_FORMAT_VERSION = 1;
/** After this many failed requests in a row the registry is considered unreachable */
const MAX_CONSECUTIVE_FAILURES = 3;
/** How long to wait for another process to finish writing the cache file */
const LOCK_WAIT_MS = 2_000;
/** A lock this old was left by a process that crashed while writing */
const LOCK_STALE_MS = 10_000;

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

interface CacheFile {
  version: number;
  /** `${registry}|${name}@${version}` -> entry */
  entries: Record<string, CacheEntry>;
}

export interface PackagesMetadataOptions {
  registry?: string;
  timeoutMs?: number;
  concurrency?: number;
  /** Cached entries older than this are refetched. Defaults to 24 hours. */
  maxAgeMs?: number;
  /** No network requests: only the cache and the metadata already in the report are used */
  offline?: boolean;
  /** Path of the cache file, `null` disables the disk cache. Defaults to `~/.cache/react-native-bundle-discovery/npm-metadata.json` */
  cacheFile?: string | null;
}

export interface PackagesMetadataResult {
  /** Number of packages without fresh data because a registry request failed */
  failed: number;
  /** Error of the first failed request */
  firstError: Error | null;
  /** The registry looked unreachable, so the remaining requests were skipped */
  stoppedEarly: boolean;
}

export function getDefaultCacheFile(): string {
  const cacheHome =
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(
    cacheHome,
    "react-native-bundle-discovery",
    "npm-metadata.json",
  );
}

function readCache(cacheFile: string | null): CacheFile {
  const empty: CacheFile = { version: CACHE_FORMAT_VERSION, entries: {} };
  if (!cacheFile) {
    return empty;
  }
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as CacheFile;
    return data?.version === CACHE_FORMAT_VERSION && data.entries
      ? data
      : empty;
  } catch {
    return empty;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Exclusive lock (`wx` fails when the file exists), so processes don't overwrite each other's entries */
function acquireLock(lockFile: string): boolean {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lockFile, "wx"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return false;
      }
    }
    try {
      if (Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS) {
        fs.rmSync(lockFile, { force: true });
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Removed by its owner in the meantime: try again
        continue;
      }
      return false;
    }
    if (Date.now() > deadline) {
      return false;
    }
    sleepSync(20);
  }
}

/** Best effort: the cache is only an optimization */
function writeCache(
  cacheFile: string | null,
  updates: Record<string, CacheEntry>,
): void {
  if (!cacheFile || Object.keys(updates).length === 0) {
    return;
  }
  const lockFile = `${cacheFile}.lock`;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    if (!acquireLock(lockFile)) {
      return;
    }
  } catch {
    // Read-only home folder, etc.
    return;
  }
  try {
    // Re-read under the lock to keep entries written by other processes
    const { entries } = readCache(cacheFile);
    Object.assign(entries, updates);
    const now = Date.now();
    for (const [key, entry] of Object.entries(entries)) {
      if (now - entry.fetchedAt > PRUNE_AFTER_MS) {
        delete entries[key];
      }
    }
    // Write + rename, so a parallel reader never sees a half written file
    const tmpFile = `${cacheFile}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmpFile,
      JSON.stringify({ version: CACHE_FORMAT_VERSION, entries }),
    );
    fs.renameSync(tmpFile, cacheFile);
  } catch {
    // Disk full, etc.
  } finally {
    try {
      fs.rmSync(lockFile, { force: true });
    } catch {
      // Removed as stale by another process
    }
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
    cacheFile = getDefaultCacheFile(),
  }: PackagesMetadataOptions = {},
): Promise<PackagesMetadataResult> {
  const now = Date.now();
  const { entries } = readCache(cacheFile);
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

  await forEachWithConcurrency([...lookups], concurrency, async ([id, pkg]) => {
    const key = `${registry}|${id}`;
    const cached = entries[key];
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
      // Don't wait for a timeout on every package when the registry is down
      result.stoppedEarly = true;
      result.failed++;
      resolved.set(id, fallback);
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
  });

  writeCache(cacheFile, updates);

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
