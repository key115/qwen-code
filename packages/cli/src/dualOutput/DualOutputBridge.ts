/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createWriteStream,
  fstatSync,
  openSync,
  constants,
  type WriteStream,
} from 'node:fs';
import type {
  Config,
  ServerLlmStreamEvent,
  ToolCallRequestInfo,
  ToolCallResponseInfo,
} from '@qwen-code/qwen-code-core';
import type { PermissionSuggestion } from '../nonInteractive/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type { Part } from '@google/genai';
import { StreamJsonOutputAdapter } from '../nonInteractive/io/index.js';
import { reportChatRecordingFailureToAdapter } from '../nonInteractive/chat-recording-failure.js';

// 【補足】このファイルの役割: 「デュアル出力（dual output）」モードの本体。
// 対話型 TUI（Ink）で通常どおり画面描画しながら、同じセッションのイベント（LLM ストリーム、
// ユーザーメッセージ、ツール結果、権限確認など）を stream-json 形式で別チャネル
// （--json-fd で指定した fd、または --json-file で指定したファイル/FIFO）にも書き出す。
// JSON 化そのものはヘッドレスモード用の StreamJsonOutputAdapter（../nonInteractive/io/）を再利用する。
// 生成元: packages/cli/src/ui/startInteractiveUI.tsx、packages/cli/src/ui/opentui/opentui-runtime.ts。
// 利用側: ui/hooks/use-llm-stream.ts（ストリーム・ツール結果）、ui/AppContainer.tsx（権限確認）、
// OpenTUI 版では ui/opentui/live-session.ts（ストリーム・ツール結果・権限確認）。
// 設計方針: 出力先の異常（読み手の切断、バッファ溢れ等）で TUI 本体を壊さないよう、
// 失敗したら例外を投げずに自分自身を無効化（active=false）して以後の出力をすべて捨てる。
const debugLogger = createDebugLogger('DUAL_OUTPUT');

/**
 * Structured-event kinds this bridge version is known to emit. Exposed to
 * consumers in `session_start.data.supported_events` so they can
 * feature-detect rather than sniffing the stream or hard-coding a minimum
 * CLI version.
 *
 * When adding a new event kind, append it here and bump the handshake
 * `protocol_version` below so consumers can gate on the combination.
 *
 * 日本語
 * このバージョンのブリッジが出力しうる構造化イベントの種類。
 * `session_start.data.supported_events` として利用者（consumer）に公開され、利用者はストリームを
 * 覗き見たり最小 CLI バージョンをハードコードしたりせずに、機能の有無を判定（feature-detect）できる。
 *
 * 新しいイベント種別を追加するときは、ここに追記し、下の handshake の `protocol_version` も上げること。
 * そうすれば利用者はその組み合わせで分岐できる。
 * 【補足】`as const` を付けると配列が読み取り専用のリテラル型（タプル）になり、
 * 要素が string ではなく 'system' | 'user' | ... という具体的な値の型として扱われる。
 */
export const SUPPORTED_EVENTS = [
  'system',
  'user',
  'assistant',
  'stream_event',
  'result',
  'control_request',
  'control_response',
] as const;

/**
 * Monotonically-increasing integer bumped whenever the wire protocol
 * changes in a way consumers might care about (new event types,
 * new payload fields that are not purely additive, etc.).
 *
 * History:
 *   1 — initial release (session_start, session_end, full stream-json).
 *   2 — textual tool_result content is bounded for transport.
 *
 * 日本語
 * 利用者が気にしうる形でワイヤープロトコル（出力形式）が変わるたびに上げる、単調増加の整数。
 * （新しいイベント種別、純粋な追加ではない新しいペイロードフィールドなど）
 *
 * 履歴:
 *   1 — 初回リリース（session_start、session_end、完全な stream-json）。
 *   2 — テキスト形式の tool_result の内容を、転送用にサイズ制限するようにした。
 */
export const DUAL_OUTPUT_PROTOCOL_VERSION = 2;

/**
 * Maximum bytes buffered in the Node.js WriteStream before the bridge
 * self-disables. Guards against unbounded memory growth when the output
 * target is a FIFO opened with O_RDWR (no EPIPE on reader disconnect).
 *
 * 日本語
 * ブリッジが自動で無効化されるまでに Node.js の WriteStream 内へ溜め込める最大バイト数。
 * 出力先が O_RDWR で開いた FIFO の場合（読み手が切断しても EPIPE が発生しない）に、
 * メモリが際限なく増え続けるのを防ぐ。
 */
