/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Efficient JSONL (JSON Lines) file utilities.
 *
 * Reading operations:
 * - readLines() - Reads the first N records efficiently using buffered I/O
 * - read() - Reads entire file into memory as array
 *
 * Writing operations:
 * - writeLine() - Async append with mutex-based concurrency control
 * - writeLineSync() - Sync append (use in non-async contexts)
 * - write() - Overwrites entire file with array of objects
 *
 * Utility operations:
 * - countLines() - Counts non-empty lines
 * - exists() - Checks if file exists and is non-empty
 *
 * 日本語
 * 効率的な JSONL（JSON Lines: 1 行に 1 つの JSON を書く形式）ファイルのユーティリティ。
 *
 * 読み取り操作:
 * - readLines() - バッファ付き I/O で先頭 N 件のレコードを効率よく読む
 * - read() - ファイル全体を配列としてメモリに読み込む
 *
 * 書き込み操作:
 * - writeLine() - ミューテックスによる並行制御付きの非同期追記
 * - writeLineSync() - 同期的な追記（非同期にできない文脈で使う）
 * - write() - オブジェクトの配列でファイル全体を上書きする
 *
 * ユーティリティ操作:
 * - countLines() - 空でない行を数える
 * - exists() - ファイルが存在し、かつ空でないかを確認する
 */
// 【補足】このファイルの役割: セッションの会話記録（chat recording）、エージェントのトランスクリプト、
// ワークフローのジャーナル、使用量履歴などの JSONL 永続化を担う共通基盤。
// - 主な呼び出し元: packages/core/src/services/sessionService.ts、packages/core/src/agents/agent-transcript.ts、
//   packages/core/src/agents/runtime/workflow-journal.ts、packages/core/src/services/usageHistoryService.ts。
// - 重要な設計: 追記が中断されて改行が欠け、2 レコードが `}{` で連結された「壊れた行」からもレコードを
//   復元する耐性読み取り（parseLineTolerant 系）と、追記前にファイル末尾が改行で終わっているかを
//   検査して壊れた行を作らないようにする仕組み（tail inspection）。

import * as nodeConstants from 'node:constants';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './atomicFileWrite.js';
import readline from 'node:readline';
import { addAbortSignal } from 'node:stream';
import { finished } from 'node:stream/promises';
import { Mutex } from 'async-mutex';
import {
  createDebugLogger,
  getActiveDebugSessionLogPath,
  isDebugLogFileEnabled,
} from './debugLogger.js';

const debugLogger = createDebugLogger('JSONL');

// 【補足】read() のオプション。throwOnNonEnoentError: ENOENT（ファイルなし）以外の読み取りエラーを
// 握りつぶさず投げる。onIncompleteRead: 一部の行が完全に復元できなかったときに呼ばれるコールバック。
type JsonlReadOptions = {
  throwOnNonEnoentError?: boolean;
  onIncompleteRead?: () => void;
};

// 【補足】readLines 系のオプション。signal: 中断用の AbortSignal。stream: 既に開いた読み取りストリームを渡す場合。
type JsonlReadLinesOptions = {
  signal?: AbortSignal;
  stream?: fs.ReadStream;
};

// 【補足】1 行の解析結果。records は復元できたレコード、complete はその行が欠けなく解析できたか。
interface ParsedJsonlLine<T> {
  records: T[];
  complete: boolean;
}

/**
 * A map of file paths to mutexes for preventing concurrent writes.
 * （同時書き込みを防ぐための、ファイルパス → ミューテックスの Map）
 * 【補足】Node.js はシングルスレッドだが、非同期の追記処理は await の途中で別の追記と交互に進み得るので、
 * 同じファイルへの writeLine() を直列化するためにファイルごとのロックを使う。
 */
const fileLocks = new Map<string, Mutex>();

// 【補足】テスト専用: 現在保持しているファイルロックの数を返す（ロックのリーク検出用）。
export function _getFileLockCountForTest(): number {
  return fileLocks.size;
}

/**
 * Gets or creates a mutex for a specific file path.
 * （指定したファイルパスのミューテックスを取得する。無ければ作成する）
 */
function getFileLock(filePath: string): Mutex {
  if (!fileLocks.has(filePath)) {
    fileLocks.set(filePath, new Mutex());
  }
  return fileLocks.get(filePath)!;
}

