/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 既に稼働中（ライブ）のセッションに対して loadSession() を
// `historyReplay: 'response'`（履歴を応答に含めて返す方式）＋ページング（historyPageSize）で呼んだときの
// 再生（replay）の挙動を検証する。実装は packages/acp-bridge/src/session-control-plane.ts の
// loadSession() → restoreSession()。
// 検証の柱は次の 2 点:
//   1. ターン（foreground＝ユーザーのプロンプト / background＝バックグラウンド通知 / goal＝Goal 自動実行）
//      が進行中なら、子プロセスの永続トランスクリプト（sessionTranscript 拡張メソッド）を読まずに
//      メモリ上のライブジャーナル（liveJournal）から返す。
//   2. トランスクリプト読み取り中にターンが始まったら、古い永続ページを捨ててライブ側を優先する
//      （古い履歴と進行中の応答が混ざった「巻き戻った」表示をクライアントに返さないため）。
// makeChannel()/makeBridge() は internal/testUtils.ts のヘルパーで、メモリ上のチャネルと偽エージェント
// （FakeAgent）でブリッジを動かす。handle.agentConnection は偽エージェント側の ACP 接続で、
// 子プロセスからの通知（sessionUpdate や拡張通知 `_qwencode/start_turn` 等）をテストから送り込める。
import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import { SERVE_STATUS_EXT_METHODS } from './status.js';

