/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni のローカル保存領域（.qwen/omni 配下）に対する
// 起動時リカバリ（掃除と整合性チェック）を行う runStartupRecoveryOnce() を提供する。
// クラッシュで残った一時ファイル・ステージング・ダウンロード途中ファイル（.part）の削除、
// 隔離領域（quarantine）の期限/容量管理、オブジェクトのハッシュ抜き取り検査を行う。
// 呼び出し元: omni/index.ts（omni パイプラインに初めて触れたときに 1 回だけ実行）。
// STAGING_GRACE_MS は policy/config.ts がツールのタイムアウト上限の検証に使う。
// セキュリティ上の要点: 削除を伴うため、シンボリックリンクを辿らない（lstat で判定する）
// ことで、.qwen/omni の外のファイルを消してしまう攻撃を防いでいる。

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { OmniObjectStore } from './storage.js';
import type { OmniUploadCache } from './upload-cache.js';
import type { OmniDegradationCache } from './policy/degradation-cache.js';

const debugLogger = createDebugLogger('omni:recovery');

/** How long crash-orphaned `downloads/*.part` files are retained before
 * the sweep removes them. Nothing ever resumes a .part — staging names
 * are random per attempt and there is no Range/resume logic — so this is
 * purely a debugging window for inspecting what an interrupted download
 * left behind (storage design §6.1).
 * （クラッシュで孤立した `downloads/*.part` ファイルを、掃除で削除するまで保持する期間。
 * .part が再開されることは一切ない — ステージング名は試行ごとにランダムで、Range/レジューム
 * のロジックも無い — ので、これは純粋に、中断されたダウンロードが何を残したかを調べるための
 * デバッグ用の猶予期間である（ストレージ設計 §6.1）。） */
const PART_RETENTION_MS = 48 * 3600_000;
/** Sampled integrity verification budget per recovery run. （リカバリ 1 回あたりの抜き取り整合性検査の件数） */
const SAMPLE_VERIFY_LIMIT = 3;
/** Skip sampled verification for objects above this size — the scan runs
 * inline before the session's first delivery, and hashing multi-GiB
 * videos there would stall the user for the sake of hygiene.
 * （このサイズを超えるオブジェクトは抜き取り検査をスキップする — 検査はセッション最初の
 * 配信の前にインラインで走るので、そこで数 GiB の動画をハッシュすると、単なる衛生管理の
 * ためにユーザーを待たせてしまう。） */
const SAMPLE_VERIFY_MAX_BYTES = 64 * 1024 * 1024;
/** Grace window for promotion temp files: a .tmp younger than this may
 * belong to a promotion in flight in ANOTHER process — deleting it would
 * fail that process's rename. Older survivors are crash leftovers.
 * （昇格（promotion）用一時ファイルの猶予期間: これより新しい .tmp は「別プロセス」で
 * 進行中の昇格に属している可能性がある — 削除するとそのプロセスの rename が失敗する。
 * これより古い残存物はクラッシュの残骸。） */
const TMP_GRACE_MS = 3600_000;
/** Grace window for staging entries, for the same multi-process reason:
 * a second CLI process starting while another is mid-transcode must not
 * delete the live invocation's work directory out from under its tool.
 * One hour comfortably exceeds the 10-minute default policy-tool timeout
 * (a directory's mtime is set at creation), so anything older is a crash
 * leftover, not an in-flight run. Exported so config validation can cap
 * `policyTools.<tool>.runtime.timeoutMs` below it — a timeout the sweep
 * could outrun would let a live invocation's staging be deleted.
 * （ステージングエントリの猶予期間。同じくマルチプロセスのための理由: 別のプロセスが
 * トランスコード中に 2 つ目の CLI プロセスが起動しても、実行中の呼び出しの作業ディレクトリを
 * そのツールの足元から削除してはならない。1 時間は既定のポリシーツールタイムアウト 10 分を
 * 十分に上回る（ディレクトリの mtime は作成時に設定される）ので、それより古いものは
 * 実行中ではなくクラッシュの残骸である。設定検証が `policyTools.<tool>.runtime.timeoutMs` を
 * これ未満に制限できるようエクスポートしている — 掃除が追い越せるようなタイムアウトだと、
 * 実行中の呼び出しのステージングが削除されてしまうため。） */
