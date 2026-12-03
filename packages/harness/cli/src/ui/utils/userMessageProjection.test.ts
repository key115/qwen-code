/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: userMessageProjection.ts の appendUserMessageToHistory() の単体テスト。
// ユーザーが送信したメッセージ（テキストと添付画像）を、画面の履歴に表示する 'user' アイテムに変換して追加する。
// 呼び出し元は ui/session/cliSessionBridge.ts。第 2 引数は履歴へ 1 件追加するコールバック。

import { describe, expect, it } from 'vitest';
import type { HistoryItemWithoutId } from '../types.js';
import { appendUserMessageToHistory } from './userMessageProjection.js';

describe('appendUserMessageToHistory', () => {
  // 【補足】テキストは前後の空白や改行も含めてそのまま保持（trim しない）し、画像が無ければ images フィールド自体を付けないこと。
  it('preserves text and omits the images field for text-only input', () => {
    const history: HistoryItemWithoutId[] = [];
    appendUserMessageToHistory(
      { text: '  hello\nworld  ', images: [] },
      (item) => history.push(item),
    );
    expect(history).toEqual([{ type: 'user', text: '  hello\nworld  ' }]);
    expect(history[0]).not.toHaveProperty('images');
  });

  // 【補足】テキストが空でも画像だけのメッセージは表示する。画像の順序と、データ本体の代わりに
  // 保存先 ID を持つ blob 参照（blob_id）もそのまま引き継ぐこと。
  it('keeps image-only messages, image order and blob references', () => {
    const images = [
      { media_type: 'image/png', data: 'inline-image' },
      { media_type: 'image/jpeg', data: '', blob_id: 'blob-1' },
    ];
    const history: HistoryItemWithoutId[] = [];
    appendUserMessageToHistory({ text: '', images }, (item) =>
      history.push(item),
    );
    expect(history).toEqual([{ type: 'user', text: '', images }]);
  });

  // 【補足】入力を Object.freeze で凍結しても例外にならず（＝書き換えていない）、
  // 呼び出し側の images 配列を（コピーではなく）そのまま参照として使うこと。
  it('uses the caller image data without changing the input', () => {
    const images = [{ media_type: 'image/png', data: 'inline-image' }];
    const content = { text: 'describe this', images };
    Object.freeze(content);
    Object.freeze(images[0]);
    Object.freeze(images);
    const history: HistoryItemWithoutId[] = [];
    appendUserMessageToHistory(content, (item) => history.push(item));
    expect(history).toEqual([{ type: 'user', text: 'describe this', images }]);
    expect(history[0]).toHaveProperty('images', images);
    expect(content).toEqual({ text: 'describe this', images });
  });
});
