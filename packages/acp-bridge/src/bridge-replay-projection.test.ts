/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: loadSession() の応答に含まれる replayProjectionWatermark（投影境界の透かし）を検証する。
// これは「この ID 以前のイベントには要約（summary）や未検証シード由来のものが混ざりうる」という境界で、
// bridgeTypes.ts の BridgeRestoredSession に定義されている。メモリ上の完全な（full）load スナップショット
// でのみ付与され、要約読み取り（liveReplayMode / compactedReplayMode = 'summary'）、resume、
// 永続ページの再読み込み（historyPageSize 指定時）では省略される。
// 実装は session-control-plane.ts の restoreSession() 周辺（eventBus.ts の EventBus が透かしを保持する）。
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from './eventBus.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

describe('load replay projection metadata', () => {
  // 【補足】手順:
  //   1. 子プロセスの session/load 応答に `qwen.session.loadReplay`（復元用の再生データ）を載せて full load し、
  //      透かしが lastEventId と等しい正の値で、eventEpoch も付くことを確認する。
  //   2. liveReplayMode / compactedReplayMode のどちらかを 'summary' にした load では透かしが省略されること。
  //      `[mode]: 'summary'` は変数の値をキー名に使う計算プロパティ名（computed property name）。
  //   3. 再度 full load すると同じ透かし・同じ lastEventId が返る（要約読み取りで状態が壊れていない）こと。
  //   4. resumeSession() の応答には透かしが付かないこと。
  it('captures the seed boundary for full loads and omits it on summary reads', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => ({
        _meta: {
          'qwen.session.loadReplay': {
            v: 1,
            updates: [
              {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'saved' },
              },
            ],
          },
        },
      }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const request = {
      sessionId: 'projection-load',
      workspaceCwd: WS_A,
      historyReplay: 'response' as const,
    };
    try {
      const full = await bridge.loadSession(request);
      expect(full.replayProjectionWatermark).toBe(full.lastEventId);
      expect(full.replayProjectionWatermark).toBeGreaterThan(0);
      expect(full.eventEpoch).toBeTruthy();
      for (const mode of ['liveReplayMode', 'compactedReplayMode'] as const) {
        const summary = await bridge.loadSession({
          ...request,
          [mode]: 'summary',
        });
        expect(summary.replayProjectionWatermark).toBeUndefined();
      }
      const again = await bridge.loadSession(request);
      expect(again.replayProjectionWatermark).toBe(
        full.replayProjectionWatermark,
      );
      expect(again.lastEventId).toBe(full.lastEventId);
      expect(
        (await bridge.resumeSession(request)).replayProjectionWatermark,
      ).toBeUndefined();
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】永続ページ再読み込み中に、イベント ID は増えず（フィルタで捨てられたイベントは ID を消費しない）
  // 投影境界だけが変わった場合でも、ブリッジがその変化を検出してページを読み直すことを検証する。
  // 手順:
  //   1. vi.spyOn で EventBus.prototype.snapshotReplay を監視し、最初の load で呼ばれた際の this
  //      （mock.contexts[0]）からセッションの EventBus 実体を取り出す。
  //   2. 2 回目の load（historyPageSize 指定 = 永続ページ読み込み）の 1 ページ目読み取り中に、
  //      バスを一時的に 'summary' モードにして要約不能なイベントを publish する。これは捨てられ
  //      （戻り値 undefined）、lastEventId は変わらないが透かしは変わる。
  //   3. 読み取り後のチェック（lastEventId と透かしが読み取り前と同じか）で不一致となり再試行されるので、
  //      読み取り回数 pages=2、結果は 'page-2' を含み、lastEventId は変わらず、透かしは省略されていることを確認する。
  // `bus!` の `!` は非 null アサーション（ここでは 1 回目の load 後に必ず代入されている）。
  it('rechecks a refreshed page when filtering changed only the projection boundary', async () => {
    let bus: EventBus | undefined;
    const snapshot = vi.spyOn(EventBus.prototype, 'snapshotReplay');
    let pages = 0;
    const handle = makeChannel({
      extMethodImpl: (_method, params) => {
        pages += 1;
        if (pages === 1) {
          bus!.setEventDetailMode('summary');
          expect(
            bus!.publish({
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'filtered' },
                  _meta: { parentToolCallId: 'parent' },
                },
              },
            }),
          ).toBeUndefined();
          bus!.setEventDetailMode('full');
        }
        return {
          v: 1,
          sessionId: params['sessionId'],
          events: [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: `page-${pages}` },
              },
            },
          ],
          hasMore: false,
        };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const request = {
      sessionId: 'projection-refresh',
      workspaceCwd: WS_A,
      historyReplay: 'response' as const,
    };
    try {
      await bridge.loadSession(request);
      const captured = snapshot.mock.contexts[0];
      if (!(captured instanceof EventBus)) {
        throw new Error('Load did not capture its event bus');
      }
      bus = captured;
      bus!.publish({ type: 'text', data: 'checkpoint' });
      const before = bus!.lastEventId;
      const refreshed = await bridge.loadSession({
        ...request,
        historyPageSize: 10,
      });
      expect(pages).toBe(2);
      expect(refreshed.lastEventId).toBe(before);
      expect(JSON.stringify(refreshed.compactedReplay)).toContain('page-2');
      expect(refreshed.replayProjectionWatermark).toBeUndefined();
    } finally {
      // 【補足】spyOn で差し替えたプロトタイプのメソッドを元に戻し、他のテストへ影響させない。
      snapshot.mockRestore();
      await bridge.shutdown();
    }
  });
});
