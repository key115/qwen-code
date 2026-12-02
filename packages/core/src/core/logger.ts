/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザー入力履歴（↑キーで呼び戻せるプロンプト履歴）と
// 会話チェックポイント（タグ名付きで保存する Content[]。現時点で本番コードからの
// saveCheckpoint / loadCheckpoint 呼び出しは見当たらない）をプロジェクト単位の一時
// ディレクトリ（Storage.getProjectTempDir()）に JSON で永続化する Logger クラス。
// - 履歴: <tmp>/<project-hash>/logs.json（全セッション共有の 1 ファイル）
// - チェックポイント: 同ディレクトリの checkpoint-<タグ>.json（タグごとに別ファイル）
// 主な呼び出し元: packages/cli/src/ui/hooks/useLogger.ts（new Logger）、
// packages/cli/src/ui/AppContainer.tsx（キャンセル時の removeLastUserMessage、↑履歴の getPreviousUserMessages）、
// packages/cli/src/ui/hooks/useDeleteCommand.ts（/delete 時の removeSessionsMessages）。
// 「テレメトリのロガー」ではなく、ユーザー向け履歴ストアである点に注意。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Content } from '@google/genai';
import type { Storage } from '../config/storage.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger, type DebugLogger } from '../utils/debugLogger.js';

const LOG_FILE_NAME = 'logs.json';

// 【補足】履歴エントリの種別。TypeScript の文字列 enum は Java の enum と違い、
// 実行時には単なる文字列値（'user' など）として JSON に保存される。
export enum MessageSenderType {
  USER = 'user',
  MODEL_SWITCH = 'model_switch',
}

// 【補足】logs.json の 1 行（1 エントリ）。messageId はセッション内で 0 から連番。
// (sessionId, messageId, timestamp, message, type) の組で行を一意に識別する。
export interface LogEntry {
  sessionId: string;
  messageId: number;
  timestamp: string;
  type: MessageSenderType;
  message: string;
}

// 【補足】モデル切り替えイベントの記述。reason はリテラル型のユニオン（列挙値のいずれか
// の文字列のみ許可）で、Java の enum を使わずに値を制限する TypeScript 流の書き方。
export interface ModelSwitchEvent {
  fromModel: string;
  toModel: string;
  reason: 'vision_auto_switch' | 'manual' | 'fallback' | 'other';
  context?: string;
}

// This regex matches any character that is NOT a letter (a-z, A-Z),
// a number (0-9), a hyphen (-), an underscore (_), or a dot (.).
// この正規表現は、英字（a-z, A-Z）、数字（0-9）、ハイフン（-）、アンダースコア（_）、
// ドット（.）以外の任意の文字にマッチする。
// 【注意: 実装との差異】このコメントが指す正規表現は現在のコードには存在しない
// （encodeTagName は encodeURIComponent を使っている）。過去実装の名残と思われる。

/**
 * Encodes a string to be safe for use as a filename.
 *
 * It replaces any characters that are not alphanumeric or one of `_`, `-`, `.`
 * with a URL-like percent-encoding (`%` followed by the 2-digit hex code).
 *
 * 日本語
 * 文字列をファイル名として安全に使えるようエンコードする。
 * 英数字と `_`、`-`、`.` 以外の文字を、URL 風のパーセントエンコーディング
 * （`%` + 2 桁の 16 進コード）に置き換える。
 * 【注意: 実装との差異】実際は encodeURIComponent なので、`!`、`~`、`*`、`'`、`(`、`)` は
 * エンコードされずそのまま残る。また非 ASCII 文字は UTF-8 の複数バイト分の %XX になる。
 * チェックポイントのタグからファイル名を作る _checkpointPath で使われる。
 *
 * @param str The input string to encode. （エンコードする入力文字列）
 * @returns The encoded, filename-safe string. （エンコード済みでファイル名に安全な文字列）
 */
export function encodeTagName(str: string): string {
  return encodeURIComponent(str);
}

/**
 * Decodes a string that was encoded with the `encode` function.
 *
 * It finds any percent-encoded characters and converts them back to their
 * original representation.
 *
 * 日本語
 * `encode` 関数でエンコードされた文字列をデコードする。
 * パーセントエンコードされた文字を探し、元の表現に戻す。
 * 【補足】ここでいう `encode` 関数は encodeTagName のこと。保存済みチェックポイントの
 * ファイル名からタグ名を復元する用途【推測】。
 *
 * @param str The encoded string to decode. （デコードするエンコード済み文字列）
 * @returns The decoded, original string. （デコードされた元の文字列）
 */
