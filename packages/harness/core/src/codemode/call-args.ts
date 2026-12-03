/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode スクリプトが子ツールを呼んだときの引数を、
// トランスクリプト（会話記録）や UI 表示用に「切り詰めたコピー」として作る。
// - 実行に使う引数ではなく、表示・記録専用のプレビュー（スナップショット）である。
// - 全体のサイズは SCRIPT_LIMITS.summaryArgumentBytes（4 KiB）、文字列は 512 文字、
//   配列/オブジェクトは 20 要素、ネストは 4 階層までに制限する。
// - 主な呼び出し元: packages/harness/core/src/codemode/scope.ts（ToolExecutionScope が
//   ScriptCallSummary.args を作るとき）。
import { truncateString } from '../utils/textUtils.js';
import { SCRIPT_LIMITS, type JsonObject, type JsonValue } from './types.js';

// 【補足】プレビューの上限値。文字列の最大長・各コンテナの最大要素数・最大ネスト深さ。
const MAX_STRING_LENGTH = 512;
const MAX_ITEMS = 20;
const MAX_DEPTH = 4;

/** A detached, bounded input preview for transcripts, never for execution. （トランスクリプト用の、元オブジェクトから切り離されたサイズ上限付き入力プレビュー。実行には決して使わない） */
// 【補足】戻り値の args は JSON 化可能な値だけからなるコピー。何かを削ったり
// 切り詰めたりした場合だけ argsTruncated: true を付ける（スプレッド構文
// `...(cond ? {...} : {})` で条件付きプロパティを作る TS/JS の定石）。
export function snapshotCallArgs(input: Record<string, unknown>): {
  args: JsonObject;
  argsTruncated?: boolean;
} {
  // 【補足】remaining は「残りバイト予算」。JSON 文字列化したときのバイト数で消費していく。
  let remaining = SCRIPT_LIMITS.summaryArgumentBytes;
  let truncated = false;

  // 【補足】copy は再帰的に値を複製する内部関数（クロージャ）。外側の remaining /
  // truncated を書き換えながら進む。undefined を返したら「予算不足などで省いた」の意味。
  const copy = (value: unknown, depth: number): JsonValue | undefined => {
    if (typeof value === 'string') {
      let preview = truncateString(value, MAX_STRING_LENGTH, '…');
      let bytes = Buffer.byteLength(JSON.stringify(preview));
      if (bytes > remaining) {
        // A UTF-16 code unit takes at most six bytes after JSON escaping.
        // UTF-16 の 1 コード単位は JSON エスケープ後に最大 6 バイト（\uXXXX）になる。
        // 【補足】そのため「(残り - 5) / 6」文字に切れば必ず予算内に収まる（5 は引用符 2 つと
        // 省略記号… の分の余裕）。
        preview = truncateString(
          value,
          Math.max(0, Math.floor((remaining - 5) / 6)),
          '…',
        );
        bytes = Buffer.byteLength(JSON.stringify(preview));
      }
      if (bytes > remaining) {
        truncated = true;
        return undefined;
      }
      truncated ||= preview !== value;
      remaining -= bytes;
      return preview;
    }
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (bytes <= remaining) {
        remaining -= bytes;
        return value;
      }
    } else if (typeof value === 'object' && remaining >= 2) {
      // 【補足】配列/オブジェクト。まず括弧 [] / {} の 2 バイトを予約し、
      // 要素ごとに「区切りのカンマ + キー文字列 + コロン」のオーバーヘッドを差し引く。
      // MAX_DEPTH に達したら要素数上限 0 とし、空のコンテナとして返す。
      remaining -= 2;
      const array = Array.isArray(value);
      const keys = Object.keys(value);
      const entries: Array<[string, JsonValue]> = [];
      const limit = depth < MAX_DEPTH ? MAX_ITEMS : 0;
      truncated ||= keys.length > limit;
      for (const key of keys.slice(0, limit)) {
        const overhead =
          (entries.length ? 1 : 0) +
          (array ? 0 : Buffer.byteLength(JSON.stringify(key)) + 1);
        if (overhead >= remaining) {
          truncated = true;
          continue;
        }
        remaining -= overhead;
        const child = copy((value as Record<string, unknown>)[key], depth + 1);
        if (child === undefined) {
          remaining += overhead;
          // An array preview is a prefix; do not shift later elements forward.
          // 配列のプレビューは先頭からの連続部分。後ろの要素を前に詰めてはいけない
          // （インデックスがずれて別の要素に見えてしまうため、ここで打ち切る）。
          if (array) break;
        } else {
          entries.push([key, child]);
        }
      }
      return array
        ? entries.map(([, child]) => child)
        : Object.fromEntries(entries);
    }
    // 【補足】ここに来るのは undefined・関数・NaN/Infinity・予算不足など。JSON に
    // できない（またはしない）値は省略し、切り詰めフラグを立てる。
    truncated = true;
    return undefined;
  };

  const args = copy(input, 0) as JsonObject;
  return { args, ...(truncated ? { argsTruncated: true } : {}) };
}