/**
 * Recovers parsed objects from a single physical line that may contain one
 * or more concatenated top-level JSON objects (i.e. a missing newline
 * separator left two records glued together as `}{`). Walks the line with a
 * brace-depth counter that respects string boundaries and `\` escapes, then
 * tries `JSON.parse` on each balanced top-level fragment. Fragments that
 * still fail to parse are skipped silently — the caller decides whether to
 * warn.
 *
 * **Limitation**: only top-level `{...}` records are recovered. A glued line
 * whose records are top-level arrays (`[...][...]`) will not split. All
 * existing JSONL writers in this codebase produce object records, so this
 * matches the actual corruption shape — extend if that ever changes.
 *
 * Exported for unit tests; not part of the module's stable surface.
 *
 * 日本語
 * 1 つまたは複数のトップレベル JSON オブジェクトが連結された可能性のある（つまり改行区切りが欠けて
 * 2 つのレコードが `}{` のようにくっついた）1 行の物理行から、解析済みオブジェクトを復元する。
 * 文字列の境界と `\` エスケープを考慮した波括弧の深さカウンタで行を走査し、釣り合いの取れた
 * トップレベルの断片それぞれに `JSON.parse` を試す。それでも解析できない断片は黙って飛ばす
 * （警告するかは呼び出し側が決める）。
 *
 * **制限**: 復元されるのはトップレベルの `{...}` レコードだけ。レコードがトップレベルの配列
 * （`[...][...]`）で連結された行は分割されない。このコードベースの既存の JSONL 書き込み処理は
 * すべてオブジェクトのレコードを出力するので、実際の破損の形に合っている。それが変わったら拡張すること。
 *
 * 単体テスト用に export している。モジュールの安定した公開 API ではない。
 * 【注意: 実装との差異】この関数自体は export されていない。テスト用に export されているのは下の
 * ラッパー `_recoverObjectsFromLine`（records だけを返す）である。
 * 【補足】complete が true になるのは、復元できたレコードが 1 件以上あり、文字列外にゴミ文字が無く、
 * 波括弧の釣り合いが取れ、すべての断片が解析できた場合だけ。
 */
function recoverObjectsFromLine<T = unknown>(line: string): ParsedJsonlLine<T> {
  const out: T[] = [];
  let depth = 0;
  let inString = false;
  let escape = false;
  let start = -1;
  let complete = true;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      if (depth === 0) complete = false;
      inString = true;
      continue;
    }
    if (c === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        const fragment = line.slice(start, i + 1);
        try {
          out.push(JSON.parse(fragment) as T);
        } catch {
          complete = false;
          // Skip un-parseable fragment; caller may still recover others.
          // 解析できない断片は飛ばす。呼び出し側は他の断片をまだ復元できるかもしれない。
        }
        start = -1;
      } else if (depth < 0) {
        complete = false;
        // Unbalanced close brace — reset and keep scanning for the next
        // well-formed object rather than giving up on the whole line.
        // 釣り合わない閉じ波括弧。行全体を諦めるのではなく、リセットして次の正しい形のオブジェクトを探し続ける。
        depth = 0;
        start = -1;
      }
    } else if (depth === 0 && !/\s/.test(c)) {
      complete = false;
    }
  }
  return {
    records: out,
    complete:
      complete && out.length > 0 && depth === 0 && !inString && start === -1,
  };
}

// 【補足】テスト用の公開ラッパー（先頭の `_` はテスト専用であることを示す慣例）。
export function _recoverObjectsFromLine<T = unknown>(line: string): T[] {
  return recoverObjectsFromLine<T>(line).records;
}

/**
 * Parses a single physical JSONL line tolerantly. Returns the parsed records:
 * one if the line is well-formed, multiple if it is `}{`-glued from an
 * interrupted append (the #3606 corruption shape), zero if nothing can be
 * recovered. Use this from any streaming reader that walks JSONL line-by-line
 * and wants the same recovery semantics as `read()` / `readLines()`.
 *
 * Non-object JSON values (e.g. a bare `null`, `42`, or `[1,2,3]` line) are
 * filtered out: JSONL records in this codebase are always objects, and
 * forwarding scalars or arrays would trip property accesses in callers
 * (`record.type`, `record.uuid`).
 *
 * 日本語
 * 1 つの物理 JSONL 行を寛容に（tolerant に）解析する。解析済みレコードを返す: 行が正しい形なら 1 件、
 * 中断された追記で `}{` 連結された行（#3606 の破損の形）なら複数件、何も復元できなければ 0 件。
 * JSONL を 1 行ずつたどるストリーミング読み取り処理から、`read()` / `readLines()` と同じ復元の
 * 意味論を得たい場合にこれを使う。
 *
 * オブジェクト以外の JSON 値（例: 単独の `null`、`42`、`[1,2,3]` の行）は除外する。このコードベースの
 * JSONL レコードは常にオブジェクトであり、スカラーや配列を渡すと呼び出し側のプロパティアクセス
 * （`record.type`、`record.uuid`）が失敗してしまうため。
 * 【補足】まず高速な JSON.parse を試し、失敗したときだけ recoverObjectsFromLine() で復元を試みる。
 */
