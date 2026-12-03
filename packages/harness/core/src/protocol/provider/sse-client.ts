/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Lightweight Server-Sent Events parser for native fetch.
 *
 * Async generator that yields parsed SSE events from a fetch Response.
 * Supports an optional raw-chunk idle timeout plus AbortSignal. Model startup
 * deadlines are owned by the transport lifecycle, not by the SSE parser.
 *
 * Ported from the original SSE client module.
 *
 * 日本語
 * ネイティブ fetch 用の軽量な Server-Sent Events（SSE）パーサー。
 *
 * fetch の Response から、解析済みの SSE イベントを順に yield する非同期ジェネレーター（async generator）。
 * 任意で「生チャンク間の無通信（idle）タイムアウト」と AbortSignal（中断シグナル）に対応する。
 * モデル起動時の締め切り（最初の応答までの制限時間）は通信層のライフサイクル側が持ち、SSE パーサーは扱わない。
 *
 * 元の SSE クライアントモジュールから移植したもの。
 *
 * 【補足】このファイルの役割: LLM API のストリーミング応答（SSE 形式）をイベント単位に分解する。
 * 主な呼び出し元: ../../client/impl/inference/inferenceSse.ts、../../client/utils/sseUtils.ts。
 * SSE の形式例（空行がイベントの区切り）:
 *   event: message
 *   data: {"delta":"Hel"}
 *
 *   data: {"delta":"lo"}
 *
 * 加えて、1 行・1 イベントのサイズ上限チェック（メモリ枯渇防止）、無通信タイムアウト、
 * 運用調査用の診断イベント（onDiagnostic）通知、SSE ではない本文（JSON のエラー等）が返ったときの
 * 先頭サンプル取得（onEventlessBodyPreview）を行う。
 * `async function*` + `yield` は Java には無い構文で、呼び出し側は `for await (const ev of streamSSE(...))`
 * で 1 イベントずつ受け取る（Java の Iterator を非同期にしたもの、と考えるとよい）。
 */

import { createAbortRejection } from '../../utils/abort-race.js';
import { getErrorDiagnostic } from '../../utils/error-fields.js';
import {
  MAX_MODEL_STREAM_EVENT_BYTES,
  MAX_SSE_LINE_BYTES,
  ProtocolLimitError,
} from '../../utils/protocol-limits.js';
import { normalizePositiveTimeoutMs } from '../../utils/timeouts.js';

// ---------------------------------------------------------------------------
// Types
// （型定義）
// ---------------------------------------------------------------------------

// 【補足】解析済みの SSE イベント 1 件。data は複数の `data:` 行を '\n' で連結したもの。
export interface SseEvent {
  id?: string;
  event?: string;
  data: string;
}

// 【補足】診断イベントの段階: start（開始）/ read（チャンク読み取り）/ event（SSE イベント確定）/
// end（正常終了）/ cancel（中断・利用側の打ち切り）/ timeout（タイムアウト）/ error（その他のエラー）。
export type SseStreamDiagnosticPhase =
  | 'start'
  | 'read'
  | 'event'
  | 'end'
  | 'cancel'
  | 'timeout'
  | 'error';

// 【補足】タイムアウトの種類: first_payload = 最初のデータが来ない（通信層側で検出）、
// body_idle = 途中でデータが途絶えた（このパーサーまたは fetch 実装で検出）。
export type SseStreamTimeoutKind =
  | 'first_payload'
  | 'body_idle';

// 【補足】onDiagnostic に渡す診断情報。経過時間、読み取り回数・バイト数、イベント数、
// ハートビート（data 無しの空イベント）数、最後の読み取り/イベントからの経過時間、エラー情報など。
// ストリームが詰まった・切れたときの原因調査（ネットワークかサーバーか）に使う。
export interface SseStreamDiagnosticEvent {
  phase: SseStreamDiagnosticPhase;
  elapsedMs: number;
  timeoutMs: number;
  readCount: number;
  byteCount: number;
  sseEventCount: number;
  heartbeatCount: number;
  lineCount: number;
  bufferChars: number;
  lastReadAgeMs: number;
  lastEventAgeMs: number;
  readGapMs?: number;
  eventGapMs?: number;
  chunkBytes?: number;
  done?: boolean;
  timeoutKind?: SseStreamTimeoutKind;
  errorMessage?: string;
  errorName?: string;
  errorCode?: string;
  errorStackTop?: string;
  errorCauseName?: string;
  errorCauseMessage?: string;
  errorCauseCode?: string;
  errorCauseStackTop?: string;
}

