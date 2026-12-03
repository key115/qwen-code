/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview StructuredIOReader — NDJSON stdin reader for SDK communication.
 *
 * Reads JSON Lines from a readable stream (typically process.stdin),
 * parses each line, and routes messages by their `type` field:
 *
 *   - `user`              → User prompt messages (SDKUserMessage)
 *   - `control_request`   → Control requests (initialize, interrupt, etc.)
 *   - `control_response`  → Responses to outbound control requests
 *   - `control_cancel_request` / `control_cancel` → Cancel pending requests
 *   - `keep_alive`        → Heartbeat (discarded)
 *
 * Design:
 *   - Frames messages strictly on LF, preserving Unicode separators in content
 *   - Exposes an async generator for message consumption
 *   - Typed message routing via discriminated union on `type`
 *   - Reports malformed JSON as a fatal input protocol error
 *
 * 日本語
 * @fileoverview StructuredIOReader — SDK 通信用の NDJSON stdin リーダー。
 *
 * 読み取り可能なストリーム（通常は process.stdin）から JSON Lines を読み込み、
 * 各行をパースして `type` フィールドでメッセージを振り分ける:
 *
 *   - `user`              → ユーザーのプロンプトメッセージ（SDKUserMessage）
 *   - `control_request`   → 制御リクエスト（initialize, interrupt など）
 *   - `control_response`  → CLI から送った制御リクエストへの応答
 *   - `control_cancel_request` / `control_cancel` → 保留中リクエストのキャンセル
 *   - `keep_alive`        → ハートビート（破棄される）
 *
 * 設計:
 *   - メッセージの区切りは LF（\n）のみとし、内容中の Unicode 区切り文字（U+2028 等）はそのまま保持する
 *   - メッセージの受け取り口として非同期ジェネレーター（async generator）を公開する
 *   - `type` を判別子とする判別可能ユニオン（discriminated union）で型付きに振り分ける
 *   - 不正な JSON は致命的な入力プロトコルエラーとして報告する
 *
 * 【注意: 実装との差異】実装では上記に加えて `feedback`（HostActionEvent、ホスト側の操作イベント）も受け付ける。
 * また `keep_alive` はこのリーダー内では破棄されず、検証後にそのまま yield される（破棄するのは利用側）。
 *
 * 【補足】このファイルの役割: SDK モード（親プロセスの TS Agent SDK が CLI を子プロセスとして起動し、
 * stdin/stdout で JSON をやり取りする動作形態）の「受信側」。各メッセージは zod スキーマ
 * （protocol/schemas/control.ts など）で検証され、形が不正なものは警告ログを出して読み飛ばす。
 * 一方、JSON として読めない行は StructuredInputError を投げてストリーム全体を終了させる（プロトコル破損とみなす）。
 * io/index.ts から公開される。
 */

import { PassThrough } from 'node:stream';
import { z } from 'zod';
import { parseSdkUserContent } from '../engine/headless-projection.js';
import type {
  ModelStreamUserMessage,
  ModelStreamToolResultMessage,
} from '../provider/modelStreamRequest.js';
import { runLogger } from '../utils/runLogger.js';
import {
  SDKControlRequestEnvelopeSchema,
  SDKControlResponseEnvelopeSchema,
  SDKControlCancelRequestSchema,
  SDKKeepAliveSchema,
} from '../protocol/schemas/control.js';
import {
  HostActionEventSchema,
  type HostActionEvent,
} from '../protocol/schemas/sdk-message.js';
import type {
  CommandMode,
  MessageOrigin,
  SelectedSkillInput,
} from '../input/types.js';

// ---------------------------------------------------------------------------
// Message types (inbound from SDK)
// メッセージ型（SDK から受信するもの）
// ---------------------------------------------------------------------------

/**
 * A user message sent from the SDK to drive a new prompt.
 *
 * Wire format:
 * ```json
 * {"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]},"parent_tool_use_id":null}
 * ```
 *
 * 日本語
 * 新しいプロンプトを実行させるために SDK から送られるユーザーメッセージ。
 * 上は通信路上の形式（wire format）の例。
 *
 * 【補足】プロパティ名に snake_case（parent_tool_use_id など）と camelCase（isSynthetic など）が混在するのは、
 * SDK のプロトコル仕様由来のフィールドと、CLI 内部の UserMessage 由来のフィールドが合流しているため【推測】。
 * parent_tool_use_id はサブエージェント（Task ツール）配下のメッセージの場合に親ツール呼び出しの ID が入る【推測】。
 */
