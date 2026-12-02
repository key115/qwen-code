/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  openSync,
  readSync,
  statSync,
  unwatchFile,
  watchFile,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { createDebugLogger } from '@qwen-code/qwen-code-core/debugLogger';

// 【補足】このファイルの役割: `--input-file` で指定された JSONL ファイルを監視し、外部プロセスから
// 書き込まれたコマンド（ユーザーメッセージ送信 / ツール実行の承認応答）を対話 TUI に流し込む。
// 生成: packages/cli/src/ui/startInteractiveUI.tsx（new RemoteInputWatcher(inputFile)）。
// OpenTUI 版の UI では packages/cli/src/ui/opentui/opentui-runtime.ts でも生成される。
// React へは RemoteInputContext.tsx 経由で渡り、AppContainer が setSubmitFn / notifyIdle などを呼ぶ。
// 1 行 = 1 JSON（JSON Lines）形式。追記型のファイルを前提に、読み済みオフセットを覚えて差分だけ読む。

const debugLogger = createDebugLogger('REMOTE_INPUT');

/**
 * JSONL command shapes written by an external process (IDE extension,
 * web frontend, automation script) into the file passed to --input-file.
 *
 * - `submit`: enqueue a user message that the TUI processes as if typed
 *   into the prompt.
 * - `confirmation_response`: reply to a pending tool-permission
 *   `control_request` previously emitted on the dual-output channel.
 *
 * 日本語
 * 外部プロセス（IDE 拡張、Web フロントエンド、自動化スクリプト）が --input-file で渡された
 * ファイルに書き込む JSONL コマンドの形。
 *
 * - `submit`: TUI がプロンプトに入力されたかのように処理するユーザーメッセージをキューに入れる。
 * - `confirmation_response`: 以前デュアル出力チャネルに出力された、保留中のツール権限
 *   `control_request` に応答する。
 */
export type RemoteInputCommand =
  | { type: 'submit'; text: string }
  | { type: 'confirmation_response'; request_id: string; allowed: boolean };

/**
 * Callback invoked when a `confirmation_response` command is read.
 * （`confirmation_response` コマンドを読んだときに呼ばれるコールバック）
 */
export type ConfirmationHandler = (requestId: string, allowed: boolean) => void;

/**
 * Callback type for submitting a query from remote input.
 * Returns true if the submit was accepted, false if rejected (TUI busy).
 *
 * 日本語
 * リモート入力からクエリを送信するためのコールバック型。
 * 受け付けられたら true、拒否されたら（TUI が忙しい）false を返す。
 * 【補足】同期でも非同期（Promise）でもよく、void（戻り値なし）は「受け付けた」とみなされる。
 */
export type SubmitFn = (
  query: string,
) => Promise<boolean | void> | boolean | void;

/**
 * Watches a JSONL file for remote input commands and calls the registered
 * submit function when new commands arrive.
 *
 * The watcher queues commands and retries when the TUI is busy (responding).
 * Call `notifyIdle()` when the TUI transitions to idle state to trigger
 * processing of queued commands.
 *
 * 日本語
 * JSONL ファイルをリモート入力コマンドのために監視し、新しいコマンドが届いたら登録済みの
 * 送信関数を呼ぶ。
 *
 * TUI が忙しい（応答中の）ときは、コマンドをキューに溜めて後で再試行する。
 * TUI がアイドル状態に遷移したら `notifyIdle()` を呼び、キュー内のコマンドの処理を開始させること。
 *
 * 【補足】状態フィールド:
 * - bytesRead: どこまで読んだか（バイトオフセット）。consumedPrefixHash: 読み済み部分のハッシュ
 * - queue: 未送信の submit コマンド。processing/reading: 再入防止フラグ。active: shutdown 後は false
 */
export class RemoteInputWatcher {
  private submitFn: SubmitFn | null = null;
  private confirmationHandler: ConfirmationHandler | null = null;
  private queue: Array<Extract<RemoteInputCommand, { type: 'submit' }>> = [];
  private processing = false;
  private active = true;
  private bytesRead = 0;
  private consumedPrefixHash: string | null = null;
  private reading = false;
  private filePath: string;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pollIntervalMs: number;