export interface StreamSSEOptions {
  /** Maximum gap between raw response-body chunks. Undefined disables it. （レスポンス本文の生チャンク間で許容する最大の間隔（ミリ秒）。undefined なら無効。） */
  idleTimeoutMs?: number;
  /** Allows model transports to activate idle detection after first payload. （モデル通信層が、最初のペイロード受信後に idle 検出を有効化できるようにする。） */
  // 【補足】最初の応答までは別の first_payload タイムアウトが担当するので、それまで idle 判定を止めておける。
  isIdleTimeoutActive?: () => boolean;
  // 【補足】診断コールバックと、read 診断を出す頻度（N 回ごと / 一定時間ごと）。
  onDiagnostic?: (event: SseStreamDiagnosticEvent) => void;
  diagnosticReadEvery?: number;
  diagnosticReadIntervalMs?: number;
  /** Maximum UTF-8 byte size of one physical SSE line. （物理的な SSE 1 行の最大 UTF-8 バイト数。） */
  maxLineBytes?: number;
  /** Maximum UTF-8 byte size of the accumulated `data:` event payload. （1 イベント分に蓄積した `data:` ペイロードの最大 UTF-8 バイト数。） */
  maxEventBytes?: number;
  /**
   * Receives a bounded raw-body sample only after a clean EOF with no SSE event
   * or unfinished SSE frame. The sample is parser input and must never be
   * written to logs; callers should surface only allowlisted fields
   * from a validated error envelope.
   *
   * 日本語
   * SSE イベントが 1 つも無く、未完成の SSE フレームも無いまま正常に EOF（終端）に達した場合に限り、
   * 上限付きの生本文サンプルを受け取る。サンプルはパーサーの入力であり、決してログに書き出してはならない。
   * 呼び出し側は、検証済みのエラーエンベロープから許可リストにある項目だけを表に出すこと。
   * 【補足】例: サーバーが SSE ではなく `{"code":"105","message":"..."}` のような JSON エラーを
   * 200 で返したケースを検出するため。本文には機密が含まれうるのでログ出力は禁止。
   */
  onEventlessBodyPreview?: (preview: string) => void;
}

// ---------------------------------------------------------------------------
// Constants
// （定数の定義をまとめた部分）
// ---------------------------------------------------------------------------

// 【補足】read 診断は「128 回読み取るごと」または「15 秒ごと」に出す（既定値）。
const DEFAULT_DIAGNOSTIC_READ_EVERY = 128;
const DEFAULT_DIAGNOSTIC_READ_INTERVAL_MS = 15_000;
export const DEFAULT_SSE_MAX_LINE_BYTES = MAX_SSE_LINE_BYTES;
export const DEFAULT_SSE_MAX_EVENT_BYTES = MAX_MODEL_STREAM_EVENT_BYTES;
/**
 * Raw-body sample kept while a stream has produced no SSE event. Bounded so an
 * event-less stream of any size costs a fixed, small amount of memory.
 *
 * 日本語
 * ストリームがまだ SSE イベントを 1 つも出していない間に保持する、生本文のサンプル（文字数）。
 * 上限があるので、イベントの無いストリームがどれだけ大きくても、消費メモリは一定の小さな量で済む。
 */
export const DEFAULT_SSE_BODY_PREVIEW_CHARS = 2048;
/** Field names the parser recognizes, per the SSE spec. （SSE 仕様に従って、パーサーが認識するフィールド名。） */
const SSE_FIELD_NAMES = ['data', 'event', 'id', 'retry'] as const;
const TRAILING_CR = /\r$/;

