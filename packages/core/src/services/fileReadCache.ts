/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Stats } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { hasVerifiableInode } from '../utils/file-identity.js';

/**
 * Session-scoped cache that tracks which files the model has Read or
 * written in the current conversation, plus the (mtime, size) snapshot at
 * the time of that operation. It exists so that Edit / WriteFile can
 * verify the model is editing a file it has actually seen, and so that
 * repeated full Reads, and repeated identical offset/limit Reads, of an
 * unchanged file can be short-circuited.
 *
 * This is a pure in-memory data structure. Callers are responsible for
 * `fs.stat`-ing the file and passing the resulting Stats in — the cache
 * never touches the filesystem itself, which keeps it trivially testable
 * and avoids double-stat overhead at the call sites (Read / Edit /
 * WriteFile already stat for their own reasons).
 *
 * Identity: entries are keyed by `${dev}:${ino}`, not by path. This is
 * deliberate: it makes symlinks, hardlinks, and case-variant paths on
 * case-insensitive filesystems all collapse onto the same entry, which
 * is what we want — the cache is reasoning about *files*, not strings.
 *
 * Platform note: when `Stats.ino` is `0` (seen on FAT/exFAT and some
 * SMB-style filesystems), inode identity is unverifiable. The cache
 * deliberately does not store those reads/writes, so later mutation
 * checks fail closed instead of treating unrelated files as the same
 * `dev:0` entry. On Windows, non-zero `ino` values from `nFileIndex`
 * can also collide across volumes and on ReFS; a path-based key
 * fallback for that case is not yet implemented.
 *
 * Keying on the resolved path when `ino === 0` would keep Edit /
 * WriteFile usable on those filesystems while still giving distinct
 * paths distinct entries, and it is the obvious follow-up if anyone
 * reports the loss. It is deliberately not done here: a path key is
 * strictly weaker (an in-place replacement that preserves mtime and
 * size reads as the same file, and FAT's 2-second mtime granularity
 * makes that collision cheap), so it trades a silent wrong edit for
 * an availability win. This cache chose the honest failure first;
 * availability can be added later behind an explicit decision.
 *
 * Lifecycle: one instance is created per `Config` via the field
 * initializer, so any code that constructs its own Config — notably
 * subagents — automatically gets an independent cache. The cache itself
 * does not enforce isolation; it relies on the Config-per-session
 * invariant maintained by the surrounding code.
 *
 * 日本語
 * 現在の会話でモデルがどのファイルを Read（読み込み）または書き込みしたかと、その操作時点の
 * （mtime, size）スナップショットを記録する、セッション単位のキャッシュ。Edit / WriteFile が「モデルが実際に
 * 見たことのあるファイルを編集しているか」を検証できるようにするため、また変更されていないファイルに対する
 * 繰り返しの全体 Read や、同一 offset/limit の繰り返し Read を省略（ショートカット）できるようにするために存在する。
 *
 * これは純粋なメモリ内データ構造である。ファイルを `fs.stat` して得た Stats を渡すのは呼び出し側の責任で、
 * キャッシュ自身はファイルシステムに一切触れない。これによりテストが容易になり、呼び出し箇所での二重 stat の
 * オーバーヘッドも避けられる（Read / Edit / WriteFile はそれぞれ別の理由で既に stat している）。
 *
 * 同一性（Identity）: エントリはパスではなく `${dev}:${ino}` をキーにする。これは意図的なもので、
 * シンボリックリンク・ハードリンク・大文字小文字を区別しないファイルシステム上の表記揺れパスがすべて
 * 同じエントリに集約される。キャッシュが扱っているのは文字列ではなく *ファイル* なので、それが望ましい。
 *
 * プラットフォームに関する注意: `Stats.ino` が `0` の場合（FAT/exFAT や一部の SMB 系ファイルシステムで見られる）、
 * inode による同一性は検証できない。キャッシュはそうした読み書きを意図的に保存しないので、後の変更チェックは
 * 無関係なファイルを同じ `dev:0` エントリとして扱うのではなく、安全側（fail closed）に失敗する。
 * Windows では `nFileIndex` 由来の 0 でない `ino` もボリューム間や ReFS 上で衝突しうるが、その場合の
 * パスベースのキーへのフォールバックはまだ実装されていない。
 *
 * `ino === 0` のときに解決済みパスをキーにすれば、そうしたファイルシステムでも Edit / WriteFile を使えるままにしつつ
 * 異なるパスには異なるエントリを与えられる。誰かがこの機能低下を報告すれば、それが自然な次の対応になる。
 * ここで意図的にそうしていない理由: パスキーは厳密に弱い（mtime とサイズを保ったままのその場置き換えは同じファイルに
 * 見え、FAT の 2 秒単位の mtime 粒度ではその衝突が容易に起こる）ため、可用性の向上と引き換えに「気付かれない誤編集」を
 * 招く。このキャッシュはまず正直に失敗する方を選んだ。可用性は明示的な判断のもとで後から追加できる。
 *
 * ライフサイクル: インスタンスは `Config` ごとにフィールド初期化子で 1 つ作られるので、独自に Config を構築する
 * コード（特にサブエージェント）は自動的に独立したキャッシュを持つ。キャッシュ自体は分離を強制せず、周辺コードが
 * 維持する「セッションごとに Config 1 つ」という不変条件に依存している。
 */

