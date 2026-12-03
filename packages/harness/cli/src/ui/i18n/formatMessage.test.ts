/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatMessage,
  getPlaceholderNames,
  tokenizeMessage,
} from './formatMessage.js';

// 【補足】このファイルの役割: formatMessage.ts の簡易テンプレート処理を検証する。
// 翻訳文字列中の `{name}` 形式のプレースホルダーを、渡されたパラメータで置き換える仕組み。
// catalog.test.ts のプレースホルダー整合チェックや、RichMessage.tsx の <T> もこれを利用する。

describe('formatMessage', () => {
  // 【補足】文字列・数値の両方のパラメータが置換されることを検証。
  it('replaces named string and number parameters', () => {
    expect(
      formatMessage('{count} settings are saved to {path}', {
        count: 2,
        path: '/tmp/settings.json',
      }),
    ).toBe('2 settings are saved to /tmp/settings.json');
  });

  // 【補足】パラメータが渡されなければ `{path}` をそのまま残す（空文字に消さない）ことを検証。
  // 渡し忘れが画面上で目に見えるので、不具合に気付きやすい。
  it('leaves missing parameters visible', () => {
    expect(formatMessage('Open {path}')).toBe('Open {path}');
  });

  // 【補足】tokenizeMessage はテンプレートを「テキスト」と「プレースホルダー」の部品列に分解する。
  // `{{raw}}` のような二重波括弧はエスケープではなく、外側の `{` `}` が通常テキスト、
  // 内側の `{raw}` がプレースホルダーとして扱われる点に注意（この挙動をテストで固定している）。
  // getPlaceholderNames は出現順にプレースホルダー名を返す。
  it('tokenizes only supported named placeholders', () => {
    expect(tokenizeMessage('Open {path}; keep {{raw}}')).toEqual([
      { kind: 'text', value: 'Open ' },
      { kind: 'placeholder', name: 'path' },
      { kind: 'text', value: '; keep {' },
      { kind: 'placeholder', name: 'raw' },
      { kind: 'text', value: '}' },
    ]);
    expect(getPlaceholderNames('{path} {count}')).toEqual(['path', 'count']);
  });
});
