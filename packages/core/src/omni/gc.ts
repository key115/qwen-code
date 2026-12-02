/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni のコンテンツアドレス型オブジェクトストア（.qwen/omni/objects/、
// ファイル名が SHA-256 のオブジェクト群）に対するマーク＆スイープ GC。メディアメモリの台帳（ledger）
// から参照されていない古いオブジェクトを削除し、容量予算（maxTotalBytes）を超えている場合は
// 新しい派生物の生成を停止（suspend）する。
// 主な呼び出し元:
//   - packages/core/src/omni/index.ts（起動時に runOmniGcOnce を fire-and-forget で実行）
//   - packages/core/src/omni/policy/orchestrator.ts（settleOmniGc → isOmniDerivationSuspended で
//     ポリシーツール実行前に予算停止中か確認）

import fs from 'node:fs/promises';
import path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { Config } from '../config/config.js';
import type { MediaMemoryService } from '../services/media-memory/service.js';
import type { MediaResourceRegistry } from '../services/media-memory/registry.js';
import type { OmniObjectStore } from './storage.js';
import type { OmniUploadCache } from './upload-cache.js';
import type { OmniDegradationCache } from './policy/degradation-cache.js';
import { effectiveMaxUploadFileBytes } from './guard.js';
import { MEDIA_MEMORY_FILE_NAME } from '../services/media-memory/store.js';

const debugLogger = createDebugLogger('omni:gc');

/**
 * Mark-and-sweep GC over the content-addressed object store (storage
 * design §6.2). The design's two hard rules shape everything here:
 *
 * 1. **An unreadable ledger deletes nothing.** The root set comes from the
 *    memory snapshot; if that snapshot cannot be read, the GC has no way
 *    to tell "unreferenced" from "unknown" and skips the run entirely.
 * 2. **A referenced object is never deleted, even over budget.** Deleting
 *    it would leave memory records pointing at nothing — recall would
 *    report `artifact_unavailable` for artifacts the user paid for and the
 *    ledger still vouches for. Budget pressure is answered by suspending
 *    NEW derivations (policy design §8.4's budget-stop semantics), never
 *    by rewriting history.
 *
 * Sweep order is oldest-first so the budget pass converges on the objects
 * least likely to be re-used. Every deletion cascades into the upload
 * cache and the degradation cache — a cache hit must never point at bytes
 * that are gone (same invariant the recovery scan's corrupt-object path
 * already enforces).
 *
 * Multi-process safety is layered. New BYTES are covered by the
 * retention window (deletion in pass 1 requires BOTH "no reference in
 * the snapshot" and "older than the window", so another process's
 * just-promoted object survives on age alone — same argument as startup
 * recovery). New REFERENCES to old bytes are covered by touch-on-dedup:
 * every reference is preceded by a `putFile` whose dedup hit refreshes
 * the object's mtime before the commit lands, and both passes re-stat a
 * candidate at delete time (the budget pass — where age protects
 * nothing — additionally re-reads the ledger for a fresh root set).
 * The residual window is the moment between the re-stat and the rm,
 * down from the whole sweep duration. The once-per-root latch is
 * process-local by design; two processes GCing the same store can only
 * disagree toward "delete less".
 *
 * 日本語
 * コンテンツアドレス型オブジェクトストアに対するマーク＆スイープ GC（ストレージ設計 §6.2）。
 * 設計の 2 つの厳格なルールがここでのすべてを形作っている:
 *
 * 1. **読めない台帳は何も削除しない。** ルート集合はメモリのスナップショットから得る。その
 *    スナップショットが読めなければ、GC は「参照されていない」と「不明」を区別できないので、
 *    実行全体をスキップする。
 * 2. **参照されているオブジェクトは、予算超過でも決して削除しない。** 削除すると、メモリの記録が
 *    何もない場所を指すことになり、想起はユーザーが費用を払い台帳もまだ保証している成果物について
 *    `artifact_unavailable` を報告してしまう。予算の圧迫には新しい派生物の生成を停止することで応じ
 *    （ポリシー設計 §8.4 の予算停止の意味論）、決して履歴を書き換えない。
 *
 * スイープは古いものから順に行うので、予算パスは再利用される可能性が最も低いオブジェクトに
 * 収束する。すべての削除はアップロードキャッシュと劣化キャッシュへ連鎖する — キャッシュヒットが
 * 消えたバイト列を指してはならない（起動時回復スキャンの破損オブジェクト経路がすでに守っている
 * のと同じ不変条件）。
 *
 * マルチプロセス安全性は多層になっている。新しいバイト列は保持期間（retention window）で守られる
 * （パス 1 での削除には「スナップショットに参照が無い」と「保持期間より古い」の両方が必要なので、
 * 別プロセスが昇格させたばかりのオブジェクトは年齢だけで生き残る — 起動時回復と同じ論拠）。
 * 古いバイト列への新しい参照は「重複排除時の touch」で守られる: すべての参照の前には `putFile` が
 * あり、その重複ヒットがコミットより前にオブジェクトの mtime を更新する。さらに両パスとも削除時に
 * 候補を再 stat する（年齢が何も守らない予算パスでは、加えて台帳を読み直して新しいルート集合を得る）。
 * 残る競合の窓は、スイープ全体の時間から「再 stat と rm の間の瞬間」にまで縮まる。ルートごとに
 * 1 回だけのラッチは設計上プロセスローカル。同じストアを 2 つのプロセスが GC しても、意見の食い違いは
 * 「削除が少なくなる」方向にしか働かない。
 */