// 【補足】このファイルの役割: 上記の FileReadCache（読んだ/書いたファイルの指紋キャッシュ）を定義する。
// 【補足】主な利用箇所:
// - packages/core/src/config/config.ts: Config のフィールドとして生成し getFileReadCache() で提供。
// - packages/core/src/tools/read-file.ts: recordRead() と、未変更ファイルの再読込時の `file_unchanged` プレースホルダー判定。
// - packages/core/src/tools/write-file.ts / edit.ts / notebook-edit.ts: recordWrite()。check() は
//   write-file.ts / edit.ts では priorReadEnforcement.ts（「書く前に読んだか」の強制）経由、notebook-edit.ts では直接呼ぶ。
// - packages/core/src/services/memoryPressureMonitor.ts: メモリ逼迫時の dropEntries() / evictNotAccessedSince()。
// - packages/core/src/services/local-execution-environment.ts: マイクロコンパクション時の markReadEvictedFromHistory()。
// 【補足】用語: 「マイクロコンパクション（microcompaction）」は、アイドル時に古いツール出力を会話履歴から
// 空にしてコンテキストウィンドウ（トークン）を節約する処理。履歴から消えた内容を「前に読んだので省略」とは言えないため、
// readResidentInHistory 等の「履歴に残っているか」フラグを別管理している。

/**
 * An exact line range as an explicit request asked for it (offset is the
 * 0-based line index; `limit` undefined means open-ended).
 *
 * 日本語
 * 明示的なリクエストが指定したとおりの正確な行範囲（offset は 0 始まりの行インデックス。`limit` が undefined なら終端まで）。
 */
export type FileReadRange = { offset: number; limit?: number };