export function decodeTagName(str: string): string {
  try {
    return decodeURIComponent(str);
  } catch (_e) {
    // Fallback for old, potentially malformed encoding
    // 古い（不正な可能性のある）エンコード形式向けのフォールバック。
    // 【補足】decodeURIComponent は不正な %XX 並びで URIError を投げるため、
    // その場合は %XX を 1 バイト = 1 文字として素朴に置き換える。
    return str.replace(/%([0-9A-F]{2})/g, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
  }
}

// 【補足】Logger はセッションごとに 1 インスタンス作る想定（同一ファイルに対する
// 書き込みの直列化はインスタンス内のキューでしか保証されないため）。
// initialize() を await してから使う。未初期化のまま呼ぶと多くのメソッドは何もせず戻る。
export class Logger {
  private qwenDir: string | undefined;
  private logFilePath: string | undefined;
  private sessionId: string | undefined;
  private messageId = 0; // Instance-specific counter for the next messageId （インスタンス固有の「次の messageId」カウンタ）
  private initialized = false;
  private logs: LogEntry[] = []; // In-memory cache, ideally reflects the last known state of the file （メモリ上のキャッシュ。理想的には最後に把握したファイル状態を反映する）
  private lastLoggedUserEntry: LogEntry | null = null; // Tracks the most recently persisted USER entry for cancel-undo (mirrors claude-code's lastAddedEntry). （キャンセル時の取り消し用に、直近で永続化された USER エントリを追跡する。claude-code の lastAddedEntry に相当）
  // Per-instance write queue for the log-history file (logs.json).
  // `logMessage`, `removeLastUserMessage` and `removeSessionsMessages`
  // chain on this queue; their read → splice/append/filter → writeFile
  // cycle is otherwise non-atomic and a fast cancel + resubmit could make
  // removeLast clobber the just-appended entry. Checkpoint ops
  // (saveCheckpoint / deleteCheckpoint / loadCheckpoint) write to
  // *separate* files and are intentionally not serialized on this queue.
  //
  // 日本語
  // 履歴ファイル（logs.json）用のインスタンスごとの書き込みキュー。
  // `logMessage`、`removeLastUserMessage`、`removeSessionsMessages` はこのキューに連結される。
  // これらの「読む → splice/追加/filter → 書く」サイクルはそのままでは非アトミックで、
  // 素早いキャンセル + 再送信で removeLast が直前に追加したエントリを上書きしてしまう恐れがある。
  // チェックポイント操作（saveCheckpoint / deleteCheckpoint / loadCheckpoint）は
  // *別の* ファイルに書くので、意図的にこのキューでは直列化しない。
  // 【補足】Promise チェーンを「ミューテックス（排他ロック）」代わりに使う Node.js の定番手法。
  // Node はシングルスレッドだが await の合間に別処理が割り込むため、こうした直列化が必要になる。
  private writeQueue: Promise<unknown> = Promise.resolve();
  // Sessions whose removal is decided but whose write has not landed yet. Every op
  // assigns `this.logs` from its OWN disk snapshot, and that snapshot still holds the
  // rows of any purge queued behind it — so every such assignment goes through
  // `adoptDiskSnapshot`, or an earlier op re-adopts rows a later optimistic removal
  // already dropped, and a read inside that window returns a prompt from a session
  // the user was just told was deleted.
  //
  // 日本語
  // 削除は決定済みだが、まだディスク書き込みが完了していないセッションの集合。
  // 各操作は自分自身が読んだディスクスナップショットから `this.logs` を代入するが、その
  // スナップショットには後ろに並んでいるパージ（purge）対象の行がまだ残っている。
  // そのため代入はすべて `adoptDiskSnapshot` を経由させる。そうしないと、先行する操作が
  // 後続の楽観的削除で既に落とした行を再び取り込み、その間に読み出すと「削除済み」と
  // ユーザーに伝えたセッションのプロンプトが返ってしまう。
  private pendingPurgeSessions = new Set<string>();
  private debugLogger: DebugLogger;

  // 【補足】`private readonly storage: Storage` はパラメータプロパティ構文。
  // 引数宣言だけでフィールド定義と代入を同時に行う（Java にはない TypeScript の省略記法）。
  constructor(
    sessionId: string,
    private readonly storage: Storage,
  ) {
    this.sessionId = sessionId;
    this.debugLogger = createDebugLogger('LOGGER');
  }

  /**
   * Serializes a log-history mutation against every previously enqueued
   * op on this Logger. Errors propagate to the caller but do NOT poison
   * the queue (the next op runs regardless). Scope: only `logMessage`,
   * `removeLastUserMessage` and `removeSessionsMessages` go through here —
   * checkpoint ops touch separate files and don't share this queue.
   * Single-instance only: a separate Logger pointing at the same file
   * would have its own queue, which is why callers should share one
   * Logger per session.
   *
   * 日本語
   * 履歴の変更操作を、この Logger に既に積まれたすべての操作の後ろに直列化する。
   * エラーは呼び出し元に伝播するが、キューを「汚染」はしない（次の操作は必ず実行される）。
   * 対象は `logMessage`、`removeLastUserMessage`、`removeSessionsMessages` のみで、
   * チェックポイント操作は別ファイルを扱うのでこのキューを共有しない。
   * 単一インスタンス内でのみ有効: 同じファイルを指す別の Logger は独自のキューを持つため、
   * 呼び出し側はセッションごとに 1 つの Logger を共有すべきである。
   */
  private serialize<T>(op: () => Promise<T>): Promise<T> {
    // The queue's tail is always sourced from `.catch(() => undefined)`
    // below, so writeQueue never rejects — `.then(op)` is sufficient and
    // the earlier `then(op, op)` would have wrongly implied "retry op on
    // rejection". `op`'s return Promise is what propagates to the
    // caller; the queue itself swallows errors so subsequent ops run
    // regardless of any earlier failure.
    //
    // 日本語
    // キューの末尾は常に下の `.catch(() => undefined)` から作られるので writeQueue は
    // reject しない。よって `.then(op)` で十分で、以前の `then(op, op)` は
    // 「reject 時に op を再試行する」と誤解させるものだった。呼び出し元に伝わるのは
    // `op` の戻り Promise であり、キュー自体はエラーを握りつぶすので、過去の失敗に
    // 関係なく後続の操作が実行される。
    const next = this.writeQueue.then(() => op());
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Makes a disk snapshot the in-memory cache, minus the rows of every purge
   * that has not been written yet. `ownRow`, the row the adopting op just
   * wrote, is kept: if the purge behind it fails, its rollback restores only
   * the rows it removed itself. Only the cache is filtered, never the array an
   * op writes to disk, so a failed purge still leaves the file as it was.
   *
   * 日本語
   * ディスクのスナップショットをメモリキャッシュとして採用する。ただし、まだ書き込まれて
   * いないパージ対象セッションの行は除く。採用する操作自身がたった今書いた行 `ownRow` は
   * 残す。後ろに並ぶパージが失敗した場合、そのロールバックは自分が取り除いた行しか
   * 復元しないためである。フィルタするのはキャッシュだけで、操作がディスクに書く配列は
   * 変更しない。したがってパージが失敗してもファイルは元のまま残る。
   */
  private adoptDiskSnapshot(rows: LogEntry[], ownRow?: LogEntry): void {
    this.logs =
      this.pendingPurgeSessions.size === 0
        ? rows
        : rows.filter(
            (row) =>
              row === ownRow || !this.pendingPurgeSessions.has(row.sessionId),
          );
  }

  // 【補足】logs.json を読み、形式の正しいエントリだけを返す。
  // - ファイルなし（ENOENT）: 空配列
  // - JSON 構文エラー / 配列でない: 壊れたファイルを .bak に退避して空配列（自己修復）
  // - それ以外の I/O エラー: 例外を再スロー
  // 各フィールドの typeof チェックで、手編集などで混入した不正な行を黙って捨てる。
  private async _readLogFile(): Promise<LogEntry[]> {
    if (!this.logFilePath) {
      throw new Error('Log file path not set during read attempt.');
    }
    try {
      const fileContent = await fs.readFile(this.logFilePath, 'utf-8');
      const parsedLogs = JSON.parse(fileContent);
      if (!Array.isArray(parsedLogs)) {
        this.debugLogger.debug(
          `Log file at ${this.logFilePath} is not a valid JSON array. Starting with empty logs.`,
        );
        await this._backupCorruptedLogFile('malformed_array');
        return [];
      }
      return parsedLogs.filter(
        (entry) =>
          typeof entry.sessionId === 'string' &&
          typeof entry.messageId === 'number' &&
          typeof entry.timestamp === 'string' &&
          typeof entry.type === 'string' &&
          typeof entry.message === 'string',
      ) as LogEntry[];
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'ENOENT') {
        return [];
      }
      if (error instanceof SyntaxError) {
        this.debugLogger.debug(
          `Invalid JSON in log file ${this.logFilePath}. Backing up and starting fresh.`,
          error,
        );
        await this._backupCorruptedLogFile('invalid_json');
        return [];
      }
      this.debugLogger.debug(
        `Failed to read or parse log file ${this.logFilePath}:`,
        error,
      );
      throw error;
    }
  }

  private async _backupCorruptedLogFile(reason: string): Promise<void> {
    if (!this.logFilePath) return;
    const backupPath = `${this.logFilePath}.${reason}.${Date.now()}.bak`;
    try {
      await fs.rename(this.logFilePath, backupPath);
      this.debugLogger.debug(`Backed up corrupted log file to ${backupPath}`);
    } catch (_backupError) {
      // If rename fails (e.g. file doesn't exist), no need to log an error here as the primary error (e.g. invalid JSON) is already handled.
      // rename が失敗しても（例: ファイルが存在しない）、主たるエラー（例: 不正な JSON）は
      // 既に処理済みなので、ここでエラーをログに出す必要はない。
    }
  }

  // 【補足】初期化: プロジェクト一時ディレクトリを作成し、logs.json を読み込み（無ければ
  // '[]' で作成）、このセッションの次の messageId を既存行の最大値 + 1 に設定する。
  // 失敗しても例外は投げず initialized=false のままにする（履歴機能が無効になるだけで
  // CLI 本体は動き続ける設計）。2 回目以降の呼び出しは何もしない（冪等）。
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    this.qwenDir = this.storage.getProjectTempDir();
    this.logFilePath = path.join(this.qwenDir, LOG_FILE_NAME);

    try {
      await fs.mkdir(this.qwenDir, { recursive: true });
      let fileExisted = true;
      try {
        await fs.access(this.logFilePath);
      } catch (_e) {
        fileExisted = false;
      }
      this.logs = await this._readLogFile();
      if (!fileExisted && this.logs.length === 0) {
        await atomicWriteFile(this.logFilePath, '[]', { encoding: 'utf-8' });
      }
      const sessionLogs = this.logs.filter(
        (entry) => entry.sessionId === this.sessionId,
      );
      this.messageId =
        sessionLogs.length > 0
          ? Math.max(...sessionLogs.map((entry) => entry.messageId)) + 1
          : 0;
      this.initialized = true;
    } catch (err) {
      this.debugLogger.error('Failed to initialize logger:', err);
      this.initialized = false;
    }
  }

  // 【補足】1 エントリを logs.json に追記する本体（serialize() 経由でのみ呼ばれる）。
  // 手順: 1) ディスクを読み直す 2) 同セッションの messageId をディスク基準で再計算
  // 3) 完全一致の重複があればスキップして null 4) 追記してアトミック書き込み
  // 5) キャッシュを adoptDiskSnapshot で更新し、書いたエントリを返す。
  // 他プロセス / 他インスタンスが同じファイルに書いていても ID がずれないよう、
  // 毎回ディスクを正とする（read-modify-write）。
  private async _updateLogFile(
    entryToAppend: LogEntry,
  ): Promise<LogEntry | null> {
    if (!this.logFilePath) {
      this.debugLogger.debug(
        'Log file path not set. Cannot persist log entry.',
      );
      throw new Error('Log file path not set during update attempt.');
    }

    let currentLogsOnDisk: LogEntry[];
    try {
      currentLogsOnDisk = await this._readLogFile();
    } catch (readError) {
      this.debugLogger.debug(
        'Critical error reading log file before append:',
        readError,
      );
      throw readError;
    }

    // Determine the correct messageId for the new entry based on current disk state for its session
    // 新エントリの正しい messageId を、そのセッションの現在のディスク状態から決める。
    const sessionLogsOnDisk = currentLogsOnDisk.filter(
      (e) => e.sessionId === entryToAppend.sessionId,
    );
    const nextMessageIdForSession =
      sessionLogsOnDisk.length > 0
        ? Math.max(...sessionLogsOnDisk.map((e) => e.messageId)) + 1
        : 0;

    // Update the messageId of the entry we are about to append
    // これから追記するエントリの messageId を更新する。
    // 【補足】引数オブジェクトを直接書き換えている（呼び出し元 logMessage はこの変更に依存）。
    entryToAppend.messageId = nextMessageIdForSession;

    // Check if this entry (same session, same *recalculated* messageId, same content) might already exist
    // This is a stricter check for true duplicates if multiple instances try to log the exact same thing
    // at the exact same calculated messageId slot.
    //
    // 日本語
    // このエントリ（同じセッション、*再計算後の* 同じ messageId、同じ内容）が既に存在しないか確認する。
    // 複数インスタンスがまったく同じ内容を、計算上同じ messageId の枠に書こうとした場合の、
    // 真の重複に対するより厳密なチェックである。
    const entryExists = currentLogsOnDisk.some(
      (e) =>
        e.sessionId === entryToAppend.sessionId &&
        e.messageId === entryToAppend.messageId &&
        e.timestamp === entryToAppend.timestamp && // Timestamps are good for distinguishing （タイムスタンプは区別に有効）
        e.message === entryToAppend.message,
    );

    if (entryExists) {
      this.debugLogger.debug(
        `Duplicate log entry detected and skipped: session ${entryToAppend.sessionId}, messageId ${entryToAppend.messageId}`,
      );
      this.adoptDiskSnapshot(currentLogsOnDisk); // Ensure in-memory is synced with disk （メモリをディスクと同期させる）
      return null; // Indicate that no new entry was actually added （実際には新エントリを追加しなかったことを示す）
    }

    currentLogsOnDisk.push(entryToAppend);

    try {
      await atomicWriteFile(
        this.logFilePath,
        JSON.stringify(currentLogsOnDisk, null, 2),
        { encoding: 'utf-8' },
      );
      this.adoptDiskSnapshot(currentLogsOnDisk, entryToAppend);
      return entryToAppend; // Return the successfully appended entry （追記に成功したエントリを返す）
    } catch (error) {
      this.debugLogger.debug('Error writing to log file:', error);
      throw error;
    }
  }

  // 【補足】全セッション横断の USER プロンプトを新しい順（timestamp 降順）で返す。
  // ディスクではなくメモリキャッシュ this.logs を読むため即時に反映される。
  // CLI の入力欄で ↑ キーを押したときの履歴候補として使われる（AppContainer の userMessages）。
  async getPreviousUserMessages(): Promise<string[]> {
    if (!this.initialized) return [];
    return this.logs
      .filter((entry) => entry.type === MessageSenderType.USER)
      .sort((a, b) => {
        const dateA = new Date(a.timestamp).getTime();
        const dateB = new Date(b.timestamp).getTime();
        return dateB - dateA;
      })
      .map((entry) => entry.message);
  }

  async logMessage(type: MessageSenderType, message: string): Promise<void> {
    if (!this.initialized || this.sessionId === undefined) {
      this.debugLogger.debug(
        'Logger not initialized or session ID missing. Cannot log message.',
      );
      return;
    }

    // The messageId used here is the instance's idea of the next ID.
    // _updateLogFile will verify and potentially recalculate based on the file's actual state.
    // ここで使う messageId は、このインスタンスが考える「次の ID」。
    // _updateLogFile がファイルの実状態に基づいて検証し、必要なら再計算する。
    const newEntryObject: LogEntry = {
      sessionId: this.sessionId,
      messageId: this.messageId, // This will be recalculated in _updateLogFile （_updateLogFile で再計算される）
      type,
      message,
      timestamp: new Date().toISOString(),
    };

    try {
      const writtenEntry = await this.serialize(() =>
        this._updateLogFile(newEntryObject),
      );
      if (writtenEntry) {
        // If an entry was actually written (not a duplicate skip),
        // then this instance can increment its idea of the next messageId for this session.
        // 実際にエントリが書き込まれた（重複スキップでない）なら、このインスタンスが考える
        // このセッションの次の messageId を進めてよい。
        this.messageId = writtenEntry.messageId + 1;
        if (writtenEntry.type === MessageSenderType.USER) {
          this.lastLoggedUserEntry = writtenEntry;
        }
      } else if (type === MessageSenderType.USER) {
        // Duplicate-skip path: another logger instance won the race and
        // wrote an entry with the same (sessionId, messageId, timestamp,
        // message). `_updateLogFile` mutated `newEntryObject.messageId`
        // in-place to match disk, so the 5-tuple identifies the row that
        // IS on disk — adopt it as the undo target. Leaving the tracker
        // pointing at the previous USER would let cancel/auto-restore
        // delete an older, unrelated row.
        //
        // 日本語
        // 重複スキップの経路: 別の Logger インスタンスが競争に勝ち、同じ
        // (sessionId, messageId, timestamp, message) のエントリを書き込んだ。
        // `_updateLogFile` は `newEntryObject.messageId` をディスクに合わせてその場で書き換えて
        // いるので、この 5 つ組はディスク上に *実在する* 行を特定する。これを取り消し対象として
        // 採用する。追跡対象を以前の USER のままにすると、キャンセル / 自動復元が古い無関係な
        // 行を削除してしまう。
        this.lastLoggedUserEntry = newEntryObject;
      }
    } catch (_error) {
      // Persist failed. Only invalidate the undo tracker when the FAILED
      // attempt was itself a USER write — that's the case where the
      // tracker would otherwise lie about the most recent user entry
      // (logMessage("A" USER) succeeds, logMessage("B" USER) throws,
      // user cancels B → without this guard removeLastUserMessage would
      // delete A's row). A failed non-USER write (e.g., MODEL_SWITCH
      // disk error) doesn't change which row was the last user prompt,
      // so leave the tracker alone — the prior USER undo target is
      // still valid.
      //
      // 日本語
      // 永続化に失敗した。失敗した試行そのものが USER の書き込みだった場合に限り、取り消し用の
      // 追跡を無効化する。その場合こそ、追跡が「直近のユーザーエントリ」について嘘をつくから
      // である（logMessage("A" USER) 成功 → logMessage("B" USER) が例外 → ユーザーが B を
      // キャンセル、という流れで、このガードがないと removeLastUserMessage が A の行を消して
      // しまう）。USER 以外の書き込み失敗（例: MODEL_SWITCH のディスクエラー）は、どの行が最後の
      // ユーザープロンプトかを変えないので追跡はそのままにする。以前の USER 取り消し対象は有効。
      if (type === MessageSenderType.USER) {
        this.lastLoggedUserEntry = null;
      }
      // Error already logged by _updateLogFile or _readLogFile
      // エラーは _updateLogFile または _readLogFile で既にログ出力済み。
      // 【補足】logMessage は失敗しても例外を投げない（履歴保存の失敗で UI を止めないため）。
    }
  }

  /**
   * Undo the most recent {@link logMessage} call for a USER entry — used by
   * the auto-restore-on-cancel flow when the user hits ESC right after submit
   * and the model produced nothing meaningful. Without this, the cancelled
   * prompt would still surface in cross-session ↑-history via
   * {@link getPreviousUserMessages}.
   *
   * Mirrors claude-code's `removeLastFromHistory` (history.ts): one-shot,
   * clears the tracked entry so a second call is a no-op. Identifies the
   * entry by sessionId+messageId+timestamp+message so a stray race that
   * appended a different entry between log and undo will not silently
   * remove the wrong row.
   *
   * Two-phase semantics:
   *   1. Synchronous in-memory removal of the entry from `this.logs` —
   *      runs before this method even returns its Promise. Consumers
   *      that read `getPreviousUserMessages()` on the same render
   *      observe the removal immediately.
   *   2. Async serialized disk reconciliation — read, splice, writeFile.
   *      The returned Promise resolves to whether *the disk write*
   *      succeeded (not whether the in-memory removal happened).
   *
   * Failure handling: when the disk read or write THROWS, the optimistic
   * in-memory removal is ROLLED BACK so the cache stays consistent with
   * what's on disk (which is still the pre-call state). The target entry
   * is re-inserted at its original index (when still absent) and
   * `lastLoggedUserEntry` is restored so a follow-up retry has a target.
   *
   * The other `false`-returning paths intentionally do NOT roll back:
   *   - Initial guards (logger uninitialized / no tracked entry):
   *     nothing was removed in the first place, so nothing to restore.
   *   - Disk read succeeds but the tracked row is no longer on disk
   *     (e.g. another logger instance rotated/cleared the file): the
   *     in-memory cache is re-synced to the fresh disk snapshot, so
   *     both sides agree the entry is gone. Returning `false` here is
   *     truthful — we didn't perform a write — but the entry will NOT
   *     be observable in-memory either.
   *
   * @returns true when the disk row was actually removed; false otherwise.
   *   On `false`, the in-memory cache mirrors disk (entry restored if a
   *   disk op threw; entry stays gone if disk no longer had it).
   *
   * 日本語
   * USER エントリに対する直近の {@link logMessage} 呼び出しを取り消す。ユーザーが送信直後に
   * ESC を押し、モデルが意味のある出力を返さなかったときの「キャンセル時自動復元」フローで
   * 使われる。これがないと、キャンセルしたプロンプトが {@link getPreviousUserMessages} 経由で
   * セッション横断の ↑ 履歴に出続けてしまう。
   *
   * claude-code の `removeLastFromHistory`（history.ts）に倣う: 1 回限りで、追跡中の
   * エントリをクリアするので 2 回目の呼び出しは何もしない。エントリは
   * sessionId + messageId + timestamp + message で特定するので、記録から取り消しまでの間に
   * 競合で別のエントリが追加されても、誤って違う行を消すことはない。
   *
   * 二段階の動作:
   *   1. `this.logs` からの同期的なメモリ上削除 — このメソッドが Promise を返す前に実行される。
   *      同じレンダーで `getPreviousUserMessages()` を読む利用者は即座に削除を観測できる。
   *   2. 直列化された非同期のディスク整合処理 — 読む、splice、書く。
   *      戻り Promise は *ディスク書き込み* の成否で解決される（メモリ削除の成否ではない）。
   *
   * 失敗時の扱い: ディスクの読み書きが例外を投げた場合、楽観的なメモリ削除をロールバックし、
   * キャッシュをディスク（呼び出し前のまま）と一致させる。対象エントリは（まだ無ければ）元の
   * 位置に再挿入され、`lastLoggedUserEntry` も復元されるので、続く再試行が対象を持てる。
   *
   * それ以外の `false` を返す経路は意図的にロールバックしない:
   *   - 初期ガード（Logger 未初期化 / 追跡エントリなし）: そもそも何も削除していないので
   *     戻すものがない。
   *   - ディスク読み込みは成功したが追跡中の行がもうディスクにない（例: 別の Logger
   *     インスタンスがファイルをローテート / クリアした）: メモリキャッシュを新しいディスク
   *     スナップショットに同期し直すので、両者とも「エントリは無い」で一致する。ここで
   *     `false` を返すのは正しい（書き込みはしていない）が、エントリはメモリ上にも現れない。
   *
   * 【補足】呼び出し元: packages/cli/src/ui/AppContainer.tsx（ESC キャンセル時）、
   * packages/cli/src/ui/opentui/live-turn.ts。
   *
   * @returns true when the disk row was actually removed; false otherwise.
   *   On `false`, the in-memory cache mirrors disk (entry restored if a
   *   disk op threw; entry stays gone if disk no longer had it).
   *   （ディスク上の行を実際に削除できたら true、それ以外は false。false の場合、
   *   メモリキャッシュはディスクを反映している（ディスク操作が例外ならエントリは復元、
   *   ディスクに既に無ければ削除されたまま）。）
   */
  async removeLastUserMessage(): Promise<boolean> {
    if (!this.initialized || !this.logFilePath) {
      return false;
    }
    const target = this.lastLoggedUserEntry;
    if (!target) return false;
    this.lastLoggedUserEntry = null;
    const matchesTarget = (e: LogEntry): boolean =>
      e.sessionId === target.sessionId &&
      e.messageId === target.messageId &&
      e.timestamp === target.timestamp &&
      e.message === target.message &&
      e.type === target.type;
    // Optimistic in-memory removal BEFORE the async serialize queue runs.
    // AppContainer's userMessages effect reads `getPreviousUserMessages()`
    // (which reads `this.logs`) on the same render that history truncation
    // fires. Without this sync update, ↑-history in the current session
    // would still surface the cancelled prompt until some unrelated
    // future history change forced the effect to re-run.
    //
    // If the disk path fails (read or write), restore the removed entry
    // from the snapshot so the in-memory state stays consistent with
    // disk — without rollback the caller gets `false` but the in-memory
    // logs show the entry already removed, contract-violating drift.
    //
    // 日本語
    // 非同期の serialize キューが走る *前に* メモリ上で楽観的に削除する。
    // AppContainer の userMessages エフェクトは、履歴の切り詰めが発生したのと同じレンダーで
    // `getPreviousUserMessages()`（`this.logs` を読む）を呼ぶ。この同期更新がないと、
    // 無関係な将来の履歴変更でエフェクトが再実行されるまで、現在のセッションの ↑ 履歴に
    // キャンセルしたプロンプトが出続けてしまう。
    //
    // ディスク側（読み・書き）が失敗したら、スナップショットから削除済みエントリを戻し、
    // メモリ状態をディスクと一致させる。ロールバックしないと、呼び出し元は `false` を受け取る
    // のにメモリ上はエントリが削除済み、という契約違反のずれが生じる。
    const optimisticIdx = this.logs.findIndex(matchesTarget);
    if (optimisticIdx >= 0) {
      this.logs = [
        ...this.logs.slice(0, optimisticIdx),
        ...this.logs.slice(optimisticIdx + 1),
      ];
    }
    const restoreOptimistic = () => {
      // Restore the removed entry back into `this.logs` if (a) we
      // actually performed the optimistic removal AND (b) the entry
      // is no longer present (i.e. concurrent code didn't re-add it
      // by some other path). Re-insert at the original index when
      // possible, otherwise append (insertion order isn't a
      // load-bearing invariant downstream — `getPreviousUserMessages`
      // sorts by timestamp / index).
      //
      // 日本語
      // (a) 実際に楽観的削除を行い、かつ (b) エントリがもう存在しない（並行するコードが
      // 別経路で再追加していない）場合に、削除したエントリを `this.logs` に戻す。
      // 可能なら元の位置に再挿入し、無理なら末尾に追加する（挿入順は下流で重要な不変条件
      // ではない — `getPreviousUserMessages` は timestamp / index でソートする）。
      if (optimisticIdx >= 0 && this.logs.findIndex(matchesTarget) === -1) {
        const insertAt = Math.min(optimisticIdx, this.logs.length);
        this.logs = [
          ...this.logs.slice(0, insertAt),
          target,
          ...this.logs.slice(insertAt),
        ];
      }
      // Always restore `lastLoggedUserEntry` so a follow-up retry has
      // a target to find. (This survives reentrant retry but doesn't
      // resurrect a target that another path legitimately replaced.)
      // 続く再試行が対象を見つけられるよう、`lastLoggedUserEntry` は常に復元する。
      // （再入的な再試行には耐えるが、別経路が正当に置き換えた対象までは復活させない。）
      if (this.lastLoggedUserEntry === null) {
        this.lastLoggedUserEntry = target;
      }
    };
    const logFilePath = this.logFilePath;
    return this.serialize(async () => {
      let currentLogsOnDisk: LogEntry[];
      try {
        currentLogsOnDisk = await this._readLogFile();
      } catch (error) {
        this.debugLogger.debug(
          'Failed to read log file while undoing last user entry:',
          error,
        );
        restoreOptimistic();
        return false;
      }

      const idx = currentLogsOnDisk.findIndex(matchesTarget);
      if (idx === -1) {
        // Entry already gone from disk (concurrent rotation/clear).
        // Adopt disk state as truth so the in-memory cache doesn't
        // diverge from a freshly-rotated file.
        // エントリは既にディスクから消えている（並行したローテート / クリア）。
        // ディスクの状態を正として採用し、ローテート直後のファイルとメモリキャッシュが
        // 食い違わないようにする。
        this.adoptDiskSnapshot(currentLogsOnDisk);
        return false;
      }

      currentLogsOnDisk.splice(idx, 1);

      try {
        await atomicWriteFile(
          logFilePath,
          JSON.stringify(currentLogsOnDisk, null, 2),
          { encoding: 'utf-8' },
        );
        this.adoptDiskSnapshot(currentLogsOnDisk);
        // Roll back this instance's nextMessageId so a subsequent log doesn't
        // skip the freed slot (matters for tests that assert sequential ids).
        // このインスタンスの次の messageId を巻き戻し、後続の記録が空いた枠を飛ばさない
        // ようにする（連番 ID を検証するテストで重要）。
        if (
          target.sessionId === this.sessionId &&
          this.messageId === target.messageId + 1
        ) {
          this.messageId = target.messageId;
        }
        return true;
      } catch (error) {
        this.debugLogger.debug(
          'Failed to write log file while undoing last user entry:',
          error,
        );
        restoreOptimistic();
        return false;
      }
    });
  }

  /**
   * Purge every log-history row belonging to `sessionId` — used by the
   * `/delete` flow so a removed session's prompts don't live on in the
   * project-shared `<tmp>/<project-hash>/logs.json`, and stop resurfacing in
   * ↑-history via {@link getPreviousUserMessages}.
   *
   * ↑-history is deliberately cross-session, so the fix for a deleted session
   * is to drop its rows — NOT to filter {@link getPreviousUserMessages} by
   * session id, which would also hide the prompts of sessions that still
   * exist.
   *
   * Two-phase semantics mirror {@link removeLastUserMessage}:
   *   1. Synchronous in-memory removal from `this.logs`, so the
   *      `getPreviousUserMessages()` read triggered by the "Session deleted"
   *      history item already omits the purged prompts.
   *   2. Async serialized disk reconciliation (read → filter → write) on the
   *      shared write queue, so a purge can't clobber a prompt `logMessage`
   *      is appending concurrently.
   *
   * When the disk read or write throws, the optimistic removal is rolled
   * back, so a `false` return never means "gone from memory but still on
   * disk". Any session id is safe to pass, including this Logger's own:
   * `_updateLogFile` recomputes the next messageId from disk on every append.
   *
   * 日本語
   * `sessionId` に属する履歴行をすべて消去（パージ）する。`/delete` フローで使われ、削除した
   * セッションのプロンプトがプロジェクト共有の `<tmp>/<project-hash>/logs.json` に残り続け、
   * {@link getPreviousUserMessages} 経由で ↑ 履歴に再出現するのを防ぐ。
   *
   * ↑ 履歴は意図的にセッション横断なので、削除セッションへの対処はその行を落とすことであり、
   * {@link getPreviousUserMessages} をセッション ID でフィルタすることではない（それでは
   * まだ存在するセッションのプロンプトまで隠れてしまう）。
   *
   * 二段階の動作は {@link removeLastUserMessage} と同様:
   *   1. `this.logs` からの同期的なメモリ上削除。「Session deleted」履歴アイテムをきっかけに
   *      呼ばれる `getPreviousUserMessages()` の読み出しで、既にパージ済みプロンプトが除かれる。
   *   2. 共有書き込みキュー上での直列化された非同期ディスク整合（読む → filter → 書く）。
   *      これにより、`logMessage` が並行して追記中のプロンプトをパージが上書きすることはない。
   *
   * ディスクの読み書きが例外を投げた場合は楽観的削除をロールバックするので、`false` が
   * 「メモリからは消えたがディスクには残っている」を意味することはない。どのセッション ID を
   * 渡しても安全で、この Logger 自身のものでもよい: `_updateLogFile` は追記のたびに
   * ディスクから次の messageId を再計算する。
   *
   * @returns true when rows were actually removed from the file. （ファイルから実際に行が削除されたら true）
   */
  async removeSessionMessages(sessionId: string): Promise<boolean> {
    return this.removeSessionsMessages([sessionId]);
  }

  /**
   * The batch form of {@link removeSessionMessages}, for a multi-session delete.
   *
   * One optimistic in-memory removal, one queued op, one file rewrite — not one of
   * each per id. Per-id calls cost a full read → filter → write of the whole
   * project-shared `logs.json` each, which the next `logMessage` then waits behind
   * on the same queue. Per-id calls stay correct, since every adoption goes through
   * `adoptDiskSnapshot`; the batch only saves the extra rewrites.
   *
   * 日本語
   * {@link removeSessionMessages} のバッチ版で、複数セッションの一括削除用。
   *
   * メモリ上の楽観的削除・キュー投入・ファイル書き直しをそれぞれ 1 回で済ませる（ID ごとに
   * 行わない）。ID ごとの呼び出しは、そのたびにプロジェクト共有の `logs.json` 全体を
   * 読む → filter → 書くことになり、次の `logMessage` は同じキューでその後ろに待たされる。
   * ID ごとの呼び出しでも正しさは保たれる（採用は必ず `adoptDiskSnapshot` を通るため）。
   * バッチ化は余分な書き直しを省くだけである。
   * 【補足】呼び出し元: packages/cli/src/ui/hooks/useDeleteCommand.ts。
   *
   * @param sessionIds the sessions to purge; duplicates and unknown ids are harmless （パージ対象のセッション。重複や未知の ID は無害）
   * @returns true when rows were actually removed from the file （ファイルから実際に行が削除されたら true）
   */
  async removeSessionsMessages(
    sessionIds: readonly string[],
  ): Promise<boolean> {
    if (!this.initialized || !this.logFilePath || sessionIds.length === 0) {
      return false;
    }
    const doomed = new Set(sessionIds);
    const belongsToSession = (e: LogEntry): boolean => doomed.has(e.sessionId);
    // 【補足】行を値で比較するためのキー。オブジェクト参照はディスク再読込で変わるので、
    // 5 フィールドを JSON 配列化した文字列で同一性を判定する（Java の equals/hashCode 相当）。
    const rowKey = (e: LogEntry): string =>
      JSON.stringify([
        e.sessionId,
        e.messageId,
        e.timestamp,
        e.message,
        e.type,
      ]);

    // Optimistic in-memory removal BEFORE the async serialize queue runs,
    // for the same reason as removeLastUserMessage: AppContainer's
    // userMessages effect re-runs on the history item the delete flow adds
    // and reads `this.logs` through getPreviousUserMessages().
    // 非同期 serialize キューが走る *前に* メモリ上で楽観的に削除する。理由は
    // removeLastUserMessage と同じ: AppContainer の userMessages エフェクトは削除フローが
    // 追加する履歴アイテムで再実行され、getPreviousUserMessages() 経由で `this.logs` を読む。
    // 【補足】削除前後の配列参照（beforeRemoval / afterRemoval）を保持しておき、
    // ロールバック時に「その後キャッシュが差し替えられたか」を参照比較（===）で判定する。
    const beforeRemoval = this.logs;
    const optimisticallyRemoved: Array<[number, LogEntry]> = [];
    beforeRemoval.forEach((entry, index) => {
      if (belongsToSession(entry)) optimisticallyRemoved.push([index, entry]);
    });
    if (optimisticallyRemoved.length > 0) {
      this.logs = beforeRemoval.filter((entry) => !belongsToSession(entry));
    }
    const afterRemoval = this.logs;
    for (const id of doomed) this.pendingPurgeSessions.add(id);
    // An undo target from a purged session died with it; leaving it would
    // point removeLastUserMessage at a row that no longer exists.
    // パージ対象セッションの取り消し対象はセッションと一緒に消えた。残しておくと
    // removeLastUserMessage が存在しない行を指してしまう。
    const droppedUndoTarget =
      this.lastLoggedUserEntry !== null &&
      belongsToSession(this.lastLoggedUserEntry)
        ? this.lastLoggedUserEntry
        : null;
    if (droppedUndoTarget !== null) {
      this.lastLoggedUserEntry = null;
    }

    const restoreOptimistic = () => {
      if (this.logs === afterRemoval) {
        // Nothing replaced the cache since the removal.
        // 削除以降、キャッシュを差し替えたものはない。
        this.logs = beforeRemoval;
      } else {
        // Another op adopted a disk snapshot in between. Re-insert each removed
        // row at its original index unless that snapshot already has it, in one
        // pass: inserting row by row copies the whole cache once per row.
        // その間に別の操作がディスクスナップショットを採用した。削除した各行を、
        // スナップショットに既に含まれていない限り元のインデックスに再挿入する。これを
        // 1 パスで行う: 1 行ずつ挿入すると、行ごとにキャッシュ全体をコピーすることになる。
        // 【補足】optimisticallyRemoved はインデックス昇順なので、restored を index 位置まで
        // 現キャッシュの行で埋めてから削除行を差し込む、マージ風のアルゴリズムになっている。
        const present = new Set(this.logs.map(rowKey));
        const restored: LogEntry[] = [];
        let next = 0;
        for (const [index, entry] of optimisticallyRemoved) {
          if (present.has(rowKey(entry))) continue;
          while (restored.length < index && next < this.logs.length) {
            restored.push(this.logs[next++]);
          }
          restored.push(entry);
        }
        this.logs = restored.concat(this.logs.slice(next));
      }
      if (droppedUndoTarget !== null && this.lastLoggedUserEntry === null) {
        this.lastLoggedUserEntry = droppedUndoTarget;
      }
    };

    const logFilePath = this.logFilePath;
    return this.serialize(async () => {
      try {
        return await this.purgeFromDisk(
          logFilePath,
          belongsToSession,
          restoreOptimistic,
        );
      } finally {
        for (const id of doomed) this.pendingPurgeSessions.delete(id);
      }
    });
  }

  /** The disk half of a purge: read, filter, write, with rollback on either failure. （パージのディスク側処理: 読む、filter、書く。どちらかが失敗したらロールバックする。） */
  // 【補足】removeSessionsMessages から serialize() 経由で呼ばれる。finally で
  // pendingPurgeSessions から対象 ID を外すのは呼び出し側（removeSessionsMessages）の責務。
  private async purgeFromDisk(
    logFilePath: string,
    belongsToSession: (entry: LogEntry) => boolean,
    restoreOptimistic: () => void,
  ): Promise<boolean> {
    {
      let currentLogsOnDisk: LogEntry[];
      try {
        currentLogsOnDisk = await this._readLogFile();
      } catch (error) {
        this.debugLogger.debug(
          'Failed to read log file while purging deleted sessions:',
          error,
        );
        restoreOptimistic();
        return false;
      }

      const kept = currentLogsOnDisk.filter((e) => !belongsToSession(e));
      if (kept.length === currentLogsOnDisk.length) {
        // None of the sessions has anything on disk (they never logged a prompt,
        // or another instance already purged them). Adopt the disk snapshot so the
        // cache doesn't diverge from a file that moved on underneath us.
        // どのセッションもディスク上に行を持たない（プロンプトを一度も記録していないか、
        // 別インスタンスが既にパージした）。ディスクスナップショットを採用し、足元で
        // 変化したファイルとキャッシュが食い違わないようにする。
        this.adoptDiskSnapshot(currentLogsOnDisk);
        return false;
      }

      try {
        await atomicWriteFile(logFilePath, JSON.stringify(kept, null, 2), {
          encoding: 'utf-8',
        });
        this.adoptDiskSnapshot(kept);
        return true;
      } catch (error) {
        this.debugLogger.debug(
          'Failed to write log file while purging deleted sessions:',
          error,
        );
        restoreOptimistic();
        return false;
      }
    }
  }

  // 【補足】チェックポイントの「新形式」パス（タグをエンコードしたファイル名）を返す。
  // タグが空、または initialize() 前（qwenDir 未設定）なら例外。
  private _checkpointPath(tag: string): string {
    if (!tag.length) {
      throw new Error('No checkpoint tag specified.');
    }
    if (!this.qwenDir) {
      throw new Error('Checkpoint file path not set.');
    }
    // Encode the tag to handle all special characters safely.
    // あらゆる特殊文字を安全に扱えるようタグをエンコードする。
    const encodedTag = encodeTagName(tag);
    return path.join(this.qwenDir, `checkpoint-${encodedTag}.json`);
  }

  // 【補足】読み込み・存在確認用のパス解決。新形式 → 旧形式（タグを生のまま使った
  // ファイル名）の順に探し、後方互換性を保つ。どちらも無ければ新形式パスを返す。
  private async _getCheckpointPath(tag: string): Promise<string> {
    // 1. Check for the new encoded path first.
    // 1. まずエンコード済みの新しいパスを確認する。
    const newPath = this._checkpointPath(tag);
    try {
      await fs.access(newPath);
      return newPath; // Found it, use the new path. （見つかったので新しいパスを使う）
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code !== 'ENOENT') {
        throw error; // A real error occurred, rethrow it. （本物のエラーなので再スローする）
      }
      // It was not found, so we'll check the old path next.
      // 見つからなかったので、次に古いパスを確認する。
    }

    // 2. Fallback for backward compatibility: check for the old raw path.
    // 2. 後方互換のためのフォールバック: 古い（未エンコードの）パスを確認する。
    // 【補足】`this.qwenDir!` の `!` は非 null アサーション。_checkpointPath が既に
    // qwenDir を検査済みなので、コンパイラに「undefined ではない」と伝えている。
    const oldPath = path.join(this.qwenDir!, `checkpoint-${tag}.json`);
    try {
      await fs.access(oldPath);
      return oldPath; // Found it, use the old path. （見つかったので古いパスを使う）
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code !== 'ENOENT') {
        throw error; // A real error occurred, rethrow it. （本物のエラーなので再スローする）
      }
    }

    // 3. If neither path exists, return the new encoded path as the canonical one.
    // 3. どちらも存在しなければ、エンコード済みの新しいパスを正規のパスとして返す。
    return newPath;
  }

  // 【補足】会話履歴（Content[]）をタグ名付きでチェックポイント保存する。
  // 書き込み失敗はログ出力のみで例外は投げない。atomicWriteFile により
  // 途中で落ちても壊れたファイルが残らない（一時ファイル + rename 方式）。
  async saveCheckpoint(conversation: Content[], tag: string): Promise<void> {
    if (!this.initialized) {
      this.debugLogger.error(
        'Logger not initialized or checkpoint file path not set. Cannot save a checkpoint.',
      );
      return;
    }
    // Always save with the new encoded path.
    // 保存は常にエンコード済みの新しいパスで行う。
    const path = this._checkpointPath(tag);
    try {
      await atomicWriteFile(path, JSON.stringify(conversation, null, 2), {
        encoding: 'utf-8',
      });
    } catch (error) {
      this.debugLogger.error('Error writing to checkpoint file:', error);
    }
  }

  // 【補足】チェックポイントを読み込む。存在しない・不正形式・読み込み失敗のいずれでも
  // 空配列を返す（例外にしない）。中身の各 Content の形式までは検証しない。
  async loadCheckpoint(tag: string): Promise<Content[]> {
    if (!this.initialized) {
      this.debugLogger.error(
        'Logger not initialized or checkpoint file path not set. Cannot load checkpoint.',
      );
      return [];
    }

    const path = await this._getCheckpointPath(tag);
    try {
      const fileContent = await fs.readFile(path, 'utf-8');
      const parsedContent = JSON.parse(fileContent);
      if (!Array.isArray(parsedContent)) {
        this.debugLogger.warn(
          `Checkpoint file at ${path} is not a valid JSON array. Returning empty checkpoint.`,
        );
        return [];
      }
      return parsedContent as Content[];
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'ENOENT') {
        // This is okay, it just means the checkpoint doesn't exist in either format.
        // 問題ない。新旧どちらの形式でもチェックポイントが存在しないというだけ。
        return [];
      }
      this.debugLogger.error(
        `Failed to read or parse checkpoint file ${path}:`,
        error,
      );
      return [];
    }
  }

  async deleteCheckpoint(tag: string): Promise<boolean> {
    if (!this.initialized || !this.qwenDir) {
      this.debugLogger.error(
        'Logger not initialized or checkpoint file path not set. Cannot delete checkpoint.',
      );
      return false;
    }

    // 【補足】新旧両形式のファイルを削除し、どちらか一方でも消せたら true を返す。
    // ENOENT（存在しない）は無視し、それ以外のエラーは再スローする。
    let deletedSomething = false;

    // 1. Attempt to delete the new encoded path.
    // 1. エンコード済みの新しいパスの削除を試みる。
    const newPath = this._checkpointPath(tag);
    try {
      await fs.unlink(newPath);
      deletedSomething = true;
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code !== 'ENOENT') {
        this.debugLogger.error(
          `Failed to delete checkpoint file ${newPath}:`,
          error,
        );
        throw error; // Rethrow unexpected errors （想定外のエラーは再スローする）
      }
      // It's okay if it doesn't exist.
      // 存在しなくても問題ない。
    }

    // 2. Attempt to delete the old raw path for backward compatibility.
    // 2. 後方互換のため、古い（未エンコードの）パスの削除を試みる。
    // 【補足】タグに特殊文字が無ければ新旧パスは同一なので、二重削除を避ける。
    const oldPath = path.join(this.qwenDir!, `checkpoint-${tag}.json`);
    if (newPath !== oldPath) {
      try {
        await fs.unlink(oldPath);
        deletedSomething = true;
      } catch (error) {
        const nodeError = error as NodeJS.ErrnoException;
        if (nodeError.code !== 'ENOENT') {
          this.debugLogger.error(
            `Failed to delete checkpoint file ${oldPath}:`,
            error,
          );
          throw error; // Rethrow unexpected errors （想定外のエラーは再スローする）
        }
        // It's okay if it doesn't exist.
        // 存在しなくても問題ない。
      }
    }

    return deletedSomething;
  }

  async checkpointExists(tag: string): Promise<boolean> {
    if (!this.initialized) {
      throw new Error(
        'Logger not initialized. Cannot check for checkpoint existence.',
      );
    }
    let filePath: string | undefined;
    try {
      filePath = await this._getCheckpointPath(tag);
      // We need to check for existence again, because _getCheckpointPath
      // returns a canonical path even if it doesn't exist yet.
      // _getCheckpointPath はまだ存在しない場合でも正規パスを返すので、
      // 改めて存在確認する必要がある。
      await fs.access(filePath);
      return true;
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'ENOENT') {
        return false; // It truly doesn't exist in either format. （新旧どちらの形式でも本当に存在しない）
      }
      // A different error occurred.
      // 別のエラーが発生した。
      this.debugLogger.error(
        `Failed to check checkpoint existence for ${
          filePath ?? `path for tag "${tag}"`
        }:`,
        error,
      );
      throw error;
    }
  }

  // 【補足】状態を初期値に戻して未初期化状態にする。キューに残っている書き込みは
  // 待たずに参照を捨てる（実行中の Promise 自体は完了まで走る）。
  // 使い続ける場合は再度 initialize() が必要。
  close(): void {
    this.initialized = false;
    this.logFilePath = undefined;
    this.logs = [];
    this.lastLoggedUserEntry = null;
    this.writeQueue = Promise.resolve();
    this.sessionId = undefined;
    this.messageId = 0;
  }
}