export const STAGING_GRACE_MS = 3600_000;
/** Default retention for quarantined invocations (storage design §7). （隔離された呼び出しの既定保持期間（ストレージ設計 §7）） */
const QUARANTINE_RETENTION_DAYS = 7;
/** Default size budget for the quarantine area (storage design §7). （隔離領域の既定サイズ予算（ストレージ設計 §7）） */
const QUARANTINE_MAX_BYTES = 5 * 1024 * 1024 * 1024;

/** Tunables for {@link runStartupRecoveryOnce}; production callers use
 * the defaults, tests inject small values.
 * （{@link runStartupRecoveryOnce} の調整項目。本番の呼び出し元は既定値を使い、テストは小さな値を注入する。） */
export interface StartupRecoveryOptions {
  sampleVerifyLimit?: number;
  sampleVerifyMaxBytes?: number;
  /** Quarantined invocations older than this are removed. （これより古い隔離済み呼び出しは削除される） */
  quarantineRetentionDays?: number;
  /** Above this total size, quarantined invocations are removed
   * oldest-first until the area fits.
   * （合計サイズがこれを超えると、収まるまで古い順に隔離済み呼び出しを削除する。） */
  quarantineMaxBytes?: number;
  /** When set, corrupt-object deletion also cascades into the
   * degradation cache (both as source and as derivative), keeping
   * `policy-cache.json` free of entries that can never be served
   * again.
   * （設定されている場合、破損オブジェクトの削除を劣化キャッシュにも連鎖させ（元としても
   * 派生物としても）、二度と提供できないエントリが `policy-cache.json` に残らないようにする。） */
  degradationCache?: OmniDegradationCache;
}

/** One latch per omni root: distinct stores in one process (multi-project
 * setups, tests) each get their own scan instead of the first root's scan
 * suppressing all others.
 * （omni ルートごとに 1 つのラッチ: 1 プロセス内の別々のストア（マルチプロジェクト構成、
 * テスト）がそれぞれ独自に検査を受けられるようにし、最初のルートの検査が他をすべて
 * 抑止してしまうことを防ぐ。）
 * 【補足】キー=ルートディレクトリ、値=検査の Promise。同じ Promise を返すことで、
 * 並行して呼ばれても検査は 1 回だけ走り、全員がその完了を await できる（シングルフライト）。 */
const recoveryOnce = new Map<string, Promise<void>>();

/** Test-only: allow re-running recovery within one process. （テスト専用: 1 プロセス内でリカバリを再実行できるようにする） */
export function resetRecoveryLatchForTests(): void {
  recoveryOnce.clear();
}

/**
 * True only for a REAL directory (lstat, so a symlink to a directory is
 * rejected). Recovery deletes files under the paths it traverses, so every
 * directory it descends into — downloads/, the objects root, and each
 * shard — must be a genuine directory inside the omni root: a symlinked
 * intermediate directory would redirect readdir+rm at arbitrary paths
 * outside `.qwen/omni`. The store's own symlink guard (putFile) runs later
 * and does not protect this pre-delivery scan.
 *
 * 日本語
 * 「本物の」ディレクトリのときだけ true（lstat を使うので、ディレクトリへのシンボリックリンクは
 * 拒否される）。リカバリは辿ったパス配下のファイルを削除するので、降りていくすべての
 * ディレクトリ — downloads/、objects ルート、各シャード — は omni ルート内の正真正銘の
 * ディレクトリでなければならない: 途中のディレクトリがシンボリックリンクだと、readdir+rm が
 * `.qwen/omni` の外の任意のパスに向けられてしまう。ストア自身のシンボリックリンク防御
 * （putFile）は後で動くもので、この配信前の検査は守らない。
 * 【補足】stat はリンクを辿るが、lstat はリンク自体の情報を返す。
 */
async function isRealDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.lstat(p)).isDirectory();
  } catch {
    return false;
  }
}

