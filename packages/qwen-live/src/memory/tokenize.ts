/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 全文検索（SQLite FTS5）用の分かち書き。中国語の形態素解析ライブラリ jieba
// （@node-rs/jieba、Rust 実装のネイティブアドオン）を使い、空白区切りのトークン列に変換する。
// FTS5 の unicode61 トークナイザーは空白・記号で単語を区切るため、中国語のように空白の無い文は
// 事前に分かち書きしておかないと検索できない。
// - indexText(): 索引作成時（memory/session.ts の writeSegment()、memory/store.ts、memory/observer.ts）
// - queryTerms(): 検索時（memory/retrieval.ts）

import { Jieba } from '@node-rs/jieba';
// eslint-disable-next-line import/no-internal-modules -- Documented dictionary entry point shipped by the package.
import { dict } from '@node-rs/jieba/dict.js';

// 【補足】辞書の読み込みは重いので、初回使用時に 1 度だけ生成してモジュール内で共有する（遅延初期化）。
let tokenizer: Jieba | undefined;

// 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。
export function initializeTokenizer(): void {
  tokenizer ??= Jieba.withDict(dict);
}

// 【補足】索引・検索の前にノイズを除去する: ツール呼び出し/応答タグ、空の <think> タグ、
// base64 の data URL、URL（oss/http/https/s3/file）、その他の HTML/XML 風タグを空白に置き換え、
// 連続する空白を 1 つにまとめる。文字列以外は空文字として扱う。
export function stripNoise(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(/<tool_response>[\s\S]*?<\/tool_response>/giu, ' ')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/giu, ' ')
    .replace(/<think>\s*<\/think>/giu, ' ')
    .replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/giu, ' ')
    .replace(/\b(?:oss|https?|s3|file):\/\/\S+/giu, ' ')
    .replace(/<\/?[A-Za-z][A-Za-z0-9_.:-]*[^>]*>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

// 【補足】cutForSearch（検索エンジン向けの細かい分割。長い語はさらに部分語も出力する）でトークン化し、
// 文字（\p{L}）か数字（\p{N}）を 1 つも含まないトークン（句読点など）を捨てる。
// `tokenizer!` の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション。
export function segment(text: unknown): string[] {
  const cleaned = stripNoise(text);
  if (!cleaned) return [];
  initializeTokenizer();
  return tokenizer!
    .cutForSearch(cleaned, true)
    .map((token) => token.trim())
    .filter((token) => /[\p{L}\p{N}]/u.test(token));
}

// 【補足】FTS テーブルの index_text 列に入れる、空白区切りの索引テキストを作る。
export function indexText(text: unknown): string {
  return segment(text).join(' ');
}

// 【補足】検索クエリを重複なしの語リストにする（Set で重複除去してから配列に戻す）。
export function queryTerms(query: unknown): string[] {
  return [...new Set(segment(query))];
}
