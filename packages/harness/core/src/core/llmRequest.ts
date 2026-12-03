/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM リクエスト（@google/genai の PartListUnion 形式）を
// ログやデバッグ表示用の文字列に変換する小さなヘルパーだけを置いている。
// PartListUnion は「文字列 / Part / Part 配列」のどれでも受け取れるユニオン型（union type）で、
// Java でいえばオーバーロードを 1 つの型にまとめたようなもの。
import { type PartListUnion } from '@google/genai';
import { partToString } from '../utils/partUtils.js';
// 【補足】verbose: true を指定し、テキスト以外の Part（関数呼び出し・関数結果など）も
// 省略せず文字列化する。ログに残したときにツール呼び出しの中身まで追えるようにするため。
export function partListUnionToString(value: PartListUnion): string {
  return partToString(value, { verbose: true });
}
