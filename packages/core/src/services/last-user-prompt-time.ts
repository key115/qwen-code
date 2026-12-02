/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャット記録（ChatRecord）1 件が「実ユーザーが入力したプロンプト」かを判定し、
// そうであればその時刻を ISO 8601 文字列で返す小さなユーティリティ。
// セッション一覧などで表示する「最後にユーザーが発言した時刻（lastUserPromptAt）」の算出に使われる。
// 主な呼び出し元:
//   - packages/core/src/services/chatRecordingService.ts の enqueueRecordWrite()
//   - packages/core/src/services/session-transcript-reader.ts（トランスクリプト読み込み時の lastUserPromptAt 計算）
import { z } from 'zod';
import type { ChatRecord } from './chatRecordingService.js';

// 【補足】zod のスキーマ。タイムゾーンオフセット付き（例: 2026-01-01T00:00:00+09:00）も許容する
// ISO 8601 日時文字列かを検証する。Java の Bean Validation に近い役割を実行時に担う。
const timestampSchema = z.string().datetime({ offset: true });

// 【補足】record が「本物のユーザー発言」であればその時刻（UTC の ISO 文字列に正規化）を返し、
// それ以外は undefined を返す。除外条件は次のとおり:
//   1. type が 'user' でない（アシスタント応答・ツール結果など）
//   2. フォーク元から複製された記録（forkedFrom あり）
//   3. サブエージェントの記録（agentId あり）やサイドチェーン（isSidechain）
//   4. provenance（由来）が設定されていて 'real_user' 以外（未設定は許容。システム通知・Mod・ゴール実行などが生成したもの）
//   5. subtype が付いていて、それがユーザー由来とみなせる 3 種
//      （ターン途中の追加メッセージ / リアルタイムメッセージ / エージェントへのメンション）以外
//   6. タイムスタンプが不正
// 戻り値の型 `string | undefined` は Java の Optional<String> に相当する使い方。
export function userPromptTimestamp(record: ChatRecord): string | undefined {
  if (
    record.type !== 'user' ||
    record.forkedFrom !== undefined ||
    record.agentId !== undefined ||
    record.isSidechain === true ||
    (record.provenance !== undefined && record.provenance !== 'real_user') ||
    (record.subtype !== undefined &&
      record.subtype !== 'mid_turn_user_message' &&
      record.subtype !== 'realtime_message' &&
      record.subtype !== 'agent_mention') ||
    !timestampSchema.safeParse(record.timestamp).success
  ) {
    return undefined;
  }
  // 【補足】Date.parse はミリ秒の数値（失敗時は NaN）を返す。Number.isFinite で NaN を弾き、
  // toISOString() で UTC 表記（末尾 Z）にそろえて比較・ソートしやすくする。
  const timestamp = Date.parse(record.timestamp);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : undefined;
}