const MAX_BUFFERED_BYTES = 1024 * 1024; // 1 MB

/**
 * Optional metadata wired into the `session_start` capability handshake.
 *
 * 日本語
 * `session_start` の機能ハンドシェイク（capability handshake）に含める任意のメタデータ。
 */
export interface DualOutputBridgeOptions {
  /** CLI version string (e.g. "0.14.5"). Surfaced in session_start. （CLI のバージョン文字列（例: "0.14.5"）。session_start に載せる） */
  version?: string;
}

/**
 * Bridges TUI-mode events to a sidecar StreamJsonOutputAdapter that writes
 * structured JSON events to a secondary output channel (fd or file).
 *
 * This enables "dual output" mode: the TUI renders normally on stdout while
 * a parallel JSON event stream is emitted on a separate channel for
 * programmatic consumption by IDE extensions, web frontends, CI pipelines, etc.
 *
 * Usage:
 *   qwen --json-fd 3        # JSON events written to fd 3
 *   qwen --json-file /path  # JSON events written to file/FIFO
 *
 * 日本語
 * TUI モードのイベントを、サイドカーの StreamJsonOutputAdapter へ橋渡しするクラス。
 * アダプターは構造化 JSON イベントを副出力チャネル（fd またはファイル）に書き込む。
 *
 * これにより「デュアル出力」モードが実現する: TUI は stdout に通常どおり描画し、
 * 並行して JSON イベントストリームを別チャネルに送出する。IDE 拡張、Web フロントエンド、
 * CI パイプラインなどがプログラムから処理するためのもの。
 *
 * 使い方:
 *   qwen --json-fd 3        # JSON イベントを fd 3 に書き込む
 *   qwen --json-file /path  # JSON イベントをファイル/FIFO に書き込む
 *
 * 【補足】公開メソッド（processEvent / emit* など）はすべて同じパターン:
 *   1. 無効（active=false）なら何もしない
 *   2. 書き込みバッファが上限を超えていれば自分を無効化する（disableIfBufferOverflowed）
 *   3. アダプターに委譲し、例外が出たらログを出して無効化する（例外は呼び出し側に伝えない）
 */
export class DualOutputBridge {
  // 【補足】フィールドの役割:
  // - adapter: イベントを stream-json の行に変換して stream に書き込む
  // - stream: 出力先の書き込みストリーム（fd/ファイル/FIFO）
  // - active: 書き込み可能か。一度 false になると二度と true に戻らない
  // - shutdownPromise: shutdown() を多重に呼ばれても同じ Promise を返すためのキャッシュ
  // - unsubscribeRecordingFailure: チャット記録失敗イベントの購読解除関数
  private readonly adapter: StreamJsonOutputAdapter;
  private readonly stream: WriteStream;
  private readonly sessionId: string;
  private active = true;
  private shutdownPromise: Promise<void> | null = null;
  private readonly unsubscribeRecordingFailure: () => void;