// ---------------------------------------------------------------------------
// SSE stream parser
// （SSE ストリームパーサー）
// ---------------------------------------------------------------------------

/**
 * Stream SSE events from a fetch Response body.
 *
 * Parses the standard SSE wire format:
 * - `data: <value>` — event data (multiple data lines concatenated with \n)
 * - `event: <value>` — event type
 * - `id: <value>` — event ID
 * - Empty line — event boundary
 *
 * 日本語
 * fetch の Response 本文から SSE イベントを順に取り出す。
 *
 * 標準的な SSE のワイヤー形式を解析する:
 * - `data: <値>`  — イベントのデータ（複数の data 行は \n で連結）
 * - `event: <値>` — イベント種別
 * - `id: <値>`    — イベント ID
 * - 空行          — イベントの区切り
 *
 * 【補足】メインループの流れ:
 * 1. reader.read()・中断・idle タイムアウトの 3 つを Promise.race で競わせ、最初に決着したものを採用
 * 2. 読み取れたバイト列を TextDecoder で文字列化（stream: true でマルチバイト文字の途中切れに対応）
 * 3. '\n' で分割し、前回の未完了行（buffer）と結合して完全な行を得る。最後の断片は次回へ持ち越す
 * 4. 各行を解析: 空行ならイベント確定して yield、':' 始まりはコメント、それ以外は「フィールド: 値」
 * 5. EOF なら残りのデータを最後のイベントとして yield して終了
 *
 * @param response - The fetch Response with a readable body stream（読み取り可能な本文ストリームを持つ fetch の Response）
 * @param signal - AbortSignal for cancellation（キャンセル用の中断シグナル）
 * @param options - SSE stream options including timeout and diagnostics.（タイムアウトや診断を含む SSE ストリームのオプション）
 */