export function parseLineTolerantWithIntegrity<T>(
  line: string,
  filePath: string,
): ParsedJsonlLine<T> {
  try {
    const parsed = JSON.parse(line);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
    ) {
      return { records: [parsed as T], complete: true };
    }
    debugLogger.warn(`Skipping non-object JSONL value in ${filePath}`);
    return { records: [], complete: false };
  } catch {
    const recovered = recoverObjectsFromLine<T>(line);
    if (recovered.records.length === 0) {
      debugLogger.warn(`Failed to parse line in ${filePath}`);
    } else {
      debugLogger.warn(
        `Recovered ${recovered.records.length} record(s) from malformed line in ${filePath}`,
      );
    }
    return recovered;
  }
}

// 【補足】parseLineTolerantWithIntegrity() から records だけを返す簡易版。
export function parseLineTolerant<T>(line: string, filePath: string): T[] {
  return parseLineTolerantWithIntegrity<T>(line, filePath).records;
}

// 【補足】readline インターフェースと読み取りストリームを確実に閉じる。ストリームの終了（finished）を
// 待ってから戻るので、呼び出し側が戻った時点でファイルディスクリプタが解放されている。
async function closeLineReader(
  rl: readline.Interface | undefined,
  fileStream: fs.ReadStream | undefined,
): Promise<void> {
  rl?.close();
  if (!fileStream || fileStream.closed) {
    return;
  }

  const closed = finished(fileStream, { cleanup: true }).catch(() => undefined);
  if (!fileStream.destroyed) {
    fileStream.destroy();
  }
  await closed;
}

// 【補足】readLines() と readLinesWithIntegrity() の共通実装。先頭から最大 count 件を読む。
// budget='records' ならレコード数で、'lines' なら空でない行数で上限を数える（1 行から複数レコードが
// 復元されることがあるため、両者は異なる）。`for await (const line of rl)` は readline の非同期イテレーターで、
// ファイルを 1 行ずつストリーミングで読む（全体をメモリに載せない）。
// signal で中断された場合は AbortError を投げ、それ以外のエラーはログに残して空の結果を返す。
async function readLinesWithIntegrityInternal<T = unknown>(
  filePath: string,
  count: number,
  options: JsonlReadLinesOptions = {},
  budget: 'records' | 'lines' = 'records',
): Promise<{ records: T[]; complete: boolean }> {
  let fileStream = options.stream;
  let rl: readline.Interface | undefined;
  try {
    options.signal?.throwIfAborted();
    if (fileStream && options.signal)
      addAbortSignal(options.signal, fileStream);
    fileStream ??= options.signal
      ? fs.createReadStream(filePath, { signal: options.signal })
      : fs.createReadStream(filePath);
    rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    const results: T[] = [];
    let complete = true;
    let scannedLines = 0;
    for await (const line of rl) {
      if (
        (budget === 'records' && results.length >= count) ||
        (budget === 'lines' && scannedLines >= count)
      ) {
        break;
      }
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      scannedLines++;
      const parsed = parseLineTolerantWithIntegrity<T>(trimmed, filePath);
      // 【補足】`a &&= b` は `a = a && b` の短縮形。1 行でも不完全なら complete は false のまま。
      complete &&= parsed.complete;
      for (const obj of parsed.records) {
        if (budget === 'records' && results.length >= count) break;
        results.push(obj);
      }
      if (
        (budget === 'records' && results.length >= count) ||
        (budget === 'lines' && scannedLines >= count)
      ) {
        break;
      }
    }

    options.signal?.throwIfAborted();
    return { records: results, complete };
  } catch (error) {
    options.signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.error(
        `Error reading up to ${count} ${budget} from ${filePath}:`,
        error,
      );
    }
    return { records: [], complete: false };
  } finally {
    await closeLineReader(rl, fileStream);
    options.signal?.throwIfAborted();
  }
}

export async function readLines<T = unknown>(
  filePath: string,
  count: number,
  options: JsonlReadLinesOptions = {},
): Promise<T[]> {
  // The slice preserves this reader's record-budget contract: at most `count`
  // records even when a glued line recovers several.
  // slice によって、連結された行から複数件が復元された場合でも「最大 `count` 件のレコード」という
  // このリーダーのレコード数の約束を守る。
  return (
    await readLinesWithIntegrityInternal<T>(filePath, count, options)
  ).records.slice(0, count);
}

/**
 * Reads every record from the first `count` non-empty lines. `complete`
 * reports whether each of those lines was fully recoverable, so fail-closed
 * callers get a deterministic line-prefix coverage rather than one that
 * shrinks when early lines are `}{`-glued.
 *
 * 日本語
 * 先頭から `count` 行の空でない行に含まれるすべてのレコードを読む。`complete` はそれらの行が
 * 1 行残らず完全に復元できたかを報告する。これにより、安全側に倒す（fail-closed）呼び出し側は、
 * 先頭の行が `}{` 連結されていると縮んでしまう範囲ではなく、決定的な「先頭何行分」の範囲を得られる。
 */