// 【補足】downloads/ 内の、保持期間（48 時間）を過ぎた .part ファイルを削除する。
async function sweepDownloads(downloadsDir: string): Promise<void> {
  if (!(await isRealDirectory(downloadsDir))) return;
  let names: string[];
  try {
    names = await fs.readdir(downloadsDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - PART_RETENTION_MS;
  for (const name of names) {
    if (!name.endsWith('.part')) continue;
    const p = path.join(downloadsDir, name);
    try {
      const st = await fs.lstat(p);
      if (!st.isFile()) continue;
      if (st.mtimeMs < cutoff) {
        await fs.rm(p, { force: true });
        debugLogger.debug(`recovery: removed expired download ${name}`);
      }
    } catch {
      // Best-effort sweep.
      // ベストエフォートの掃除（失敗しても無視）。
    }
  }
}

/**
 * Delete crash-orphaned entries under `staging/`. Staging entries belong
 * to policy invocations that never committed (a successful commit deletes
 * its own staging directory first), so anything past the grace window is
 * garbage (storage design §6.1). Entries YOUNGER than the grace window
 * are kept: they may be a concurrent process's live invocation, and its
 * own commit/quarantine path cleans them up. The staging root itself must
 * be a real directory — a symlinked root would redirect the recursive
 * deletes outside the omni root.
 *
 * 日本語
 * `staging/` 配下のクラッシュで孤立したエントリを削除する。ステージングエントリは
 * コミットされなかったポリシー呼び出しに属する（コミット成功時は自分のステージング
 * ディレクトリを先に削除する）ので、猶予期間を過ぎたものはすべてゴミ（ストレージ設計 §6.1）。
 * 猶予期間より「新しい」エントリは残す: 並行して動く別プロセスの実行中の呼び出しかも
 * しれず、そのプロセス自身のコミット/隔離の経路で片付けられるため。ステージングのルート
 * 自体も本物のディレクトリでなければならない — シンボリックリンクのルートだと、再帰削除が
 * omni ルートの外に向けられてしまう。
 */
async function sweepStaging(stagingDir: string): Promise<void> {
  if (!(await isRealDirectory(stagingDir))) return;
  let names: string[];
  try {
    names = await fs.readdir(stagingDir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = path.join(stagingDir, name);
    try {
      const st = await fs.lstat(p);
      // A young REAL entry may belong to an in-flight invocation in
      // another process; symlinks are never live invocations (staging
      // dirs are created with mkdir) and are removed regardless of age
      // (rm on a symlink removes the link itself without following it,
      // so no containment check is needed per entry).
      // 新しい「本物の」エントリは別プロセスで進行中の呼び出しに属している可能性がある。
      // シンボリックリンクは決して実行中の呼び出しではない（ステージングディレクトリは mkdir で
      // 作られる）ので、経過時間に関係なく削除する（シンボリックリンクへの rm はリンクを
      // 辿らずリンク自体を消すので、エントリごとの封じ込めチェックは不要）。
      if (!st.isSymbolicLink() && Date.now() - st.mtimeMs < STAGING_GRACE_MS) {
        continue;
      }
      await fs.rm(p, { recursive: true, force: true });
      debugLogger.debug(`recovery: removed uncommitted staging ${name}`);
    } catch {
      // Best-effort sweep.
      // ベストエフォートの掃除。
    }
  }
}

/** Recursively sum the sizes of regular files under a REAL directory,
 * never following symlinks (neither directory nor file entries).
 * （本物のディレクトリ配下の通常ファイルのサイズを再帰的に合計する。シンボリックリンクは
 * （ディレクトリでもファイルでも）決して辿らない。） */
async function directorySizeBytes(dir: string): Promise<number> {
  let total = 0;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return total;
  }
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      const st = await fs.lstat(p);
      if (st.isFile()) {
        total += st.size;
      } else if (st.isDirectory()) {
        total += await directorySizeBytes(p);
      }
    } catch {
      // Unreadable entry contributes nothing.
      // 読めないエントリは合計に加えない。
    }
  }
  return total;
}

/**
 * Enforce the quarantine retention window and size budget (storage design
 * §4.4/§6.1): entries older than `retentionMs` are removed; if the
 * remainder still exceeds `maxBytes`, the oldest entries are removed
 * first until the area fits. Only REAL directories are treated as
 * quarantine entries — symlinks are never traversed, sized, or deleted.
 *
 * 日本語
 * 隔離領域の保持期間とサイズ予算を適用する（ストレージ設計 §4.4/§6.1）: `retentionMs` より
 * 古いエントリは削除し、残りがまだ `maxBytes` を超えるなら、収まるまで古いものから削除する。
 * 本物のディレクトリだけを隔離エントリとして扱う — シンボリックリンクは辿らず、サイズも
 * 数えず、削除もしない。
 * 【補足】2 段階: (1) 期限切れを削除しつつ残りのサイズを集計、(2) 予算超過なら mtime 昇順に
 * ソートして古い順に削除（LRU 的な追い出し）。
 */
