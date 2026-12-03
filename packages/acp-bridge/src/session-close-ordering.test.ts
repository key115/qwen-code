/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ClientSideConnection } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi, type MockInstance } from 'vitest';
import type { AcpSessionBridge } from './bridgeTypes.js';
import {
  collectedAfterGc,
  makeBridge,
  makeChannel,
  nativeRaceRetainsValues,
  WS_A,
} from './internal/testUtils.js';
import { BridgeChannelClosedError } from './status.js';

// 【補足】このファイルの役割: セッション呼び出し（ここではモデル切り替え setSessionModel）と
// チャネルの通信路（transport）の失敗・寿命が競合したときの順序とメモリ保持を検証する単体テスト。
// ブリッジは各リクエストを「エージェントの応答」と「チャネル停止/通信路失敗」の Promise で競争させる
// （packages/acp-bridge/src/channel-transport.ts と race-long-lived.ts の raceLongLived()）。
// 検証点: (1) 通信路失敗と応答が同じジョブで決着した場合に失敗側が勝つこと、
// (2) セッションが開いたままでも、終わった応答オブジェクトが長命な Promise から参照され続けない（GC される）こと。
// ACP SDK の ClientSideConnection.prototype をスパイして、子プロセスとの実通信を置き換えている。

// 【補足】外部から resolve/reject できる Promise（Deferred パターン）を作るヘルパー。
// テスト側で決着のタイミングを細かく制御するために使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Switches in a frame of its own, so nothing but the returned WeakRef points
// at the first response once it returns. The spy records every value it
// returns, so its history is cleared after each switch.
//
// 日本語
// 切り替えを独立した関数フレームで行うので、戻った時点で最初の応答を指しているのは
// 返り値の WeakRef だけになる。スパイは返したすべての値を記録してしまうため、
// 切り替えのたびにその履歴を消去している。
// 【補足】3 回切り替え、最初の応答オブジェクトへの弱参照を返す。後続の切り替えが行われた後でも
// 最初の応答が GC されるなら、ブリッジ内部（長命な Promise の then リアクション等）に保持されていない証拠になる。
// `first ??= ...` は first が null/undefined のときだけ代入する Null 合体代入。
async function switchModels(
  bridge: AcpSessionBridge,
  sessionId: string,
  setModel: MockInstance<ClientSideConnection['unstable_setSessionModel']>,
): Promise<WeakRef<object>> {
  let first: WeakRef<object> | undefined;
  for (let call = 0; call < 3; call++) {
    const response = {};
    setModel.mockResolvedValueOnce(response);
    await bridge.setSessionModel(sessionId, {
      sessionId,
      modelId: `model-${call}`,
    });
    setModel.mockClear();
    first ??= new WeakRef(response);
  }
  return first!;
}

describe('session calls racing the transport', () => {
  // 【補足】モデル切り替えのリクエストが送られた後（requested で検知）、同じ同期処理の中で
  // 通信路失敗（transportFailed の reject）→ 応答の resolve の順に決着させる。
  // 通信路失敗が先に起きた以上、呼び出しは成功ではなく BridgeChannelClosedError で失敗しなければならない。
  // 失敗側の経路に余計な Promise の段（hop）が 1 つでもあると応答が先に届いてしまうため、その退行を検出する。
  it('fail when the transport fails before the reply arrives', async () => {
    const transportFailure = deferred<unknown>();
    const requested = deferred<void>();
    const reply = deferred<Record<string, never>>();
    const handle = makeChannel();
    handle.channel = {
      ...handle.channel,
      transportFailed: transportFailure.promise,
    };
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const setModel = vi
      .spyOn(ClientSideConnection.prototype, 'unstable_setSessionModel')
      .mockImplementation(() => {
        requested.resolve();
        return reply.promise;
      });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const switching = bridge
        .setSessionModel(sessionId, { sessionId, modelId: 'other-model' })
        .then(
          () => 'switched',
          (error: unknown) => error,
        );
      await requested.promise;
      // Same job: any extra hop on the closed-signal side lets the reply win.
      // 同じジョブ内で決着させる: 停止シグナル側に余分な段（hop）が 1 つでもあると応答が勝ってしまう。
      transportFailure.reject(new Error('transport failed'));
      reply.resolve({});
      expect(await switching).toBeInstanceOf(BridgeChannelClosedError);
    } finally {
      setModel.mockRestore();
      reply.resolve({});
      await bridge.shutdown();
    }
  });

  // 【補足】セッションを開いたままモデル切り替えを繰り返しても、完了済みの応答オブジェクトが
  // GC で回収されること（メモリリークしないこと）を検証する。素の Promise.race が決着済みの値を
  // 保持しない実行環境（Node 26 など）では証明すべきことが無いので skip() でスキップする。
  it('leave each model switch response collectable while the session stays open', async ({
    skip,
  }) => {
    skip(
      !(await nativeRaceRetainsValues()),
      'native Promise.race does not retain finished values on this runtime',
    );
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const setModel = vi.spyOn(
      ClientSideConnection.prototype,
      'unstable_setSessionModel',
    );
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const first = await switchModels(bridge, sessionId, setModel);
      expect(await collectedAfterGc(first)).toBe(true);
    } finally {
      setModel.mockRestore();
      await bridge.shutdown();
    }
  });
});
