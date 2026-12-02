/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「Generated UI（生成 UI: エージェントが UI 部品を生成して
// クライアントに描画させる機能）」の有効/無効状態を、ブリッジ（session-control-plane.ts）が
// どう扱うかを検証するテスト。
// - 状態は `{ version: 1, enabled, reason? }` の形で、エージェントの newSession/loadSession/
//   resumeSession 応答の `_meta.generatedUi`（初期値＝seed）と、拡張メソッド
//   SERVE_STATUS_EXT_METHODS.sessionContext（status.ts）の応答 `state._meta.generatedUi` から得る。
// - ブリッジ側の該当処理は session-control-plane.ts の parseGeneratedUiStatus() /
//   setGeneratedUiStatus() / refreshGeneratedUiStatus() / seedSnapshotCaches()。
// - 方針は「フェイルクローズ（fail closed）」: 状態を検証できないときは「有効」を引き継がず、
//   generatedUi を未設定（undefined）にする。古い「有効」が残ると、無効化されたはずの機能が
//   クライアントで使えてしまうため。
// - makeBridge()/makeChannel() は internal/testUtils.js のテスト用ヘルパーで、実際の子プロセスを
//   起動せずにメモリ内の偽エージェント（channel.agent）と接続したブリッジを作る。
import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import { SERVE_STATUS_EXT_METHODS, STATUS_SCHEMA_VERSION } from './status.js';

// 【補足】テスト用の状態値。disabled の reason は parseGeneratedUiStatus() が受け付ける値の 1 つ。
const enabled = { version: 1, enabled: true };
const disabled = { version: 1, enabled: false, reason: 'policy-disabled' };
// 【補足】sessionContext 拡張メソッドの正常な応答を作るヘルパー。v は状態スキーマのバージョン
// （STATUS_SCHEMA_VERSION）、sessionId は応答がどのセッションのものか（所有者の確認に使う）。
const contextStatus = (sessionId: string, generatedUi: unknown) => ({
  v: STATUS_SCHEMA_VERSION,
  sessionId,
  state: { _meta: { generatedUi } },
});