/** Object-file shape inside a shard: `<64-hex>.<extension>`. Anything else
 * (promotion temps, strays) belongs to the recovery scan, not the GC. */
// シャード内のオブジェクトファイルの形: `<64 桁の 16 進>.<拡張子>`。それ以外（昇格中の一時ファイル、
// 迷子ファイル）は GC ではなく回復スキャンの担当。
// 【補足】キャプチャグループ 1 が SHA-256 になる（match[1] で取り出す）。
const OBJECT_NAME_RE = /^([0-9a-f]{64})\.[A-Za-z0-9][A-Za-z0-9.]*$/;

// 【補足】GC の入力。store/memoryService は必須、キャッシュとレジストリは任意（`?:`）。
export interface OmniGcOptions {
  store: OmniObjectStore;
  memoryService: MediaMemoryService;
  /** Live session bindings — roots alongside the snapshot (a resource
   * delivered this turn may be bound before its memory commit lands). */
  // 生きているセッションのバインディング — スナップショットと並ぶルート（このターンに配信された
  // リソースは、メモリへのコミットより前に bind されていることがある）。
  registry?: MediaResourceRegistry;
  uploadCache?: OmniUploadCache;
  degradationCache?: OmniDegradationCache;
  /** Days an unreferenced object survives after promotion. （参照されていないオブジェクトが昇格後に生き残る日数） */
  retentionDays: number;
  /** Soft byte budget for objects/; over-budget triggers oldest-first
   * deletion of unreferenced objects regardless of age. */
  // objects/ のソフトなバイト予算。超過すると、参照されていないオブジェクトを年齢に関係なく古い順に削除する。
  maxTotalBytes: number;
  /** Test seam: "now" in epoch ms. （テスト用の差し込み口: エポックミリ秒での「現在時刻」） */
  nowMs?: number;
}

export interface OmniGcResult {
  /** False when the run was skipped (unreadable snapshot / latch). （実行がスキップされたとき false。スナップショットが読めない／ラッチ済み） */
  ran: boolean;
  deletedObjects: number;
  deletedBytes: number;
  /** Bytes remaining in objects/ after the sweep. （スイープ後に objects/ に残っているバイト数） */
  remainingBytes: number;
  /** True when the store is still over budget with only referenced
   * objects left — new derivations are suspended until a later run
   * clears it. */
  // 参照されたオブジェクトしか残っていないのにまだ予算超過のとき true。後の実行で解消されるまで、
  // 新しい派生物の生成は停止される。
  derivationsSuspended: boolean;
}