  // 【補足】pollIntervalMs はファイル変更の確認間隔（既定 500ms）。コンストラクタで即座に監視を開始する。
  constructor(filePath: string, options?: { pollIntervalMs?: number }) {
    this.filePath = filePath;
    this.pollIntervalMs = options?.pollIntervalMs ?? 500;
    this.startWatching();
  }

  /**
   * Register the TUI's submit function. Called from AppContainer
   * once useLlmStream's submitQuery is available.
   *
   * 日本語
   * TUI の送信関数を登録する。useLlmStream の submitQuery が使えるようになった時点で
   * AppContainer から呼ばれる。登録直後に、溜まっているキューの処理を試みる。
   */
  setSubmitFn(fn: SubmitFn): void {
    this.submitFn = fn;
    this.processQueue();
  }

  /**
   * Register the handler invoked when a `confirmation_response` command is
   * read from the input file. Used to bridge external approvals back into
   * the tool's `onConfirm` callback.
   *
   * 日本語
   * 入力ファイルから `confirmation_response` コマンドを読んだときに呼ぶハンドラを登録する。
   * 外部からの承認を、ツールの `onConfirm` コールバックへ橋渡しするために使う。
   */
  setConfirmationHandler(fn: ConfirmationHandler): void {
    this.confirmationHandler = fn;
  }

  /**
   * Notify the watcher that the TUI has become idle.
   * Call this when streamingState transitions to Idle — it triggers
   * processing of any queued commands that were deferred due to TUI busy.
   *
   * 日本語
   * TUI がアイドル状態になったことを Watcher に通知する。
   * streamingState が Idle に遷移したときに呼ぶこと — TUI が忙しかったために保留されていた
   * キュー内のコマンドの処理を開始させる。
   */
  notifyIdle(): void {
    if (this.queue.length > 0 && !this.processing) {
      this.processQueue();
    }
  }

  // 【補足】監視開始。起動時点で既にファイルにある内容は「読み済み」とみなし（過去のコマンドを再実行しない）、
  // fs.watchFile（stat をポーリングする方式。fs.watch より遅いが環境差に強い）で変更を検知する。
  private startWatching(): void {
    try {
      const stat = statSync(this.filePath);
      this.bytesRead = stat.size;
      this.consumedPrefixHash = this.hashFilePrefix(this.bytesRead);
    } catch {
      this.bytesRead = 0;
      this.consumedPrefixHash = null;
    }

    watchFile(this.filePath, { interval: this.pollIntervalMs }, () => {
      if (!this.active) return;
      this.readNewLines();
    });

    debugLogger.debug(`RemoteInput: watching ${this.filePath}`);
  }

  /**
   * Manually trigger a check for new input. Returns a promise that resolves
   * once any new lines have been read and processed. In production the
   * `watchFile` poll calls this automatically; tests can call it directly
   * to avoid depending on filesystem-polling timing.
   *
   * 日本語
   * 新しい入力が無いかを手動で確認する。新しい行が読まれて処理された時点で解決する Promise を返す。
   * 本番では `watchFile` のポーリングがこれを自動で呼ぶ。テストはファイルシステムのポーリングの
   * タイミングに依存しないよう、直接これを呼べる。
   */
  checkForNewInput(): Promise<void> {
    return this.readNewLines();
  }

