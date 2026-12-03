/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが入力したメッセージをプロジェクト用一時ディレクトリの
// logs.json（JSON 配列）に追記・読み込みする Logger クラス。主な用途は、過去の入力履歴
// （getPreviousUserMessages()）を取り出して、入力欄の履歴呼び出しなどに使うこと。
// 複数の CLI インスタンスが同じファイルに書く可能性があるため、追記のたびにディスクを読み直し、
// messageId を再計算してから書き込む。ファイルが壊れていたら .bak に退避して空から始める。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { Storage } from '../config/storage.js';
import { runLogger } from '../utils/runLogger.js';
import { coreEvents } from '../utils/events.js';

const LOG_FILE_NAME = 'logs.json';

export enum MessageSenderType {
  USER = 'user',
}

export interface LogEntry {
  sessionId: string;
  messageId: number;
  timestamp: string;
  type: MessageSenderType;
  message: string;
}

export class Logger {
  private configDir: string | undefined;
  private logFilePath: string | undefined;
  private sessionId: string | undefined;
  private messageId = 0; // Instance-specific counter for the next messageId （このインスタンスが次に使う messageId のカウンター）
  private initialized = false;
  private logs: LogEntry[] = []; // In-memory cache, ideally reflects the last known state of the file （メモリ上のキャッシュ。理想的にはファイルの最新の既知状態を反映する）

  constructor(
    sessionId: string,
    private readonly storage: Storage,
  ) {
    this.sessionId = sessionId;
  }