// 【補足】スキップ時に返す共通の結果値。
const SKIPPED: OmniGcResult = {
  ran: false,
  deletedObjects: 0,
  deletedBytes: 0,
  remainingBytes: 0,
  derivationsSuspended: false,
};

/** One GC per store root per process lifetime (same latch pattern as
 * startup recovery); the suspension flag lives beside it so the
 * orchestrator can consult it without holding a GC reference. */
// プロセスの生存期間中、ストアのルートごとに GC は 1 回（起動時回復と同じラッチのパターン）。
// 停止フラグをその隣に置くことで、オーケストレーターは GC への参照を持たずにそれを参照できる。
// 【補足】gcOnce はルートパス → 実行中／完了済みの Promise。同じルートで再度呼ばれても同じ Promise を返す。
// suspendedRoots は「予算超過で派生物生成を停止中」のルートの集合。どちらもモジュールスコープ（プロセス内で共有）。
const gcOnce = new Map<string, Promise<OmniGcResult>>();
const suspendedRoots = new Set<string>();

/** Test-only: allow re-running GC within one process. Pass
 * `keepSuspension` to re-arm the run latch while leaving the suspension
 * flag standing — the only way to prove a later run actually CLEARS it
 * (a full reset would make that assertion vacuous). */
// テスト専用: 1 プロセス内で GC を再実行できるようにする。`keepSuspension` を渡すと、停止フラグを
// 残したまま実行ラッチだけを再装填する — 後の実行が実際にフラグを「解除」することを証明する唯一の
// 方法（完全にリセットすると、そのアサーションは無意味になる）。
export function resetGcLatchForTests(options?: {
  keepSuspension?: boolean;
}): void {
  gcOnce.clear();
  if (!options?.keepSuspension) suspendedRoots.clear();
}

/**
 * Effective byte budget for the sweep (storage design §7): never below
 * 10× the transport guard's single-media ceiling. A budget smaller than
 * a handful of normal uploads cannot hold legitimate experiment
 * artifacts — the first referenced object would tip it into permanent
 * derivation suspension, which reads as a broken pipeline rather than a
 * configuration mistake.
 *
 * 日本語
 * スイープの実効バイト予算（ストレージ設計 §7）: 転送ガードの単一メディア上限の 10 倍を決して
 * 下回らない。通常のアップロード数回分より小さい予算では正当な実験成果物を保持できない —
 * 最初の参照オブジェクトで恒久的な派生物停止に陥り、設定ミスではなくパイプラインの故障に見えてしまう。
 * 【補足】既定の上限 1 GiB なら下限は 10 GiB になる。
 */
export function effectiveOmniStorageMaxTotalBytes(config: Config): number {
  const configured = config.getOmniStorageMaxTotalBytes();
  const floor = 10 * effectiveMaxUploadFileBytes(config);
  if (configured < floor) {
    debugLogger.warn(
      `omni.storage.maxTotalBytes (${configured}) is below 10× the ` +
        `transport guard's single-media limit; using ${floor} bytes ` +
        `instead (the budget must hold at least ten normal uploads).`,
    );
    return floor;
  }
  return configured;
}

/**
 * Whether new policy derivations are suspended for this store (storage
 * design §6.2: over budget with only referenced objects left). Consulted
 * by the orchestrator before executing a policy tool; reuse and cache
 * hits stay allowed — they produce no new bytes.
 *
 * 日本語
 * このストアで新しいポリシー派生物の生成が停止中かどうか（ストレージ設計 §6.2: 参照オブジェクトしか
 * 残っていないのに予算超過）。オーケストレーターがポリシーツールを実行する前に参照する。再利用や
 * キャッシュヒットは許可されたまま — 新しいバイト列を生まないため。
 */
export function isOmniDerivationSuspended(omniRootDir: string): boolean {
  return suspendedRoots.has(path.resolve(omniRootDir));
}

