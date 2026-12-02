/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM へ送る「1 回分のユーザー入力」を表す型エイリアス
// LlmCodeRequest と、それを文字列化するヘルパーを提供する小さなモジュール。
// 中身は @google/genai の PartListUnion（文字列 / Part / Part 配列のいずれか）そのもので、
// 内部表現を Gemini 形式に統一しているこのコードベースの方針を反映している。
// 文字列化は utils/partUtils.ts の partToString に委譲する。
import type { PartListUnion } from '@google/genai';
import { partToString } from '../utils/partUtils.js';

/**
 * Represents a request to be sent to the LLM API.
 * For now, it's an alias to PartListUnion as the primary content.
 * This can be expanded later to include other request parameters.
 *
 * 日本語
 * LLM API に送るリクエストを表す。
 * 現時点では主たるコンテンツである PartListUnion の別名（エイリアス）にすぎない。
 * 将来、他のリクエストパラメータを含むよう拡張される可能性がある。
 * 【補足】TypeScript の `type X = Y` は新しい型を作らず別名を付けるだけ（Java に直接の対応はない）。
 */
export type LlmCodeRequest = PartListUnion;

/**
 * @deprecated Use `LlmCodeRequest`. Retained until a future major release so
 * standalone core package consumers can migrate without a breaking rename.
 * （非推奨: `LlmCodeRequest` を使うこと。core パッケージを単体で利用している側が
 * 破壊的なリネームなしに移行できるよう、将来のメジャーリリースまで残している。）
 */
export type GeminiCodeRequest = LlmCodeRequest;

// 【補足】PartListUnion を人が読める文字列に変換する。verbose: true により、
// テキスト以外の Part（functionCall など）も `[Function Call: name]` のような要約表現で含まれる
// （utils/partUtils.ts の partToString。verbose でなければテキスト以外は空文字になる）。
// 主にログ出力やデバッグ表示向け。
export function partListUnionToString(value: PartListUnion): string {
  return partToString(value, { verbose: true });
}