/** A single tracked file. Mutated in place by {@link FileReadCache}. （追跡中の 1 ファイル分のエントリ。{@link FileReadCache} がその場で書き換える） */
export interface FileReadEntry {
  /** `${stats.dev}:${stats.ino}` — the canonical identity. （正規の同一性キー） */
  readonly inodeKey: string;
  /**
   * Last absolute path we observed pointing at this inode. Diagnostic
   * only — it is *not* used for lookup, since multiple paths can resolve
   * to the same inode (symlinks, case variants).
   *
   * 日本語
   * この inode を指していると最後に観測した絶対パス。診断用のみで、検索には *使わない*。
   * 複数のパスが同じ inode に解決されうるため（シンボリックリンク、大文字小文字の違い）。
   */
  realPath: string;
  /** mtime in ms at the time of the most recent record(). （直近の record() 時点の mtime（ミリ秒）） */
  mtimeMs: number;
  /** Size in bytes at the time of the most recent record(). （直近の record() 時点のサイズ（バイト）） */
  sizeBytes: number;
  /** ms epoch of the last successful Read. Undefined if never read. （最後に成功した Read の時刻（エポックミリ秒）。未読なら undefined） */
  lastReadAt?: number;
  /** ms epoch of the last successful write. Undefined if never written. （最後に成功した書き込みの時刻（エポックミリ秒）。未書き込みなら undefined） */
  lastWriteAt?: number;
  /**
   * True iff the most recent Read produced the whole file's current
   * content: no offset / limit / pages on the request AND the content
   * was not truncated by the truncate-tool-output limit. A truncated
   * full read records `false` here because the model only saw the
   * head of the file.
   *
   * Sole consumer is the Read fast-path, which uses this flag
   * (combined with `lastReadCacheable` and a write-newer-than-read
   * check) to decide whether a follow-up "no-args" Read can return
   * a `file_unchanged` placeholder.
   *
   * **`priorReadEnforcement.ts` does NOT consult this flag and must
   * not start.** PR #3932 wired it into a `requireFullRead` option
   * for WriteFile's overwrite path; PR #4002 removed that wiring
   * because the truncate-tool-output limit makes "fully read" an
   * impossible precondition on files larger than the limit (issue
   * #3945 deadlock). The current contract aligns with Claude Code's
   * `readFileState`: any prior read clears enforcement, the
   * mtime/size drift check is the safety net. `fileReadCacheDisabled:
   * true` is an OPT-OUT (it bypasses the cache and thus enforcement
   * entirely so application-level locking can take over) — it is NOT
   * an opt-in to stricter behaviour.
   *
   * 日本語
   * 直近の Read がファイルの現在の内容全体を出力した場合に限り true: リクエストに offset / limit / pages が無く、
   * かつ内容がツール出力の切り詰め上限（truncate-tool-output）で切り詰められていないこと。切り詰められた全体読み込みは、
   * モデルがファイルの先頭部分しか見ていないため、ここに `false` を記録する。
   *
   * 唯一の利用者は Read の高速経路（fast-path）で、このフラグを（`lastReadCacheable` と「読み込みより新しい書き込み」の
   * チェックと組み合わせて）使い、続く「引数なし」の Read が `file_unchanged` プレースホルダーを返せるかを判断する。
   *
   * **`priorReadEnforcement.ts` はこのフラグを参照しておらず、今後も参照してはならない。** PR #3932 で WriteFile の
   * 上書き経路の `requireFullRead` オプションに接続されたが、PR #4002 でその接続は削除された。ツール出力の切り詰め上限が
   * あるため、上限より大きいファイルでは「全体を読んだ」が満たせない前提条件になってしまう（issue #3945 のデッドロック）
   * からである。現在の契約は Claude Code の `readFileState` に合わせている: 何らかの事前の読み込みがあれば強制は解除され、
   * mtime/size の変化チェックが安全網となる。`fileReadCacheDisabled: true` はオプトアウト（キャッシュ、ひいては強制を
   * 完全にバイパスし、アプリケーションレベルのロックに任せる）であり、より厳しい挙動へのオプトインでは *ない*。
   */
  lastReadWasFull: boolean;
  /**
   * True iff the most recent Read produced plain-text content — i.e.
   * a text payload the Edit / WriteFile tools can mutate as text.
   * False for binary, image, audio, video, PDF, and notebook reads,
   * which produce structured payloads the mutating tools cannot
   * safely alter.
   *
   * Note: this flag is purely about *content type* (text vs.
   * non-text), not about whether the read was complete. Truncation
   * is tracked separately on {@link lastReadWasFull}; conflating
   * the two caused the issue #3964 regression where a partial /
   * truncated text read caused the next Edit to be rejected with
   * the misleading "binary / image / audio / video / PDF / notebook
   * payload" error.
   *
   * Two independent consumers read this flag:
   *  - the ReadFile fast-path uses it (combined with
   *    `lastReadWasFull`) to decide whether to serve the
   *    `file_unchanged` placeholder.
   *  - `priorReadEnforcement.ts` uses it to detect non-text payloads
   *    and reject Edit / WriteFile against them (re-reading would
   *    produce the same non-text payload, so the message tells the
   *    model to use a different mechanism rather than re-read).
   *
   * 日本語
   * 直近の Read がプレーンテキストの内容、つまり Edit / WriteFile ツールがテキストとして変更できる内容を出力した場合に
   * 限り true。バイナリ・画像・音声・動画・PDF・ノートブックの読み込みでは false。これらは変更系ツールが安全に
   * 書き換えられない構造化ペイロードを出力するため。
   *
   * 注意: このフラグは純粋に *内容の種類*（テキストか否か）についてであり、読み込みが完全だったかとは無関係。
   * 切り詰めは {@link lastReadWasFull} で別途追跡する。両者を混同したことで issue #3964 の退行が起き、
   * 部分的 / 切り詰められたテキストの読み込みの後、次の Edit が「binary / image / audio / video / PDF / notebook
   * payload」という誤解を招くエラーで拒否された。
   *
   * このフラグを読む独立した利用者は 2 つある:
   *  - ReadFile の高速経路は、（`lastReadWasFull` と組み合わせて）`file_unchanged` プレースホルダーを返すかの判断に使う。
   *  - `priorReadEnforcement.ts` は、非テキストのペイロードを検出して Edit / WriteFile を拒否するのに使う（再読込しても
   *    同じ非テキストのペイロードになるため、メッセージは再読込ではなく別の手段を使うようモデルに伝える）。
   */
  lastReadCacheable: boolean;
  /**
   * A recovered Edit preserved external bytes the model has not Read. The
   * disk fingerprint is current, but Edit must keep using its recovery
   * guards and WriteFile must wait for a successful text Read (partial is OK).
   *
   * 日本語
   * 復旧された（recovered）Edit が、モデルがまだ Read していない外部のバイトを保持した状態。ディスク上の指紋は
   * 最新だが、Edit は引き続き復旧用のガードを使う必要があり、WriteFile はテキストの Read が成功するまで待つ必要がある
   * （部分的な Read でもよい）。
   * 【補足】外部で変更されたファイルに Edit を適用（マージ）した場合などに立つフラグと【推測】。
   */
  readBaselineNeedsRefresh: boolean;
  /**
   * True iff the read/write that the fast-path would point at is still
   * quotable from conversation history — i.e. it has NOT been blanked
   * by idle microcompaction.
   *
   * Sole consumer is the ReadFile fast-path: the `file_unchanged`
   * placeholder ("you already have this earlier in the conversation")
   * is only honest while that content is still in history. Set `true`
   * only by a full {@link recordRead} / {@link recordWrite} (a partial
   * read does not make the whole file resident); flipped to `false` by
   * {@link markReadEvictedFromHistory} when microcompaction blanks it.
   *
   * `priorReadEnforcement.ts` does NOT consult this flag and must not
   * start: read-before-write only needs that the model saw the file
   * and the on-disk fingerprint is current, neither of which history
   * blanking invalidates. Wiping read-rights on idle cleanup was the
   * issue #4239 false-block this whole marker exists to avoid.
   *
   * 日本語
   * 高速経路が指し示す読み込み/書き込みが、まだ会話履歴から引用可能である（アイドル時のマイクロコンパクションで
   * 空にされていない）場合に限り true。
   *
   * 唯一の利用者は ReadFile の高速経路: `file_unchanged` プレースホルダー（「会話の前の方に既にある」）は、
   * その内容がまだ履歴にある間だけ正直である。`true` にするのは全体の {@link recordRead} / {@link recordWrite} のみ
   * （部分的な読み込みではファイル全体が履歴に載らない）で、マイクロコンパクションが空にしたときに
   * {@link markReadEvictedFromHistory} が `false` にする。
   *
   * `priorReadEnforcement.ts` はこのフラグを参照しておらず、今後も参照してはならない: 書く前の読み込み
   * （read-before-write）に必要なのは、モデルがファイルを見たことと、ディスク上の指紋が最新であることだけで、
   * どちらも履歴の空白化では無効にならない。アイドル時の後始末で読み込み権を消していたことが issue #4239 の
   * 誤ブロックであり、このマーカーはまさにそれを避けるために存在する。
   */
  readResidentInHistory: boolean;
  /**
   * The request range of the most recent read when it was an explicit
   * offset/limit text read; `undefined` when the most recent read was a
   * no-args read, non-text, or page-based (PDF).
   *
   * With {@link lastReadRangeResident} this gates the ranged-read half
   * of the ReadFile fast-path: a repeat Read with the same offset/limit
   * against an unchanged file returns the `file_unchanged` placeholder
   * instead of re-emitting bytes the model already holds. The full-read
   * half keeps gating on {@link lastReadWasFull} +
   * {@link readResidentInHistory}, so this field never widens what a
   * no-args Read may quote.
   *
   * 日本語
   * 直近の読み込みが明示的な offset/limit 付きテキスト読み込みだった場合の、そのリクエスト範囲。直近の読み込みが
   * 引数なし・非テキスト・ページ指定（PDF）だった場合は `undefined`。
   *
   * {@link lastReadRangeResident} と合わせて、ReadFile 高速経路のうち範囲読み込みの側を制御する: 変更されていない
   * ファイルに対して同じ offset/limit で繰り返し Read すると、モデルが既に持っているバイトを再出力する代わりに
   * `file_unchanged` プレースホルダーを返す。全体読み込みの側は引き続き {@link lastReadWasFull} +
   * {@link readResidentInHistory} で制御するので、このフィールドが引数なし Read の引用可能範囲を広げることはない。
   */
  lastReadRange?: FileReadRange;
  /**
   * True iff the view recorded in {@link lastReadRange} is still
   * quotable from conversation history. Armed whenever a view is
   * recorded; disarmed by {@link markReadEvictedFromHistory} /
   * {@link markAllReadsEvictedFromHistory} alongside
   * {@link readResidentInHistory}.
   *
   * 日本語
   * {@link lastReadRange} に記録されたビューがまだ会話履歴から引用可能である場合に限り true。ビューが記録される
   * たびに有効化され、{@link markReadEvictedFromHistory} / {@link markAllReadsEvictedFromHistory} によって
   * {@link readResidentInHistory} と一緒に無効化される。
   */
  lastReadRangeResident: boolean;
}