/**
 * Await this process's in-flight GC for a store root, if one was started.
 * The startup wiring runs the GC fire-and-forget so delivery is never
 * blocked on a sweep — but the budget gate MUST NOT be consulted while
 * the sweep that sets the suspension flag is still running, or the first
 * derivation of every fresh process races past the budget (observed in
 * E2E: one headless run wrote new derivatives before the over-budget
 * verdict landed ~900ms later). Awaiting the settled run costs nothing
 * when the GC already finished and never rejects (runOmniGcOnce catches).
 *
 * 日本語
 * あるストアのルートに対して、このプロセスで実行中の GC があればその完了を待つ。起動時の配線は
 * 配信がスイープでブロックされないよう GC を fire-and-forget で実行する — しかし停止フラグを設定する
 * スイープがまだ実行中の間に予算ゲートを参照してはならない。さもないと、新しいプロセスの最初の
 * 派生物生成が毎回予算チェックを競り抜けてしまう（E2E で観測: あるヘッドレス実行では、約 900ms 後に
 * 予算超過の判定が出る前に新しい派生物が書かれていた）。完了済みの実行を await するのは、GC が
 * すでに終わっていればコストゼロで、決して reject しない（runOmniGcOnce が catch している）。
 */
export async function settleOmniGc(omniRootDir: string): Promise<void> {
  const existing = gcOnce.get(path.resolve(omniRootDir));
  if (existing) await existing;
}

/** Real-directory guard (lstat, symlinks rejected) — the sweep deletes
 * files under every directory it descends into, and a symlinked shard
 * would redirect those deletions outside the store. Same rationale as
 * the recovery scan's guard. */
// 本物のディレクトリかどうかのガード（lstat を使い、シンボリックリンクは拒否）— スイープは降りていく
// すべてのディレクトリ配下のファイルを削除するので、シンボリックリンクのシャードがあると削除が
// ストア外へ向けられてしまう。回復スキャンのガードと同じ理由。
async function isRealDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.lstat(p)).isDirectory();
  } catch {
    return false;
  }
}

interface ObjectStat {
  sha256: string;
  filePath: string;
  mtimeMs: number;
  sizeBytes: number;
}

// 【補足】objects/<シャード>/<sha256>.<ext> を列挙し、各オブジェクトの sha256・パス・mtime・サイズを返す。
// 読めないディレクトリや想定外の名前は黙ってスキップする（GC は保守的に動く）。
async function listObjects(objectsDir: string): Promise<ObjectStat[]> {
  const out: ObjectStat[] = [];
  if (!(await isRealDirectory(objectsDir))) return out;
  let shards: string[];
  try {
    shards = await fs.readdir(objectsDir);
  } catch {
    return out;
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
      const match = OBJECT_NAME_RE.exec(name);
      if (!match) continue;
      const filePath = path.join(shardDir, name);
      try {
        const st = await fs.lstat(filePath);
        if (!st.isFile()) continue;
        out.push({
          sha256: match[1],
          filePath,
          mtimeMs: st.mtimeMs,
          sizeBytes: st.size,
        });
      } catch {
        // Raced away; nothing to account for.
        // 競合で消えた。数える対象は無い。
      }
    }
  }
  return out;
}