export interface InboundUserMessage {
  type: 'user';
  message: ModelStreamUserMessage;
  /** SDK 工具结果在网络入口拆成独立标准工具消息。 （SDK から来たツール結果は、受信の入口で独立した標準のツールメッセージに分離される） */
  toolResults?: readonly ModelStreamToolResultMessage[];
  parent_tool_use_id: string | null;
  custom_context?: Record<string, string>;
  /** Additional headers for this input's first main-model request and its retries. （この入力に対する最初のメインモデル呼び出しとその再試行に付ける追加 HTTP ヘッダー） */
  extra_headers?: Record<string, string>;
  /** SDK metadata; timestamps use Unix milliseconds. （SDK のメタデータ。タイムスタンプは Unix ミリ秒） */
  extra?: Record<string, unknown>;
  /** The client has resolved slash commands, so a leading slash is literal input. （クライアントがスラッシュコマンドを解決済みなので、先頭の / は文字どおりの入力として扱う） */
  client_composed?: boolean;
  /** Skills explicitly selected by the user for this input turn. （この入力ターンでユーザーが明示的に選んだスキル） */
  selected_skills?: SelectedSkillInput[];
  request_set_id?: string;
  isSynthetic?: boolean;
  tool_use_result?: unknown;
  priority?: 'now' | 'next' | 'later';
  /**
   * When false, append the user message to the transcript without starting an
   * assistant turn. The next queryable user message absorbs it through normal
   * adjacent-user-message normalization.
   *
   * 日本語
   * false の場合、ユーザーメッセージをトランスクリプトに追記するだけで、アシスタントのターンは開始しない。
   * 次に届く「問い合わせを行う」ユーザーメッセージが、隣接ユーザーメッセージの通常の正規化処理によってこれを取り込む。
   * 【補足】例: 付帯情報だけ先に送っておき、次のプロンプトと一緒に LLM へ渡したい場合に使う。
   */
  shouldQuery?: boolean;
  timestamp?: string;
  uuid?: string;
  session_id?: string;
  commandMode?: CommandMode;
  isMeta?: boolean;
  origin?: MessageOrigin;
  stopHookActive?: boolean;
}

/**
 * A control request sent from the SDK.
 *
 * Wire format:
 * ```json
 * {"type":"control_request","request_id":"abc","request":{"type":"initialize","subtype":"initialize",...}}
 * ```
 *
 * 日本語
 * SDK から送られる制御リクエスト。上は通信路上の形式の例。
 * 【補足】`[key: string]: unknown` はインデックスシグネチャで、subtype ごとに異なる任意のフィールドを許容する。
 */
export interface InboundControlRequest {
  type: 'control_request';
  request_id: string;
  request: {
    type: string;
    subtype?: string;
    [key: string]: unknown;
  };
}

/**
 * A control response sent from the SDK (for bidirectional control requests).
 *
 * 日本語
 * SDK から送られる制御レスポンス（双方向制御で CLI が送ったリクエストへの応答）。
 * 【補足】response.request_id で照合し、pending-requests.ts の PendingRequestManager.resolve()/reject() に渡される想定。
 */
export interface InboundControlResponse {
  type: 'control_response';
  response: {
    subtype: 'success' | 'error';
    request_id: string;
    response?: Record<string, unknown>;
    error?: string;
    code?: string;
  };
}

/**
 * A cancel request sent from the SDK to cancel a pending control request.
 *
 * 日本語
 * 保留中の制御リクエストを取り消すために SDK から送られるキャンセル要求。
 */
export interface InboundControlCancelRequest {
  type: 'control_cancel_request' | 'control_cancel';
  request_id: string;
}

/**
 * Heartbeat message (discarded).
 *
 * 日本語
 * ハートビート（生存確認）メッセージ（破棄される）。
 */
export interface InboundKeepAlive {
  type: 'keep_alive';
}

/**
 * Union of all inbound message types from the SDK.
 *
 * 日本語
 * SDK から受信するすべてのメッセージ型のユニオン。
 * 【補足】判別可能ユニオン: 利用側で `switch (msg.type)` と分岐すると、各 case 内で msg の型が自動的に絞り込まれる。
 * Java の sealed interface + パターンマッチング（switch）に近い。
 */
export type InboundMessage =
  | InboundUserMessage
  | InboundControlRequest
  | InboundControlResponse
  | InboundControlCancelRequest
  | HostActionEvent
  | InboundKeepAlive;

