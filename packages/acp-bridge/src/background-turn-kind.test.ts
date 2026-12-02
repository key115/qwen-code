/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bridgeTypes.ts の parseBackgroundNotificationTurn()（子プロセスから届く
// バックグラウンド通知ターンのメタ情報 `backgroundTurn` を検証・型付けする関数）の単体テスト。
// この関数は bridgeClient.ts（拡張メソッド `_qwencode/start_turn` の処理など）、compactionEngine.ts、
// transcript-replay.ts、session-control-plane.ts から呼ばれる。kind の許可リストが子プロセス側
// （セッション）と食い違うと、そのターンが黙って捨てられるため、全 kind が通ることをここで固定している。
import { describe, expect, it } from 'vitest';
import { parseBackgroundNotificationTurn } from './bridgeTypes.js';

describe('parseBackgroundNotificationTurn', () => {
  // The bridge sits between a session that emits background turns and a
  // client that renders them, and the two are updated apart. A kind this
  // parser does not know is dropped on the floor — the client never learns
  // the turn happened — so every kind a session can emit has to be listed
  // here as well as in the type.
  //
  // 日本語
  // ブリッジは、バックグラウンドターンを発行するセッションと、それを描画するクライアントの間に位置し、
  // 両者は別々に更新される。このパーサーが知らない kind は黙って捨てられ、クライアントはそのターンが
  // 起きたことを知り得ない。そのため、セッションが発行しうる kind はすべて、型定義だけでなくここにも
  // 列挙しておく必要がある。
  // 【補足】it.each で 5 種類の kind（agent / monitor / shell / workflow / peer）それぞれについて、
  // 入力がそのまま（欠落・変形なく）返ることを確認する。新しい kind を追加したらここにも追加する。
  it.each(['agent', 'monitor', 'shell', 'workflow', 'peer'] as const)(
    'carries a %s turn through',
    (kind) => {
      expect(
        parseBackgroundNotificationTurn({
          turnId: 't1',
          taskId: 'k1',
          kind,
          startedAt: 1,
          label: 'a label',
        }),
      ).toEqual({
        turnId: 't1',
        taskId: 'k1',
        kind,
        startedAt: 1,
        label: 'a label',
      });
    },
  );

  // 【補足】未知の kind は undefined（= 不正なメタ情報として無視）になることを確認する。
  // 想定外の値を型付きオブジェクトとして下流に流さないための防御。
  it('drops a kind it does not know', () => {
    expect(
      parseBackgroundNotificationTurn({
        turnId: 't1',
        taskId: 'k1',
        kind: 'something-else',
        startedAt: 1,
      }),
    ).toBeUndefined();
  });
});