export async function* streamSSE(
  response: Response,
  signal?: AbortSignal,
  options: StreamSSEOptions = {},
): AsyncGenerator<SseEvent> {
  const idleTimeoutMs = normalizePositiveTimeoutMs(options.idleTimeoutMs);
  const isIdleTimeoutActive = options.isIdleTimeoutActive ?? (() => true);
  const diagnosticReadEvery =
    options.diagnosticReadEvery ?? DEFAULT_DIAGNOSTIC_READ_EVERY;
  const diagnosticReadIntervalMs =
    options.diagnosticReadIntervalMs ?? DEFAULT_DIAGNOSTIC_READ_INTERVAL_MS;
  const onDiagnostic = options.onDiagnostic;
  const onEventlessBodyPreview = options.onEventlessBodyPreview;
  const maxLineBytes = normalizePositiveLimit(
    options.maxLineBytes,
    DEFAULT_SSE_MAX_LINE_BYTES,
  );
  const maxEventBytes = normalizePositiveLimit(
    options.maxEventBytes,
    DEFAULT_SSE_MAX_EVENT_BYTES,
  );
  const guardLineBytes = (bytes: number): void => {
    if (bytes > maxLineBytes) {
      throw createSseSizeLimitError('line', maxLineBytes, bytes);
    }
  };

  const body = response.body;
  if (!body) {
    throw new Error('Response body is null');
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();

  // 【補足】解析状態:
  // - buffer / bufferBytes: まだ改行が来ていない行の断片とそのバイト数
  // - currentEvent / currentData / currentDataBytes: 組み立て中のイベント（区切りの空行が来たら yield）
  // - 各種カウンタと時刻: 診断情報用
  const startedAt = Date.now();
  let readCount = 0;
  let byteCount = 0;
  let sseEventCount = 0;
  let heartbeatCount = 0;
  let lineCount = 0;
  let buffer = '';
  let bufferBytes = 0;
  let currentEvent: Partial<SseEvent> = {};
  let currentData: string[] = [];
  let currentDataBytes = 0;
  let lastReadTime = startedAt;
  let lastEventTime = startedAt;
  let lastDiagnosticReadAt = 0;
  let terminalDiagnosticEmitted = false;
  let bodyPreview = '';
  // Characters still worth sampling. Zeroed once an SSE event proves the body
  // carries model output rather than an envelope the parser could not decode.
  // まだサンプルとして取り込む価値のある残り文字数。SSE イベントが 1 つでも現れれば、本文は
  // パーサーが解釈できないエンベロープではなくモデル出力を運んでいると分かるので、0 にする。
  let bodyPreviewBudget =
    onEventlessBodyPreview === undefined ? 0 : DEFAULT_SSE_BODY_PREVIEW_CHARS;

  // 【補足】fetch 実装（undici 等）側が出した本文 idle タイムアウトのエラーから、診断用の
  // 種別・時間・メッセージを組み立てる。エラーメッセージに時間が含まれていればそれを優先する。
  const getFetchBodyIdleTimeoutDetails = (
    error: unknown,
  ): {
    timeoutKind: SseStreamTimeoutKind;
    timeoutMs: number;
    message: string;
  } => {
    const timeoutMs = readFetchBodyIdleTimeoutMs(error) ?? idleTimeoutMs ?? 0;
    return {
      timeoutKind: 'body_idle',
      timeoutMs,
      message: `Model stream idle timeout after ${Math.round(timeoutMs / 1000)}s without data`,
    };
  };

  const emitDiagnostic = (
    phase: SseStreamDiagnosticPhase,
    now: number,
    extra: Partial<SseStreamDiagnosticEvent> = {},
  ) => {
    if (!onDiagnostic) return;
    try {
      onDiagnostic({
        phase,
        elapsedMs: now - startedAt,
        timeoutMs: idleTimeoutMs ?? 0,
        readCount,
        byteCount,
        sseEventCount,
        heartbeatCount,
        lineCount,
        bufferChars: buffer.length,
        lastReadAgeMs: now - lastReadTime,
        lastEventAgeMs: now - lastEventTime,
        ...extra,
      });
    } catch {
      // Diagnostics must never affect stream parsing.
      // 診断処理がストリームの解析に影響してはならない（コールバックの例外は握りつぶす）。
    }
  };

  // 【補足】read 診断を出すか: 初回の読み取り、N 回ごと、または前回から一定時間経過したとき。
  // 毎回出すとログが膨大になるため間引いている。
  const shouldEmitReadDiagnostic = (now: number) => {
    if (readCount === 1) return true;
    if (diagnosticReadEvery > 0 && readCount % diagnosticReadEvery === 0) {
      return true;
    }
    return now - lastDiagnosticReadAt >= diagnosticReadIntervalMs;
  };

  // Abort handler
  // 中断（abort）時のハンドラー: 本文ストリームの読み取りをキャンセルして接続を解放する。
  const abortHandler = () => {
    try {
      reader.cancel(signal?.reason).catch(() => {});
    } catch {
      // A runtime-specific reader implementation may throw synchronously.
      // The independent abort race below still terminates the pending read.
      // 実行環境固有の reader 実装は同期的に例外を投げることがある。
      // その場合でも、下にある独立した中断レース（abort race）が保留中の read を終わらせる。
    }
  };
  if (signal) {
    signal.addEventListener('abort', abortHandler, { once: true });
  }
  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
  };

  try {
    emitDiagnostic('start', Date.now());
    while (true) {
      throwIfAborted();

      const readPromise = reader.read();
      const enforceIdleTimeout =
        idleTimeoutMs !== undefined && isIdleTimeoutActive();
      // Per-iteration on purpose: a fresh abort race is created and cleaned up
      // each read so its listener/handlers are bounded. Racing one long-lived
      // pending promise across every read would instead accumulate Promise.race
      // reaction handlers on it until the stream ends.
      // 意図的にループ 1 回ごとに作る: 読み取りのたびに新しい中断レースを作って後始末するので、
      // リスナー/ハンドラーの数が増え続けない。1 つの長命な保留 Promise を全 read で使い回して競わせると、
      // ストリームが終わるまで Promise.race の反応ハンドラーがその Promise に溜まり続けてしまう（メモリリーク）。
      const abortWait = signal ? createAbortRejection(signal) : undefined;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        const pendingReads: Array<
          Promise<ReadableStreamReadResult<Uint8Array>>
        > = [readPromise];
        if (abortWait) {
          pendingReads.push(abortWait.promise);
        }
        // 【補足】idle タイムアウトが有効なら、一定時間後に reject する Promise をレースに加える。
        // unref() は「このタイマーだけのために Node.js プロセスを生かし続けない」指定。
        if (enforceIdleTimeout) {
          const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
              reject(createStreamIdleTimeoutError(idleTimeoutMs));
            }, idleTimeoutMs);
            timeoutId.unref?.();
          });
          pendingReads.push(timeoutPromise);
        }
        result = await Promise.race(pendingReads);
      } catch (err) {
        // 【補足】タイムアウト系のエラーは 2 種類ありうる:
        // - isReadTimeout: このパーサー自身のタイマーが発火した
        // - isBodyIdleTimeout: fetch 実装（undici の BodyTimeoutError 等）が本文の無通信を検出した
        // どちらも診断に 'timeout' を出したうえで、統一した ModelStreamIdleTimeoutError として投げ直す。
        // それ以外のエラー（中断など）はそのまま投げる。
        const isReadTimeout = isStreamIdleTimeoutError(err);
        const isBodyIdleTimeout =
          isFetchBodyIdleTimeoutError(err) &&
          (idleTimeoutMs !== undefined ||
            readFetchBodyIdleTimeoutMs(err) !== undefined);
        if (isReadTimeout || isBodyIdleTimeout) {
          terminalDiagnosticEmitted = true;
          const timeoutNow = Date.now();
          const { timeoutKind, timeoutMs, message } = isBodyIdleTimeout
            ? getFetchBodyIdleTimeoutDetails(err)
            : {
                timeoutKind: 'body_idle' as const,
                timeoutMs: idleTimeoutMs ?? 0,
                message:
                  err instanceof Error
                    ? err.message
                    : 'Model stream idle timeout',
              };
          emitDiagnostic('timeout', timeoutNow, {
            ...getErrorDiagnostic(err),
            timeoutMs,
            timeoutKind,
            readGapMs: timeoutNow - lastReadTime,
            errorMessage: message,
          });
          throw isReadTimeout ? err : createStreamIdleTimeoutError(timeoutMs);
        }
        throw err;
      } finally {
        abortWait?.cleanup();
        clearTimeout(timeoutId);
      }

      throwIfAborted();

      readCount++;
      const readNow = Date.now();
      const readGapMs = readNow - lastReadTime;
      const chunkBytes = result.done ? 0 : result.value.byteLength;
      lastReadTime = readNow;
      byteCount += chunkBytes;

      if (shouldEmitReadDiagnostic(readNow)) {
        lastDiagnosticReadAt = readNow;
        emitDiagnostic('read', readNow, {
          chunkBytes,
          readGapMs,
          done: result.done,
        });
      }

      if (result.done) {
        // Stream ended — flush any remaining event
        // ストリーム終了 — 残っているイベントがあれば最後に出力する
        // 【補足】その後、イベントが 1 つも無く、未完成フレームでもない本文サンプルがあれば
        // onEventlessBodyPreview に渡す（SSE ではないエラー本文の検出用）。
        if (currentData.length > 0) {
          sseEventCount++;
          const endNow = Date.now();
          emitDiagnostic('event', endNow, {
            eventGapMs: endNow - lastEventTime,
            done: true,
          });
          yield {
            ...currentEvent,
            data: currentData.join('\n'),
          } as SseEvent;
        }
        if (
          sseEventCount === 0 &&
          bodyPreview.length > 0 &&
          !hasUnfinishedSSEFrame(buffer, currentEvent)
        ) {
          try {
            onEventlessBodyPreview?.(bodyPreview);
          } catch {
            // Raw-body inspection is diagnostic-only and cannot affect parsing.
            // 生本文の検査は診断目的のみで、解析には影響させない。
          }
        }
        terminalDiagnosticEmitted = true;
        emitDiagnostic('end', Date.now(), { done: true });
        return;
      }

      const decodedChunk = decoder.decode(result.value, { stream: true });
      if (bodyPreviewBudget > 0) {
        const sampled = decodedChunk.slice(0, bodyPreviewBudget);
        bodyPreview += sampled;
        bodyPreviewBudget -= sampled.length;
      }
      // 【補足】チャンクを行に分割する。例: buffer='data: {"a"' でチャンク=':1}\n\ndata: x' の場合
      //   fragments = [':1}', '', 'data: x']
      //   → 完全な行: 'data: {"a":1}'（buffer + 先頭断片）、''（空行 = イベント区切り）
      //   → 'data: x' は改行がまだ無いので buffer に持ち越す
      // 改行を含まないチャンク（fragments が 1 つ）は buffer に追記するだけ。いずれの場合も
      // 行のバイト数上限を超えたら ProtocolLimitError を投げる（巨大な 1 行によるメモリ枯渇の防止）。
      const fragments = decodedChunk.split('\n');
      if (fragments.length === 1) {
        buffer += decodedChunk;
        bufferBytes += Buffer.byteLength(decodedChunk, 'utf8');
        guardLineBytes(bufferBytes);
        continue;
      }

      const firstFragment = fragments.shift() ?? '';
      const lastFragment = fragments.pop() ?? '';
      const lines: Array<{ value: string; byteLength: number }> = [
        {
          value: buffer + firstFragment,
          byteLength:
            bufferBytes + Buffer.byteLength(firstFragment, 'utf8'),
        },
        ...fragments.map((value) => ({
          value,
          byteLength: Buffer.byteLength(value, 'utf8'),
        })),
      ];
      buffer = lastFragment;
      bufferBytes = Buffer.byteLength(lastFragment, 'utf8');
      guardLineBytes(bufferBytes);

      for (const line of lines) {
        guardLineBytes(line.byteLength);
        lineCount++;
        const trimmed = line.value.replace(/\r$/, '');

        if (trimmed === '') {
          // Empty line = event boundary
          // 空行 = イベントの区切り
          // 【補足】data / event / id のいずれかがあればイベントとして yield。何も無い空行の連続は
          // サーバーが接続維持のために送るハートビート（heartbeat）として数えるだけ。
          const eventNow = Date.now();
          const eventGapMs = eventNow - lastEventTime;
          lastEventTime = eventNow;
          if (currentData.length > 0 || currentEvent.event || currentEvent.id) {
            sseEventCount++;
            // The sample is provably dead once an event exists, and a slice of a
            // decoded chunk keeps that whole chunk alive. Release it here rather
            // than at EOF so a long-lived stream stops pinning its first chunk.
            // イベントが存在した時点でサンプルは不要と確定する。また、デコード済みチャンクの部分文字列は
            // 元のチャンク全体をメモリ上に保持し続けてしまう。EOF まで待たずにここで解放し、
            // 長時間続くストリームが最初のチャンクを抱え込まないようにする。
            bodyPreview = '';
            bodyPreviewBudget = 0;
            emitDiagnostic('event', eventNow, { eventGapMs });
            yield {
              ...currentEvent,
              data: currentData.join('\n'),
            } as SseEvent;
          } else {
            heartbeatCount++;
          }
          currentEvent = {};
          currentData = [];
          currentDataBytes = 0;
          continue;
        }

        // Comment line (starts with ':')
        // コメント行（':' で始まる）。キープアライブ用に送られることが多い。
        if (trimmed.startsWith(':')) {
          continue;
        }

        // Parse field
        // フィールドを解析する
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx === -1) {
          // Line with no colon — treat as field name with empty value
          // コロンの無い行 — 値が空のフィールド名として扱う
          // 【注意: 実装との差異】コメントは「空値のフィールドとして扱う」とあるが、実装は何もせず読み飛ばす
          // （'data' だけの行でも空の data 行として追加されない）。
          continue;
        }

        const field = trimmed.slice(0, colonIdx);
        // Value: skip optional leading space after colon
        // 値: コロン直後の空白 1 つは省略可能なので取り除く（'data: x' と 'data:x' は同じ）
        let value = trimmed.slice(colonIdx + 1);
        if (value.startsWith(' ')) {
          value = value.slice(1);
        }

        switch (field) {
          case 'data':
            // 【補足】連結時に入る '\n' の 1 バイトも含めて、1 イベントの累計サイズを上限チェックする。
            currentDataBytes +=
              Buffer.byteLength(value, 'utf8') +
              (currentData.length > 0 ? 1 : 0);
            if (currentDataBytes > maxEventBytes) {
              throw createSseSizeLimitError(
                'event',
                maxEventBytes,
                currentDataBytes,
              );
            }
            currentData.push(value);
            break;
          case 'event':
            currentEvent.event = value;
            break;
          case 'id':
            currentEvent.id = value;
            break;
          case 'retry':
            // Ignore retry field
            // retry フィールド（再接続間隔の指定）は無視する
            break;
          default:
            // Unknown fields are ignored per SSE spec
            // 未知のフィールドは SSE 仕様に従って無視する
            break;
        }
      }
    }
  } catch (error) {
    // 【補足】終了系の診断（timeout / end / cancel / error）は 1 回だけ出す。まだ出していなければ、
    // 最初のペイロードのタイムアウトなら 'timeout'、中断済みなら 'cancel'、それ以外は 'error' として出す。
    if (!terminalDiagnosticEmitted) {
      terminalDiagnosticEmitted = true;
      const timeoutDetails = readFirstPayloadTimeoutDetails(error);
      const phase = timeoutDetails
        ? 'timeout'
        : signal?.aborted
          ? 'cancel'
          : 'error';
      emitDiagnostic(phase, Date.now(), {
        ...getErrorDiagnostic(error),
        ...(timeoutDetails ?? {}),
      });
    }
    throw error;
  } finally {
    // AsyncGenerator.return() enters finally without an error or EOF. Surface
    // that clean consumer cancellation as a terminal diagnostic so route
    // health does not remain permanently unresolved after useful output.
    // AsyncGenerator.return()（利用側が for await を途中で抜けた場合など）では、エラーも EOF も無いまま
    // finally に入る。この正常な打ち切りも終了診断として通知し、有用な出力の後で経路の健全性
    // （route health）が永久に未確定のまま残らないようにする。
    // 【補足】最後に abort リスナーを外し、reader をキャンセルして接続を確実に解放する。
    if (!terminalDiagnosticEmitted) {
      terminalDiagnosticEmitted = true;
      emitDiagnostic('cancel', Date.now(), { done: false });
    }
    if (signal) {
      signal.removeEventListener('abort', abortHandler);
    }
    reader.cancel().catch(() => {});
  }
}

