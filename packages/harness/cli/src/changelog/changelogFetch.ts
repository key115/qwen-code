/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  Storage,
  runLogger,
  getVersion,
  unmanagedRequest,
  type UiLocale,
} from '@qwen-code/core';
import { CHANGELOG_URL, CHANGELOG_ZH_CN_URL } from './changelogUrls.js';
import { eq, valid } from 'semver';
import { lock } from 'proper-lockfile';

// ── Types ──────────────────────────────────────────────────────────────────
// ── 型 ──────────────────────────────────────────────────────────────────

/** A single parsed version entry from the changelog. */
// 変更履歴から解析した、1 バージョン分のエントリー。
export interface VersionEntry {
  /** Version string, e.g. "0.1.2" */
  // バージョン文字列。例："0.1.2"。
  version: string;
  /** Markdown content for that version (everything below the header) */
  // そのバージョンの Markdown 本文（見出しの下にある内容すべて）。
  content: string;
}

export interface ChangelogSnapshot {
  /** Parsed changelog entries, newest first. */
  // 解析済みの変更履歴のエントリー。新しい順。
  entries: readonly VersionEntry[];
  /** Version of the first changelog entry. */
  // 変更履歴の先頭エントリーのバージョン。
  latestVersion?: string;
  /** CLI version that fetched the persisted cache. */
  // 保存済みのキャッシュを取得した CLI のバージョン。
  cliVersion?: string;
  /** Epoch ms when the persisted cache was fetched. */
  // 保存済みのキャッシュの取得時刻。Unix エポックからのミリ秒。
  fetchedAt?: number;
  /** Current refresh state for this process. */
  // このプロセスの現在の更新状態。
  status: 'idle' | 'refreshing' | 'ready' | 'error';
}

type ChangelogListener = () => void;

/** Schema for the cached changelog file on disk. */
// ディスクにキャッシュした変更履歴ファイルのスキーマ。
interface ChangelogCacheEntry {
  /** Epoch ms when the changelog was fetched */
  // 変更履歴の取得時刻。Unix エポックからのミリ秒。
  fetchedAt: number;
  /** CLI version that fetched this cache. Missing for legacy caches. */
  // このキャッシュを取得した CLI のバージョン。古いキャッシュには存在しない。
  cliVersion?: string;
  /** Raw changelog text (markdown) */
  // 変更履歴の元のテキスト（Markdown）。
  content: string;
}

interface ChangelogCacheV2 {
  schemaVersion: 2;
  byLocale: Partial<Record<UiLocale, ChangelogCacheEntry>>;
}

// ── Constants ──────────────────────────────────────────────────────────────
// ── 定数 ──────────────────────────────────────────────────────────────

/** How long a cached changelog stays fresh (4 hours). */
// 変更履歴のキャッシュの有効期間（4 時間）。
const CACHE_TTL_MS = 4 * 60 * 60 * 1000;

/** HTTP request timeout for fetching changelog (10 s). */
// 変更履歴を取得する HTTP リクエストのタイムアウト（10 秒）。
const FETCH_TIMEOUT_MS = 10_000;

const EMPTY_ENTRIES: readonly VersionEntry[] = [];

let cacheByLocale: Partial<Record<UiLocale, ChangelogCacheEntry>> | undefined;
const snapshots = new Map<UiLocale, ChangelogSnapshot>();
interface ChangelogRefreshState {
  initialForce: boolean;
  forceRequested: boolean;
  promise?: Promise<void>;
}

const refreshStates = new Map<UiLocale, ChangelogRefreshState>();
const listeners = new Set<ChangelogListener>();
let activeCliVersion: string | undefined;

// ── Paths ──────────────────────────────────────────────────────────────────
// ── パス ──────────────────────────────────────────────────────────────────

function getCacheDir(): string {
  return path.join(Storage.getGlobalConfigDir(), 'cache');
}