describe('owning-session Generated UI state', () => {
  // 【補足】sessionScope: 'single'（ワークスペースに 1 セッションだけを共有する方式）で、
  // 1. 新規作成時は newSession の seed（enabled）がそのまま返る。
  // 2. 後から同じセッションにアタッチ（attached: true）したり loadSession したりすると、所有セッション
  //    から sessionContext で最新状態（disabled）を読み直して返す。
  // 3. その際、既に生きているセッションなのでエージェントへの loadSession/resumeSession は呼ばれない。
  // ことを確認する。
  it('refreshes fresh-session and single-scope late attaches from their owner', async () => {
    let status = enabled;
    const channel = makeChannel({
      newSessionImpl: () => ({
        sessionId: 'ui-owner',
        _meta: { generatedUi: enabled },
      }),
      extMethodImpl: (_method, params) =>
        contextStatus(String(params['sessionId']), status),
    });
    const bridge = makeBridge({
      sessionScope: 'single',
      channelFactory: async () => channel.channel,
    });
    try {
      const created = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(created.generatedUi).toEqual(enabled);
      status = disabled;
      const attached = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(attached.attached).toBe(true);
      expect(attached.generatedUi).toEqual(disabled);
      const loaded = await bridge.loadSession({
        sessionId: created.sessionId,
        workspaceCwd: WS_A,
      });
      expect(loaded.generatedUi).toEqual(disabled);
      expect(channel.agent.loadSessionCalls).toHaveLength(0);
      expect(channel.agent.resumeSessionCalls).toHaveLength(0);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】it.each で loadSession と resumeSession の両方について同じ検証を行う（`%s` に名前が入る）。
  // 2 回目以降のアタッチでは generatedUi の受領記録（receipt）と保存済みメタデータ（state._meta）が
  // 最新状態に更新される一方、他のメタデータ（preserved）やモデル情報（currentModelId）は
  // sessionContext 応答の値で上書きされないこと、エージェント側の復元は 1 回だけであることを確認する。
  it.each(['loadSession', 'resumeSession'] as const)(
    'refreshes %s receipts and stored metadata without changing models',
    async (method) => {
      let status = enabled;
      const state = {
        _meta: { generatedUi: enabled, preserved: 'value' },
        models: { currentModelId: 'original-model', availableModels: [] },
      };
      const channel = makeChannel({
        loadSessionImpl: () => state,
        resumeSessionImpl: () => state,
        extMethodImpl: (_method, params) => ({
          ...contextStatus(String(params['sessionId']), status),
          state: {
            _meta: { generatedUi: status },
            models: { currentModelId: 'status-only-model' },
          },
        }),
      });
      const bridge = makeBridge({
        channelFactory: async () => channel.channel,
      });
      try {
        const restored = await bridge[method]({
          sessionId: 'ui-history',
          workspaceCwd: WS_A,
        });
        expect(restored.generatedUi).toEqual(enabled);
        status = disabled;
        const attached = await bridge[method]({
          sessionId: 'ui-history',
          workspaceCwd: WS_A,
        });
        expect(attached.generatedUi).toEqual(disabled);
        expect(attached.state).toMatchObject({
          _meta: { generatedUi: disabled, preserved: 'value' },
          models: { currentModelId: 'original-model' },
        });
        expect(
          channel.agent.loadSessionCalls.length +
            channel.agent.resumeSessionCalls.length,
        ).toBe(1);
        status = enabled;
        expect(
          (
            await bridge[method]({
              sessionId: 'ui-history',
              workspaceCwd: WS_A,
            })
          ).generatedUi,
        ).toEqual(enabled);
      } finally {
        await bridge.shutdown();
      }
    },
  );

  // 【補足】sessionContext 応答が不正・信頼できない・失敗した各ケース（受領記録なし、未知の機能
  // バージョン、enabled が文字列、別セッションの応答、未知のスキーマバージョン、`state._meta` では
  // なくトップレベルに置かれた値、例外）で、
  // - generatedUi と state._meta.generatedUi の両方（「両方のキャッシュ」）が消えること
  // - 無関係なメタデータ（preserved）は残ること
  // - 後で正常な応答が返れば再び enabled に戻ること（再試行される）
  // を確認する。
  it.each([
    ['missing receipt', { v: 1, sessionId: 'ui-history', state: {} }],
    [
      'unknown feature version',
      contextStatus('ui-history', { version: 2, enabled: true }),
    ],
    [
      'invalid enabled type',
      contextStatus('ui-history', { version: 1, enabled: 'true' }),
    ],
    ['different owner', contextStatus('other-owner', enabled)],
    [
      'unknown status version',
      { ...contextStatus('ui-history', enabled), v: 2 },
    ],
    [
      'untrusted top-level receipt',
      { v: 1, sessionId: 'ui-history', generatedUi: enabled, state: {} },
    ],
    ['failed read', new Error('status unavailable')],
  ])(
    'clears both cached receipts on %s and retries on a later attach',
    async (_label, invalid) => {
      let response: Record<string, unknown> | Error = contextStatus(
        'ui-history',
        enabled,
      );
      const bridge = makeBridge({
        channelFactory: async () =>
          makeChannel({
            loadSessionImpl: () => ({
              _meta: { generatedUi: enabled, preserved: true },
            }),
            extMethodImpl: () => {
              if (response instanceof Error) throw response;
              return response;
            },
          }).channel,
      });
      try {
        await bridge.loadSession({
          sessionId: 'ui-history',
          workspaceCwd: WS_A,
        });
        response = invalid;
        const attached = await bridge.resumeSession({
          sessionId: 'ui-history',
          workspaceCwd: WS_A,
        });
        expect(attached.generatedUi).toBeUndefined();
        expect(attached.state._meta).not.toHaveProperty('generatedUi');
        expect(attached.state._meta).toHaveProperty('preserved', true);
        response = contextStatus('ui-history', enabled);
        expect(
          (
            await bridge.loadSession({
              sessionId: 'ui-history',
              workspaceCwd: WS_A,
            })
          ).generatedUi,
        ).toEqual(enabled);
      } finally {
        await bridge.shutdown();
      }
    },
  );

  // 【補足】同じセッションへの loadSession が同時に 2 本来て 1 本にまとめられる（coalesce）場合の検証。
  // 復元を実際に行った側（owner）は enabled を得るが、待ち合わせた側（waiter）が自分で行う状態確認が
  // 空応答で検証できないときは、owner の enabled を引き継がず undefined になることを確認する。
  // releaseRestore は loadSession の Promise を外から解決するためのハンドル。
  it('does not inherit a restore owner receipt when a coalesced attach cannot validate it', async () => {
    let releaseRestore:
      | ((value: { _meta: { generatedUi: typeof enabled } }) => void)
      | undefined;
    let reads = 0;
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          loadSessionImpl: () =>
            new Promise((resolve) => {
              releaseRestore = resolve;
            }),
          extMethodImpl: () =>
            ++reads === 1 ? contextStatus('ui-coalesced', enabled) : {},
        }).channel,
    });
    try {
      const owner = bridge.loadSession({
        sessionId: 'ui-coalesced',
        workspaceCwd: WS_A,
      });
      await vi.waitFor(() => expect(releaseRestore).toBeDefined());
      const waiter = bridge.loadSession({
        sessionId: 'ui-coalesced',
        workspaceCwd: WS_A,
      });
      releaseRestore!({ _meta: { generatedUi: enabled } });
      expect((await owner).generatedUi).toEqual(enabled);
      const attached = await waiter;
      expect(attached.generatedUi).toBeUndefined();
      expect(attached.state._meta).not.toHaveProperty('generatedUi');
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】新規セッションの seed が enabled でも、所有セッションからの状態読み出しが例外になったら
  // seed にフォールバックせず undefined を返すことを確認する。
  it('does not fall back to a fresh enabled seed when its owner read fails', async () => {
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          newSessionImpl: () => ({
            sessionId: 'ui-fresh',
            _meta: { generatedUi: enabled },
          }),
          extMethodImpl: () => {
            throw new Error('status unavailable');
          },
        }).channel,
    });
    try {
      expect(
        (await bridge.spawnOrAttach({ workspaceCwd: WS_A })).generatedUi,
      ).toBeUndefined();
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】状態取得が応答しない（hung）場合でも、有限のタイムアウト（initializeTimeoutMs と 5 秒の
  // 小さい方）で打ち切られ、enabled が消えることを確認する。finally で保留中の Promise を解決し、
  // テスト終了後に未解決の Promise が残らないようにしている。
  it('clears enabled state after a bounded status timeout', async () => {
    let hung = false;
    let resolveHung: ((value: Record<string, unknown>) => void) | undefined;
    const bridge = makeBridge({
      initializeTimeoutMs: 100,
      channelFactory: async () =>
        makeChannel({
          loadSessionImpl: () => ({ _meta: { generatedUi: enabled } }),
          extMethodImpl: () =>
            hung
              ? new Promise((resolve) => {
                  resolveHung = resolve;
                })
              : contextStatus('ui-timeout', enabled),
        }).channel,
    });
    try {
      await bridge.loadSession({ sessionId: 'ui-timeout', workspaceCwd: WS_A });
      hung = true;
      const attached = await bridge.resumeSession({
        sessionId: 'ui-timeout',
        workspaceCwd: WS_A,
      });
      expect(attached.generatedUi).toBeUndefined();
      expect(attached.state._meta).not.toHaveProperty('generatedUi');
    } finally {
      resolveHung?.(contextStatus('ui-timeout', enabled));
      await bridge.shutdown();
    }
  });

  // 【補足】競合状態（race）の検証。古い状態取得（older）が保留中に新しい取得が disabled を返した後、
  // 古い方が遅れて enabled を返しても、新しい disabled が上書きされないことを確認する。本体では
  // generatedUiRefreshGeneration（世代番号）を比較し、古い世代の応答を捨てている。
  // `resolveOld!` の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション。
  it('does not overwrite a newer restricted receipt with an older enabled response', async () => {
    let probe = false;
    let reads = 0;
    let resolveOld: ((value: Record<string, unknown>) => void) | undefined;
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          loadSessionImpl: () => ({ _meta: { generatedUi: enabled } }),
          extMethodImpl: () => {
            if (!probe) return contextStatus('ui-race', enabled);
            if (++reads === 1)
              return new Promise((resolve) => {
                resolveOld = resolve;
              });
            return contextStatus('ui-race', disabled);
          },
        }).channel,
    });
    try {
      await bridge.loadSession({ sessionId: 'ui-race', workspaceCwd: WS_A });
      probe = true;
      const older = bridge.loadSession({
        sessionId: 'ui-race',
        workspaceCwd: WS_A,
      });
      await vi.waitFor(() => expect(resolveOld).toBeDefined());
      expect(
        (
          await bridge.resumeSession({
            sessionId: 'ui-race',
            workspaceCwd: WS_A,
          })
        ).generatedUi,
      ).toEqual(disabled);
      resolveOld!(contextStatus('ui-race', enabled));
      const stale = await older;
      expect(stale.generatedUi).toEqual(disabled);
      expect(stale.state._meta?.['generatedUi']).toEqual(disabled);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】新規セッションの seed が無い・未知のバージョン・型不正のときは、generatedUi を
  // undefined にし、しかも sessionContext の問い合わせ（probe）自体を行わないことを確認する
  // （refreshGeneratedUiStatus() は受領記録が既知（generatedUiReceiptKnown）のときだけ動く）。
  // `%j` は値を JSON 形式でテスト名に埋め込む vitest の書式。
  it.each([
    undefined,
    { version: 2, enabled: true },
    { version: 1, enabled: 'true' },
  ])(
    'fails closed without probing a missing or unknown seed: %j',
    async (generatedUi) => {
      const channel = makeChannel({
        newSessionImpl: () => ({
          sessionId: 'ui-unknown',
          _meta: { generatedUi },
        }),
        extMethodImpl: () => contextStatus('ui-unknown', enabled),
      });
      const bridge = makeBridge({
        channelFactory: async () => channel.channel,
      });
      try {
        expect(
          (await bridge.spawnOrAttach({ workspaceCwd: WS_A })).generatedUi,
        ).toBeUndefined();
        expect(
          channel.agent.extMethodCalls.filter(
            (call) => call.method === SERVE_STATUS_EXT_METHODS.sessionContext,
          ),
        ).toHaveLength(0);
      } finally {
        await bridge.shutdown();
      }
    },
  );
});