// 【補足】正の安全な整数ならそのまま、そうでなければ既定値を使う（不正なオプション値への防御）。
function normalizePositiveLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
}

/** Prevent a truncated first SSE frame from being mistaken for an error body. （途中で切れた最初の SSE フレームを、エラー本文と誤認しないようにする。） */
// 【補足】次のいずれかなら「SSE の途中」とみなして true:
// - event / id フィールドをすでに受け取っている
// - 未完了行がコメント（':' 始まり）
// - 未完了行のフィールド名が既知フィールド名の接頭辞（例: 'da' は 'data' の途中かもしれない）
function hasUnfinishedSSEFrame(
  buffer: string,
  currentEvent: Partial<SseEvent>,
): boolean {
  if (currentEvent.event !== undefined || currentEvent.id !== undefined) {
    return true;
  }
  const line = buffer.replace(TRAILING_CR, '');
  if (!line) return false;
  if (line.startsWith(':')) return true;
  // The tail line was never newline-terminated, so its field name may itself be
  // truncated: a prefix of a known field still means SSE syntax, not an error.
  // 末尾行は改行で終わっていないので、フィールド名自体が途中で切れている可能性がある。
  // 既知フィールド名の接頭辞であれば、エラーではなく SSE の構文とみなす。
  const colonIdx = line.indexOf(':');
  const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
  return SSE_FIELD_NAMES.some((knownField) => knownField.startsWith(field));
}

