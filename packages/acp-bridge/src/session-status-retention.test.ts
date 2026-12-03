/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { AcpSessionBridge } from './bridgeTypes.js';
import {
  collectedAfterGc,
  makeBridge,
  makeChannel,
  nativeRaceRetainsValues,
  WS_A,
} from './internal/testUtils.js';
import { SERVE_STATUS_EXT_METHODS } from './status.js';

// 【補足】このファイルの役割: セッション状態の問い合わせ（ここでは bridge.getSessionTasksStatus()、
// ACP 拡張メソッド SERVE_STATUS_EXT_METHODS.sessionTasks の呼び出し）の応答オブジェクトが、
// セッションを開いたままでも GC で回収される（メモリリークしない）ことを検証する単体テスト。
// ブリッジは各リクエストをチャネル停止の長命な Promise と競争させるため、素の Promise.race だと
// 決着済みの応答がセッションの寿命の間ずっと保持されうる（対策は race-long-lived.ts の raceLongLived()）。
// 同種のテスト: session-close-ordering.test.ts（モデル切り替え応答の保持）。

// Polls in a frame of its own, so nothing but the returned WeakRef points at
// the first response once it returns. Later polls move the connection's
// read loop past it; that loop holds the most recent message until the next.
//
// 日本語
// ポーリングを独立した関数フレームで行うので、戻った時点で最初の応答を指しているのは
// 返り値の WeakRef だけになる。後続のポーリングによって接続の読み取りループが最初の応答を
// 通り過ぎる。読み取りループは直近のメッセージを次のメッセージが来るまで保持するため、
// 最初の応答の回収を確認するには後続のポーリングが必要になる。
// 【補足】3 回ポーリングして最初の応答への弱参照を返す。`first ??= ...` は first が未設定のときだけ代入する。
async function pollTasks(
  bridge: AcpSessionBridge,
  sessionId: string,
): Promise<WeakRef<object>> {
  let first: WeakRef<object> | undefined;
  for (let poll = 0; poll < 3; poll++) {
    const response = await bridge.getSessionTasksStatus(sessionId);
    first ??= new WeakRef(response);
  }
  return first!;
}

describe('session status requests', () => {
  // Web Shell polls these every few seconds for the session's lifetime
  // (#15071), so a response must not outlive its request.
  // Web Shell はセッションの存続中ずっと数秒ごとにこれらをポーリングする（#15071）ので、
  // 応答がそのリクエストより長生きしてはならない（さもないと応答が際限なく溜まる）。
  // 【補足】素の Promise.race が決着済みの値を保持しない実行環境（Node 26 など）では証明すべきことが無いので、
  // テストコンテキストの skip() でスキップする。extMethodImpl で sessionTasks の応答を偽装している。
  // 【補足】変数名は lastResponse だが、中身は pollTasks が返す「最初の」応答への WeakRef である。
  it('leave each response collectable while the session stays open', async ({
    skip,
  }) => {
    skip(
      !(await nativeRaceRetainsValues()),
      'native Promise.race does not retain finished values on this runtime',
    );
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          extMethodImpl: (method, params) =>
            method === SERVE_STATUS_EXT_METHODS.sessionTasks
              ? { v: 1, sessionId: params['sessionId'], tasks: [] }
              : {},
        }).channel,
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const lastResponse = await pollTasks(bridge, sessionId);
      expect(await collectedAfterGc(lastResponse)).toBe(true);
    } finally {
      await bridge.shutdown();
    }
  });
});
