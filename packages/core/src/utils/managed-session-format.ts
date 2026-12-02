/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドセッション（managed runtime が永続化するセッション記録。
// 保存先はローカルの JSONL ジャーナルや HTTP ストア等）の書式上の上限値と、不正レコード用のエラー型を定義する。
// 主な利用元: packages/core/src/managed-runtime/managed-session-records.ts（ここから再エクスポートされ、
// managed-session-storage.ts、http-managed-session-store.ts などが参照）、
// utils/local-managed-journal-snapshot.ts、utils/sessionStorageUtils.ts。

// 【補足】各種サイズ・件数の上限。`as const` により各値がリテラル型・readonly になり、
// Java の static final 定数群のように書き換え不可として扱われる。
//   maxIdBytes: ID 文字列の最大バイト数 / maxTimeMs: JS の Date が表せる最大ミリ秒（8.64e15）
//   maxJsonDepth: JSON のネスト上限 / maxHeaderBytes・maxEventBytes: ヘッダー・1 イベントの最大サイズ
//   maxTransactionEvents・maxTransactionBytes: 1 トランザクションでまとめて書ける件数・総バイト
//   defaultReadEvents・maxReadEvents: 1 回の読み出し件数の既定値と上限
export const MANAGED_SESSION_LIMITS = {
  maxIdBytes: 512,
  // Not frozen by the storage spec: a bound for free-form enum-adjacent fields
  // such as `source` or `stopReason`, borrowed from its error-message cap.
  // ストレージ仕様で固定された値ではない。`source` や `stopReason` のような
  // 列挙値に近い自由記述フィールドの上限で、エラーメッセージの上限値を流用している。
  maxTextBytes: 4096,
  maxTimeMs: 8_640_000_000_000_000,
  maxJsonDepth: 64,
  maxHeaderBytes: 64 * 1024,
  maxEventBytes: 1024 * 1024,
  maxCommitMarkerBytes: 64 * 1024,
  maxTransactionEvents: 256,
  maxTransactionBytes: 8 * 1024 * 1024,
  defaultReadEvents: 100,
  maxReadEvents: 256,
} as const;

// 【補足】保存済みレコードが書式・上限に違反しているときに投げるエラー。
// `code` で機械的に判別できるようにしている（呼び出し側は instanceof か code で識別する）。
export class ManagedSessionRecordError extends Error {
  readonly code: string = 'managed_session_invalid_record';

  constructor(message: string) {
    super(message);
    this.name = 'ManagedSessionRecordError';
  }
}
