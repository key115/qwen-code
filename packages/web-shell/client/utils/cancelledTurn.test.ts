/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { cancelledTurnProducedNothing } from './cancelledTurn';

// 【補足】このファイルの役割: utils/cancelledTurn.ts の cancelledTurnProducedNothing() の単体テスト。
// ユーザーがターン（1 回のプロンプト送信〜応答）をキャンセルしたとき、プロンプト以降に
// 「意味のある出力」が何もなければ、プロンプトを取り消して入力欄に戻せる。
// その判定で、thought（思考）や status/error/debug などの通知は「何もない」扱い、
// assistant の回答・ツール実行・シェル出力・権限要求・後続ユーザー発言は「出力あり」扱いになることを検証する。

// 【補足】テスト用に、kind だけを持つ最小限のトランスクリプトブロックを作るヘルパー。
// `as DaemonTranscriptBlock` は型アサーション（Java のキャストに近いが実行時チェックはない）で、
// 本物のブロックに必要な他のフィールドを省略するために使っている。
function block(kind: DaemonTranscriptBlock['kind']): DaemonTranscriptBlock {
  return { id: kind, kind } as DaemonTranscriptBlock;
}

describe('cancelledTurnProducedNothing', () => {
  it('holds when the prompt is the last block', () => {
    expect(cancelledTurnProducedNothing([])).toBe(true);
  });

  it('holds when only thoughts and notices followed the prompt', () => {
    expect(
      cancelledTurnProducedNothing([
        block('thought'),
        block('status'),
        block('error'),
        block('debug'),
        block('prompt_cancelled'),
      ]),
    ).toBe(true);
  });

  // 【補足】it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest 相当）。
  // `%s` はテスト名に要素の値を埋め込むプレースホルダー。
  it.each(['assistant', 'tool', 'shell', 'user_shell', 'permission', 'user'])(
    'fails once a %s block followed the prompt',
    (kind) => {
      expect(
        cancelledTurnProducedNothing([
          block('thought'),
          block(kind as DaemonTranscriptBlock['kind']),
          block('prompt_cancelled'),
        ]),
      ).toBe(false);
    },
  );
});