async function sweepQuarantine(
  quarantineDir: string,
  retentionMs: number,
  maxBytes: number,
): Promise<void> {
  if (!(await isRealDirectory(quarantineDir))) return;
  let names: string[];
  try {
    names = await fs.readdir(quarantineDir);
  } catch {
    return;
  }
  const entries: Array<{ name: string; mtimeMs: number; sizeBytes: number }> =
    [];
  const cutoff = Date.now() - retentionMs;
  for (const name of names) {
    const p = path.join(quarantineDir, name);
    if (!(await isRealDirectory(p))) continue;
    try {
      const st = await fs.lstat(p);
      if (st.mtimeMs < cutoff) {
        await fs.rm(p, { recursive: true, force: true });
        debugLogger.debug(`recovery: removed expired quarantine ${name}`);
        continue;
      }
      entries.push({
        name,
        mtimeMs: st.mtimeMs,
        sizeBytes: await directorySizeBytes(p),
      });
    } catch {
      // Best-effort sweep.
      // ベストエフォートの掃除。
    }
  }
  let total = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
  if (total <= maxBytes) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of entries) {
    if (total <= maxBytes) break;
    try {
      await fs.rm(path.join(quarantineDir, entry.name), {
        recursive: true,
        force: true,
      });
      total -= entry.sizeBytes;
      debugLogger.debug(
        `recovery: removed quarantine ${entry.name} (over size budget)`,
      );
    } catch {
      // Best-effort sweep.
      // ベストエフォートの掃除。
    }
  }
}

// 【補足】objects/<shard>/ 内に残った昇格用一時ファイル（.tmp-*）のうち、猶予期間（1 時間）を
// 過ぎたものを削除する。storage.ts の putFile() は一時ファイルに書いてから rename で確定する。
async function sweepTmpFiles(objectsDir: string): Promise<void> {
  if (!(await isRealDirectory(objectsDir))) return;
  let shards: string[];
  try {
    shards = await fs.readdir(objectsDir);
  } catch {
    return;
  }
  for (const shard of shards) {
    const shardDir = path.join(objectsDir, shard);
    if (!(await isRealDirectory(shardDir))) continue;
    let names: string[];
    try {
      names = await fs.readdir(shardDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('.tmp-')) continue;
      const p = path.join(shardDir, name);
      try {
        // Same-process writers clean up on every soft failure, so an old
        // survivor means a crash — but a YOUNG .tmp may be another
        // process's in-flight promotion; deleting it would fail that
        // rename. Grace window keeps the sweep multi-process safe.
        // 同一プロセスの書き込み側はソフトな失敗のたびに後始末するので、古い残存物は
        // クラッシュを意味する — ただし「新しい」.tmp は別プロセスで進行中の昇格かもしれず、
        // 削除するとその rename が失敗する。猶予期間により掃除をマルチプロセス安全にしている。
        const st = await fs.lstat(p);
        if (Date.now() - st.mtimeMs < TMP_GRACE_MS) continue;
        await fs.rm(p, { force: true });
        debugLogger.debug(`recovery: removed orphan temp ${shard}/${name}`);
      } catch {
        // Best-effort sweep.
        // ベストエフォートの掃除。
      }
    }
  }
}