// 【補足】判別可能ユニオン型。fresh/stale のときだけ entry を持つので、`state` で分岐すれば型安全に entry を参照できる。
/** Result of {@link FileReadCache.check}. （{@link FileReadCache.check} の結果） */
export type FileReadCheckResult =
  | { state: 'fresh'; entry: FileReadEntry }
  | { state: 'stale'; entry: FileReadEntry }
  | { state: 'unverifiable' }
  | { state: 'unknown' };

/** What a recorded read produced; see {@link FileReadCache.recordRead}. （記録する読み込みが何を出力したか。{@link FileReadCache.recordRead} を参照） */
export type FileReadRecordOpts = {
  full: boolean;
  cacheable: boolean;
  range?: FileReadRange;
};

// 【補足】キャッシュ本体。Map は挿入順を保持するため、先頭が最も古いエントリになり、FIFO の追い出しに使える
// （Java の LinkedHashMap（挿入順）に相当）。上限 MAX_ENTRIES = 4096 件。
// clearGeneration は clear() のたびに増える世代番号で、非同期の読み込み中に clear() が起きたかを
// 呼び出し側（tools/read-file.ts, tools/execution-tool.ts）が検出し、古い結果を記録しないために使う。
export class FileReadCache {
  private readonly byInode = new Map<string, FileReadEntry>();
  private clearGeneration = 0;
  private static readonly MAX_ENTRIES = 4096;

  /** Build the canonical key for a file from its Stats. （Stats からファイルの正規キーを組み立てる） */
  static inodeKey(stats: Stats): string {
    return `${stats.dev}:${stats.ino}`;
  }

  /** See {@link hasVerifiableInode}. （{@link hasVerifiableInode} を参照。ino が 0 でなく検証可能かを返す） */
  static hasVerifiableIdentity(stats: Stats): boolean {
    return hasVerifiableInode(stats.ino);
  }