export async function readLinesWithIntegrity<T = unknown>(
  filePath: string,
  count: number,
  options: JsonlReadLinesOptions = {},
): Promise<{ records: T[]; complete: boolean }> {
  return readLinesWithIntegrityInternal<T>(filePath, count, options, 'lines');
}

/**
 * Reads all lines from a JSONL file.
 * Returns an array of parsed objects.
 *
 * 日本語
 * JSONL ファイルのすべての行を読み、解析済みオブジェクトの配列を返す。
 * 【補足】ファイルが無い（ENOENT）場合は空配列。それ以外のエラーは既定ではログに残して空配列を返すが、
 * throwOnNonEnoentError なら例外を投げる。
 */
export async function read<T = unknown>(
  filePath: string,
  options: JsonlReadOptions = {},
): Promise<T[]> {
  let fileStream: fs.ReadStream | undefined;
  let rl: readline.Interface | undefined;
  try {
    fileStream = fs.createReadStream(filePath);
    rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    const results: T[] = [];
    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const parsed = parseLineTolerantWithIntegrity<T>(trimmed, filePath);
      if (!parsed.complete) options.onIncompleteRead?.();
      for (const obj of parsed.records) results.push(obj);
    }

    return results;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      options.onIncompleteRead?.();
      debugLogger.error(`Error reading ${filePath}:`, error);
      if (options.throwOnNonEnoentError) {
        throw error;
      }
    }
    return [];
  } finally {
    await closeLineReader(rl, fileStream);
  }
}

/**
 * Per-directory cache: once we've successfully created a parent dir we don't
 * need to mkdir again on subsequent writes. Cuts an async syscall off every
 * hot-path write (chat session JSONL appends).
 *
 * 日本語
 * ディレクトリ単位のキャッシュ: 一度親ディレクトリの作成に成功したら、以降の書き込みで再度 mkdir する
 * 必要はない。ホットパスの書き込み（チャットセッションの JSONL 追記）ごとに非同期のシステムコールを 1 つ省ける。
 */
const ensuredDirs = new Set<string>();
// 【補足】ファイル末尾を検査できなかったことの診断（警告）をファイルごとに管理する状態。
// attempts: 報告を試みた回数、pending: 報告処理中か、retained: 記録を保持しているか、
// retryAfter: 次に再試行してよい時刻（エポックミリ秒）。同じ警告を何度も出さないための仕組み。
interface TailDiagnosticEntry {
  attempts: number;
  pending: boolean;
  retained: boolean;
  retryAfter: number;
}
const diagnosedTailReadFailures = new Map<string, TailDiagnosticEntry>();
const MAX_DIAGNOSED_TAIL_READ_FAILURES = 128;
const MAX_TAIL_DIAGNOSTIC_DELIVERY_ATTEMPTS = 3;
// Same magnitude as the token-usage write-failure cooldown, so best-effort
// local write diagnostics share one retry window.
// トークン使用量の書き込み失敗時のクールダウンと同じ大きさにし、ベストエフォートのローカル書き込み診断が
// 1 つの再試行間隔を共有するようにする。
const TAIL_DIAGNOSTIC_RETRY_COOLDOWN_MS = 60_000;
// Tail inspection deliberately keeps its own short-lived handle per append:
// it checks the record boundary left by an interrupted append, and staying
// separate from the append/fsync path keeps this bugfix focused. Merging the
// two onto one handle is an independent performance change.
//
// 日本語
// 末尾の検査は、意図的に追記ごとに自前の短命なハンドルを使う。中断された追記が残したレコード境界を
// 確認するためのもので、追記／fsync の経路と分けておくことでこのバグ修正の焦点を絞っている。
// 両者を 1 つのハンドルにまとめるのは、独立した性能改善の変更である。
const tailProbeFlags = nodeConstants.O_RDONLY | (nodeConstants.O_NONBLOCK ?? 0);