function getCachePath(): string {
  return path.join(getCacheDir(), 'changelog.json');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function readCacheEntry(value: unknown): ChangelogCacheEntry | undefined {
  if (!isPlainRecord(value)) return undefined;
  const fetchedAt = value['fetchedAt'];
  const content = value['content'];
  const cliVersion = value['cliVersion'];
  if (
    typeof fetchedAt !== 'number' ||
    !Number.isFinite(fetchedAt) ||
    typeof content !== 'string' ||
    (cliVersion !== undefined && typeof cliVersion !== 'string')
  ) {
    return undefined;
  }
  return {
    fetchedAt,
    cliVersion,
    content,
  };
}

// ── Cache helpers ──────────────────────────────────────────────────────────
// ── キャッシュを扱う補助関数 ──────────────────────────────────────────────────────────

function readCache(): Partial<Record<UiLocale, ChangelogCacheEntry>> {
  try {
    const raw = fs.readFileSync(getCachePath(), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (isPlainRecord(parsed) && parsed['schemaVersion'] === 2) {
      const byLocale = isPlainRecord(parsed['byLocale'])
        ? parsed['byLocale']
        : {};
      const result: Partial<Record<UiLocale, ChangelogCacheEntry>> = {};
      for (const locale of ['en', 'zh-CN'] as const) {
        const entry = readCacheEntry(byLocale[locale]);
        if (entry) result[locale] = entry;
      }
      return result;
    }
    const legacy = readCacheEntry(parsed);
    if (legacy?.content) return { en: legacy };
  } catch {
    // Cache miss or corrupt — that's fine
    // キャッシュの欠落や破損は許容する。
  }
  return {};
}

function normalizeCliVersion(version: string | undefined): string | undefined {
  const trimmed = version?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^v(?=\d)/i, '');
}

/**
 * Find the changelog entry for the running CLI version. Unknown/non-semver
 * versions fall back to the newest entry so development builds keep showing
 * cached release notes.
 */
// 実行中の CLI バージョンの変更履歴を探す。未知のバージョンや
// semver に従わない開発版では、キャッシュ内の最新のリリース
// ノートを表示する。
export function findChangelogEntryForCliVersion(
  entries: readonly VersionEntry[],
  currentCliVersion: string | undefined,
): VersionEntry | undefined {
  if (entries.length === 0) {
    return undefined;
  }

  const normalizedCurrent = normalizeCliVersion(currentCliVersion);
  const current = normalizedCurrent ? valid(normalizedCurrent) : null;
  if (!current) {
    return entries[0];
  }

  return entries.find((entry) => {
    const normalizedEntry = normalizeCliVersion(entry.version);
    const entryVersion = normalizedEntry ? valid(normalizedEntry) : null;
    return entryVersion ? eq(entryVersion, current) : false;
  });
}

async function getCurrentCliVersion(): Promise<string | undefined> {
  try {
    return normalizeCliVersion(await getVersion());
  } catch (e) {
    runLogger.warn('Failed to resolve CLI version for changelog cache:', e);
    return undefined;
  }
}

function isCacheFreshForCurrentVersion(
  cached: ChangelogCacheEntry,
  currentCliVersion: string | undefined,
): boolean {
  if (Date.now() - cached.fetchedAt >= CACHE_TTL_MS) {
    return false;
  }

  if (
    currentCliVersion &&
    normalizeCliVersion(cached.cliVersion) !== currentCliVersion
  ) {
    return false;
  }

  return hasCacheEntryForVersion(cached, currentCliVersion);
}

function createCache(
  content: string,
  cliVersion: string | undefined,
): ChangelogCacheEntry {
  return {
    fetchedAt: Date.now(),
    cliVersion: normalizeCliVersion(cliVersion),
    content,
  };
}

function selectNewestCache(
  candidates: ReadonlyArray<ChangelogCacheEntry | undefined>,
): ChangelogCacheEntry | undefined {
  const existing = candidates.filter(
    (value): value is ChangelogCacheEntry => value !== undefined,
  );
  const displayable = existing.filter(isCacheDisplayable);
  return (displayable.length > 0 ? displayable : existing).sort(
    (left, right) => right.fetchedAt - left.fetchedAt,
  )[0];
}

function mergeCacheFromDisk(): void {
  const disk = readCache();
  const merged: Partial<Record<UiLocale, ChangelogCacheEntry>> = {};
  for (const locale of ['en', 'zh-CN'] as const) {
    const winner = selectNewestCache([disk[locale], cacheByLocale?.[locale]]);
    if (winner) merged[locale] = winner;
  }
  cacheByLocale = merged;
}

async function mergeAndWriteCache(
  locale: UiLocale,
  entry: ChangelogCacheEntry,
): Promise<ChangelogCacheEntry> {
  let release: (() => Promise<void>) | undefined;
  let winner = entry;
  try {
    const dir = getCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const lockTarget = path.join(dir, 'changelog.lock');
    fs.closeSync(fs.openSync(lockTarget, 'a'));
    release = await lock(lockTarget, {
      realpath: false,
      retries: { retries: 3, minTimeout: 10, maxTimeout: 50 },
    });
    const disk = readCache();
    const byLocale: Partial<Record<UiLocale, ChangelogCacheEntry>> = {};
    for (const candidateLocale of ['en', 'zh-CN'] as const) {
      const existing = selectNewestCache([
        disk[candidateLocale],
        cacheByLocale?.[candidateLocale],
      ]);
      const winnerForLocale =
        candidateLocale === locale &&
        isCacheDisplayable(entry) &&
        (!existing ||
          !isCacheDisplayable(existing) ||
          entry.fetchedAt >= existing.fetchedAt)
          ? entry
          : existing;
      if (winnerForLocale) byLocale[candidateLocale] = winnerForLocale;
    }
    winner = byLocale[locale] ?? entry;
    const cache: ChangelogCacheV2 = { schemaVersion: 2, byLocale };
    const temporaryPath = `${getCachePath()}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(cache), 'utf-8');
    fs.renameSync(temporaryPath, getCachePath());
    cacheByLocale = byLocale;
  } catch (e) {
    runLogger.warn('Failed to write changelog cache:', e);
    const existing = cacheByLocale?.[locale];
    winner =
      existing &&
      isCacheDisplayable(existing) &&
      existing.fetchedAt > entry.fetchedAt
        ? existing
        : entry;
    cacheByLocale = { ...cacheByLocale, [locale]: winner };
  } finally {
    await release?.().catch(() => {});
  }
  return winner;
}

function snapshotFromCache(
  cached: ChangelogCacheEntry | undefined,
  status: ChangelogSnapshot['status'],
): ChangelogSnapshot {
  if (!cached) {
    return {
      entries: EMPTY_ENTRIES,
      status,
    };
  }

  const entries = parseChangelog(cached.content);
  return {
    entries,
    latestVersion: entries[0]?.version,
    cliVersion: normalizeCliVersion(cached.cliVersion),
    fetchedAt: cached.fetchedAt,
    status,
  };
}

function ensureCacheLoaded(): void {
  cacheByLocale ??= readCache();
}

function selectEffectiveCache(
  locale: UiLocale,
  currentCliVersion: string | undefined = activeCliVersion,
): ChangelogCacheEntry | undefined {
  ensureCacheLoaded();
  const localized = cacheByLocale?.[locale];
  const english = cacheByLocale?.en;
  if (localized && hasCacheEntryForVersion(localized, currentCliVersion)) {
    return localized;
  }
  if (english && hasCacheEntryForVersion(english, currentCliVersion)) {
    return english;
  }
  if (localized && isCacheDisplayable(localized)) {
    return localized;
  }
  return english && isCacheDisplayable(english) ? english : undefined;
}

function isCacheDisplayable(cached: ChangelogCacheEntry): boolean {
  return parseChangelog(cached.content).some(
    (entry) => entry.content.trim().length > 0,
  );
}

function hasCacheEntryForVersion(
  cached: ChangelogCacheEntry,
  currentCliVersion: string | undefined,
): boolean {
  if (!currentCliVersion) return isCacheDisplayable(cached);
  const entries = parseChangelog(cached.content);
  const selected = findChangelogEntryForCliVersion(entries, currentCliVersion);
  return selected !== undefined && selected.content.trim().length > 0;
}

function getOrCreateSnapshot(locale: UiLocale): ChangelogSnapshot {
  let snapshot = snapshots.get(locale);
  if (!snapshot) {
    snapshot = snapshotFromCache(selectEffectiveCache(locale), 'idle');
    snapshots.set(locale, snapshot);
  }
  return snapshot;
}

function publishSnapshot(locale: UiLocale, next: ChangelogSnapshot): void {
  snapshots.set(locale, next);
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      runLogger.warn('Changelog listener failed:', error);
    }
  }
}

function setSnapshotStatus(
  locale: UiLocale,
  status: ChangelogSnapshot['status'],
): void {
  const current = getOrCreateSnapshot(locale);
  if (current.status === status) {
    return;
  }
  publishSnapshot(locale, { ...current, status });
}

// ── Fetch ──────────────────────────────────────────────────────────────────
// ── 取得 ──────────────────────────────────────────────────────────────────

export function getChangelogUrl(locale: UiLocale): string {
  return locale === 'zh-CN' ? CHANGELOG_ZH_CN_URL : CHANGELOG_URL;
}

async function doFetch(
  locale: UiLocale,
  cliVersion: string | undefined,
  url: string,
): Promise<boolean> {
  const response = await unmanagedRequest(url, undefined, {
    timeoutMs: FETCH_TIMEOUT_MS,
  });

  if (!response.ok) {
    runLogger.warn(
      `Changelog fetch failed: ${response.status} ${response.statusText}`,
    );
    setSnapshotStatus(locale, 'error');
    return false;
  }

  const text = await response.text();
  const cache = createCache(text, cliVersion);
  if (isCacheDisplayable(cache)) {
    ensureCacheLoaded();
    const winner = await mergeAndWriteCache(locale, cache);
    // Publish even when persistence fails: the current session can still use
    // the successfully fetched release notes.
    // 永続化に失敗しても、取得に成功したリリースノートは公開し、
    // 現在のセッションで使えるようにする。
    const effective = selectEffectiveCache(locale, cliVersion) ?? winner;
    publishSnapshot(locale, snapshotFromCache(effective, 'ready'));
    if (locale === 'en') {
      const chineseSnapshotCache = selectEffectiveCache('zh-CN', cliVersion);
      publishSnapshot(
        'zh-CN',
        snapshotFromCache(
          chineseSnapshotCache,
          chineseSnapshotCache ? 'ready' : 'error',
        ),
      );
    }
    runLogger.log('Changelog fetched and cached successfully');
    return true;
  } else {
    setSnapshotStatus(locale, 'error');
    return false;
  }
}

/** Resolve language-specific requests here; lower layers receive one URL only. */
// 言語別の取得先はここで決定し、下位の層には 1 つの URL だけを渡す。
export async function fetchChangelogForLocale(
  locale: UiLocale = 'en',
  getUrl: typeof getChangelogUrl = getChangelogUrl,
  force = false,
): Promise<void> {
  const request = force ? refreshChangelog : fetchChangelog;
  await request(locale, getUrl(locale));
  if (
    locale === 'zh-CN' &&
    !(
      cacheByLocale?.en &&
      hasCacheEntryForVersion(cacheByLocale.en, activeCliVersion)
    )
  ) {
    await fetchChangelog('en', getUrl('en'));
    const fallback = selectEffectiveCache(locale);
    publishSnapshot(
      locale,
      snapshotFromCache(fallback, fallback ? 'ready' : 'error'),
    );
  }
}

/** Fetch one language from the supplied URL and update its cache. */
// 指定された URL から 1 言語分の内容を取得し、そのキャッシュを更新する。
export async function fetchChangelog(
  locale: UiLocale = 'en',
  url: string = getChangelogUrl(locale),
): Promise<void> {
  return scheduleChangelogFetch(locale, false, url);
}

function scheduleChangelogFetch(
  locale: UiLocale,
  force: boolean,
  url: string,
): Promise<void> {
  const inFlight = refreshStates.get(locale);
  if (inFlight?.promise) {
    if (force && !inFlight.initialForce) {
      inFlight.forceRequested = true;
    }
    return inFlight.promise;
  }

  const state: ChangelogRefreshState = {
    initialForce: force,
    forceRequested: false,
  };
  const task = (async () => {
    let initialFailed = false;
    let initialError: unknown;
    try {
      try {
        await fetchChangelogInternal(locale, force, url);
      } catch (error) {
        initialFailed = true;
        initialError = error;
      }
      if (!force && state.forceRequested) {
        await fetchChangelogInternal(locale, true, url);
      }
      if (initialFailed) {
        throw initialError;
      }
    } finally {
      if (refreshStates.get(locale) === state) {
        refreshStates.delete(locale);
      }
    }
  })();
  state.promise = task;
  refreshStates.set(locale, state);
  return task;
}

async function fetchChangelogInternal(
  locale: UiLocale,
  force: boolean,
  url: string,
): Promise<void> {
  const currentCliVersion = await getCurrentCliVersion();
  activeCliVersion = currentCliVersion;
  mergeCacheFromDisk();
  const cached = cacheByLocale?.[locale];
  if (
    !force &&
    cached &&
    isCacheFreshForCurrentVersion(cached, currentCliVersion)
  ) {
    // Keep the process snapshot aligned with the persisted cache in case
    // another process refreshed it after this process first read the file.
    // 最初のファイル読み込み後に他のプロセスが更新した場合も、
    // プロセス内の状態を保存済みのキャッシュに合わせる。
    const effective = selectEffectiveCache(locale, currentCliVersion);
    publishSnapshot(locale, snapshotFromCache(effective, 'ready'));
    runLogger.log('Changelog cache is still fresh, skipping fetch');
    return;
  }

  const effective = selectEffectiveCache(locale, currentCliVersion);
  publishSnapshot(locale, snapshotFromCache(effective, 'refreshing'));
  let fetchSucceeded = false;
  try {
    fetchSucceeded = await doFetch(locale, currentCliVersion, url);
  } catch (e) {
    setSnapshotStatus(locale, 'error');
    runLogger.warn('Changelog fetch error:', e);
  }
  if (!fetchSucceeded) {
    const fallback = selectEffectiveCache(locale, currentCliVersion);
    publishSnapshot(
      locale,
      snapshotFromCache(fallback, fallback ? 'ready' : 'error'),
    );
  }
}

/**
 * Force-refresh the changelog cache, bypassing the TTL check.
 * Called after a successful auto-update so the user sees the new release notes
 * immediately without waiting for the 4-hour cache to expire.
 */
// TTL の確認を省略し、変更履歴のキャッシュを強制的に更新する。
// 自動更新が成功した直後に呼ぶ。利用者はキャッシュの有効期限で
// ある 4 時間を待たず、新しいリリースノートを読める。
export async function refreshChangelog(
  locale: UiLocale = 'en',
  url: string = getChangelogUrl(locale),
): Promise<void> {
  return scheduleChangelogFetch(locale, true, url);
}

// ── Parser ─────────────────────────────────────────────────────────────────
// ── 解析 ─────────────────────────────────────────────────────────────────

/**
 * Parse changelog markdown into version entries.
 *
 * The expected format is:
 * ```
 * ## CLI 0.3.0
 * ... content ...
 *
 * ## CLI 0.2.1
 * ... content ...
 * ```
 *
 * Version sections are identified by their CLI heading.
 */
// 変更履歴の Markdown を解析し、バージョン別のエントリーに分ける。
// 想定する形式は次のとおり。
// 各バージョンの節は、CLI の見出しで識別する。
export function parseChangelog(content: string): VersionEntry[] {
  const entries: VersionEntry[] = [];
  const lines = content.split(/\r?\n/);

  let currentVersion: string | null = null;
  let currentContent: string[] = [];

  for (const line of lines) {
    if (line.startsWith('## CLI ')) {
      // Save the previous version entry
      // 直前のバージョンのエントリーを保存する。
      if (currentVersion !== null) {
        entries.push({
          version: currentVersion,
          content: currentContent.join('\n').trim(),
        });
        currentContent = [];
      }
      currentVersion = line.slice('## CLI '.length).trim();
    } else if (currentVersion !== null) {
      currentContent.push(line);
    }
  }

  // Don't forget the last version entry
  // 末尾のバージョンのエントリーも保存する。
  if (currentVersion !== null) {
    entries.push({
      version: currentVersion,
      content: currentContent.join('\n').trim(),
    });
  }

  return entries;
}

// ── Public API ─────────────────────────────────────────────────────────────
// ── 公開 API ─────────────────────────────────────────────────────────────

/**
 * Subscribe to changelog changes in the current process.
 */
// 現在のプロセス内で変更履歴の更新を購読する。
export function subscribeChangelog(listener: ChangelogListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Return the referentially stable changelog snapshot for React consumers. */
// React から参照できる変更履歴のスナップショットを返す。内容が変わらない限り、同じオブジェクトを返す。
export function getChangelogSnapshot(
  locale: UiLocale = 'en',
): ChangelogSnapshot {
  return getOrCreateSnapshot(locale);
}

/**
 * Load version entries from the current process snapshot.
 * Returns an empty array if no cache exists yet.
 */
// 現在のプロセスのスナップショットから、バージョンごとのエントリーを読む。
// キャッシュがまだなければ空の配列を返す。
export function loadCachedVersionEntries(): VersionEntry[] {
  return [...getChangelogSnapshot('en').entries];
}

/** Reset module state between tests that use different cache directories. */
// 異なるキャッシュディレクトリを使うテストの間で、モジュールの状態を初期化する。
export function _resetChangelogSnapshotForTest(): void {
  cacheByLocale = undefined;
  snapshots.clear();
  refreshStates.clear();
  listeners.clear();
  activeCliVersion = undefined;
}