  /**
   * Record a successful Read of `absPath`.
   *
   *  - `full`      — the Read produced the entire current content of
   *    the file: no offset / limit / pages on the request AND the
   *    output was not truncated. Pass `false` for ranged reads OR
   *    for full-request reads whose content was truncated by the
   *    truncate-tool-output limit; both leave the model without
   *    sight of every current byte. This gates the `file_unchanged`
   *    fast-path and notebook-specific prior-read checks.
   *  - `cacheable` — the produced content is plain text (vs. binary /
   *    image / audio / video / PDF / notebook). This flag is purely
   *    about content type, not about whether the read was complete:
   *    a partial / truncated text read still records `cacheable: true`
   *    because the bytes the model saw were text. (Bundling
   *    truncation into `cacheable` was the issue #3964 regression
   *    that caused partial reads of `.kt` / `.cpp` / `.py` files to
   *    be rejected on the next Edit with a misleading "binary
   *    payload" message.)
   *
   * The `lastReadWasFull` and `lastReadCacheable` flags are
   * **sticky-on-true** when the recorded fingerprint matches the
   * existing entry's `(mtimeMs, sizeBytes)`. That preserves the
   * model's read-rights across `Read full → Read partial` and
   * `WriteFile(create) → Read partial → Edit` sequences against
   * the same bytes.
   *
   * When the fingerprint drifts — i.e. the file was mutated between
   * the prior record and this one — the flags are **reset** to
   * exactly what this read produced. Sticky-on-true across drift
   * would let a `Read full @X → external write → Read partial @Y →
   * Edit` sequence pass enforcement against bytes the model only
   * saw the first 10 lines of, exactly the regression flagged in
   * the maintainer review.
   *
   * The fast-path `file_unchanged` check gates full reads on the
   * incoming request's own `isFullRead` and ranged reads on an exact
   * match against `lastReadRange`, so a read never receives a
   * placeholder for a view it did not produce.
   *
   *  - `range`     — the request's `{ offset, limit }` on an explicit
   *    ranged read (omit it for no-args and page reads); recorded as
   *    {@link FileReadEntry.lastReadRange} when the read was cacheable.
   *
   * When `stats.ino` is `0` the read is not stored and the returned
   * entry is **detached**: it describes this read for the immediate
   * caller, but it is not in the map, so mutating it has no effect
   * and a later {@link check} still reports `unverifiable`.
   *
   * 日本語
   * `absPath` の Read 成功を記録する。
   *
   *  - `full`      — Read がファイルの現在の内容全体を出力した: リクエストに offset / limit / pages が無く、かつ
   *    出力が切り詰められていない。範囲読み込み、または全体リクエストでもツール出力の切り詰め上限で内容が
   *    切り詰められた読み込みでは `false` を渡す。どちらもモデルは現在のすべてのバイトを見ていない。
   *    これは `file_unchanged` 高速経路と、ノートブック固有の事前読み込みチェックを制御する。
   *  - `cacheable` — 出力内容がプレーンテキストである（バイナリ / 画像 / 音声 / 動画 / PDF / ノートブックではない）。
   *    このフラグは純粋に内容の種類についてで、読み込みが完全だったかとは無関係: 部分的 / 切り詰められたテキストの
   *    読み込みでも、モデルが見たバイトはテキストなので `cacheable: true` を記録する。（切り詰めを `cacheable` に
   *    含めてしまったのが issue #3964 の退行で、`.kt` / `.cpp` / `.py` ファイルの部分読み込みの後、次の Edit が
   *    誤解を招く「binary payload」メッセージで拒否された。）
   *
   * `lastReadWasFull` と `lastReadCacheable` のフラグは、記録する指紋が既存エントリの `(mtimeMs, sizeBytes)` と
   * 一致する場合 **一度 true になったら true のまま（sticky-on-true）** になる。これにより、同じバイトに対する
   * `Read 全体 → Read 部分` や `WriteFile(新規作成) → Read 部分 → Edit` の流れでモデルの読み込み権が保たれる。
   *
   * 指紋が変化した場合、つまり前回の記録と今回の間にファイルが変更された場合、フラグはこの読み込みが出力したとおりに
   * **リセット** される。変化をまたいで sticky-on-true にすると、`Read 全体 @X → 外部からの書き込み → Read 部分 @Y →
   * Edit` の流れが、モデルが先頭 10 行しか見ていないバイトに対して強制チェックを通過してしまう。これはまさに
   * メンテナーのレビューで指摘された退行である。
   *
   * 高速経路の `file_unchanged` チェックは、全体読み込みでは受け取ったリクエスト自身の `isFullRead` で、範囲読み込みでは
   * `lastReadRange` との完全一致で制御するので、読み込みが自分の出力していないビューのプレースホルダーを受け取ることはない。
   *
   *  - `range`     — 明示的な範囲読み込みでのリクエストの `{ offset, limit }`（引数なしやページ読み込みでは省略する）。
   *    読み込みが cacheable なら {@link FileReadEntry.lastReadRange} として記録される。
   *
   * `stats.ino` が `0` の場合、読み込みは保存されず、返されるエントリは **切り離された（detached）** ものになる:
   * 直接の呼び出し元に対してこの読み込みを説明するが Map には入っていないので、変更しても効果は無く、
   * 後の {@link check} は引き続き `unverifiable` を返す。
   */
  recordRead(
    absPath: string,
    stats: Stats,
    opts: FileReadRecordOpts,
  ): FileReadEntry {
    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      const entry = FileReadCache.createEntry(absPath, stats);
      entry.lastReadAt = Date.now();
      entry.readResidentInHistory = opts.full;
      entry.lastReadWasFull = opts.full;
      entry.lastReadCacheable = opts.cacheable;
      entry.lastReadRange = opts.cacheable ? opts.range : undefined;
      entry.lastReadRangeResident = entry.lastReadRange !== undefined;
      return entry;
    }