// 【補足】ファイル末尾を検査できなかったことをデバッグログに警告する。ただし同じキーで何度も警告しないよう、
// TailDiagnosticEntry で試行回数・配送状態・クールダウンを管理する（最大 128 キー、各最大 3 回、
// 使い切ったら 60 秒に 1 回だけ再試行）。
function reportUninspectableTail(
  diagnosticKey: string,
  filePath: string,
  error: unknown,
): void {
  const previous = diagnosedTailReadFailures.get(diagnosticKey);
  // An in-flight write already covers this key, and a delivered one needs no
  // repeat.
  // このキーはすでに進行中の書き込みでカバーされているか、配送済みなので繰り返す必要がない。
  if (previous?.retained || previous?.pending) return;
  const now = Date.now();
  const exhausted =
    previous !== undefined &&
    previous.attempts >= MAX_TAIL_DIAGNOSTIC_DELIVERY_ATTEMPTS;
  // A spent budget admits one probe per cooldown window rather than staying
  // silent forever, so a repaired sink can report again. The counter is never
  // reset: clearing it would retry a permanently broken sink on every append.
  //
  // 日本語
  // 試行回数を使い切っても永遠に黙るのではなく、クールダウン期間ごとに 1 回だけ試す。これにより
  // 修復された出力先（sink）が再び報告できる。カウンタは決してリセットしない。リセットすると、
  // 恒久的に壊れた出力先に対して追記のたびに再試行してしまう。
  if (exhausted && now < previous.retryAfter) return;

  if (
    !previous &&
    diagnosedTailReadFailures.size >= MAX_DIAGNOSED_TAIL_READ_FAILURES
  ) {
    // Only a slot whose delivery already failed is reclaimable. A retained slot
    // owns a delivered suppression and a pending slot owns an in-flight one;
    // discarding either is what let a churn of distinct paths re-warn on every
    // pass. With no reclaimable slot, skip the diagnostic instead.
    //
    // 日本語
    // 回収してよいのは、配送がすでに失敗した枠だけ。retained の枠は配送済みの抑止を、pending の枠は
    // 進行中の抑止を持っている。どちらかを捨てると、異なるパスが入れ替わり続けたときに毎回再警告が
    // 出てしまっていた。回収できる枠が無ければ、代わりに診断を省略する。
    const reclaimable = [...diagnosedTailReadFailures].find(
      ([, entry]) => !entry.retained && !entry.pending,
    );
    if (!reclaimable) return;
    diagnosedTailReadFailures.delete(reclaimable[0]);
  }

  const attempts = exhausted
    ? MAX_TAIL_DIAGNOSTIC_DELIVERY_ATTEMPTS
    : (previous?.attempts ?? 0) + 1;
  const entry: TailDiagnosticEntry = {
    attempts,
    pending: true,
    retained: false,
    retryAfter:
      attempts >= MAX_TAIL_DIAGNOSTIC_DELIVERY_ATTEMPTS
        ? now + TAIL_DIAGNOSTIC_RETRY_COOLDOWN_MS
        : 0,
  };
  diagnosedTailReadFailures.set(diagnosticKey, entry);

  const message = `Cannot inspect JSONL tail in ${filePath}; appending with a conservative newline separator:`;
  const warnWithDelivery = debugLogger.warnWithDelivery;
  if (warnWithDelivery) {
    warnWithDelivery.call(
      debugLogger,
      (delivered) => {
        // A stale completion must not replace state owned by a newer attempt.
        // 古い完了通知が、より新しい試行が持つ状態を置き換えてはならない。
        if (diagnosedTailReadFailures.get(diagnosticKey) !== entry) return;
        entry.pending = false;
        entry.retained = delivered;
      },
      message,
      error,
    );
    return;
  }

  // Compatibility loggers cannot report delivery, so preserve the previous
  // at-most-once best-effort diagnostic instead of retrying blindly.
  // 互換用のロガーは配送結果を報告できないので、闇雲に再試行するのではなく、従来どおりの
  // 「多くとも 1 回」のベストエフォートの診断を維持する。
  debugLogger.warn(message, error);
  entry.pending = false;
  entry.retained = true;
}

// 【補足】末尾の検査中に起きたエラーが「検査を省略して追記してよい」種類かを判定する。
// ENOENT（ファイルが無い）や読み取り権限の問題・一時的な使用不可なら true（追記は可能）、
// それ以外の想定外のエラーなら false（呼び出し側が例外を投げる）。必要なら警告も出す。
function canAppendWithoutTailInspection(
  filePath: string,
  error: unknown,
): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return true;

  // Node --permission reports a read denial with its own structured error.
  // Node の --permission（パーミッションモデル）は読み取り拒否を独自の構造化エラーで報告する。
  const readDeniedByPermissionModel =
    code === 'ERR_ACCESS_DENIED' &&
    (error as { permission?: string }).permission === 'FileSystemRead';
  // Windows can reject the read handle for a sharing violation while still
  // allowing the append handle.
  // Windows は共有違反（sharing violation）で読み取りハンドルを拒否しつつ、追記ハンドルは許すことがある。
  const windowsSharingViolation =
    code === 'EBUSY' && process.platform === 'win32';
  // A Linux file lease can reject the nonblocking read probe while the
  // normal blocking append succeeds after the lease is released.
  // Linux のファイルリースはノンブロッキングの読み取り調査を拒否することがあるが、通常のブロッキングの
  // 追記はリース解放後に成功する。
  const temporarilyUnavailable = code === 'EAGAIN';
  if (
    code !== 'EACCES' &&
    code !== 'EPERM' &&
    !readDeniedByPermissionModel &&
    !windowsSharingViolation &&
    !temporarilyUnavailable
  ) {
    return false;
  }

  // Preserve append-only files when the tail cannot be read, but expose that
  // tail inspection was skipped without flooding every subsequent line.
  // 末尾を読めないときも追記専用ファイルを守り（追記は行う）、末尾の検査を省略したことを、
  // 以降のすべての行で大量に警告することなく知らせる。
  if (!debugLogger.isEnabled() || !isDebugLogFileEnabled()) return true;
  const debugLogPath = getActiveDebugSessionLogPath();
  if (debugLogPath === null) return true;
  reportUninspectableTail(
    JSON.stringify([filePath, debugLogPath]),
    filePath,
    error,
  );
  return true;
}

