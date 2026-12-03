/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CommandMode,
  MessageOrigin,
  ModelStreamToolResultContent,
  PastedContent,
  QueuedCommand,
} from '@qwen-code/core';

// 【補足】このファイルの役割: UI とセッション実行側の間でメッセージをやり取りする最小限の
// 境界インターフェース SessionPort と、その送受信データ・変更通知（SessionChange）の型を定義する。
// 型定義のみ。session.ts の SessionHandle がこれを継承して機能を追加し、
// sessionMessageChannel.ts が observe() の同一プロセス内実装を提供する。
// 「ポート」という名前はヘキサゴナルアーキテクチャのポート（外部との接続口）に由来すると思われる【推測】。

/** Ordinary message input. Display policy and transport envelopes stay outside. */
// 通常のメッセージ入力。表示方針や通信用の外側の構造はここで扱わない。
export interface SessionMessageInput {
  id: string;
  text: string;
  // 【補足】`[key: string]: unknown` はインデックスシグネチャ。type 以外に任意のキーを持てる
  // （text ブロックの text、image ブロックの source などをまとめて表す）。
  content: Array<{ type: string; [key: string]: unknown }>;
}

/** Per-submission metadata; message identity and content remain unchanged. */
// 送信ごとのメタデータ。メッセージの識別情報と内容は維持する。
export interface SessionSubmitOptions {
  /** Local execution preserves the existing human/bridge rules; omitted means human. */
  // ローカル実行では従来どおり人間とブリッジを区別し、省略時は人間として扱う。
  // 【補足】Extract<U, X> はユニオン型 U のうち X に代入可能なメンバーだけを取り出すユーティリティ型。
  origin?: Extract<MessageOrigin, { kind: 'human' | 'bridge' }>;
  /** Preserve the original message time when the caller already has one. */
  // 呼び出し元が元のメッセージ時刻を持っていれば、その値を維持する。
  timestamp?: string;
  /** A retry can execute without adding another optimistic input to the feed. */
  // 再試行時は、即時表示用の入力をフィードに重複して追加せずに実行できる。
  hideFromDisplay?: boolean;
  /** Local input retains its original processor context; remote transports ignore it. */
  // ローカル入力は元の処理コンテキストを維持し、リモートの通信層はその値を無視する。
  pastedContents?: Record<number, PastedContent>;
  commandMode?: CommandMode;
  queuedCommands?: QueuedCommand[];
  suppressWorkflowKeyword?: boolean;
}

// 【補足】ユーザーメッセージの内容（テキストと base64 画像）。
export interface SessionUserContent {
  text: string;
  images: Array<{ media_type: string; data: string; blob_id?: string }>;
}

// 【補足】ツール呼び出し（toolUse）とその結果（toolResult）の組。ユーザーメッセージとして
// 返されるツール結果を表示側へ伝えるために使う（LLM API ではツール結果は user ロールで返す）。
export interface SessionToolResult {
  toolUse: { id: string; name: string; input: unknown };
  toolResult: {
    content?: ModelStreamToolResultContent;
    isError: boolean;
    toolUseResult?: unknown;
  };
}

/** Current message facts, not a terminal snapshot or a complete session history. */
// 現在のメッセージ状態を示す。端末画面全体のスナップショットやセッション履歴全体は含まない。
export interface SessionMessageState {
  readonly pendingAssistantText: string;
  readonly pendingThinkingText: string;
  /** Caller activity, including send progress; not a model-start acknowledgement. */
  // 送信の進捗など、呼び出し側の動作を示す。モデルの開始確認とは別。
  readonly activityStatus: string;
  readonly isSending: boolean;
}

/** Where the message was delivered; no terminal display policy. */
// メッセージの配信先。端末での表示方針は含まない。
export interface SessionMessageSource {
  /** Recovery is the initial/reconnect replay, not routine event polling. */
  // 復元は初回接続や再接続時の再生を指す。通常のイベントポーリングとは別。
  delivery: 'live' | 'recovery';
  /** The same source batch also carries authoritative display-history events. */
  // 同じ配信元のバッチに、表示履歴の確定イベントも含まれる。
  hasDisplayHistory: boolean;
}

// 【補足】ストリーミング中に届くアシスタント出力の差分。本文（text_delta）か思考（thinking_delta）。
export interface AssistantStreamDelta {
  type: 'text_delta' | 'thinking_delta';
  text: string;
}

// 【補足】復元時に引き継ぐ状態（途中のアシスタントテキストとアクティビティ状態だけ）。
export type SessionRestoreState = Pick<
  SessionMessageState,
  'pendingAssistantText' | 'activityStatus'
>;

// 【補足】observe() のリスナーに届く変更通知の判別可能なユニオン型。主な流れ:
//   input_prepared → send_started → (assistant_stream ... → assistant_message / user_message ...)
//   → send_finished（失敗時は send_failed）
// status / interrupted / error / connection_closed は随時届く。
export type SessionChange =
  | {
      type: 'snapshot';
      state: SessionMessageState;
      reason: 'observe' | 'restore';
    }
  // These events describe this caller's send operation, not model execution.
  // これらのイベントが示すのは呼び出し側の送信処理であり、モデルの実行状態ではない。
  | {
      type: 'input_prepared';
      message: SessionMessageInput;
      /** Omitted when the consumer must provide the optimistic input display. */
      // 送信直後の入力表示を利用側で補う必要がある場合は省略する。
      source?: SessionMessageSource;
    }
  | { type: 'send_started'; messageId: string }
  | { type: 'send_failed'; messageId: string; errorMessage: string }
  | { type: 'send_finished'; messageId: string }
  | {
      type: 'user_message';
      content?: SessionUserContent;
      toolResults?: readonly SessionToolResult[];
      synthetic: boolean;
      source: SessionMessageSource;
    }
  | {
      type: 'assistant_message';
      content?: { text: string; thinkingTexts: readonly string[] };
      endsTurn: boolean;
      source: SessionMessageSource;
    }
  | {
      type: 'assistant_stream';
      delta?: AssistantStreamDelta;
      source: SessionMessageSource;
    }
  | { type: 'status'; activityStatus: string; transition: boolean }
  | { type: 'interrupted'; scope?: string; message: string }
  | { type: 'error'; message: string }
  | { type: 'connection_closed' };

/** An implementation message event, excluding observation/restoration snapshots. */
// 実装が発行したメッセージイベント。監視や復元用のスナップショットは除く。
// 【補足】Exclude<U, X> は Extract の逆で、U から X に該当するメンバーを除いた型。
export type SessionEvent = Exclude<SessionChange, { type: 'snapshot' }>;

/** Message operations only; approvals, settings and attachment lifetime migrate later. */
// 対象はメッセージ操作のみ。承認、設定、接続の有効期間の管理は後で移行する。
export interface SessionPort {
  /** Report prepared input and the caller send lifecycle through observe. */
  // 準備した入力と、呼び出し側での送信開始から終了までを observe で通知する。
  submitMessage: (
    message: SessionMessageInput,
    options?: SessionSubmitOptions,
  ) => Promise<void>;
  // 【補足】進行中のターンを中断する。
  interrupt: () => Promise<void>;
  /** Deliver current facts first, then ordered changes without an attachment gap. */
  // 最初に現在の状態を届け、続いて変更を発生順に届ける。接続時の変更も取りこぼさない。
  observe: (listener: (change: SessionChange) => void) => () => void;
}