    const key = FileReadCache.inodeKey(stats);
    const existing = this.byInode.get(key);
    const sameFingerprint =
      existing !== undefined &&
      existing.mtimeMs === stats.mtimeMs &&
      existing.sizeBytes === stats.size &&
      !existing.readBaselineNeedsRefresh;
    const entry = this.upsert(absPath, stats);
    entry.lastReadAt = Date.now();
    if (opts.cacheable) entry.readBaselineNeedsRefresh = false;
    if (opts.full) {
      // Only a full read re-arms: a partial read leaves a mere slice
      // in history while sticky `lastReadWasFull` stays true, so
      // re-arming on it would resurrect a dangling placeholder for an
      // evicted full read. Leaving it untouched for partial reads is
      // correct either way (a still-resident full read stays true).
      // 全体読み込みだけが再有効化する: 部分読み込みでは履歴に断片しか残らない一方で sticky な `lastReadWasFull` は
      // true のままなので、それで再有効化すると、追い出された全体読み込みを指す宙ぶらりんのプレースホルダーを
      // 復活させてしまう。部分読み込みで変更しないのはどちらの場合も正しい（まだ履歴にある全体読み込みは true のまま）。
      entry.readResidentInHistory = true;
    }
    if (sameFingerprint) {
      // Same bytes the entry already described — sticky-on-true
      // preserves prior `true` flags from full reads or writes.
      // エントリが既に説明していたのと同じバイト。sticky-on-true により、全体読み込みや書き込みによる以前の `true` フラグを保つ。
      if (opts.full) {
        entry.lastReadWasFull = true;
      }
      if (opts.cacheable) {
        entry.lastReadCacheable = true;
      }
    } else {
      // Drift detected (or fresh entry): the prior flags described
      // different bytes. Reset to what this read actually produced.
      // `readResidentInHistory` is intentionally NOT reset here — it
      // tracks whether the read is still quotable from history, which
      // is orthogonal to the on-disk fingerprint and already handled
      // by the `opts.full` branch above.
      // 変化を検出（または新規エントリ）: 以前のフラグは別のバイトを説明していた。この読み込みが実際に出力した
      // 内容にリセットする。`readResidentInHistory` はここでは意図的にリセットしない。これは読み込みがまだ履歴から
      // 引用可能かを追跡するもので、ディスク上の指紋とは独立しており、上の `opts.full` 分岐で既に扱っている。
      entry.lastReadWasFull = opts.full;
      entry.lastReadCacheable = opts.cacheable;
    }
    entry.lastReadRange = opts.cacheable ? opts.range : undefined;
    entry.lastReadRangeResident = entry.lastReadRange !== undefined;
    return entry;
  }

  /**
   * Record a successful write (Edit, WriteFile, or any other tool that
   * mutates the file's bytes). After a write the on-disk mtime/size will
   * differ from any prior Read snapshot, so we refresh the cached
   * fingerprint to the post-write Stats; otherwise the next Edit would
   * see its own write as a "stale" external change.
   *
   * Read metadata is **always** refreshed alongside the write, not
   * just for brand-new entries. Ordinary writes author current content and
   * therefore count as having seen it; recovered writes retain the separate
   * read-baseline restriction below. Plain text writers use
   * the default `cacheable: true`; structured writers such as notebook cell
   * editors can set `cacheable: false` so regular Edit / WriteFile still
   * reject the file as a non-text payload. Recovered edits must explicitly
   * pass readBaselineNeedsRefresh, including after atomic inode replacement:
   * the new entry cannot inherit the old inode's baseline state. Only a
   * successful text recordRead clears that state on an existing entry.
   *
   * As with {@link recordRead}, an `ino === 0` write returns a
   * **detached** entry that was never added to the map.
   *
   * 日本語
   * 書き込みの成功（Edit、WriteFile、その他ファイルのバイトを変更するツール）を記録する。書き込み後はディスク上の
   * mtime/size が以前の Read のスナップショットと異なるので、キャッシュの指紋を書き込み後の Stats に更新する。
   * そうしないと、次の Edit が自分自身の書き込みを「stale」な外部変更と見なしてしまう。
   *
   * 読み込みのメタデータは、新規エントリに限らず **常に** 書き込みと一緒に更新する。通常の書き込みは現在の内容を
   * 作成したのだから、それを見たものとみなせる。復旧された書き込みは、下記の別個の読み込み基準制限を保持する。
   * プレーンテキストの書き込みはデフォルトの `cacheable: true` を使い、ノートブックのセル編集のような構造化された
   * 書き込みは `cacheable: false` を指定でき、通常の Edit / WriteFile が引き続きそのファイルを非テキストのペイロードとして
   * 拒否するようにできる。復旧された編集は、アトミックな inode 置き換えの後も含め、readBaselineNeedsRefresh を明示的に
   * 渡さなければならない: 新しいエントリは古い inode の基準状態を引き継げないため。既存エントリでその状態を解除できるのは、
   * テキストの recordRead の成功だけである。
   *
   * {@link recordRead} と同様に、`ino === 0` の書き込みは Map に追加されない **切り離された** エントリを返す。
   */
  recordWrite(
    absPath: string,
    stats: Stats,
    opts: { cacheable?: boolean; readBaselineNeedsRefresh?: true } = {},
  ): FileReadEntry {
    const entry = FileReadCache.hasVerifiableIdentity(stats)
      ? this.upsert(absPath, stats)
      : FileReadCache.createEntry(absPath, stats);
    const now = Date.now();
    entry.lastWriteAt = now;
    entry.lastReadAt = now;
    entry.readBaselineNeedsRefresh =
      opts.readBaselineNeedsRefresh ?? entry.readBaselineNeedsRefresh;
    entry.lastReadWasFull = !entry.readBaselineNeedsRefresh;
    entry.lastReadCacheable = opts.cacheable ?? true;
    // A recovery preserves unread external bytes; only ordinary writes can
    // make the complete result quotable from history.
    // 復旧はまだ読まれていない外部のバイトを保持するので、完全な結果を履歴から引用可能にできるのは通常の書き込みだけ。
    entry.readResidentInHistory = !entry.readBaselineNeedsRefresh;
    return entry;
  }

  /**
   * Compare the cached fingerprint against `stats` for the same inode.
   *
   *  - `unverifiable` — the filesystem reported `ino === 0`, so the
   *    file identity cannot be safely compared or cached.
   *  - `unknown` — no entry. The file has never been Read or written in
   *    this session.
   *  - `stale`   — entry exists but mtime or size differs. The file has
   *    been changed by something outside our control (or by us, before
   *    this stats call was taken).
   *  - `fresh`   — entry exists and mtime + size match the last recorded
   *    operation. A recovered write may still require Read-baseline refresh;
   *    fingerprint freshness alone does not authorize a full overwrite.
   *
   * Note: mtime + size is a best-effort fingerprint, not a hash. A file
   * rewritten with identical mtime *and* identical size will read as
   * `fresh`. In practice the Edit path catches this via the
   * `0 occurrences` failure mode, which prompts the model to re-read.
   *
   * 日本語
   * 同じ inode について、キャッシュされた指紋と `stats` を比較する。
   *
   *  - `unverifiable` — ファイルシステムが `ino === 0` を報告したため、ファイルの同一性を安全に比較・キャッシュできない。
   *  - `unknown` — エントリが無い。このセッションでファイルが一度も Read も書き込みもされていない。
   *  - `stale`   — エントリはあるが mtime かサイズが異なる。ファイルが我々の管理外の何かによって
   *    （あるいはこの stats を取る前に我々自身によって）変更された。
   *  - `fresh`   — エントリがあり、mtime とサイズが直近に記録した操作と一致する。復旧された書き込みでは
   *    依然として読み込み基準の更新が必要な場合があり、指紋が新しいことだけでは全体上書きは許可されない。
   *
   * 注意: mtime + size はハッシュではなくベストエフォートの指紋である。mtime *と* サイズが同一のまま書き換えられた
   * ファイルは `fresh` と判定される。実際には Edit の経路が `0 occurrences`（置換対象が見つからない）失敗で
   * これを捕捉し、モデルに再読込を促す。
   */
  check(stats: Stats): FileReadCheckResult {
    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      return { state: 'unverifiable' };
    }

    const entry = this.byInode.get(FileReadCache.inodeKey(stats));
    if (!entry) return { state: 'unknown' };
    if (entry.mtimeMs !== stats.mtimeMs || entry.sizeBytes !== stats.size) {
      return { state: 'stale', entry };
    }
    return { state: 'fresh', entry };
  }

  /**
   * Mark the entry for `stats` as no longer quotable from conversation
   * history — its read/edit/write output was blanked by idle
   * microcompaction.
   *
   * Surgical alternative to {@link clear} for microcompaction: only the
   * residency flags ({@link FileReadEntry.readResidentInHistory} and
   * {@link FileReadEntry.lastReadRangeResident}) are disarmed; the
   * fingerprint / `lastReadAt` / `lastReadCacheable` that
   * read-before-write depends on are preserved (that is the issue
   * #4239 fix).
   *
   * Returns `true` if a matching entry was found and disarmed; `false`
   * if there is no entry for `stats` (never tracked, or `stats`
   * resolved to a different inode than recorded — file replaced /
   * symlink retargeted since the read). A `false` can still leave a
   * stale entry armed, so callers that know the original path should
   * fall back to {@link invalidateByPath}; callers without a path must
   * fall back to {@link clear}.
   *
   * 日本語
   * `stats` に対応するエントリを、もう会話履歴から引用できない状態としてマークする。その読み込み/編集/書き込みの
   * 出力がアイドル時のマイクロコンパクションで空にされた場合に使う。
   *
   * マイクロコンパクション用の {@link clear} のピンポイント版: 履歴滞在フラグ（{@link FileReadEntry.readResidentInHistory}
   * と {@link FileReadEntry.lastReadRangeResident}）だけを無効化し、書く前の読み込みチェックが依存する指紋 /
   * `lastReadAt` / `lastReadCacheable` は保持する（これが issue #4239 の修正）。
   *
   * 一致するエントリが見つかって無効化したら `true`。`stats` に対するエントリが無ければ（追跡されていない、または
   * `stats` が記録時と別の inode に解決された — 読み込み以降にファイルが置き換えられた / シンボリックリンクの
   * 向き先が変わった）`false`。`false` でも古いエントリが有効なまま残りうるので、元のパスを知っている呼び出し側は
   * {@link invalidateByPath} にフォールバックすべきで、パスを持たない呼び出し側は {@link clear} にフォールバックしなければならない。
   * 【補足】呼び出し元: packages/core/src/services/local-execution-environment.ts。
   */
  markReadEvictedFromHistory(stats: Stats): boolean {
    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      return false;
    }

    const entry = this.byInode.get(FileReadCache.inodeKey(stats));
    if (entry) {
      entry.readResidentInHistory = false;
      entry.lastReadRangeResident = false;
      return true;
    }
    return false;
  }

  /** Disarm quote-back after truncation without revoking prior-read rights. （切り詰め後に、事前読み込み権は取り消さずに履歴からの引用だけを無効化する） */
  markAllReadsEvictedFromHistory(): void {
    for (const entry of this.byInode.values()) {
      entry.readResidentInHistory = false;
      entry.lastReadRangeResident = false;
    }
  }

  /** Remove the entry for the given Stats, if any. （指定 Stats のエントリがあれば削除する） */
  invalidate(stats: Stats): void {
    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      return;
    }

    this.byInode.delete(FileReadCache.inodeKey(stats));
  }

  /**
   * Best-effort targeted fallback when a caller cannot resolve a path to the
   * inode it previously read (for example the file was deleted or replaced).
   * Prefer {@link invalidate} / {@link markReadEvictedFromHistory} when Stats
   * are available; this only matches the last observed path string.
   *
   * 日本語
   * 呼び出し側が、以前読んだ inode にパスを解決できない場合（例: ファイルが削除・置き換えられた）の、ベストエフォートの
   * 対象限定フォールバック。Stats が得られるなら {@link invalidate} / {@link markReadEvictedFromHistory} を優先すること。
   * これは最後に観測したパス文字列と一致するものだけを対象にする。
   * 【補足】Map を走査中に delete しているが、JavaScript の Map は反復中の削除を安全に扱える（Java の
   * ConcurrentModificationException のような例外は起きない）。
   *
   * @returns true when at least one entry was removed.（1 件以上削除したら true）
   */
  invalidateByPath(absPath: string): boolean {
    const target = resolvePath(absPath);
    let removed = false;
    for (const [key, entry] of this.byInode) {
      if (
        entry.realPath === absPath ||
        resolvePath(entry.realPath) === target
      ) {
        this.byInode.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  // 【補足】dropEntries() と違い clearGeneration を進めるので、進行中の読み込みは結果を記録しなくなる。
  /** Drop every entry. Used by tests and on Config shutdown. （全エントリを破棄する。テストと Config の終了時に使う） */
  clear(): void {
    this.clearGeneration++;
    this.dropEntries();
  }

  // 【補足】世代番号は変えない。呼び出し元: packages/core/src/services/memoryPressureMonitor.ts（メモリ逼迫時）。
  /** Reclaim local cache memory without invalidating another runtime's reads. （他のランタイムの読み込みを無効化せずに、ローカルキャッシュのメモリだけを回収する） */
  dropEntries(): void {
    this.byInode.clear();
  }

  // 【補足】clear() の世代番号。非同期処理の前後で値を比べ、途中で clear() されたかを検出するのに使う。
  getClearGeneration(): number {
    return this.clearGeneration;
  }

  /**
   * Evict entries whose most recent Read (or Write; both set
   * {@link FileReadEntry.lastReadAt}) is older than `minutes`.
   *
   * This is a memory-pressure-driven eviction: it targets entries the
   * model is least likely to need again, trading cache hit rate for lower
   * memory footprint. Unlike {@link clear}, it preserves recently-read
   * entries so the file_unchanged fast-path stays available for active
   * files.
   *
   * 日本語
   * 直近の Read（または Write。どちらも {@link FileReadEntry.lastReadAt} を設定する）が `minutes` 分より古い
   * エントリを追い出す。
   *
   * これはメモリ逼迫を契機とする追い出しで、モデルが再び必要とする可能性が最も低いエントリを対象にし、
   * キャッシュヒット率と引き換えにメモリ使用量を減らす。{@link clear} と異なり最近読まれたエントリは残すので、
   * 活発に使われているファイルでは file_unchanged 高速経路が引き続き使える。
   * 【補足】minutes が 1 未満や非有限の値なら何もしない（誤って全件消すのを防ぐ）。
   *
   * @returns Number of entries evicted.（追い出したエントリ数）
   */
  evictNotAccessedSince(minutes: number): number {
    if (!Number.isFinite(minutes) || minutes < 1) {
      return 0;
    }

    const cutoff = Date.now() - minutes * 60 * 1000;
    let evicted = 0;

    for (const [key, entry] of this.byInode) {
      if (entry.lastReadAt !== undefined && entry.lastReadAt < cutoff) {
        this.byInode.delete(key);
        evicted++;
      }
    }

    return evicted;
  }

  /** Number of tracked entries. Diagnostic / test use only. （追跡中のエントリ数。診断・テスト専用） */
  size(): number {
    return this.byInode.size;
  }

  // 【補足】キーが既にあれば指紋（パス・mtime・サイズ）を更新して Map の末尾へ移動し、無ければ新規作成する。
  // フラグ類は変更しない（recordRead / recordWrite 側で設定する）。
  private upsert(absPath: string, stats: Stats): FileReadEntry {
    const key = FileReadCache.inodeKey(stats);
    const existing = this.byInode.get(key);
    if (existing) {
      // Bump: move existing entry to the end of the FIFO queue so that
      // frequently-updated entries survive eviction.
      // 更新: 既存エントリを FIFO キューの末尾へ移し、頻繁に更新されるエントリが追い出されにくくする。
      // 【補足】Map は再 set しても順序が変わらないため、いったん delete してから set し直している。
      this.byInode.delete(key);
      existing.realPath = absPath;
      existing.mtimeMs = stats.mtimeMs;
      existing.sizeBytes = stats.size;
      this.byInode.set(key, existing);
      return existing;
    }
    // Evict oldest entry when cache exceeds MAX_ENTRIES (FIFO)
    // キャッシュが MAX_ENTRIES を超える場合は最も古いエントリを追い出す（FIFO）
    if (this.byInode.size >= FileReadCache.MAX_ENTRIES) {
      const oldestKey = this.byInode.keys().next().value;
      if (oldestKey) {
        this.byInode.delete(oldestKey);
      }
    }
    const entry = FileReadCache.createEntry(absPath, stats);
    this.byInode.set(key, entry);
    return entry;
  }

  // 【補足】すべてのフラグを false にした初期エントリを作る（Map には登録しない）。
  private static createEntry(absPath: string, stats: Stats): FileReadEntry {
    return {
      inodeKey: FileReadCache.inodeKey(stats),
      realPath: absPath,
      mtimeMs: stats.mtimeMs,
      sizeBytes: stats.size,
      lastReadWasFull: false,
      lastReadCacheable: false,
      readBaselineNeedsRefresh: false,
      readResidentInHistory: false,
      lastReadRangeResident: false,
    };
  }
}