/**
 * Descriptor-based syscalls (`FileHandle.read`, `FileHandle.stat`, `fstatSync`)
 * do not carry the pathname Node attaches to path-based errors, so a fatal tail
 * inspection would otherwise reach the caller without naming the file. Annotate
 * in place rather than wrapping: callers match on the original error object and
 * its `code`, and the substantive message stays a verbatim prefix.
 *
 * 日本語
 * ディスクリプタベースのシステムコール（`FileHandle.read`、`FileHandle.stat`、`fstatSync`）は、
 * Node がパスベースのエラーに付けるパス名を持たないので、末尾検査での致命的なエラーはファイル名を
 * 示さないまま呼び出し側に届いてしまう。ラップせずにその場で注記する。呼び出し側は元のエラー
 * オブジェクトとその `code` で照合し、本質的なメッセージは先頭にそのまま残る。
 */
function withTailInspectionFileContext(
  error: unknown,
  filePath: string,
): unknown {
  if (error instanceof Error && !error.message.includes(filePath)) {
    error.message = `${error.message} (file: ${filePath})`;
  }
  return error;
}

/**
 * Test-only: clear the per-write caches. Needed when tests mutate fs state at
 * the same paths across cases.
 * （テスト専用: 書き込みごとのキャッシュをクリアする。テストケース間で同じパスのファイルシステムの
 * 状態を変更するときに必要）
 */
export function _resetEnsuredDirsCacheForTest(): void {
  ensuredDirs.clear();
  diagnosedTailReadFailures.clear();
}

/**
 * Appends a line to a JSONL file with concurrency control.
 * Uses a per-file mutex so concurrent callers serialize, and `fs.promises`
 * so the actual I/O does not block the event loop.
 *
 * 日本語
 * 並行制御付きで JSONL ファイルに 1 行追記する。ファイルごとのミューテックスで並行する呼び出しを
 * 直列化し、実際の I/O には `fs.promises` を使ってイベントループをブロックしないようにする。
 * 【補足】処理手順:
 *   1) 親ディレクトリを（初回だけ）作成する
 *   2) 既存ファイルの最終 1 バイトを読み、改行（0x0a）で終わっていなければ先頭に '\n' を付ける
 *      （前回の追記が中断されて改行が欠けていても、新しいレコードが `}{` と連結されないようにする）
 *   3) 通常ファイルでない（FIFO 等）場合は、読み取りの調査をせず追記用ハンドルで直接扱う
 *   4) flush: true で追記し、レコードごとに fsync する
 *   5) 最後に、他に待っている人がいなければファイルロックを Map から削除する（メモリリーク防止）
 */