  // 【補足】ログファイルを読み、形式が正しいエントリだけを返す。
  // - ファイルが無い（ENOENT）→ 空配列。
  // - 配列でない／JSON として不正 → 壊れたファイルを .bak に退避して空配列。
  // - それ以外の読み込みエラー → 例外を再送出。
  private async _readLogFile(): Promise<LogEntry[]> {
    if (!this.logFilePath) {
      throw new Error('Log file path not set during read attempt.');
    }
    try {
      const fileContent = await fs.readFile(this.logFilePath, 'utf-8');
      const parsedLogs = JSON.parse(fileContent);
      if (!Array.isArray(parsedLogs)) {
        runLogger.debug(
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
        runLogger.debug(
          `Invalid JSON in log file ${this.logFilePath}. Backing up and starting fresh.`,
          error,
        );
        await this._backupCorruptedLogFile('invalid_json');
        return [];
      }
      runLogger.debug(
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
      runLogger.debug(`Backed up corrupted log file to ${backupPath}`);
    } catch {
      // If rename fails (e.g. file doesn't exist), no need to log an error here as the primary error (e.g. invalid JSON) is already handled.
      // リネームが失敗しても（例: ファイルが存在しない）、元のエラー（不正な JSON など）は既に処理済みなので、ここでエラーを記録する必要はない。
    }
  }

  // 【補足】初期化: 一時ディレクトリを作り、既存ログを読み込み、このセッションの次の messageId を
  // 「既存の最大値 + 1」に設定する。失敗時はエラー通知を出し、initialized = false のまま（以降の記録は無視される）。
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    await this.storage.initialize();
    this.configDir = this.storage.getProjectTempDir();
    this.logFilePath = path.join(this.configDir, LOG_FILE_NAME);

    try {
      await fs.mkdir(this.configDir, { recursive: true });
      let fileExisted = true;
      try {
        await fs.access(this.logFilePath);
      } catch {
        fileExisted = false;
      }
      this.logs = await this._readLogFile();
      if (!fileExisted && this.logs.length === 0) {
        await fs.writeFile(this.logFilePath, '[]', 'utf-8');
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
      coreEvents.emitFeedback('error', 'Failed to initialize logger:', err);
      this.initialized = false;
    }
  }

  private async _updateLogFile(
    entryToAppend: LogEntry,
  ): Promise<LogEntry | null> {
    if (!this.logFilePath) {
      runLogger.debug('Log file path not set. Cannot persist log entry.');
      throw new Error('Log file path not set during update attempt.');
    }

    let currentLogsOnDisk: LogEntry[];
    try {
      currentLogsOnDisk = await this._readLogFile();
    } catch (readError) {
      runLogger.debug(
        'Critical error reading log file before append:',
        readError,
      );
      throw readError;
    }

    // Determine the correct messageId for the new entry based on current disk state for its session
    // 新しいエントリの正しい messageId を、そのセッションの現在のディスク上の状態から決める
    const sessionLogsOnDisk = currentLogsOnDisk.filter(
      (e) => e.sessionId === entryToAppend.sessionId,
    );
    const nextMessageIdForSession =
      sessionLogsOnDisk.length > 0
        ? Math.max(...sessionLogsOnDisk.map((e) => e.messageId)) + 1
        : 0;

    // Update the messageId of the entry we are about to append
    // これから追記するエントリの messageId を更新する
    entryToAppend.messageId = nextMessageIdForSession;

    // Check if this entry (same session, same *recalculated* messageId, same content) might already exist
    // This is a stricter check for true duplicates if multiple instances try to log the exact same thing
    // at the exact same calculated messageId slot.
    // このエントリ（同じセッション、*再計算後の* 同じ messageId、同じ内容）が既に存在するかを確認する。
    // 複数のインスタンスがまったく同じ内容を、計算上まったく同じ messageId の位置に記録しようとした場合に、
    // 本当の重複を見分けるための、より厳密なチェックである。
    const entryExists = currentLogsOnDisk.some(
      (e) =>
        e.sessionId === entryToAppend.sessionId &&
        e.messageId === entryToAppend.messageId &&
        e.timestamp === entryToAppend.timestamp && // Timestamps are good for distinguishing （タイムスタンプは区別に役立つ）
        e.message === entryToAppend.message,
    );

    if (entryExists) {
      runLogger.debug(
        `Duplicate log entry detected and skipped: session ${entryToAppend.sessionId}, messageId ${entryToAppend.messageId}`,
      );
      this.logs = currentLogsOnDisk; // Ensure in-memory is synced with disk （メモリ上の内容をディスクと同期させる）
      return null; // Indicate that no new entry was actually added （実際には新しいエントリを追加しなかったことを示す）
    }

    currentLogsOnDisk.push(entryToAppend);

    try {
      await fs.writeFile(
        this.logFilePath,
        JSON.stringify(currentLogsOnDisk, null, 2),
        'utf-8',
      );
      this.logs = currentLogsOnDisk;
      return entryToAppend; // Return the successfully appended entry （追記に成功したエントリを返す）
    } catch (error) {
      runLogger.debug('Error writing to log file:', error);
      throw error;
    }
  }

  // 【補足】ユーザーの過去メッセージを新しい順（タイムスタンプ降順）で返す。全セッション分が対象。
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
      runLogger.debug(
        'Logger not initialized or session ID missing. Cannot log message.',
      );
      return;
    }

    // The messageId used here is the instance's idea of the next ID.
    // _updateLogFile will verify and potentially recalculate based on the file's actual state.
    // ここで使う messageId は、このインスタンスが考える「次の ID」にすぎない。
    // _updateLogFile がファイルの実際の状態をもとに検証し、必要なら再計算する。
    const newEntryObject: LogEntry = {
      sessionId: this.sessionId,
      messageId: this.messageId, // This will be recalculated in _updateLogFile （_updateLogFile で再計算される）
      type,
      message,
      timestamp: new Date().toISOString(),
    };

    try {
      const writtenEntry = await this._updateLogFile(newEntryObject);
      if (writtenEntry) {
        // If an entry was actually written (not a duplicate skip),
        // then this instance can increment its idea of the next messageId for this session.
        // 実際にエントリが書き込まれた（重複としてスキップされなかった）場合に限り、
        // このインスタンスが考えるこのセッションの次の messageId を進めてよい。
        this.messageId = writtenEntry.messageId + 1;
      }
    } catch {
      // Error already logged by _updateLogFile or _readLogFile
      // エラーは _updateLogFile か _readLogFile で既に記録済み
    }
  }

  close(): void {
    this.initialized = false;
    this.logFilePath = undefined;
    this.logs = [];
    this.sessionId = undefined;
    this.messageId = 0;
  }
}
