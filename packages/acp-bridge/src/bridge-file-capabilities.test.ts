/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ブリッジが子プロセス（ACP エージェント）との initialize ハンドシェイクで
// 宣言するファイルシステム能力（clientCapabilities.fs）を検証する。
// 組み立ては channel-handshake.ts の createChannelInitializeRequest()、設定値は BridgeOptions の
// delegateReadTextFileToClient（session-control-plane.ts で `?? true` により既定 true）。
// readTextFile=true だと子プロセスはファイル読み取りを ACP 経由でブリッジに依頼し、false だと子が直接読む。
// 本番の `qwen serve`（packages/cli/src/serve/server.ts / run-qwen-serve.ts）は false を指定している。
import { afterEach, describe, expect, it } from 'vitest';
import { makeBridge, makeChannel } from './internal/testUtils.js';
import type { AcpSessionBridge } from './bridgeTypes.js';

describe('ACP bridge file capabilities', () => {
  let bridge: AcpSessionBridge | undefined;

  // 【補足】各テスト後にブリッジを停止して子チャネルを片付ける。`bridge?.shutdown()` の `?.` は
  // オプショナルチェーンで、bridge が undefined なら呼び出し自体をスキップする。
  afterEach(async () => {
    await bridge?.shutdown();
    bridge = undefined;
  });

  // 【補足】オプション未指定時は読み取り・書き込みとも委譲（true）を宣言することを確認する。
  // preheat() は子プロセスを事前起動して initialize まで済ませるメソッドで、偽エージェントが
  // 受け取った initialize 要求（initializeCalls）の中身を検査している。
  it('delegates reads to the ACP client by default', async () => {
    const handle = makeChannel();
    bridge = makeBridge({ channelFactory: async () => handle.channel });

    await bridge.preheat();

    expect(handle.agent.initializeCalls).toHaveLength(1);
    expect(handle.agent.initializeCalls[0]!.clientCapabilities!.fs).toEqual({
      readTextFile: true,
      writeTextFile: true,
    });
  });

  // 【補足】delegateReadTextFileToClient: false で、読み取りだけ子プロセス側に残せる（書き込みは委譲のまま）ことを確認する。
  // 同一ホストで動く子なら直接読んだほうが RPC の往復が無く速い。
  it('can keep text reads in a same-host ACP child', async () => {
    const handle = makeChannel();
    bridge = makeBridge({
      channelFactory: async () => handle.channel,
      delegateReadTextFileToClient: false,
    });

    await bridge.preheat();

    expect(handle.agent.initializeCalls).toHaveLength(1);
    expect(handle.agent.initializeCalls[0]!.clientCapabilities!.fs).toEqual({
      readTextFile: false,
      writeTextFile: true,
    });
  });
});
