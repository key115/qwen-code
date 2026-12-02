/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni が持つ永続 JSON キャッシュ（upload-cache.json、policy-cache.json）
// の共通基盤。ファイル単位の直列化、アトミック書き込み、破損ファイルの退避と再生成を担う。
// 主な利用元:
//   - packages/core/src/omni/upload-cache.ts（アップロード済み URL のキャッシュ）
//   - packages/core/src/omni/policy/degradation-cache.ts（縮小・変換結果のキャッシュ）
//   - packages/core/src/services/media-memory/store.ts（serializeFileOperation のみ利用）
// エントリの意味（キー、TTL、無効化）は各キャッシュ側の責務で、このファイルは関知しない。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger, type DebugLogger } from '../utils/debugLogger.js';

/** Per-cache-file operation serializer: cache instances are constructed
 * per use site, and safe-tool batches run deliveries concurrently in one
 * process — unserialized load-modify-save would drop entries. Module
 * scope is deliberate: two instances on the same file must share the
 * chain. Cross-process writes remain last-writer-wins (documented).
 * Exported for other omni-owned JSON documents with the same
 * load-modify-save discipline (media-memory store). */
// キャッシュファイル単位の操作直列化器。キャッシュのインスタンスは利用箇所ごとに生成され、
// 安全なツールのバッチは 1 プロセス内で配信を並行実行する。直列化しない読み込み→変更→保存は
// エントリを取りこぼす。モジュールスコープなのは意図的で、同じファイルに対する 2 つのインスタンスは
// 同じチェーンを共有しなければならない。プロセス間の書き込みは「最後に書いたものが勝つ」まま（文書化済み）。
// 同じ読み込み→変更→保存の規律を持つ他の omni 管理 JSON 文書（media-memory ストア）向けに export している。
const fileOps = new Map<string, Promise<unknown>>();

// 【補足】Promise チェーンによる簡易ミューテックス（キー＝ファイルパス）。Java の
// synchronized / ReentrantLock の代わりに、「直前の操作の Promise の後ろに次の操作をつなぐ」ことで
// 同一キーの処理を 1 つずつ順番に実行する。手順:
//   1. 現在の末尾（prev）を取得（無ければ解決済み Promise）。
//   2. prev が成功しても失敗しても fn を実行する（then(fn, fn)）。前の操作の失敗に巻き込まれないため。
//   3. run の成否を握りつぶした settled を新しい末尾として登録（後続が reject を受け取らないように）。
//   4. settled 完了時、自分がまだ末尾ならマップから削除（メモリリーク防止）。
// 呼び出し元には run（fn の結果そのもの）を返すので、エラーは呼び出し元に伝わる。
export function serializeFileOperation<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = fileOps.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run.then(
    () => {},
    () => {},
  );
  fileOps.set(key, settled);
  void settled.then(() => {
    // Drop the tail once it settles — otherwise the map grows with every
    // distinct cache file touched over the process lifetime. Only delete
    // when OUR promise is still the tail: a later op may have chained on.
    // 完了したら末尾を削除する。そうしないと、プロセスの生存期間中に触れた個別のキャッシュファイル
    // ごとにマップが増え続ける。自分の Promise がまだ末尾である場合のみ削除する
    // （後続の操作がつながっている可能性があるため）。
    if (fileOps.get(key) === settled) fileOps.delete(key);
  });
  return run;
}

/** Keep at most this many `.corrupt-*` backups (newest wins): a crash
 * loop over a corrupt file must not litter the directory without bound. */
// `.corrupt-*` バックアップは最大この数だけ保持する（新しいものを残す）。破損ファイルを
// 原因とするクラッシュループでディレクトリが際限なく散らからないようにするため。
const MAX_CORRUPT_BACKUPS = 2;

// 【補足】ディスク上の JSON の形。`version: 1` はリテラル型で、将来形式を変えたときの判別に使う。
interface CacheFileShape<TEntry> {
  version: 1;
  entries: Record<string, TEntry>;
}

