/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MessageParams } from './i18n-service.js';

// 【補足】このファイルの役割: 翻訳テンプレート中の `{name}` 形式のプレースホルダーを解析・置換する
// 小さなメッセージフォーマッタ（Java の MessageFormat の名前付き版のようなもの）。
// default-i18n-service.ts の lookup() から formatMessage() が呼ばれる。

// 【補足】英字で始まり英数字/アンダースコアが続く名前を {} で囲んだもの。g フラグで全件走査。
const PLACEHOLDER_PATTERN = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

// 【補足】判別可能ユニオン型（discriminated union）。kind の値で text か placeholder かを
// 区別し、TS は if (token.kind === 'text') の中で value があると型推論してくれる。
export type MessageToken =
  | { kind: 'text'; value: string }
  | { kind: 'placeholder'; name: string };

// 【補足】テンプレートを「普通の文字列」と「プレースホルダー」のトークン列に分解する。
// 例: 'Hello {name}!' → [text 'Hello ', placeholder 'name', text '!']
// cursor は「どこまで処理したか」の位置で、マッチの間の文字列を text トークンとして拾う。
export function tokenizeMessage(template: string): readonly MessageToken[] {
  const tokens: MessageToken[] = [];
  let cursor = 0;

  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    const index = match.index;
    if (index > cursor) {
      tokens.push({ kind: 'text', value: template.slice(cursor, index) });
    }
    tokens.push({ kind: 'placeholder', name: match[1] });
    cursor = index + match[0].length;
  }

  if (cursor < template.length) {
    tokens.push({ kind: 'text', value: template.slice(cursor) });
  }

  return tokens;
}

// 【補足】プレースホルダーを params の値で置換する。値が無いものは `{name}` のまま残す
// （エラーにせず、欠けていることが画面上で分かるようにするため）。
export function formatMessage(
  template: string,
  params: MessageParams = {},
): string {
  return tokenizeMessage(template)
    .map((token) => {
      if (token.kind === 'text') return token.value;
      const value = params[token.name];
      return value === undefined ? `{${token.name}}` : String(value);
    })
    .join('');
}

// 【補足】テンプレートに含まれるプレースホルダー名の一覧を返す（翻訳の整合性チェック等に使う想定）。
export function getPlaceholderNames(template: string): readonly string[] {
  return tokenizeMessage(template)
    .filter((token) => token.kind === 'placeholder')
    .map((token) => token.name);
}
