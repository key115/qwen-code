/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getMessageHistoryPolicy } from './messageHistoryPolicy.js';
import { prepareMessageHistory } from '../utils/displayHistoryProjection.js';
import type { SessionMessageSource } from '../../session/sessionPort.js';

// 【補足】このファイルの役割: messageHistoryPolicy.ts の getMessageHistoryPolicy() を検証する。
// セッションから届くメッセージの「出所の事実」（source）から、CLI の履歴の扱い方（ポリシー）を決める関数。
//   - delivery: 'live'（今まさに届いたもの）か 'recovery'（再接続・復元で再送されたもの）か
//   - hasDisplayHistory: 送り元が表示用の履歴イベントを別途持っているか
// 結果のポリシーは ui/utils/displayHistoryProjection.ts の prepareMessageHistory() に渡され、
// 「このメッセージを正式履歴へ書くのを抑止するか（suppress）」と「保留表示を消すか」が決まる。
// cliSessionBridge.ts の prepareHistoryForMessage() から使われる。

describe('message-source facts to CLI history policy', () => {
  // 【補足】4 通りの組み合わせの対応表を検証する。各行は
  // [delivery, hasDisplayHistory, 期待する preferDisplayEvents, 期待する allowDurableDisplayFallback]。
  //   - 表示用履歴があれば、それを優先（preferDisplayEvents = true）
  //   - 復元配信で表示用履歴が無い場合だけ、永続化された履歴からの再生を許す（allowDurableDisplayFallback = true）
  it.each([
    ['live', false, false, false],
    ['live', true, true, false],
    ['recovery', false, false, true],
    ['recovery', true, true, false],
  ] as const)(
    'maps %s delivery with display history %s',
    (
      delivery,
      hasDisplayHistory,
      preferDisplayEvents,
      allowDurableDisplayFallback,
    ) => {
      expect(getMessageHistoryPolicy({ delivery, hasDisplayHistory })).toEqual({
        preferDisplayEvents,
        allowDurableDisplayFallback,
      });
    },
  );

  // 【補足】リファクタリング前の元の判定式と結果が一致することを、historyAvailable の true/false 両方で検証する
  // （振る舞いを変えずに処理を分割したことの保証）。
  //   suppress（正式履歴への書き込みを抑止）= (履歴が既にある || 表示用履歴あり) && !フォールバック
  //   cleared（保留表示の消去）= フォールバックするとき（復元配信かつ表示用履歴なし）
  it.each([
    ['live', false],
    ['live', true],
    ['recovery', false],
    ['recovery', true],
  ] as const)(
    'preserves the original history selection and overlay clearing for %s / %s',
    (delivery, hasDisplayHistory) => {
      const source: SessionMessageSource = { delivery, hasDisplayHistory };
      for (const historyAvailable of [false, true]) {
        let cleared = false;
        const suppress = prepareMessageHistory(
          { historyAvailable, ...getMessageHistoryPolicy(source) },
          () => {
            cleared = true;
          },
        );
        const originalFallback = delivery === 'recovery' && !hasDisplayHistory;
        expect(suppress).toBe(
          (historyAvailable || hasDisplayHistory) && !originalFallback,
        );
        expect(cleared).toBe(originalFallback);
      }
    },
  );
});