// 【補足】user メッセージの外枠（envelope）を検証する zod スキーマ。zod は実行時に値の形を検証するライブラリで、
// TypeScript の型（コンパイル時のみ）では防げない外部入力の不正を弾く。
// message.content はここでは unknown のまま受け取り、parseInboundUserMessage() 内の parseSdkUserContent() で詳細に解釈する。
// parent_tool_use_id は省略時 null に補われる（.default(null)）。
const inboundUserEnvelopeSchema = z.object({
  type: z.literal('user'),
  message: z.object({ role: z.literal('user'), content: z.unknown() }),
  parent_tool_use_id: z.string().nullable().default(null),
  custom_context: z.record(z.string(), z.string()).optional(),
  extra_headers: z.record(z.string(), z.string()).optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
  client_composed: z.boolean().optional(),
  selected_skills: z.array(z.object({ name: z.string(), arguments: z.string().optional() })).optional(),
  request_set_id: z.string().optional(),
  isSynthetic: z.boolean().optional(),
  tool_use_result: z.unknown().optional(),
  priority: z.enum(['now', 'next', 'later']).optional(),
  shouldQuery: z.boolean().optional(),
  timestamp: z.string().optional(),
  uuid: z.string().optional(),
  session_id: z.string().optional(),
  commandMode: z.enum(['prompt', 'bash', 'task-notification', 'orphaned-permission']).optional(),
  isMeta: z.boolean().optional(),
  stopHookActive: z.boolean().optional(),
  origin: z.union([
    z.object({ kind: z.literal('human') }),
    z.object({ kind: z.literal('task-notification') }),
    z.object({ kind: z.literal('coordinator') }),
    z.object({ kind: z.literal('bridge'), sessionId: z.string().optional() }),
    z.object({
      kind: z.literal('peer'), from: z.string(),
      senderTaskId: z.string().optional(), name: z.string().optional(), body: z.string().optional(),
      transport: z.literal('uds').optional(), msgId: z.string().optional(),
      fromMode: z.enum(['bypass', 'prompting']).optional(), hopChain: z.array(z.string()).optional(),
      attachmentCount: z.number().optional(), selfSent: z.boolean().optional(), knownPeer: z.boolean().optional(),
    }),
  ]).optional(),
});

/** SDK 帧只在真实入口解码，队列与会话内不再携带协议内容块。 （SDK のフレームは実際の受信入口でのみデコードし、キューやセッション内部にはプロトコルの content block を持ち込まない） */
// 【補足】処理手順:
//   1. 外枠をスキーマ検証（失敗なら undefined）
//   2. content（SDK 形式の content block 配列）を内部形式に変換。ツール結果ブロックは toolResults に分離される
//   3. 元の外枠のフィールドに、変換後の message と（あれば）toolResults を合わせて返す
// undefined を返すと呼び出し側（messages()）は警告ログを出してその行を読み飛ばす。
export function parseInboundUserMessage(value: unknown): InboundUserMessage | undefined {
  const result = inboundUserEnvelopeSchema.safeParse(value);
  if (!result.success) return undefined;
  const input = parseSdkUserContent(result.data.message.content);
  if (!input) return undefined;
  return {
    ...result.data,
    message: { role: 'user', content: input.content },
    ...(input.toolResults.length ? { toolResults: input.toolResults } : {}),
  };
}

// ---------------------------------------------------------------------------
// StructuredIOReader
// NDJSON リーダー本体
// ---------------------------------------------------------------------------

export interface StructuredIOReaderOptions {
  /** Readable stream to read from (defaults to process.stdin). （読み込み元のストリーム。既定は process.stdin。テストでは任意のストリームを渡せる） */
  input?: NodeJS.ReadableStream;
}

/** 协议错误不携带原始输入或 JSON.parse 的正文片段。 （プロトコルエラーには元の入力や JSON.parse のエラー本文の断片を含めない） */
// 【補足】入力にはユーザーのプロンプトや機密情報が含まれ得るため、エラーメッセージ・ログには
// 行番号と文字数だけを載せ、内容は出さない。`readonly code` のようにコンストラクタ引数に修飾子を付けると、
// 同名のプロパティ宣言と代入を自動で行う（TypeScript のパラメータプロパティ）。
export class StructuredInputError extends Error {
  constructor(
    readonly code: 'invalid_stream_json',
    readonly lineNumber: number,
    readonly charCount: number,
  ) {
    super(`${code}: stream-json input line ${lineNumber} (${charCount} chars)`);
    this.name = 'StructuredInputError';
  }
}

/**
 * NDJSON reader that parses stdin line-by-line and yields typed messages.
 *
 * Usage:
 * ```ts
 * const reader = new StructuredIOReader();
 * for await (const msg of reader.messages()) {
 *   switch (msg.type) {
 *     case 'user': handleUserMessage(msg); break;
 *     case 'control_request': handleControlRequest(msg); break;
 *   }
 * }
 * ```
 *
 * 日本語
 * stdin を 1 行ずつパースし、型付きのメッセージを yield する NDJSON リーダー。
 * 使い方は上の例のとおり、`for await` で messages() を回して type ごとに処理する。
 */
