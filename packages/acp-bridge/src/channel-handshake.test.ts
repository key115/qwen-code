/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  CHANNEL_LIVENESS_META_KEY,
} from './bridgeTypes.js';
import { CHANNEL_LIVENESS_INTERVAL_MS } from './channel-liveness.js';
import { SERVE_STATUS_EXT_METHODS } from './status.js';

// 【補足】このファイルの役割: channel-handshake.ts の negotiateChannelCapabilities()
// （ACP 子プロセスの InitializeResponse の `_meta` から、active-work ハートビートや
// チャネル生存確認（liveness）などの任意機能を合意する処理）を、ブリッジ全体
// （makeBridge + 偽チャネル makeChannel。internal/testUtils.ts）を通して検証する。
// 実プロセスは起動せず、メモリ上の FakeAgent が initialize に任意の応答を返す。

describe('channel handshake', () => {
  // 【補足】子プロセスが未対応の版（数値 2、または文字列 '1' のような型違い）を広告した場合に、
  // 任意機能が一切有効化されないことを確認する。
  // - activeWorkState が 'unsupported'（ハートビート未合意）になり、合意済みチャネル数も 0。
  // - フェイクタイマー（vi.useFakeTimers）で生存確認間隔の 2 倍だけ時間を進めても、
  //   channelPing 拡張メソッドが送られず、子プロセスも kill されない（未合意の機能で誤って
  //   チャネルを死んだと判定しないこと）。
  // 版の比較が厳密一致（===）であることの回帰テストでもある。
  it.each([2, '1'])(
    'does not enable optional capabilities for unsupported version %s',
    async (version) => {
      vi.useFakeTimers();
      const handle = makeChannel({
        initializeImpl: () => ({
          protocolVersion: PROTOCOL_VERSION,
          _meta: {
            [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
              v: version,
              intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
              categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
            },
            [CHANNEL_LIVENESS_META_KEY]: { v: version },
          },
        }),
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });

      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(
          bridge.getSessionSummary(session.sessionId).activeWorkState,
        ).toBe('unsupported');
        expect(bridge.activeWorkCoverage.onNegotiatedChannel).toBe(0);
        await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS * 2);
        expect(handle.agent.extMethodCalls).not.toContainEqual(
          expect.objectContaining({
            method: SERVE_STATUS_EXT_METHODS.channelPing,
          }),
        );
        expect(handle.killed).toBe(false);
      } finally {
        await bridge.shutdown();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】initialize のテレメトリースパン（span）が閉じる前に届いた active-work スナップショットの
  // 連番（seq）がブリッジに保持されることを確認する。手順:
  // 1. テレメトリーの withSpan を差し替え、'channel.initialize' の処理直後（スパン終了前）に seq=2 の
  //    スナップショットを子から送る。
  // 2. newSession の処理中に seq=1（古い連番）でセッションが active だというスナップショットを送る。
  //    seq=2 が既に記録されていれば、これは順序の入れ替わりとして無視される
  //    （session-control-plane.ts の applyActiveWorkSnapshot() の `seq <=` ガード）。
  //    そのため状態は 'unknown'（未報告）、covered は 0 のまま。
  // 3. seq=3 で同じ内容を送ると適用され、'active' / covered=1 になる。
  // ハンドシェイク直後の連番が失われると、古いスナップショットで状態が巻き戻る恐れがある。
  // `sendSnapshot` は後で宣言される `handle` を参照するが、呼ばれるのは handle 代入後なので問題ない。
  it('retains snapshot sequencing before the initialize span finishes', async () => {
    const sendSnapshot = async (seq: number) => {
      await handle.agentConnection.extNotification(
        ACTIVE_WORK_NOTIFICATION_METHOD,
        {
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          seq,
          sessions: [
            {
              sessionId: 'early-active-work',
              holds: [{ category: 'agent', id: 'early-agent' }],
            },
          ],
        },
      );
    };
    const handle = makeChannel({
      initializeImpl: () => ({
        protocolVersion: PROTOCOL_VERSION,
        _meta: {
          [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
            v: ACTIVE_WORK_HEARTBEAT_VERSION,
            intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
            categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
          },
        },
      }),
      newSessionImpl: async () => {
        await sendSnapshot(1);
        return { sessionId: 'early-active-work' };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      telemetry: {
        captureContext: () => undefined,
        runWithContext: async (_captured, fn) => await fn(),
        withSpan: async (operation, _attributes, fn) => {
          const result = await fn();
          if (operation === 'channel.initialize') {
            await handle.agentConnection.extNotification(
              ACTIVE_WORK_NOTIFICATION_METHOD,
              {
                v: ACTIVE_WORK_HEARTBEAT_VERSION,
                seq: 2,
                sessions: [],
              },
            );
          }
          return result;
        },
        event: () => {},
        injectPromptContext: (request) => request,
      },
    });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(bridge.getSessionSummary(session.sessionId).activeWorkState).toBe(
        'unknown',
      );
      expect(bridge.activeWorkCoverage.covered).toBe(0);
      await sendSnapshot(3);
      expect(bridge.getSessionSummary(session.sessionId).activeWorkState).toBe(
        'active',
      );
      expect(bridge.activeWorkCoverage.covered).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });
});