export async function writeLine(
  filePath: string,
  data: unknown,
): Promise<void> {
  const lock = getFileLock(filePath);
  try {
    await lock.runExclusive(async () => {
      const line = `${JSON.stringify(data)}\n`;
      const dir = path.dirname(filePath);
      if (!ensuredDirs.has(dir)) {
        await fs.promises.mkdir(dir, { recursive: true });
        ensuredDirs.add(dir);
      }
      let prefix = '';
      let existing: fs.promises.FileHandle | undefined;
      let appendHandle: fs.promises.FileHandle | undefined;
      let appendHandleReady = false;
      try {
        const fileStats = await fs.promises.stat(filePath);
        if (fileStats.isFile()) {
          existing = await fs.promises.open(filePath, tailProbeFlags);
          const stats = await existing.stat();
          if (stats.isFile() && stats.size > 0) {
            const lastByte = Buffer.allocUnsafe(1);
            const { bytesRead } = await existing.read(
              lastByte,
              0,
              1,
              stats.size - 1,
            );
            prefix = bytesRead === 1 && lastByte[0] === 0x0a ? '' : '\n';
          }
        } else {
          // Inspect and write through the same append-only handle. A read
          // probe is unnecessary here and could consume a FIFO's payload.
          // 検査と書き込みを同じ追記専用ハンドルで行う。ここで読み取りの調査は不要であり、
          // FIFO の中身を消費してしまう恐れもある。
          appendHandle = await fs.promises.open(filePath, 'a');
          existing = appendHandle;
          const stats = await appendHandle.stat();
          appendHandleReady = true;
          if (stats.isFile() && stats.size > 0) prefix = '\n';
        }
      } catch (error) {
        if (!canAppendWithoutTailInspection(filePath, error)) {
          throw withTailInspectionFileContext(error, filePath);
        }
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          // Recovery runs inside the catch, so its own descriptor errors would
          // otherwise escape without the file context the rethrow above adds.
          // 復旧処理は catch の中で動くので、その処理自身のディスクリプタのエラーは、そのままだと
          // 上の再 throw が付けるファイル情報なしで外に漏れてしまう。
          try {
            appendHandle = await fs.promises.open(filePath, 'a');
            existing = appendHandle;
            const stats = await appendHandle.stat();
            appendHandleReady = true;
            if (stats.isFile() && stats.size > 0) prefix = '\n';
          } catch (recoveryError) {
            throw withTailInspectionFileContext(recoveryError, filePath);
          }
        } else {
          prefix = '\n';
        }
      } finally {
        // Only a validated writer stays open for the append below.
        // 下の追記のために開いたままにするのは、検証済みの書き込みハンドルだけ。
        if (!appendHandleReady) await existing?.close();
      }
      const openAppender = appendHandleReady ? appendHandle : undefined;
      // flush:true fsyncs after each line so a process killed mid-write
      // doesn't leave a glued `}{` record on disk (closes #3681). On
      // Node v22/v24 strace shows string + utf8 + flush:true does fsync
      // correctly; passing a Buffer is forward-compat insurance against
      // any future C++ fast path that might bypass JS-side flush logic
      // for the string case, with no behavior delta on tested versions.
      // FileHandle.appendFile does not honor flush:true on this path;
      // explicitly match the per-record fsync below it.
      //
      // 日本語
      // flush:true は各行の後に fsync するので、書き込み途中で kill されたプロセスがディスク上に
      // 連結された `}{` レコードを残すことがない（#3681 を解決）。Node v22/v24 では strace により、
      // 文字列 + utf8 + flush:true で正しく fsync されることを確認済み。Buffer を渡すのは、将来の C++ の
      // 高速経路が文字列の場合に JS 側の flush 処理を迂回するかもしれないことへの前方互換の保険で、
      // テスト済みのバージョンでは挙動の差はない。FileHandle.appendFile はこの経路で flush:true を
      // 反映しないので、その下で明示的にレコードごとの fsync（sync()）を行って揃える。
      try {
        await fs.promises.appendFile(
          openAppender ?? filePath,
          Buffer.from(prefix + line, 'utf8'),
          {
            flush: true,
          },
        );
        await openAppender?.sync();
      } finally {
        await openAppender?.close();
      }
    });
  } finally {
    // 【補足】ロックが空いていて、かつ Map 内のロックが自分のものなら削除する（別の呼び出しが
    // 新しいロックを作っていた場合に、それを誤って消さないための同一性チェック）。
    if (fileLocks.get(filePath) === lock && !lock.isLocked()) {
      fileLocks.delete(filePath);
    }
  }
}

/**
 * Synchronous version of writeLine for use in non-async contexts.
 *
 * NOTE: this function is unsynchronized — there is no locking. The
 * `writeLine` async variant uses a per-file `Mutex` to serialize
 * concurrent writers, but that lock is bypassed by `writeLineSync`
 * and `write()`. Callers that share a JSONL file with concurrent
 * `writeLine()` callers must serialize externally.
 *
 * `flush: true` fsyncs after each appended record so a `kill -9`
 * mid-tool-call cannot leave a glued `}{` record on disk (closes
 * #3681). The line is converted to a `Buffer` for forward-compat
 * insurance — strace on Node v22/v24 confirms string + utf8 +
 * flush:true does fsync correctly today, but Buffer is the
 * unambiguous slow-path form and protects against any future C++
 * fast-path optimization that might bypass the flush hook for
 * strings.
 *
 * 日本語
 * 非同期にできない文脈で使う、writeLine の同期版。
 *
 * 注意: この関数は同期（排他制御）されていない。ロックは一切無い。非同期版の `writeLine` は
 * ファイルごとの `Mutex` で並行する書き込みを直列化するが、`writeLineSync` と `write()` は
 * そのロックを迂回する。並行する `writeLine()` の呼び出しと同じ JSONL ファイルを共有する呼び出し側は、
 * 外部で直列化しなければならない。
 *
 * `flush: true` は追記したレコードごとに fsync するので、ツール呼び出しの途中の `kill -9` でも
 * ディスク上に連結された `}{` レコードが残ることはない（#3681 を解決）。行は前方互換の保険として
 * `Buffer` に変換する。Node v22/v24 の strace で、現在は文字列 + utf8 + flush:true で正しく fsync される
 * ことを確認済みだが、Buffer は曖昧さのない低速経路の形であり、将来の C++ の高速経路の最適化が
 * 文字列に対して flush のフックを迂回する可能性から守ってくれる。
 * 【補足】末尾が改行で終わっていなければ '\n' を前置する処理は writeLine() と同じ。
 */
