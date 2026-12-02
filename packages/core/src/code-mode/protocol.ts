/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コードモードの親プロセス（host-client.ts）と子プロセス（host.ts、
// QuickJS サンドボックス）の間で、stdin/stdout 上でやり取りするメッセージの型・上限値と、
// フレーミング（長さプレフィックス付き JSON）のエンコード/デコードを定義する。
// フレーム形式: [4 バイトのビッグエンディアン符号なし整数 = 本文長][UTF-8 JSON 本文]
// ストリームはチャンク単位で届き 1 メッセージが分割・結合されうるため、長さで区切る必要がある。
// 通信の流れ:
//   親 → 子: execute（コード実行開始）/ tool_result（ツール結果）/ terminate（打ち切り）
//   子 → 親: tool_call（ツール呼び出し依頼）/ complete（正常終了）/ error（失敗）

import type { CodeModeToolResult } from './tool-call-runtime.js';

// 【補足】各種上限値。制御用フレームは 1MiB、画像を含むツール結果や最終結果は 16MiB まで許可。
// メディアは合計 10MiB・16 個まで、ソースコードは 131,072 文字、出力は 100,000 文字、
// ゲストコードの実行時間（CPU 予算）は 30 秒。
export const CODE_MODE_MAX_CONTROL_FRAME_BYTES = 1_048_576;
export const CODE_MODE_MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const CODE_MODE_MAX_MEDIA_BYTES = 10 * 1024 * 1024;
export const CODE_MODE_MAX_MEDIA_ITEMS = 16;
export const CODE_MODE_MAX_SOURCE_CHARS = 131_072;
export const CODE_MODE_MAX_OUTPUT_CHARS = 100_000;
export const CODE_MODE_TIMEOUT_MS = 30_000;

export interface CodeModeContentItem {
  type: 'image' | 'audio';
  mimeType: string;
  data: string;
}

// 【補足】親 → 子: 実行開始メッセージ。source はゲストの JS コード、tools はゲストから
// `tools.<jsName>(args)` で呼べるツール一覧（jsName は JS 識別子として使える名前、name は実ツール名）。
export interface ExecuteMessage {
  type: 'execute';
  source: string;
  tools: Array<{
    name: string;
    jsName: string;
    description: string;
    deferred: boolean;
  }>;
  timeoutMs: number;
  maxOutputChars: number;
}

export interface ToolResultMessage {
  type: 'tool_result';
  id: string;
  ok: boolean;
  result?: CodeModeToolResult;
  error?: string;
}

// 【補足】親から子へ送るメッセージの判別共用体（discriminated union）。
// 共通の `type` フィールドの値で分岐すると、TypeScript が各分岐内で具体的な型に絞り込んでくれる
// （Java の sealed interface + パターンマッチに近い）。
export type ParentMessage =
  | ExecuteMessage
  | ToolResultMessage
  | { type: 'terminate' };

export interface ToolCallMessage {
  type: 'tool_call';
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface CompleteMessage {
  type: 'complete';
  output: string;
  value?: unknown;
  content?: CodeModeContentItem[];
}

export interface ErrorMessage {
  type: 'error';
  error: string;
  output?: string;
  content?: CodeModeContentItem[];
}

// 【補足】子（ホスト）から親へ送るメッセージの判別共用体。
export type HostMessage = ToolCallMessage | CompleteMessage | ErrorMessage;

// 【補足】tool_result メッセージが「上限内の画像のみ」を含むかを判定する。
// true のときだけ大きいフレーム上限（16MiB）を許可し、それ以外の制御メッセージは 1MiB に抑える。
// base64 文字列長から実データのバイト数を概算する: 4 文字 = 3 バイト、末尾の '=' パディング分を差し引く。
function hasBoundedImageContent(message: ParentMessage | HostMessage): boolean {
  if (message.type !== 'tool_result') return false;
  const content = message.result?.content;
  if (
    !Array.isArray(content) ||
    content.length === 0 ||
    content.length > CODE_MODE_MAX_MEDIA_ITEMS
  ) {
    return false;
  }
  let decodedBytes = 0;
  for (const item of content) {
    if (
      item?.type !== 'image' ||
      typeof item.mimeType !== 'string' ||
      !item.mimeType.toLowerCase().startsWith('image/') ||
      typeof item.data !== 'string' ||
      item.data.length === 0
    ) {
      return false;
    }
    const padding = item.data.endsWith('==')
      ? 2
      : item.data.endsWith('=')
        ? 1
        : 0;
    decodedBytes += Math.floor((item.data.length * 3) / 4) - padding;
    if (decodedBytes > CODE_MODE_MAX_MEDIA_BYTES) return false;
  }
  return true;
}

// 【補足】メッセージ種別ごとに許可するフレームの最大バイト数を返す。
// complete / error（最終結果）と画像付き tool_result は大きめ、それ以外は制御フレームの上限。
function maxFrameBytes(message: ParentMessage | HostMessage): number {
  if (message.type === 'complete' || message.type === 'error') {
    return CODE_MODE_MAX_FRAME_BYTES;
  }
  if (hasBoundedImageContent(message)) return CODE_MODE_MAX_FRAME_BYTES;
  return CODE_MODE_MAX_CONTROL_FRAME_BYTES;
}

// 【補足】メッセージを JSON 化し、先頭 4 バイトに本文長（ビッグエンディアン）を付けたフレームにする。
// 上限超過時は例外を投げる（host-client.ts の boundedToolResult はこれを利用して画像を落とす判断をする）。
// Buffer.allocUnsafe は初期化しない高速な確保だが、直後に全バイトを書き込むので安全。
export function encodeFrame(message: ParentMessage | HostMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  if (body.byteLength > maxFrameBytes(message)) {
    throw new Error('Code mode protocol frame exceeds the size limit.');
  }
  const frame = Buffer.allocUnsafe(body.byteLength + 4);
  frame.writeUInt32BE(body.byteLength, 0);
  body.copy(frame, 4);
  return frame;
}

// 【補足】受信ストリームからフレームを復元するデコーダー（ジェネリクス T は復元するメッセージ型）。
// push() にチャンクを渡すたびに内部バッファへ連結し、完全に揃ったフレームだけを取り出して返す。
// 未完のフレームはバッファに残り、次のチャンク到着時に続きから処理される。
// 2 段階の上限チェック: (1) 長さヘッダーが全体上限 16MiB を超えたら即エラー（巨大確保の防止）、
// (2) JSON を解析した後、メッセージ種別ごとの上限（maxFrameBytes）も満たすか再確認する。
export class FrameDecoder<T> {
  private buffer = Buffer.alloc(0);

  push(chunk: Buffer): T[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: T[] = [];
    while (this.buffer.byteLength >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > CODE_MODE_MAX_FRAME_BYTES) {
        throw new Error('Code mode protocol frame exceeds the size limit.');
      }
      if (this.buffer.byteLength < length + 4) break;
      const body = this.buffer.subarray(4, length + 4);
      this.buffer = this.buffer.subarray(length + 4);
      const message = JSON.parse(body.toString('utf8')) as T;
      if (length > maxFrameBytes(message as ParentMessage | HostMessage)) {
        throw new Error('Code mode protocol frame exceeds the size limit.');
      }
      messages.push(message);
    }
    return messages;
  }
}