// 【補足】外部から resolve できる Promise を作るヘルパー（Deferred パターン。Java の CompletableFuture に近い）。
// 偽エージェントの応答をテスト側の好きなタイミングまで保留する「ゲート」として使う。
// `let resolve!:` の `!` は「代入前に使わない」とコンパイラに伝える明確な代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('active session paged replay', () => {
  // 【補足】Goal ターン実行中の load はメモリ（liveJournal）から返り、トランスクリプトは読まれない（transcriptReads=0）。
  // その後、reason が空文字の不正な形（malformed）の Goal 終了通知 `_qwencode/end_turn` が来ても、
  // ターン終了として扱われ、次の load では永続トランスクリプトを読み直して compactedReplay に反映し、
  // liveJournal が空になることを確認する。不正な終了通知でライブ状態に取り残されないことの回帰テスト。
  it('refreshes persisted replay after a malformed Goal terminal', async () => {
    let transcriptReads = 0;
    const handle = makeChannel({
      extMethodImpl: (method) => {
        if (method !== SERVE_STATUS_EXT_METHODS.sessionTranscript) return {};
        transcriptReads++;
        return {
          v: 1,
          events: [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'persisted history page' },
              },
            },
          ],
          hasMore: true,
        };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await handle.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId: session.sessionId,
        source: 'goal',
      });
      await handle.agentConnection.sessionUpdate({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'active live response' },
        },
      });
      const request = {
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
        clientId: session.clientId,
        historyReplay: 'response' as const,
        liveReplayMode: 'summary' as const,
        historyPageSize: 100,
      };
      const active = await bridge.loadSession(request);
      expect(transcriptReads).toBe(0);
      expect(JSON.stringify(active.liveJournal)).toContain(
        'active live response',
      );

      await handle.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId: session.sessionId,
        source: 'goal',
        reason: '',
        promptId: `${session.sessionId}########1`,
      });
      const refreshed = await bridge.loadSession(request);

      expect(transcriptReads).toBe(1);
      expect(JSON.stringify(refreshed.compactedReplay)).toContain(
        'persisted history page',
      );
      expect(refreshed.liveJournal).toEqual([]);
      expect(refreshed.historyHasMore).toBe(true);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】3 種類のターン（foreground / background / goal）それぞれで、ターン進行中に 2 つの load を
  // 並行実行（Promise.all）しても、トランスクリプトの読み取りが 0 回で、両方ともメモリ上の
  // ライブ応答・eventEpoch・lastEventId を返すことを確認する。
  // it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest 相当）。`%s` に要素が入る。
  // foreground は promptGate で prompt の応答を保留してターンを開いたままにし、
  // background は `_qwencode/start_turn` 拡張メソッドで受理（accepted）されたバックグラウンド通知ターンを開始する。
  it.each(['foreground', 'background', 'goal'] as const)(
    'serves concurrent loads from memory without transcript reads during a %s turn',
    async (kind) => {
      const promptGate = deferred<void>();
      const handle = makeChannel({
        promptImpl: async () => {
          await promptGate.promise;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: () => ({ v: 1, events: [], hasMore: false }),
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      let prompt: Promise<unknown> | undefined;
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        if (kind === 'foreground') {
          prompt = bridge.sendPrompt(session.sessionId, {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'keep the turn active' }],
          });
          await vi.waitFor(() =>
            expect(handle.agent.promptCalls).toHaveLength(1),
          );
        } else if (kind === 'goal') {
          await handle.agentConnection.extNotification('_qwencode/start_turn', {
            sessionId: session.sessionId,
            source: 'goal',
          });
        } else {
          await expect(
            handle.agentConnection.extMethod('_qwencode/start_turn', {
              sessionId: session.sessionId,
              source: 'background_notification',
              turnId: 'notification-1',
              taskId: 'agent-1',
              kind: 'agent',
              sourceTurnId: 'user-1',
              toolUseId: 'call-1',
              label: 'Agent',
              startedAt: 1000,
            }),
          ).resolves.toMatchObject({ accepted: true });
        }
        await handle.agentConnection.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'live response' },
          },
        });

        const request = {
          sessionId: session.sessionId,
          workspaceCwd: WS_A,
          clientId: session.clientId,
          historyReplay: 'response' as const,
          liveReplayMode: 'summary' as const,
          historyPageSize: 100,
        };
        // 【補足】同時に 2 つの load を投げ、並行時もトランスクリプト読み取りが発生しないことを見る。
        const results = await Promise.all([
          bridge.loadSession(request),
          bridge.loadSession(request),
        ]);

        expect(
          handle.agent.extMethodCalls.filter(
            (call) =>
              call.method === SERVE_STATUS_EXT_METHODS.sessionTranscript,
          ),
        ).toHaveLength(0);
        for (const result of results) {
          expect(JSON.stringify(result.liveJournal)).toContain('live response');
          expect(result.eventEpoch).toBeDefined();
          expect(result.lastEventId).toBeDefined();
        }
      } finally {
        // 【補足】保留中の prompt を解放してから shutdown し、未解決の Promise がテスト後に残らないようにする。
        promptGate.resolve();
        await prompt;
        await bridge.shutdown();
      }
    },
  );

  // 【補足】トランスクリプト読み取り（1 ページ目）の途中でターンが始まるレースの検証。
  // 手順: 1) load を開始し 1 ページ目の読み取りを pageGate で保留、2) その間にターンを開始してライブ応答を流す、
  // 3) ページを解放する。期待値は「読み取りを 1 回で打ち切り（次ページを取りに行かない）、
  // 古い永続応答 'stale persisted response' を含めず、ライブ応答を返す」こと。
  // emptyPage=true は「空ページだが hasMore=true（さらに古いページあり）」の場合で、続きを読みに行かないことも確認する。
  // `$kind` / `$emptyPage` はオブジェクト形式の it.each でプロパティ値をテスト名に埋め込む記法。
  it.each([
    { kind: 'foreground', emptyPage: false },
    { kind: 'background', emptyPage: false },
    { kind: 'goal', emptyPage: false },
    { kind: 'foreground', emptyPage: true },
    { kind: 'background', emptyPage: true },
    { kind: 'goal', emptyPage: true },
  ] as const)(
    'stops reading when a $kind turn starts during a transcript read (empty page: $emptyPage)',
    async ({ kind, emptyPage }) => {
      const promptGate = deferred<void>();
      const pageGate = deferred<Record<string, unknown>>();
      let transcriptReads = 0;
      const persistedPage = {
        v: 1,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stale persisted response' },
            },
          },
        ],
        hasMore: false,
      };
      const handle = makeChannel({
        promptImpl: async () => {
          await promptGate.promise;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: async (method) => {
          if (method !== SERVE_STATUS_EXT_METHODS.sessionTranscript) return {};
          // 【補足】1 回目の読み取りだけ pageGate で保留し、2 回目以降（本来起きてはいけない）は即座に返す。
          return ++transcriptReads === 1 ? pageGate.promise : persistedPage;
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      let prompt: Promise<unknown> | undefined;
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const load = bridge.loadSession({
          sessionId: session.sessionId,
          workspaceCwd: WS_A,
          clientId: session.clientId,
          historyReplay: 'response',
          liveReplayMode: 'summary',
          historyPageSize: 100,
        });
        await vi.waitFor(() => expect(transcriptReads).toBe(1));
        if (kind === 'foreground') {
          prompt = bridge.sendPrompt(session.sessionId, {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'a new turn' }],
          });
          await vi.waitFor(() =>
            expect(handle.agent.promptCalls).toHaveLength(1),
          );
        } else if (kind === 'goal') {
          await handle.agentConnection.extNotification('_qwencode/start_turn', {
            sessionId: session.sessionId,
            source: 'goal',
          });
        } else {
          await expect(
            handle.agentConnection.extMethod('_qwencode/start_turn', {
              sessionId: session.sessionId,
              source: 'background_notification',
              turnId: 'notification-1',
              taskId: 'agent-1',
              kind: 'agent',
              sourceTurnId: 'user-1',
              toolUseId: 'call-1',
              label: 'Agent',
              startedAt: 1000,
            }),
          ).resolves.toMatchObject({ accepted: true });
        }
        await handle.agentConnection.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'new live response' },
          },
        });
        pageGate.resolve(
          emptyPage
            ? { v: 1, events: [], hasMore: true, nextCursor: 'older' }
            : persistedPage,
        );

        const result = await load;
        expect(transcriptReads).toBe(1);
        expect(JSON.stringify(result.liveJournal)).toContain(
          'new live response',
        );
        expect(JSON.stringify(result)).not.toContain(
          'stale persisted response',
        );
      } finally {
        // 【補足】テストが途中で失敗してもゲートを開けて後始末できるようにする（二重 resolve は無害）。
        pageGate.resolve(persistedPage);
        promptGate.resolve();
        await prompt;
        await bridge.shutdown();
      }
    },
  );

  // 【補足】Goal ターン開始が `_qwencode/start_turn` 通知だけで、まだ何のイベント（応答チャンク等）も
  // 発行されていない場合でも、読み取り中にターンが始まった時点で古い永続ページを採用しないことを確認する。
  // つまり「イベントが出たか」ではなく「ターンが始まったか」で判定していることの検証。
  it('keeps the memory replay when a Goal turn starts during a read without publishing an event', async () => {
    const pageGate = deferred<Record<string, unknown>>();
    const persistedPage = {
      v: 1,
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'stale persisted response' },
          },
        },
      ],
      hasMore: false,
    };
    let transcriptReads = 0;
    const handle = makeChannel({
      extMethodImpl: () => {
        transcriptReads++;
        return pageGate.promise;
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const load = bridge.loadSession({
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
        clientId: session.clientId,
        historyReplay: 'response',
        historyPageSize: 100,
      });
      await vi.waitFor(() => expect(transcriptReads).toBe(1));
      await handle.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId: session.sessionId,
        source: 'goal',
      });
      pageGate.resolve(persistedPage);

      expect(JSON.stringify(await load)).not.toContain(
        'stale persisted response',
      );
      expect(transcriptReads).toBe(1);
    } finally {
      pageGate.resolve(persistedPage);
      await bridge.shutdown();
    }
  });
});