// 【補足】行 / イベントのサイズ上限超過を表す ProtocolLimitError を作る（../../utils/protocol-limits.ts）。
function createSseSizeLimitError(
  kind: 'line' | 'event',
  limitBytes: number,
  actualBytes: number,
): Error {
  return new ProtocolLimitError(
    `SSE ${kind} exceeds ${limitBytes} bytes`,
    kind === 'line' ? 'sse_line' : 'sse_event',
    limitBytes,
    actualBytes,
  );
}

// 【補足】ストリーム無通信タイムアウトのエラーを作る。Object.assign で Error に name / code /
// phase / timeoutMs を後付けしている（専用クラスを作らずに識別情報を持たせる JS の慣用句）。
// 上位層は code 'ETIMEDOUT' や phase 'stream_idle' を見て再試行可否などを判断する。
function createStreamIdleTimeoutError(timeoutMs: number): Error {
  return Object.assign(
    new Error(
      `Model stream idle timeout after ${Math.round(timeoutMs / 1000)}s without data`,
    ),
    {
      name: 'ModelStreamIdleTimeoutError',
      code: 'ETIMEDOUT',
      phase: 'stream_idle',
      timeoutMs,
    },
  );
}

function isStreamIdleTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { phase?: unknown }).phase === 'stream_idle'
  );
}