// 【補足】オブジェクトの一部を抜き取り、ファイル名（= 内容の sha256）と実際のハッシュを照合する。
// 不一致（破損）なら削除し、アップロードキャッシュと劣化キャッシュのエントリも連鎖削除する。
async function sampleVerifyObjects(
  objectsDir: string,
  uploadCache: OmniUploadCache | undefined,
  degradationCache: OmniDegradationCache | undefined,
  limit: number,
  maxBytes: number,
): Promise<void> {
  const candidates: string[] = [];
  if (!(await isRealDirectory(objectsDir))) return;
  let shards: string[];
  try {
    shards = await fs.readdir(objectsDir);
  } catch {
    return;
  }
  for (const shard of shards) {
    // Symlinked shard = redirection outside the store; skip it entirely so
    // its "candidates" (external files!) never enter the sample pool.
    // シンボリックリンクのシャード = ストア外へのリダイレクト。その「候補」（外部ファイル！）が
    // 抜き取り対象に入らないよう、丸ごとスキップする。
    if (!(await isRealDirectory(path.join(objectsDir, shard)))) continue;
    let names: string[] = [];
    try {
      names = await fs.readdir(path.join(objectsDir, shard));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('.')) candidates.push(path.join(shard, name));
    }
  }
  if (candidates.length === 0 || limit <= 0) return;
  // Day-seeded stride sampling over a SORTED candidate list (readdir order
  // is filesystem-dependent): pick (seed + k*stride) % N so coverage
  // rotates across days and wraps — a filter+slice would leave a
  // permanent blind spot at the tail. Cheap corruption detection, not an
  // audit.
  // 「ソート済み」の候補リスト（readdir の順序はファイルシステム依存）に対し、日付をシードに
  // した等間隔抽出を行う: (seed + k*stride) % N を選ぶので、検査範囲は日ごとにずれて一周する
  // — filter+slice だと末尾に永久的な死角ができてしまう。安価な破損検出であって監査ではない。
  // 【補足】例: N=10, limit=3 → stride=3。seed（経過日数 % 10）が 0 の日は 0,3,6、1 の日は 1,4,7 を検査。
  candidates.sort();
  const n = candidates.length;
  const stride = Math.max(1, Math.floor(n / limit));
  const seed = Math.floor(Date.now() / 86_400_000) % n;
  const picked = new Set<number>();
  for (let k = 0; k < limit && picked.size < n; k++) {
    picked.add((seed + k * stride) % n);
  }
  for (const i of picked) {
    const rel = candidates[i]!;
    const full = path.join(objectsDir, rel);
    const expected = path.basename(rel).split('.')[0]!;
    try {
      const st = await fs.lstat(full);
      // Only regular files are store objects: a symlinked candidate would
      // make the hash read — and the mismatch-delete below act on — a file
      // outside the omni root. (rm on the symlink itself would only unlink
      // the link, but the hash must not read external content either.)
      // 通常ファイルだけがストアのオブジェクト: シンボリックリンクの候補だと、ハッシュ計算の
      // 読み込み — と下の不一致時の削除 — が omni ルート外のファイルに作用してしまう。
      // （シンボリックリンクへの rm はリンクを外すだけだが、ハッシュ計算で外部の内容を読む
      // こと自体も避けなければならない。）
      if (!st.isFile()) continue;
      if (st.size > maxBytes) continue;
      const hash = createHash('sha256');
      await pipeline(createReadStream(full), hash);
      if (hash.digest('hex') !== expected) {
        await fs.rm(full, { force: true });
        await uploadCache?.removeBySha256(expected);
        // The corrupt object may have been a policy SOURCE (its cached
        // derivatives can never be re-verified against it) or a policy
        // DERIVATIVE (entries pointing at it can never be served) —
        // cascade both directions so policy-cache.json does not
        // accumulate orphans.
        // 破損オブジェクトはポリシーの「元」（そのキャッシュ済み派生物はもう元と照合できない）
        // だったかもしれないし、ポリシーの「派生物」（それを指すエントリは二度と提供できない）
        // だったかもしれない — policy-cache.json に孤児が溜まらないよう両方向に連鎖削除する。
        await degradationCache?.removeByOriginalSha256(expected);
        await degradationCache?.removeByDegradedSha256(expected);
        debugLogger.debug(
          `recovery: removed corrupt object ${rel} (hash mismatch)`,
        );
      }
    } catch {
      // Unreadable object: leave it; the read path fails closed anyway.
      // 読めないオブジェクトはそのまま残す。読み取り経路はどのみちフェイルクローズする。
    }
  }
}