export class StructuredIOReader {
  private readonly input: NodeJS.ReadableStream;
  private stream: PassThrough | null = null;
  // 【補足】detachInput は lines() で入力ストリームに付けたリスナーと pipe を外す関数。cleanup() で呼ばれる。
  private detachInput: (() => void) | undefined;
  private closed = false;

  constructor(options?: StructuredIOReaderOptions) {
    this.input = options?.input ?? process.stdin;
  }

  /**
   * Async generator that yields parsed inbound messages.
   *
   * The generator completes when:
   * - The input stream closes (SDK process exited or stdin ended)
   * - close() is called
   *
   * 日本語
   * パース済みの受信メッセージを yield する非同期ジェネレーター。
   *
   * ジェネレーターは次のときに完了する:
   * - 入力ストリームが閉じたとき（SDK プロセスの終了や stdin の終端）
   * - close() が呼ばれたとき
   *
   * 【補足】`async *` は非同期ジェネレーター関数。`yield` で値を 1 つずつ返し、呼び出し側は `for await` で受け取る
   * （Java の Iterator を非同期にしたようなもの）。各行の処理:
   *   1. 空行は無視
   *   2. JSON.parse に失敗したら StructuredInputError を投げて終了（致命的）
   *   3. type が無ければ警告して読み飛ばし
   *   4. type ごとに zod スキーマで検証し、通れば yield、不正なら警告して読み飛ばし
   * 終了時（正常・例外いずれも）は finally で cleanup() を呼び、リスナーを確実に外す。
   */
  async *messages(): AsyncGenerator<InboundMessage, void, unknown> {
    let lineNumber = 0;
    try {
      for await (const line of this.lines()) {
        if (this.closed) break;
        lineNumber++;
        const trimmed = line.trim();
        if (!trimmed) continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          throw new StructuredInputError(
            'invalid_stream_json',
            lineNumber,
            line.length,
          );
        }

        // Validate that it has a `type` field
        // `type` フィールドを持っているか検証する
        if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
          runLogger.warn(
            '[StructuredIOReader] Skipping message without type field:',
            { lineNumber, charCount: line.length },
          );
          continue;
        }

        const type = parsed['type'];

        switch (type) {
          case 'user': {
            const message = parseInboundUserMessage(parsed);
            if (!message) {
              runLogger.warn('[StructuredIOReader] Rejecting malformed user message', {
                lineNumber, charCount: line.length,
              });
              continue;
            }
            yield message;
            break;
          }
          case 'feedback': {
            const result = HostActionEventSchema().safeParse(parsed);
            if (!result.success) {
              runLogger.warn(
                '[StructuredIOReader] Rejecting malformed feedback/action event',
                { lineNumber, charCount: line.length },
              );
              continue;
            }
            yield result.data;
            break;
          }
          case 'control_request': {
            const result = SDKControlRequestEnvelopeSchema().safeParse(parsed);
            if (!result.success) {
              runLogger.warn(
                '[StructuredIOReader] Rejecting malformed control_request:',
                { lineNumber, charCount: line.length },
              );
              continue;
            }
            // 【補足】`as unknown as X` は二段階の型アサーション。スキーマ由来の型と InboundMessage の型が
            // 直接は互換でないため、一度 unknown を経由して強制的に変換している（実行時には何もしない）。
            yield result.data as unknown as InboundMessage;
            break;
          }
          case 'control_response': {
            const result = SDKControlResponseEnvelopeSchema().safeParse(parsed);
            if (!result.success) {
              runLogger.warn(
                '[StructuredIOReader] Rejecting malformed control_response:',
                { lineNumber, charCount: line.length },
              );
              continue;
            }
            yield result.data as unknown as InboundMessage;
            break;
          }
          case 'control_cancel_request':
          case 'control_cancel': {
            const result = SDKControlCancelRequestSchema().safeParse(parsed);
            if (!result.success) {
              runLogger.warn(
                '[StructuredIOReader] Rejecting malformed control_cancel:',
                { lineNumber, charCount: line.length },
              );
              continue;
            }
            yield result.data as unknown as InboundMessage;
            break;
          }
          case 'keep_alive': {
            const result = SDKKeepAliveSchema().safeParse(parsed);
            if (!result.success) continue;
            yield result.data as unknown as InboundMessage;
            break;
          }
          default:
            runLogger.warn('[StructuredIOReader] Unknown message type', {
              lineNumber,
              charCount: line.length,
            });
            break;
        }
      }
    } catch (error) {
      if (error instanceof StructuredInputError) {
        runLogger.warn(`[StructuredIOReader] ${error.message}`);
      }
      throw error;
    } finally {
      this.cleanup();
    }
  }

  /**
   * Close the reader. Stops the async generator.
   *
   * 日本語
   * リーダーを閉じる。非同期ジェネレーターを停止させる。
   * 【補足】closed フラグを立て、内部ストリームを破棄する。呼び出し元の stdin 自体は破棄しない。
   */
  close(): void {
    this.closed = true;
    this.cleanup();
  }

  // 【補足】入力ストリームを LF 区切りの「行」に分割して 1 行ずつ yield する内部ジェネレーター。
  // 手順:
  //   1. 入力を独自の PassThrough ストリームに pipe する（UTF-8 のマルチバイト文字がチャンク境界で
  //      分断されても setEncoding('utf8') が正しく復元する。背圧（backpressure）も pipe が処理する）
  //   2. 受け取ったチャンクを '\n' で区切り、行の途中までの断片は parts に溜めておく
  //   3. '\n' が来たら parts を連結して 1 行として yield し、parts をリセット
  //   4. ストリーム終了時、改行なしで残った最後の断片も 1 行として yield する
  // readline モジュールを使わないのは、U+2028 などを改行とみなさず LF のみで区切るためと思われる【推測】。
  private async *lines(): AsyncGenerator<string> {
    if (this.closed || this.input.readable === false) return;
    // 独立流负责 UTF-8 跨块解码和背压；关闭读取器不销毁调用方的 stdin。
    // 独立したストリームが、チャンクをまたぐ UTF-8 のデコードと背圧（backpressure）を担当する。リーダーを閉じても呼び出し元の stdin は破棄しない。
    const stream = new PassThrough();
    stream.setEncoding('utf8');
    this.stream = stream;
    const onError = (error: Error) => stream.destroy(error);
    const onClose = () => stream.end();
    this.input.on('error', onError);
    this.input.on('close', onClose);
    this.detachInput = () => {
      this.input.unpipe(stream);
      this.input.off('error', onError);
      this.input.off('close', onClose);
    };
    this.input.pipe(stream);

    let parts: string[] = [];
    try {
      for await (const chunk of stream) {
        if (this.closed) return;
        const text = String(chunk);
        let start = 0;
        for (;;) {
          const newline = text.indexOf('\n', start);
          const part = text.slice(start, newline === -1 ? undefined : newline);
          if (part) parts.push(part);
          if (newline === -1) break;
          yield parts.join('');
          if (this.closed) return;
          parts = [];
          start = newline + 1;
        }
      }
      // 兼容合法的无换行 EOF 尾部；异常关闭不会把残缺消息当成成功 EOF。
      // 改行なしで EOF を迎えた正当な末尾行にも対応する。異常終了時は（例外で下の catch に飛ぶため）不完全なメッセージを正常な EOF として扱わない。
      if (!this.closed && parts.length > 0) yield parts.join('');
    } catch (error) {
      if (!this.closed) throw error;
    }
  }

  // 【補足】入力ストリームへのリスナーと pipe を外し、内部の PassThrough を破棄する。何度呼んでも安全（冪等）。
  private cleanup(): void {
    this.detachInput?.();
    this.detachInput = undefined;
    this.stream?.destroy();
    this.stream = null;
  }
}

// ---------------------------------------------------------------------------
// Helper: Extract prompt text from InboundUserMessage
// ヘルパー: InboundUserMessage からプロンプトのテキストを取り出す
// ---------------------------------------------------------------------------

/**
 * Extract the text prompt from an InboundUserMessage.
 *
 * The SDK sends user messages with content blocks. This helper concatenates
 * all text blocks into a single prompt string.
 *
 * 日本語
 * InboundUserMessage からテキストのプロンプトを取り出す。
 *
 * SDK はユーザーメッセージを content block の配列で送ってくる。このヘルパーは
 * すべての text ブロックを 1 つのプロンプト文字列に連結する。
 * 【補足】content が既に文字列ならそのまま返す。複数の text ブロックは改行（\n）で連結する。
 *
 * @returns The concatenated text, or empty string if no text blocks found. （連結したテキスト。text ブロックが無ければ空文字列）
 */
export function extractPromptText(msg: InboundUserMessage): string {
  const content = msg.message.content;
  if (typeof content === 'string') return content;
  return content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n');
}