async function deleteObject(
  object: ObjectStat,
  options: OmniGcOptions,
): Promise<boolean> {
  try {
    await fs.rm(object.filePath, { force: true });
  } catch (err) {
    debugLogger.debug(
      `gc: failed to delete ${object.sha256}: ${err instanceof Error ? err.message : err}`,
    );
    return false;
  }
  // Cascade AFTER the bytes are gone: a cache entry pointing at a missing
  // object degrades to a miss (both caches already tolerate that), while
  // the reverse order could re-serve a deleted object from cache.
  // バイト列が消えた「後で」連鎖削除する: 存在しないオブジェクトを指すキャッシュエントリは
  // ミス扱いに劣化するだけ（両キャッシュともそれを許容済み）だが、逆の順序だと削除済みの
  // オブジェクトをキャッシュから再提供しうる。
  try {
    await options.uploadCache?.removeBySha256(object.sha256);
  } catch {
    // Cache hygiene is best-effort; a stale entry degrades to a miss.
    // キャッシュの後片付けはベストエフォート。古いエントリはミス扱いに劣化するだけ。
  }
  try {
    await options.degradationCache?.removeByOriginalSha256(object.sha256);
    await options.degradationCache?.removeByDegradedSha256(object.sha256);
  } catch {
    // Same best-effort stance.
    // 同じくベストエフォート。
  }
  debugLogger.debug(
    `gc: deleted unreferenced object ${object.sha256} (${object.sizeBytes} bytes)`,
  );
  return true;
}

/**
 * Run the GC once per store root per process. Runs AFTER startup
 * recovery (the recovery scan owns staging/downloads/quarantine and
 * temp-file hygiene; the GC owns only committed objects).
 *
 * 日本語
 * ストアのルートごと・プロセスごとに 1 回だけ GC を実行する。起動時回復の「後」に実行する
 * （回復スキャンは staging/downloads/quarantine と一時ファイルの後片付けを担当し、GC はコミット済みの
 * オブジェクトだけを担当する）。
 * 【補足】失敗しても reject せず SKIPPED に変換するので、呼び出し元（index.ts）は `void` で投げっぱなしにできる。
 */
export function runOmniGcOnce(options: OmniGcOptions): Promise<OmniGcResult> {
  const rootKey = path.resolve(options.store.getOmniRootDir());
  const existing = gcOnce.get(rootKey);
  if (existing) return existing;
  const run = sweep(options, rootKey).catch((err) => {
    debugLogger.debug(
      `gc: run failed, skipped: ${err instanceof Error ? err.message : err}`,
    );
    return SKIPPED;
  });
  gcOnce.set(rootKey, run);
  return run;
}

/**
 * Whether the memory ledger was recently lost to corruption. The store's
 * own recovery (C8) backs a corrupt document up as
 * `memory.json.corrupt-<ts>` and continues on an EMPTY snapshot — correct
 * for recall (degrade to a miss, start a fresh ledger), catastrophic if
 * the GC trusted it: an empty ledger reads as "nothing is referenced" and
 * the sweep would erase the entire store off one corruption event. A
 * fresh backup therefore blocks the run; once the newest backup is older
 * than the retention window, the empty ledger has stood long enough to be
 * the real state of the world.
 *
 * 日本語
 * メモリ台帳が最近、破損によって失われたかどうか。ストア自身の回復処理（C8）は破損した文書を
 * `memory.json.corrupt-<ts>` として退避し、空のスナップショットで処理を続ける — 想起にとっては正しい
 * （ミスに劣化し、新しい台帳を始める）が、GC がそれを信用すると壊滅的: 空の台帳は「何も参照されていない」
 * と読めるので、1 回の破損でスイープがストア全体を消してしまう。そのため新しいバックアップがあれば
 * 実行をブロックする。最新のバックアップが保持期間より古くなれば、空の台帳は十分長く存続したので
 * 現実の状態とみなせる。
 */
async function recentlyRecoveredFromCorruption(
  omniRootDir: string,
  retentionDays: number,
  nowMs: number,
): Promise<boolean> {
  const prefix = `${MEDIA_MEMORY_FILE_NAME}.corrupt-`;
  let names: string[];
  try {
    names = await fs.readdir(omniRootDir);
  } catch {
    return false;
  }
  const cutoff = nowMs - retentionDays * 24 * 3600_000;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const stamp = Number(name.slice(prefix.length));
    if (Number.isFinite(stamp) && stamp >= cutoff) return true;
    try {
      const st = await fs.lstat(path.join(omniRootDir, name));
      if (st.mtimeMs >= cutoff) return true;
    } catch {
      // Unreadable backup: treat as recent (fail-closed).
      // 読めないバックアップは最近のものとして扱う（fail-closed）。
      return true;
    }
  }
  return false;
}