export function writeLineSync(filePath: string, data: unknown): void {
  const line = `${JSON.stringify(data)}\n`;
  // Ensure directory exists before writing
  // 書き込み前にディレクトリが存在することを確認する
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  let prefix = '';
  let descriptor: number | undefined;
  let appendDescriptor: number | undefined;
  let appendDescriptorReady = false;
  try {
    const fileStats = fs.statSync(filePath);
    if (fileStats.isFile()) {
      descriptor = fs.openSync(filePath, tailProbeFlags);
      const stats = fs.fstatSync(descriptor);
      if (stats.isFile() && stats.size > 0) {
        const lastByte = Buffer.allocUnsafe(1);
        const bytesRead = fs.readSync(
          descriptor,
          lastByte,
          0,
          1,
          stats.size - 1,
        );
        prefix = bytesRead === 1 && lastByte[0] === 0x0a ? '' : '\n';
      }
    } else {
      // Inspect and write through the same append-only handle. A read probe
      // is unnecessary here and could consume a FIFO's payload.
      // 検査と書き込みを同じ追記専用ハンドルで行う。ここで読み取りの調査は不要であり、
      // FIFO の中身を消費してしまう恐れもある。
      appendDescriptor = fs.openSync(filePath, 'a');
      descriptor = appendDescriptor;
      const stats = fs.fstatSync(appendDescriptor);
      appendDescriptorReady = true;
      if (stats.isFile() && stats.size > 0) prefix = '\n';
    }
  } catch (error) {
    if (!canAppendWithoutTailInspection(filePath, error)) {
      throw withTailInspectionFileContext(error, filePath);
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // Recovery runs inside the catch, so its own descriptor errors would
      // otherwise escape without the file context the rethrow above adds.
      // 復旧処理は catch の中で動くので、その処理自身のディスクリプタのエラーは、そのままだと
      // 上の再 throw が付けるファイル情報なしで外に漏れてしまう。
      try {
        appendDescriptor = fs.openSync(filePath, 'a');
        descriptor = appendDescriptor;
        const stats = fs.fstatSync(appendDescriptor);
        appendDescriptorReady = true;
        if (stats.isFile() && stats.size > 0) prefix = '\n';
      } catch (recoveryError) {
        throw withTailInspectionFileContext(recoveryError, filePath);
      }
    } else {
      prefix = '\n';
    }
  } finally {
    // Only a validated writer stays open for the append below.
    // 下の追記のために開いたままにするのは、検証済みの書き込みハンドルだけ。
    if (!appendDescriptorReady && descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }
  const openAppender = appendDescriptorReady ? appendDescriptor : undefined;
  try {
    fs.appendFileSync(
      openAppender ?? filePath,
      Buffer.from(prefix + line, 'utf8'),
      {
        flush: true,
      },
    );
  } finally {
    if (openAppender !== undefined) fs.closeSync(openAppender);
  }
}

/**
 * Overwrites a JSONL file with an array of objects.
 * Each object will be written as a separate line.
 *
 * 日本語
 * オブジェクトの配列で JSONL ファイルを上書きする。各オブジェクトは別々の行として書き込まれる。
 * 【補足】atomicWriteFileSync（一時ファイルに書いてからリネーム）で原子的に置き換えるので、
 * 書き込み途中で落ちても中途半端なファイルが残らない。
 */
export function write(filePath: string, data: unknown[]): void {
  // Terminate each record rather than joining with separators: joining an
  // empty array yields '' and the trailing newline then writes a 1-byte file
  // that read() reports as empty but exists() reports as non-empty.
  //
  // 日本語
  // 区切り文字で join するのではなく、各レコードを改行で終端させる。空配列を join すると '' になり、
  // その後に末尾の改行を書くと 1 バイトのファイルができ、read() は空と報告するのに exists() は
  // 空でないと報告してしまう。
  const lines = data.map((item) => `${JSON.stringify(item)}\n`).join('');
  // Ensure directory exists before writing
  // 書き込み前にディレクトリが存在することを確認する
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  atomicWriteFileSync(filePath, lines, { encoding: 'utf8' });
}

/**
 * Counts the number of non-empty lines in a JSONL file.
 * （JSONL ファイルの空でない行の数を数える。ファイルが無ければ 0）
 */
export async function countLines(filePath: string): Promise<number> {
  let fileStream: fs.ReadStream | undefined;
  let rl: readline.Interface | undefined;
  try {
    fileStream = fs.createReadStream(filePath);
    rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    let count = 0;
    for await (const line of rl) {
      if (line.trim().length > 0) {
        count++;
      }
    }
    return count;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.error(`Error counting lines in ${filePath}:`, error);
    }
    return 0;
  } finally {
    await closeLineReader(rl, fileStream);
  }
}

/**
 * Checks if a JSONL file exists and is not empty.
 * （JSONL ファイルが存在し、かつ空でないかを確認する）
 */
export function exists(filePath: string): boolean {
  try {
    const stats = fs.statSync(filePath);
    return stats.isFile() && stats.size > 0;
  } catch {
    return false;
  }
}