  // 【補足】target はユニオン型（{ fd } または { filePath } のどちらか）。
  // `'fd' in target` で判別でき、TS はその分岐内で target の型を自動的に絞り込む（型ガード）。
  // コンストラクターは設定ミス（予約済み fd、閉じた fd、権限不足など）なら例外を投げる。
  constructor(
    config: Config,
    target: { fd: number } | { filePath: string },
    options: DualOutputBridgeOptions = {},
  ) {
    this.sessionId = config.getSessionId();
    if ('fd' in target) {
      // Reject stdin/stdout/stderr to prevent corrupting TUI output
      // TUI の出力を壊さないよう、stdin/stdout/stderr（fd 0〜2）は拒否する。
      if (target.fd <= 2) {
        throw new Error(
          `--json-fd ${target.fd}: file descriptors 0 (stdin), 1 (stdout), and 2 (stderr) ` +
            'are reserved. Use fd 3 or higher.',
        );
      }
      // Validate fd is open before attempting to use it
      // 使う前に fd が開いているかを検証する（fstatSync が失敗すれば閉じている）。
      try {
        fstatSync(target.fd);
      } catch {
        throw new Error(
          `--json-fd ${target.fd}: file descriptor is not open. ` +
            'The caller must provide this fd via spawn stdio configuration ' +
            'or shell redirection (e.g., 3>/tmp/events.jsonl).',
        );
      }
      this.stream = createWriteStream('', { fd: target.fd });
    } else {
      // Open with O_WRONLY|O_NONBLOCK to avoid blocking the event loop on FIFOs.
      // On FIFO, a regular open(O_WRONLY) blocks until a reader connects.
      // O_NONBLOCK makes openSync return immediately; if no reader is
      // connected yet (ENXIO), the catch block below retries with O_RDWR.
      // FIFO（名前付きパイプ）でイベントループをブロックしないよう、O_WRONLY|O_NONBLOCK で開く。
      // FIFO に対する通常の open(O_WRONLY) は、読み手が接続するまでブロックする。
      // O_NONBLOCK なら openSync は即座に戻る。まだ読み手が接続していない場合（ENXIO）は、
      // 下の catch ブロックで O_RDWR を使って再試行する。
      // 【補足】通常ファイルが既に存在する場合もここで開ける（存在しなければ ENOENT → 新規作成）。
      // O_TRUNC を付けていないため、既存ファイルの内容は切り詰められず先頭から上書きされる。
      try {
        const fd = openSync(
          target.filePath,
          constants.O_WRONLY | constants.O_NONBLOCK,
        );
        this.stream = createWriteStream('', { fd });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENXIO') {
          // FIFO with no reader connected yet. Use O_RDWR | O_NONBLOCK so
          // the open returns immediately (POSIX: process is both reader and
          // writer, satisfying the "at least one reader" requirement).
          // Trade-off: EPIPE won't fire on reader disconnect; the bridge
          // self-disables when the pipe buffer fills instead.
          // 読み手がまだ接続していない FIFO。O_RDWR | O_NONBLOCK で開くと即座に戻る
          // （POSIX: プロセス自身が読み手兼書き手になるため「少なくとも 1 つの読み手」の条件を満たす）。
          // トレードオフ: 読み手が切断しても EPIPE が発生しない。その代わり、
          // パイプのバッファが満杯になった時点でブリッジが自ら無効化する（MAX_BUFFERED_BYTES 参照）。
          try {
            const fd = openSync(
              target.filePath,
              constants.O_RDWR | constants.O_NONBLOCK,
            );
            this.stream = createWriteStream('', { fd });
          } catch (retryErr) {
            if ((retryErr as NodeJS.ErrnoException).code === 'EACCES') {
              throw new Error(
                `--json-file "${target.filePath}": permission denied opening FIFO for read-write. ` +
                  'Check read/write permissions on the file and its parent directories, ' +
                  'or start a reader before launching Qwen Code.',
              );
            }
            throw retryErr;
          }
        } else if (code === 'ENOENT') {
          // Regular file doesn't exist yet — create it.
          // 通常ファイルがまだ存在しないので作成する。
          this.stream = createWriteStream(target.filePath, { flags: 'w' });
        } else {
          throw err;
        }
      }
    }