// 【補足】通信層が投げた「最初のペイロード待ちタイムアウト」エラー（phase === 'first_payload'）なら、
// 診断用の詳細を返す。それ以外は undefined。
function readFirstPayloadTimeoutDetails(
  error: unknown,
):
  | {
      timeoutKind: 'first_payload';
      timeoutMs: number;
      errorMessage: string;
    }
  | undefined {
  if (!(error instanceof Error)) return undefined;
  const candidate = error as Error & { phase?: unknown; timeoutMs?: unknown };
  if (candidate.phase !== 'first_payload') return undefined;
  return {
    timeoutKind: 'first_payload',
    timeoutMs:
      typeof candidate.timeoutMs === 'number' ? candidate.timeoutMs : 0,
    errorMessage: error.message,
  };
}

// 【補足】内部の fetch 実装が出す本文 idle タイムアウトのメッセージ形式。括弧部分でミリ秒値を取り出す。
// 下の 2 関数はいずれもエラーの cause チェーンをたどって（循環対策に seen を使い）判定する:
// - readFetchBodyIdleTimeoutMs: メッセージからタイムアウト時間を読み取る
// - isFetchBodyIdleTimeoutError: メッセージ一致、または undici の UND_ERR_BODY_TIMEOUT / BodyTimeoutError か
const INTERNAL_FETCH_BODY_IDLE_TIMEOUT_PATTERN =
  /^Response body idle timeout after (\d+)ms$/;

function readFetchBodyIdleTimeoutMs(error: unknown): number | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const candidate = current as {
      cause?: unknown;
      code?: unknown;
      message?: unknown;
    };
    if (typeof candidate.message === 'string') {
      const match = INTERNAL_FETCH_BODY_IDLE_TIMEOUT_PATTERN.exec(
        candidate.message,
      );
      if (match?.[1]) {
        return Number(match[1]);
      }
    }
    current = candidate.cause;
  }
  return undefined;
}

function isFetchBodyIdleTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const candidate = current as {
      cause?: unknown;
      code?: unknown;
      name?: unknown;
      message?: unknown;
    };
    if (typeof candidate.message === 'string') {
      if (INTERNAL_FETCH_BODY_IDLE_TIMEOUT_PATTERN.test(candidate.message)) {
        return true;
      }
    }
    if (
      candidate.code === 'UND_ERR_BODY_TIMEOUT' ||
      candidate.name === 'BodyTimeoutError'
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}