/**
 * One-time-per-process-per-root recovery scan (storage design §6.1), run
 * lazily the first time the omni pipeline is touched — zero cost when
 * omni is unused.
 *
 * 1. staging entries older than the multi-process grace window are
 *    deleted — they belong to policy invocations that never committed;
 *    younger entries may be another process's live run (storage design
 *    §6.1);
 * 2. crash-orphaned `downloads/*.part` older than the 48h debugging
 *    retention window are removed;
 * 3. `quarantine/` is trimmed to its retention window and size budget
 *    (oldest-first once over budget);
 * 4. `objects/…/.tmp-*` promotion orphans are removed (crash leftovers);
 * 5. a small sample of objects is hash-verified; corrupt objects are
 *    deleted with their upload-cache and degradation-cache entries
 *    cascaded.
 *
 * Never throws: recovery is hygiene, not a gate. That covers the latch
 * key lookup too — a store whose getOmniRootDir() throws yields a
 * resolved promise and does not poison the latch for later calls.
 *
 * 日本語
 * プロセスごと・ルートごとに 1 回だけのリカバリ検査（ストレージ設計 §6.1）。omni
 * パイプラインに初めて触れたときに遅延実行される — omni を使わなければコストはゼロ。
 *
 * 1. マルチプロセス用の猶予期間より古いステージングエントリを削除する — コミットされなかった
 *    ポリシー呼び出しのもの。新しいエントリは別プロセスの実行中のものかもしれない
 *    （ストレージ設計 §6.1）;
 * 2. 48 時間のデバッグ用保持期間を過ぎた、クラッシュで孤立した `downloads/*.part` を削除する;
 * 3. `quarantine/` を保持期間とサイズ予算に収まるよう削る（予算超過時は古い順）;
 * 4. `objects/…/.tmp-*` の昇格の孤児（クラッシュの残骸）を削除する;
 * 5. オブジェクトの小さな標本をハッシュ検証する。破損オブジェクトは削除し、
 *    アップロードキャッシュと劣化キャッシュのエントリも連鎖削除する。
 *
 * 決して例外を投げない: リカバリは衛生管理であってゲートではない。ラッチのキー取得も
 * 同様 — getOmniRootDir() が例外を投げるストアでも resolve 済みの Promise を返し、
 * 以降の呼び出しのためのラッチを汚染しない。
 */
export function runStartupRecoveryOnce(
  store: OmniObjectStore,
  uploadCache?: OmniUploadCache,
  options?: StartupRecoveryOptions,
): Promise<void> {
  let root: string;
  try {
    root = store.getOmniRootDir();
  } catch (err) {
    debugLogger.debug(
      `recovery scan failed (ignored): ${err instanceof Error ? err.message : err}`,
    );
    return Promise.resolve();
  }
  let scan = recoveryOnce.get(root);
  if (!scan) {
    scan = (async () => {
      // The per-directory guards below lstat only the FINAL path component
      // of each directory they enter — every intermediate component is
      // still followed. Verify the shared prefix chain up front: a symlink
      // planted at the omni root itself, or at the `objects/` level above
      // `objects/sha256`, would otherwise redirect every sweep outside the
      // managed tree. (An absent directory fails the check too, which is
      // fine — there is nothing to sweep beneath it.)
      // 下の各ディレクトリ用ガードは、入っていく各ディレクトリの「最後の」パス要素だけを
      // lstat する — 途中の要素はすべてリンクが辿られる。そこで共通の接頭辞チェーンを先に
      // 検証する: omni ルート自体、あるいは `objects/sha256` の上の `objects/` 階層に
      // シンボリックリンクが仕込まれていると、すべての掃除が管理ツリーの外へ向けられてしまう。
      // （ディレクトリが存在しない場合もチェックに落ちるが、それで問題ない — その下に
      // 掃除するものは無いため。）
      // 【補足】`(async () => { ... })()` は即時実行の async 関数（IIFE）。その Promise に
      // .catch を付けて例外を握りつぶし、Map に格納する。
      if (!(await isRealDirectory(root))) return;
      await sweepStaging(path.join(root, 'staging'));
      await sweepDownloads(path.join(root, 'downloads'));
      await sweepQuarantine(
        path.join(root, 'quarantine'),
        (options?.quarantineRetentionDays ?? QUARANTINE_RETENTION_DAYS) *
          86_400_000,
        options?.quarantineMaxBytes ?? QUARANTINE_MAX_BYTES,
      );
      if (!(await isRealDirectory(path.join(root, 'objects')))) return;
      await sweepTmpFiles(store.getObjectsDir());
      await sampleVerifyObjects(
        store.getObjectsDir(),
        uploadCache,
        options?.degradationCache,
        options?.sampleVerifyLimit ?? SAMPLE_VERIFY_LIMIT,
        options?.sampleVerifyMaxBytes ?? SAMPLE_VERIFY_MAX_BYTES,
      );
    })().catch((err) => {
      debugLogger.debug(
        `recovery scan failed (ignored): ${err instanceof Error ? err.message : err}`,
      );
    });
    recoveryOnce.set(root, scan);
  }
  return scan;
}