// 【補足】GC 本体。手順:
//   1. 台帳（メモリのスナップショット）から参照集合 refs を取得。読めなければスキップ（ルール 1）。
//   2. 最近の台帳破損からの回復があればスキップ。
//   3. 生きているセッションハンドルが指すオブジェクトも refs に追加。
//   4. パス 1: 参照されておらず保持期間を過ぎたオブジェクトを削除。
//   5. パス 2: まだ予算超過なら、台帳を読み直し、参照されていないものを古い順に予算内まで削除。
//   6. それでも超過なら停止フラグを立てる（参照オブジェクトは消さない＝ルール 2）。
async function sweep(
  options: OmniGcOptions,
  rootKey: string,
): Promise<OmniGcResult> {
  const nowMsForGuard = options.nowMs ?? Date.now();
  const refs = await options.memoryService.collectManagedRefs();
  if (refs === null) {
    // Hard rule 1: roots unknown → delete nothing, and leave any prior
    // suspension in place (we cannot prove the pressure is gone either).
    // 厳格ルール 1: ルートが不明 → 何も削除せず、以前の停止もそのままにする
    // （圧迫が解消したことも証明できないため）。
    debugLogger.debug('gc: memory snapshot unreadable, skipping run');
    return SKIPPED;
  }
  // Reading the snapshot above may itself have just performed the
  // corruption recovery — the backup check must come AFTER it.
  // 上でスナップショットを読んだこと自体が、たった今破損回復を行った可能性がある —
  // バックアップのチェックはその「後」でなければならない。
  if (
    await recentlyRecoveredFromCorruption(
      options.store.getOmniRootDir(),
      options.retentionDays,
      nowMsForGuard,
    )
  ) {
    debugLogger.debug(
      'gc: memory ledger recently recovered from corruption, skipping run',
    );
    return SKIPPED;
  }
  // Live session handles count as roots too. Only locators inside the
  // object store matter here — a handle on a user file protects nothing
  // (GC never touches paths outside objects/ in the first place).
  // 生きているセッションハンドルもルートに数える。ここで意味があるのはオブジェクトストア内の
  // ロケーターだけ — ユーザーファイルへのハンドルは何も守らない（そもそも GC は objects/ の外の
  // パスに触れない）。
  const objectsDir = options.store.getObjectsDir();
  for (const fileRef of options.registry?.activeFileRefs() ?? []) {
    const name = path.basename(fileRef);
    const match = OBJECT_NAME_RE.exec(name);
    if (match && fileRef.startsWith(objectsDir)) refs.add(match[1]);
  }

  const nowMs = options.nowMs ?? Date.now();
  // 【補足】`3600_000` は数値リテラルの桁区切り（= 3,600,000 ミリ秒 = 1 時間）。Java の `3_600_000` と同様。
  const cutoffMs = nowMs - options.retentionDays * 24 * 3600_000;
  const objects = await listObjects(objectsDir);

  let deletedObjects = 0;
  let deletedBytes = 0;
  const survivors: ObjectStat[] = [];

  /** Freshness re-check at delete time. The root snapshot and the object
   * listing are minutes-stale by the time a candidate is deleted, and a
   * concurrent commit can reference OLD bytes in that gap (its putFile
   * dedup-touch refreshes the object's mtime BEFORE the commit lands —
   * ordering invariant). Re-statting narrows the race from "whole sweep
   * duration" to the moment between this stat and the rm. */
  // 削除時点での鮮度の再確認。候補を削除する頃には、ルートのスナップショットとオブジェクト一覧は
  // 数分古くなっており、その間に並行コミットが古いバイト列を参照することがある（その putFile の
  // 重複排除 touch はコミットより「前に」オブジェクトの mtime を更新する — 順序の不変条件）。
  // 再 stat により、競合の窓が「スイープ全体の時間」からこの stat と rm の間の瞬間にまで縮まる。
  const touchedSinceListing = async (
    object: ObjectStat,
    freshCutoffMs: number,
  ): Promise<boolean> => {
    try {
      return (await fs.lstat(object.filePath)).mtimeMs >= freshCutoffMs;
    } catch {
      // Raced away — nothing left to delete either.
      // 競合で消えた — 削除するものももう無い。
      return true;
    }
  };

  // Pass 1: expired and unreferenced.
  // パス 1: 期限切れかつ参照されていないもの。
  for (const object of objects) {
    if (refs.has(object.sha256) || object.mtimeMs >= cutoffMs) {
      survivors.push(object);
      continue;
    }
    if (await touchedSinceListing(object, cutoffMs)) {
      survivors.push(object);
      continue;
    }
    if (await deleteObject(object, options)) {
      deletedObjects += 1;
      deletedBytes += object.sizeBytes;
    } else {
      survivors.push(object);
    }
  }

  // Pass 2: budget. Oldest unreferenced objects go regardless of age;
  // referenced objects are untouchable (hard rule 2). Because age no
  // longer protects anything here, the pass re-reads the ledger for a
  // FRESH root set and skips objects touched since the sweep began —
  // both signals catch a commit that landed while pass 1 ran.
  // パス 2: 予算。参照されていない最も古いオブジェクトから年齢に関係なく削除する。参照されている
  // オブジェクトには手を出さない（厳格ルール 2）。ここでは年齢がもはや何も守らないので、このパスは
  // 台帳を読み直して新しいルート集合を得て、スイープ開始後に touch されたオブジェクトをスキップする —
  // どちらのシグナルも、パス 1 の実行中にコミットされたものを捕まえる。
  let remainingBytes = survivors.reduce((sum, o) => sum + o.sizeBytes, 0);
  if (remainingBytes > options.maxTotalBytes) {
    const freshRefs = await options.memoryService.collectManagedRefs();
    if (freshRefs === null) {
      // Ledger became unreadable mid-run: fail closed — delete nothing
      // more. The store is still over budget, so suspension holds.
      // 実行中に台帳が読めなくなった: fail-closed — これ以上は何も削除しない。ストアはまだ
      // 予算超過なので、停止は維持される。
      debugLogger.debug(
        'gc: ledger unreadable at budget pass, skipping budget deletions',
      );
    } else {
      const unreferenced = survivors
        .filter((o) => !refs.has(o.sha256) && !freshRefs.has(o.sha256))
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const object of unreferenced) {
        if (remainingBytes <= options.maxTotalBytes) break;
        if (await touchedSinceListing(object, nowMs)) continue;
        if (await deleteObject(object, options)) {
          deletedObjects += 1;
          deletedBytes += object.sizeBytes;
          remainingBytes -= object.sizeBytes;
        }
      }
    }
  }

  // 【補足】ここで停止フラグを立てる／解除する。orchestrator.ts は isOmniDerivationSuspended() でこれを見る。
  const derivationsSuspended = remainingBytes > options.maxTotalBytes;
  if (derivationsSuspended) {
    suspendedRoots.add(rootKey);
    debugLogger.warn(
      `omni object store over budget with only referenced objects left ` +
        `(${remainingBytes} > ${options.maxTotalBytes} bytes); new policy ` +
        `derivations are suspended for this session. Raise ` +
        `omni.storage.maxTotalBytes or delete memory records you no ` +
        `longer need — either change takes effect at the next session ` +
        `start (the GC runs once per process).`,
    );
  } else {
    suspendedRoots.delete(rootKey);
  }

  if (deletedObjects > 0) {
    debugLogger.debug(
      `gc: removed ${deletedObjects} object(s) / ${deletedBytes} bytes; ` +
        `${remainingBytes} bytes remain`,
    );
  }
  return {
    ran: true,
    deletedObjects,
    deletedBytes,
    remainingBytes,
    derivationsSuspended,
  };
}