/**
 * Shared mechanics for omni's persistent JSON entry caches
 * (`upload-cache.json`, `policy-cache.json`): one flat
 * `{ version: 1, entries: {} }` file with
 *
 * - per-file serialized load-modify-save (in-process),
 * - atomic writes via `atomicWriteFile` (tmp + rename, `noFollow`; 0600
 *   forced on every save, 0700 dir),
 * - corrupt files backed up as `.corrupt-<ts>` (newest
 *   {@link MAX_CORRUPT_BACKUPS} kept) and rebuilt empty — never fatal,
 * - unreadable-but-existing files (EACCES, EMFILE, …) making the current
 *   operation a no-op instead of an empty rebuild: a transient read
 *   failure must never lead to a save that wipes every persisted entry.
 *
 * Entry semantics (keys, TTLs, invalidation) stay in the owning cache.
 *
 * 日本語
 * omni の永続 JSON エントリキャッシュ（`upload-cache.json`、`policy-cache.json`）の共通処理。
 * フラットな `{ version: 1, entries: {} }` 形式の 1 ファイルで、以下を提供する:
 *
 * - ファイル単位で直列化された読み込み→変更→保存（プロセス内）。
 * - `atomicWriteFile` によるアトミック書き込み（一時ファイル＋rename、`noFollow`。保存のたびに
 *   0600 を強制、ディレクトリは 0700）。
 * - 破損ファイルは `.corrupt-<ts>` として退避し（最新 {@link MAX_CORRUPT_BACKUPS} 個を保持）、
 *   空で作り直す。決して致命的エラーにしない。
 * - 存在するが読めないファイル（EACCES、EMFILE など）の場合は、空で作り直すのではなく
 *   その操作を何もしない（no-op）。一時的な読み込み失敗が、永続化済みエントリをすべて消す
 *   保存につながってはならない。
 *
 * エントリの意味（キー、TTL、無効化）は所有するキャッシュ側に置く。
 * 【補足】TEntry はジェネリクスの型パラメーター（Java の `<T>` と同様）。
 */
export class OmniJsonCacheFile<TEntry> {
  private readonly debugLogger: DebugLogger;

  // 【補足】`readonly filePath` のようにコンストラクタ引数に修飾子を付けると、同名の
  // フィールド宣言と代入を自動で行う（TS のパラメータープロパティ）。debugChannel はログのチャネル名。
  constructor(
    readonly filePath: string,
    debugChannel: string,
  ) {
    this.debugLogger = createDebugLogger(debugChannel);
  }

  /**
   * Run one serialized operation against the entry map. `fn` returns the
   * operation result plus whether it changed the map (triggering an
   * atomic save). When the file exists but cannot be read,
   * `unreadableResult` is returned and nothing is saved.
   *
   * 日本語
   * エントリマップに対して直列化された操作を 1 つ実行する。`fn` は操作結果と、マップを変更したか
   * どうか（変更したならアトミック保存が走る）を返す。ファイルが存在するが読めない場合は
   * `unreadableResult` を返し、何も保存しない。
   * 【補足】fn は同期・非同期どちらでもよい（戻り値型が値と Promise のユニオン型）。
   * entries は参照渡しなので、fn 内で直接書き換えて changed: true を返す使い方をする。
   */
  async access<R>(
    unreadableResult: R,
    fn: (
      entries: Record<string, TEntry>,
    ) =>
      | { result: R; changed?: boolean }
      | Promise<{ result: R; changed?: boolean }>,
  ): Promise<R> {
    return serializeFileOperation(this.filePath, async () => {
      const data = await this.load();
      if (!data) return unreadableResult;
      const { result, changed } = await fn(data.entries);
      if (changed) await this.save(data);
      return result;
    });
  }