  // 【補足】前回読んだ位置以降に追記された完全な行だけを読み、JSON コマンドとして解釈する。
  private readNewLines(): Promise<void> {
    if (!this.active || this.reading) return Promise.resolve();

    let currentSize: number;
    try {
      const stat = statSync(this.filePath);
      currentSize = stat.size;
    } catch {
      return Promise.resolve();
    }

    // Size alone misses truncate+rewrite that lands at the same or a larger
    // size. Append-only writes preserve the consumed prefix hash; rewrites do not.
    // サイズだけでは、切り詰め（truncate）後に同じかより大きいサイズまで書き直された場合を検知できない。
    // 追記のみの書き込みなら読み済み部分の先頭ハッシュは変わらないが、書き直しなら変わる。
    // 【補足】ファイルが縮んだ、または先頭内容が変わったら、読み取り位置を 0 に戻して全体を読み直す。
    if (currentSize < this.bytesRead) {
      debugLogger.debug(
        'RemoteInput: input file shrank, resetting read offset',
      );
      this.bytesRead = 0;
      this.consumedPrefixHash = null;
    } else if (this.hasConsumedPrefixChanged()) {
      debugLogger.debug(
        'RemoteInput: input file prefix changed, resetting read offset',
      );
      this.bytesRead = 0;
      this.consumedPrefixHash = null;
    }

    if (currentSize <= this.bytesRead) return Promise.resolve();

    const consumeUntil = this.findLastCompleteRecordEnd(
      this.bytesRead,
      currentSize,
    );
    if (consumeUntil === null) {
      return Promise.resolve();
    }

    // 【補足】読み終えた後の先頭ハッシュを先に計算しておき、[bytesRead, consumeUntil) を行単位で読む。
    // reading フラグで、ポーリングが重なっても同時に 2 回読まないようにする。
    const nextConsumedPrefixHash = this.hashFilePrefix(consumeUntil);
    this.reading = true;
    const stream = createReadStream(this.filePath, {
      start: this.bytesRead,
      end: consumeUntil - 1,
      encoding: 'utf-8',
    });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const cmd = JSON.parse(trimmed);
        // confirmation_response is dispatched immediately rather than queued:
        // a pending tool call is blocking and the response must reach
        // onConfirm without waiting for any earlier `submit` to finish.
        // confirmation_response はキューに入れず即座に処理する: 承認待ちのツール呼び出しは処理をブロックしているので、
        // 応答は先行する `submit` の完了を待たずに onConfirm へ届かなければならない。
        if (
          cmd &&
          cmd.type === 'confirmation_response' &&
          typeof cmd.request_id === 'string' &&
          typeof cmd.allowed === 'boolean'
        ) {
          debugLogger.debug(
            `RemoteInput: confirmation_response for ${cmd.request_id} (allowed=${cmd.allowed})`,
          );
          this.confirmationHandler?.(cmd.request_id, cmd.allowed);
        } else if (
          cmd &&
          cmd.type === 'submit' &&
          typeof cmd.text === 'string'
        ) {
          debugLogger.debug(
            `RemoteInput: queued command: ${cmd.text.slice(0, 50)}...`,
          );
          this.queue.push(
            cmd as Extract<RemoteInputCommand, { type: 'submit' }>,
          );
        } else {
          debugLogger.warn(
            `RemoteInput: unknown command type: ${String(cmd?.type)}`,
          );
        }
      } catch (_err) {
        debugLogger.warn(`RemoteInput: failed to parse line: ${trimmed}`);
      }
    });

    // 【補足】readline がストリームを読み終えて close したら、読み取り位置と先頭ハッシュを更新し、
    // キュー処理を起動してから Promise を解決する。
    return new Promise<void>((resolve) => {
      rl.on('close', () => {
        this.bytesRead = consumeUntil;
        if (nextConsumedPrefixHash !== null) {
          this.consumedPrefixHash = nextConsumedPrefixHash;
        }
        this.reading = false;
        this.processQueue();
        resolve();
      });
    });
  }

  // 【補足】[start, end) の範囲で最後の改行（0x0a）の位置を探し、その直後のオフセットを返す。
  // 書き込み途中の不完全な行（改行で終わっていない JSON）を読まないため、完全な行の終端までだけ消費する。
  // 改行が 1 つも無ければ null（まだ読むものが無い）。
  private findLastCompleteRecordEnd(start: number, end: number): number | null {
    if (end <= start) return null;

    let fd: number | null = null;
    try {
      fd = openSync(this.filePath, 'r');
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, end - start));
      let remaining = end - start;
      let position = start;
      let lastLineBreak = -1;

      while (remaining > 0) {
        const bytesToRead = Math.min(buffer.length, remaining);
        const bytesRead = readSync(fd, buffer, 0, bytesToRead, position);
        if (bytesRead <= 0) break;
        for (let i = 0; i < bytesRead; i++) {
          if (buffer[i] === 0x0a) {
            lastLineBreak = position + i;
          }
        }
        remaining -= bytesRead;
        position += bytesRead;
      }

      return lastLineBreak >= start ? lastLineBreak + 1 : null;
    } catch (err) {
      debugLogger.warn('RemoteInput: failed to scan complete records:', err);
      return null;
    } finally {
      if (fd !== null) {
        closeSync(fd);
      }
    }
  }

  // 【補足】読み済み部分（先頭 bytesRead バイト）の内容が前回から変わったか。ハッシュが無い・計算できない
  // 場合も「変わった」とみなして先頭から読み直す（安全側）。
  private hasConsumedPrefixChanged(): boolean {
    if (this.bytesRead === 0) {
      return false;
    }
    if (this.consumedPrefixHash === null) {
      debugLogger.warn(
        'RemoteInput: missing consumed prefix hash, resetting read offset',
      );
      return true;
    }

    const currentHash = this.hashFilePrefix(this.bytesRead);
    if (currentHash === null) {
      debugLogger.warn(
        'RemoteInput: failed to hash consumed prefix, resetting read offset',
      );
      return true;
    }
    return currentHash !== this.consumedPrefixHash;
  }

  // 【補足】ファイル先頭 size バイトの SHA-256 ハッシュ（base64）を 64KiB ずつ読みながら計算する。
  // 失敗や途中で読めなくなった場合は null。
  private hashFilePrefix(size: number): string | null {
    if (size <= 0) return null;

    let fd: number | null = null;
    try {
      fd = openSync(this.filePath, 'r');
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size));
      let remaining = size;
      let position = 0;

      while (remaining > 0) {
        const bytesToRead = Math.min(buffer.length, remaining);
        const bytesRead = readSync(fd, buffer, 0, bytesToRead, position);
        if (bytesRead <= 0) return null;
        hash.update(buffer.subarray(0, bytesRead));
        remaining -= bytesRead;
        position += bytesRead;
      }

      return hash.digest('base64');
    } catch (err) {
      debugLogger.warn('RemoteInput: failed to hash file prefix:', err);
      return null;
    } finally {
      if (fd !== null) {
        closeSync(fd);
      }
    }
  }

  // 【補足】キューに溜まった submit コマンドを先頭から 1 件ずつ TUI へ送る。
  // - processing フラグで多重実行を防ぐ（async 関数は await の間に別の呼び出しが割り込めるため）
  // - TUI が忙しく false を返したらループを抜け、notifyIdle() または 2 秒後のリトライで再開
  // - 送信成功・例外のいずれでも先頭を取り除き、次へ進む
  private async processQueue(): Promise<void> {
    if (this.processing || !this.submitFn || this.queue.length === 0) return;

    this.processing = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    try {
      while (this.queue.length > 0 && this.active) {
        if (!this.submitFn) break;
        const cmd = this.queue[0]!; // peek, don't shift yet （先頭を覗くだけで、まだ取り出さない）
        debugLogger.debug(
          `RemoteInput: submitting: ${cmd.text.slice(0, 50)}...`,
        );
        try {
          const result = await this.submitFn(cmd.text);
          // If submitFn returns false explicitly, the TUI rejected it (busy)
          // submitFn が明示的に false を返したら、TUI が拒否した（応答中で忙しい）ということ
          if (result === false) {
            debugLogger.debug('RemoteInput: TUI busy, will retry on idle');
            this.scheduleRetry();
            break;
          }
          // Success — remove from queue
          // 成功 — キューから取り除く
          this.queue.shift();
        } catch (err) {
          debugLogger.error('RemoteInput: submit failed:', err);
          this.queue.shift(); // remove failed command to avoid infinite retry （無限リトライを避けるため、失敗したコマンドは捨てる）
        }
        // Small delay between commands to let the TUI process
        // TUI が処理できるよう、コマンド間に少し待ちを入れる
        if (this.queue.length > 0) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    } finally {
      this.processing = false;
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return;
    // Retry after 2s if notifyIdle hasn't been called
    // notifyIdle が呼ばれなかった場合に備え、2 秒後に再試行する（安全網）。
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.queue.length > 0 && !this.processing) {
        this.processQueue();
      }
    }, 2000);
  }

  // 【補足】監視を停止する。ファイル監視の解除、リトライタイマーの破棄、未処理キューの破棄を行う。
  // 呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx の終了処理。
  shutdown(): void {
    this.active = false;
    unwatchFile(this.filePath);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.queue.length = 0;
    debugLogger.debug('RemoteInput: shut down');
  }
}