    // 【補足】ストリームの非同期エラーはここで受ける。'error' リスナーが無いと Node.js では
    // 未処理の 'error' イベントとしてプロセスが落ちるため、必ず登録しておく必要がある。
    this.stream.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') {
        debugLogger.warn('DualOutput: consumer disconnected, disabling');
      } else if (code === 'ERR_SYSTEM_ERROR') {
        debugLogger.warn(
          'DualOutput: system error on stream, disabling:',
          (err as NodeJS.ErrnoException).message,
        );
      } else {
        debugLogger.error('DualOutput stream error:', err);
      }
      // Disable on any stream error to prevent repeated write failures
      // 書き込み失敗が繰り返されないよう、ストリームエラーが起きたら種類を問わず無効化する。
      this.active = false;
    });

    this.adapter = new StreamJsonOutputAdapter(
      config,
      true, // includePartialMessages — always emit streaming events （常にストリーミングの途中イベントも出力する）
      this.stream,
    );
    // 【補足】チャット記録（セッション履歴の保存）が失敗したら、それも JSON イベントとして通知する。
    // テスト用のモック Config など onChatRecordingFailure を持たない場合は何もしない関数を入れておく。
    this.unsubscribeRecordingFailure =
      typeof config.onChatRecordingFailure === 'function'
        ? config.onChatRecordingFailure((event) => {
            this.emitRecordingFailure(event);
          })
        : () => {};

    // Announce the session immediately so consumers can correlate the channel
    // with a session before any other event arrives. The data payload also
    // serves as a capability handshake: consumers can read `protocol_version`
    // and `supported_events` to feature-detect without sniffing the stream.
    // 他のイベントより先にセッションを通知し、利用者がこのチャネルとセッションを対応付けられるようにする。
    // data ペイロードは機能ハンドシェイクも兼ねる: 利用者は `protocol_version` と `supported_events` を
    // 読めば、ストリームを覗き見ることなく機能の有無を判定できる。
    try {
      this.adapter.emitSystemMessage('session_start', {
        session_id: this.sessionId,
        cwd: process.cwd(),
        protocol_version: DUAL_OUTPUT_PROTOCOL_VERSION,
        version: options.version,
        supported_events: [...SUPPORTED_EVENTS],
      });
    } catch (err) {
      debugLogger.error('DualOutput session_start error:', err);
      this.active = false;
    }
  }

  // 【補足】LLM ストリームのイベント（テキスト差分、ツール呼び出し要求など）を JSON 化して送出する。
  // ui/hooks/use-llm-stream.ts のストリーム処理ループから呼ばれる。
  processEvent(event: ServerLlmStreamEvent): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.processEvent(event);
    } catch (err) {
      debugLogger.error('DualOutput processEvent error:', err);
      this.active = false;
    }
  }

  // 【補足】アシスタント（LLM）の応答メッセージ 1 件の開始/終了を示す。
  // アダプター側はこの間のストリームイベントを 1 つの assistant メッセージにまとめる【推測】。
  startAssistantMessage(): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.startAssistantMessage();
    } catch (err) {
      debugLogger.error('DualOutput startAssistantMessage error:', err);
      this.active = false;
    }
  }

  finalizeAssistantMessage(): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.finalizeAssistantMessage();
    } catch (err) {
      debugLogger.error('DualOutput finalizeAssistantMessage error:', err);
      this.active = false;
    }
  }

  // 【補足】ユーザーが送信したプロンプト（@google/genai 形式の Part 配列）を user イベントとして送出する。
  emitUserMessage(parts: Part[]): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitUserMessage(parts);
    } catch (err) {
      debugLogger.error('DualOutput emitUserMessage error:', err);
      this.active = false;
    }
  }

  // 【補足】ツール実行の要求と結果の組を tool_result として送出する。
  emitToolResult(
    request: ToolCallRequestInfo,
    response: ToolCallResponseInfo,
  ): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitToolResult(request, response);
    } catch (err) {
      debugLogger.error('DualOutput emitToolResult error:', err);
      this.active = false;
    }
  }

  /** Whether the underlying stream is still writable. （下層のストリームがまだ書き込み可能かどうか） */
  get isConnected(): boolean {
    return this.active;
  }

  // 【補足】writableLength は WriteStream 内で未書き出しのまま溜まっているバイト数。
  // 読み手がデータを読まずに溜まり続けると上限超過で無効化し、ストリームを破棄する（メモリ保護）。
  private disableIfBufferOverflowed(): void {
    if (this.stream.writableLength > MAX_BUFFERED_BYTES) {
      debugLogger.warn(
        'DualOutput: buffered data exceeds limit, disabling (no consumer draining?)',
      );
      this.active = false;
      this.stream.destroy();
    }
  }

  /**
   * Emits a `can_use_tool` permission request so an external consumer can
   * approve or deny the tool call. Pairs with {@link emitControlResponse}.
   *
   * 日本語
   * `can_use_tool` の権限リクエストを送出し、外部の利用者がツール呼び出しを承認/拒否できるようにする。
   * {@link emitControlResponse} と対になる。
   * 【補足】ui/AppContainer.tsx（OpenTUI 版では ui/opentui/live-session.ts）がツール実行の確認待ちになったときに呼ぶ。
   */
  emitPermissionRequest(
    requestId: string,
    toolName: string,
    toolUseId: string,
    input: unknown,
    blockedPath: string | null = null,
    permissionSuggestions: PermissionSuggestion[] | null = null,
  ): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitPermissionRequest(
        requestId,
        toolName,
        toolUseId,
        input,
        blockedPath,
        permissionSuggestions,
      );
    } catch (err) {
      debugLogger.error('DualOutput emitPermissionRequest error:', err);
      this.active = false;
    }
  }

  /**
   * Emits the result of a permission decision (made either in the TUI or by
   * the external consumer) so all observers stay in sync.
   *
   * 日本語
   * 権限判断の結果（TUI 上の操作、または外部利用者のどちらで決まったものでも）を送出し、
   * すべての観測者の状態を同期させる。
   */
  emitControlResponse(requestId: string, allowed: boolean): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitControlResponse(requestId, allowed);
    } catch (err) {
      debugLogger.error('DualOutput emitControlResponse error:', err);
      this.active = false;
    }
  }

  /**
   * Emits a `control_response` with subtype `error` — used when an external
   * `confirmation_response` cannot be satisfied (unknown request_id, the
   * tool call already resolved, stream already closed, etc.). Lets
   * consumers retry or surface the error instead of silently hanging.
   *
   * 日本語
   * subtype が `error` の `control_response` を送出する。外部からの `confirmation_response` に
   * 応えられない場合（未知の request_id、ツール呼び出しが既に解決済み、ストリームが既に閉じている等）に使う。
   * 利用者が黙って待ち続けるのではなく、再試行したりエラーを表示したりできるようにする。
   */
  emitControlError(requestId: string, message: string): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitControlError(requestId, message);
    } catch (err) {
      debugLogger.error('DualOutput emitControlError error:', err);
      this.active = false;
    }
  }

  /** General-purpose system event escape hatch. （汎用の system イベント送出口。専用メソッドが無いイベント用） */
  emitSystemMessage(subtype: string, data?: unknown): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitSystemMessage(subtype, data);
    } catch (err) {
      debugLogger.error('DualOutput emitSystemMessage error:', err);
      this.active = false;
    }
  }

  // 【補足】`Parameters<typeof fn>[1]` は「関数 fn の第 2 引数の型」を取り出すユーティリティ型。
  // 型を別途 import せずに、委譲先関数のシグネチャと常に一致させられる。
  private emitRecordingFailure(
    event: Parameters<typeof reportChatRecordingFailureToAdapter>[1],
  ): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      reportChatRecordingFailureToAdapter(this.adapter, event);
    } catch (err) {
      debugLogger.error('DualOutput recording failure output error:', err);
      this.active = false;
    }
  }

  // 【補足】終了処理。startInteractiveUI.tsx（OpenTUI 版では opentui-runtime.ts）の終了時に
  // `await dualOutputBridge?.shutdown()` で呼ばれる。
  // 1. 記録失敗イベントの購読を解除
  // 2. まだ有効なら session_end を送出
  // 3. active=false にして以後の送出を止める
  // 4. stream.end() でフラッシュし、'close' イベントで resolve する Promise を返す
  // 2 回目以降の呼び出しは同じ Promise を返す（冪等）。
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.unsubscribeRecordingFailure();
    // Try to emit session_end before tearing the stream down so consumers
    // get a definitive termination signal rather than inferring it from
    // EPIPE. Failures here are swallowed — the stream may already be in an
    // error state if the consumer disconnected first.
    // ストリームを片付ける前に session_end の送出を試み、利用者が EPIPE から推測するのではなく
    // 確実な終了シグナルを受け取れるようにする。ここでの失敗は握りつぶす —
    // 利用者が先に切断していれば、ストリームは既にエラー状態かもしれないため。
    if (this.active) {
      try {
        this.adapter.emitSystemMessage('session_end', {
          session_id: this.sessionId,
        });
      } catch {
        // ignore — stream likely already closed
        // 無視する — ストリームはおそらく既に閉じている。
      }
    }
    this.active = false;
    this.shutdownPromise = new Promise((resolve) => {
      if (this.stream.closed || this.stream.destroyed) {
        resolve();
        return;
      }

      const cleanup = () => {
        this.stream.off('close', onClose);
        this.stream.off('error', onError);
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      // 【補足】shutdown 中のエラーはデバッグログのみで resolve しない。エラー後は通常 'close' が
      // 発生する（Node.js の autoDestroy 既定動作）ため、onClose 側で resolve される。
      const onError = (err: Error) => {
        debugLogger.debug('DualOutput: stream error during shutdown:', err);
      };

      this.stream.once('close', onClose);
      this.stream.once('error', onError);

      try {
        this.stream.end();
      } catch (err) {
        cleanup();
        debugLogger.debug('DualOutput: stream end error during shutdown:', err);
        resolve();
      }
    });
    return this.shutdownPromise;
  }
}