  /**
   * Load the cache file. Returns null when the file exists but could not
   * be read (EACCES, EMFILE, …): the caller must skip its operation for
   * this call — proceeding with an empty snapshot and later saving it
   * would overwrite N valid entries with one (self-inflicted cache wipe).
   * Only a genuinely missing file means empty-and-writable.
   *
   * 日本語
   * キャッシュファイルを読み込む。ファイルが存在するのに読めなかった場合（EACCES、EMFILE など）は
   * null を返す。その場合、呼び出し側は今回の操作をスキップしなければならない。空のスナップショットで
   * 処理を進めて後で保存すると、N 個の有効なエントリが 1 個で上書きされる（自分で招くキャッシュ消去）。
   * 本当にファイルが存在しない場合だけが「空で書き込み可能」を意味する。
   */
  private async load(): Promise<CacheFileShape<TEntry> | null> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // ENOENT: no cache file yet (POSIX and Windows). ENOTDIR: a parent
      // path component is a plain file — POSIX raises ENOTDIR where
      // Windows reports ENOENT for the same condition.
      // ENOENT: キャッシュファイルがまだ無い（POSIX・Windows 共通）。ENOTDIR: パスの親要素が
      // 通常ファイルになっている。POSIX は ENOTDIR を返すが、同じ状況で Windows は ENOENT を返す。
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { version: 1, entries: {} };
      }
      this.debugLogger.debug(
        `cache read failed, operation skipped: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as CacheFileShape<TEntry>;
      // `entries` must be a plain non-null object: `typeof null` and
      // `typeof []` are both 'object', and either shape would throw raw
      // TypeErrors from every accessor (escaping the never-fatal contract
      // and skipping backup+rebuild).
      // `entries` は null でない素のオブジェクトでなければならない。`typeof null` も `typeof []` も
      // 'object' になり、どちらの形でもすべてのアクセサから生の TypeError が出てしまう
      // （「決して致命的にしない」契約を破り、退避＋再生成もスキップされる）。
      if (
        parsed?.version === 1 &&
        typeof parsed.entries === 'object' &&
        parsed.entries !== null &&
        !Array.isArray(parsed.entries)
      ) {
        // Entry VALUES must be plain non-null non-array objects too: the
        // file is edited/shipped by hand (workspace caches), and a value
        // like `null` or `"x"` would surface as raw TypeErrors from the
        // owning cache's field accessors (`v.expiresAt`,
        // `v.degradedSha256`, …) — escaping the never-fatal contract.
        // Malformed values are pruned individually (cheap re-work for
        // just those keys) instead of condemning the whole file.
        // エントリの「値」も null でも配列でもない素のオブジェクトでなければならない。ファイルは
        // 手で編集・配布されることがあり（ワークスペースのキャッシュ）、`null` や `"x"` のような値は
        // 所有キャッシュ側のフィールドアクセス（`v.expiresAt`、`v.degradedSha256` など）で生の
        // TypeError になり、「決して致命的にしない」契約を破ってしまう。不正な値はファイル全体を
        // 破棄するのではなく個別に取り除く（そのキーだけ安価に作り直せばよい）。
        let pruned = 0;
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (typeof v !== 'object' || v === null || Array.isArray(v)) {
            delete parsed.entries[k];
            pruned++;
          }
        }
        if (pruned > 0) {
          this.debugLogger.debug(
            `dropped ${pruned} malformed cache entr${pruned === 1 ? 'y' : 'ies'} from ${this.filePath}`,
          );
        }
        return parsed;
      }
      // 【補足】形が想定外なら意図的に throw し、直後の catch（破損扱い）に合流させている。
      throw new Error('unexpected shape');
    } catch {
      // Corrupt cache: preserve for inspection, start fresh. Losing a
      // cache only costs re-work — never fail the pipeline over it.
      // キャッシュ破損: 調査用に保存し、新規に始める。キャッシュを失っても再処理のコストが
      // かかるだけなので、そのためにパイプラインを失敗させない。
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      await fs.rename(this.filePath, backup).catch(() => {});
      await this.pruneCorruptBackups();
      this.debugLogger.debug(`corrupt cache backed up to ${backup}`);
      return { version: 1, entries: {} };
    }
  }

  /** Best-effort: keep only the newest {@link MAX_CORRUPT_BACKUPS}. （ベストエフォートで、最新の {@link MAX_CORRUPT_BACKUPS} 個だけ残す） */
  private async pruneCorruptBackups(): Promise<void> {
    const dir = path.dirname(this.filePath);
    const prefix = `${path.basename(this.filePath)}.corrupt-`;
    try {
      const backups = (await fs.readdir(dir))
        .filter((n) => n.startsWith(prefix))
        // Millisecond timestamps are fixed-width for centuries, so the
        // lexicographic sort is chronological; newest first.
        // ミリ秒のタイムスタンプは何世紀も固定桁なので、辞書順ソートが時系列順になる。新しい順に並べる。
        .sort()
        .reverse();
      for (const name of backups.slice(MAX_CORRUPT_BACKUPS)) {
        await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
      }
    } catch {
      // Pruning is hygiene; never let it affect the read path.
      // 削除は後片付けにすぎないので、読み込み経路に影響させない。
    }
  }

  // 【補足】ディレクトリを 0700 で作成し、JSON を 0600 でアトミックに書き込む（他ユーザーから読めない権限）。
  // 失敗してもログに残すだけで例外は投げない。
  private async save(data: CacheFileShape<TEntry>): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.filePath), {
        recursive: true,
        mode: 0o700,
      });
      await atomicWriteFile(this.filePath, JSON.stringify(data, null, 1), {
        mode: 0o600,
        forceMode: true,
        // Rename-replacement semantics: a symlink planted at the cache
        // path is REPLACED by the rename, never written through — without
        // this the default symlink resolution would redirect the write
        // (and the 0600 chmod) onto the link's target.
        // rename による置き換えのセマンティクス: キャッシュのパスに仕掛けられたシンボリックリンクは
        // rename によって置き換えられ、リンク先に書き込まれることはない。これがないと既定の
        // シンボリックリンク解決により、書き込み（と 0600 の chmod）がリンク先へ向けられてしまう。
        noFollow: true,
      });
    } catch (err) {
      // Cache persistence is best-effort by design.
      // キャッシュの永続化は設計上ベストエフォート。
      this.debugLogger.debug(
        `cache write failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
}
