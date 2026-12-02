/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: @{path} で注入したファイル内容のパーツ（Part）に「注入済みファイル」の
// 目印を付け、後段のテンプレート補間（ShellProcessor による {{args}} や !{...} の解釈）で
// ファイル本文が誤って展開・実行されないようにする。
// 印を付ける側: ./atFileProcessor.ts、判定する側: ./shellProcessor.ts。

import type { Part, PartUnion } from '@google/genai';

// File data must remain opaque to later template interpolation.
// ファイルのデータは、後段のテンプレート補間から見て不透明（中身を解釈されない）でなければならない。
// 【補足】WeakSet はオブジェクトの「同一性」で所属を判定する集合で、要素を弱参照で持つため
// Part オブジェクトが不要になれば GC で自動的に消える（Java の WeakHashMap のキー集合に近い）。
// Part 自体に印のプロパティを足さないので、モデルへ送る内容は汚さない。
const injectedFileParts = new WeakSet<object>();

// 【補足】文字列パーツは WeakSet に入れられない（プリミティブ値のため）ので、
// { text } オブジェクトに包んでから登録し、その包んだオブジェクトを返す。
// 呼び出し側は必ず戻り値の方を使う必要がある。
export function markInjectedFilePart(part: PartUnion): Part {
  const content = typeof part === 'string' ? { text: part } : part;
  injectedFileParts.add(content);
  return content;
}

// 【補足】markInjectedFilePart() で登録された同一オブジェクトかどうかを判定する。文字列は常に false。
export function isInjectedFilePart(part: PartUnion): boolean {
  return typeof part !== 'string' && injectedFileParts.has(part);
}
