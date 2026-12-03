/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

// 【補足】このファイルの役割: ワークフローモード（workflow_mode という ACP 設定オプション）の切り替えについて、
// ブリッジ（session-control-plane.ts の setSessionConfigOption()）の「オーナー（所有クライアント）検証」と
// 「直列キュー（modelChangeQueue）」の挙動、およびキャッシュされた configOptions（entry.restoreState）の更新を検証する。
// - 設定変更が確定したときだけキャッシュを更新し、失敗・途中で権限を失った場合は古い値を保つこと
// - エージェントからの config_option_update 通知（bridgeClient.ts）でもキャッシュが更新されること
// - キューで待っている変更が、実行直前にクライアントの detach や世代（generation）の失効を再確認すること
// makeChannel() はインメモリの偽 ACP エージェント、makeBridge() はテスト用ブリッジを作る（internal/testUtils.ts）。

// 【補足】テスト用に workflow_mode の ACP 設定オプション配列を作るヘルパー。value は現在値、
// available はワークフロー機能が利用可能か。_meta['qwen.workflowMode'] は Qwen 独自の付加情報で、
// effective（実際に有効か）は「on かつ利用可能」のときだけ true、利用不可なら reason を付ける。
// `...(cond ? {...} : {})` は条件付きでプロパティを足すスプレッド構文の定番イディオム。
function workflowOptions(
  value: 'on' | 'off',
  available = true,
): SessionConfigOption[] {
  return [
    {
      id: 'workflow_mode',
      name: 'Workflow mode',
      type: 'select',
      currentValue: value,
      options: [
        { value: 'off', name: 'Off' },
        { value: 'on', name: 'On' },
      ],
      _meta: {
        'qwen.workflowMode': {
          available,
          effective: value === 'on' && available,
          ...(!available ? { reason: 'workflow_unavailable' } : {}),
        },
      },
    },
  ];
}

describe('Workflow mode owner and lease control', () => {
  // 【補足】setter（エージェント側の setSessionConfigOption）が成功したときだけ、ブリッジが保持する
  // configOptions のキャッシュが新しい値に更新され、以後の loadSession / resumeSession（既存セッションへの再アタッチ）
  // がその値を返すことを確認する。手順:
  // 1. loadSession で off の状態を復元し、on → off と切り替えるたびに load/resume の結果が追従することを確認
  // 2. setter を一度だけ失敗させる（mockRejectedValueOnce）→ 'Internal error' で拒否され、キャッシュは off のまま
  // 3. setter の実行中にオーナーを detach させる → setter 自体は on を返すが、確定前のオーナー再確認で拒否され、
  //    キャッシュは off のまま（権限を失ったクライアントの書き込みを反映しない）
  // 最後に、エージェントへの loadSession は 1 回だけ（以降はキャッシュから応答）で resumeSession は呼ばれていないことも確認する。
  it('refreshes cached config options after committed setters for load and resume', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => ({ configOptions: workflowOptions('off') }),
    });
    // 【補足】vi.spyOn で偽エージェントのメソッドを監視しつつ実装を差し替える（Mockito の spy + doAnswer に相当）。
    // 要求された value をそのまま現在値にした configOptions を返す。
    const setter = vi
      .spyOn(handle.agent, 'setSessionConfigOption')
      .mockImplementation(async ({ value }) => ({
        configOptions: workflowOptions(value as 'on' | 'off'),
      }));
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const request = { sessionId: 'restored-mode', workspaceCwd: WS_A };
    try {
      const owner = await bridge.loadSession(request);
      expect(owner.state.configOptions).toEqual(workflowOptions('off'));
      for (const value of ['on', 'off'] as const) {
        await bridge.setSessionConfigOption(
          owner.sessionId,
          { sessionId: owner.sessionId, configId: 'workflow_mode', value },
          { clientId: owner.clientId },
        );
        expect((await bridge.loadSession(request)).state.configOptions).toEqual(
          workflowOptions(value),
        );
        expect(
          (await bridge.resumeSession(request)).state.configOptions,
        ).toEqual(workflowOptions(value));
      }
      setter.mockRejectedValueOnce(new Error('mode write failed'));
      await expect(
        bridge.setSessionConfigOption(owner.sessionId, {
          sessionId: owner.sessionId,
          configId: 'workflow_mode',
          value: 'on',
        }),
      ).rejects.toThrow('Internal error');
      expect((await bridge.resumeSession(request)).state.configOptions).toEqual(
        workflowOptions('off'),
      );
      expect(setter).toHaveBeenCalledTimes(3);
      setter.mockImplementationOnce(async () => {
        await bridge.detachClient(owner.sessionId, owner.clientId!);
        return { configOptions: workflowOptions('on') };
      });
      await expect(
        bridge.setSessionConfigOption(
          owner.sessionId,
          {
            sessionId: owner.sessionId,
            configId: 'workflow_mode',
            value: 'on',
          },
          { clientId: owner.clientId },
        ),
      ).rejects.toThrow();
      expect((await bridge.resumeSession(request)).state.configOptions).toEqual(
        workflowOptions('off'),
      );
      expect(setter).toHaveBeenCalledTimes(4);
      expect(handle.agent.loadSessionCalls).toHaveLength(1);
      expect(handle.agent.resumeSessionCalls).toHaveLength(0);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】setter を経由せず、エージェントから config_option_update 通知（sessionUpdate）が届いただけでも
  // キャッシュが更新されることを確認する（bridgeClient.ts のセッション更新処理が restoreState.configOptions を書き換える）。
  // on、利用不可の on、空配列の 3 パターンを順に流し、通知がイベントとして処理された（lastEventId が増えた）のを
  // vi.waitFor でポーリング待ちしてから、load/resume の両方が最新値を返すことを確認する。
  // compactedReplay が undefined なのは、再アタッチ時に圧縮済みリプレイではなく通常のイベント再送経路になることの確認。
  it('refreshes cached config options from owner notifications without a setter', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => ({ configOptions: workflowOptions('off') }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const request = { sessionId: 'restored-mode', workspaceCwd: WS_A };
    try {
      const owner = await bridge.loadSession(request);
      for (const configOptions of [
        workflowOptions('on'),
        workflowOptions('on', false),
        [],
      ]) {
        const previous = bridge.getSessionLastEventId(owner.sessionId);
        await handle.agentConnection.sessionUpdate({
          sessionId: owner.sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions },
        });
        await vi.waitFor(() =>
          expect(bridge.getSessionLastEventId(owner.sessionId)).toBeGreaterThan(
            previous,
          ),
        );
        expect((await bridge.loadSession(request)).state.configOptions).toEqual(
          configOptions,
        );
        const resumed = await bridge.resumeSession(request);
        expect(resumed.state.configOptions).toEqual(configOptions);
        expect(resumed.compactedReplay).toBeUndefined();
        expect(resumed.lastEventId).toBeGreaterThan(0);
      }
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】設定変更はセッションごとのキュー（modelChangeQueue）で直列実行される。1 件目が setter 内で
  // gate（手動で解放する Promise）により止まっている間に 2 件目をキューに積み、オーナーを detach してから解放する。
  // 1 件目は確定前の再確認で、2 件目は実行開始前の再確認でどちらもエラーになり、setter は 1 回しか呼ばれない
  // （detach 済みクライアントの変更がエージェントへ送られない）ことを確認する。
  // sessionScope: 'single' はワークスペースごとに 1 セッションを共有する設定で、2 回目の spawnOrAttach が
  // 同じセッションへ別クライアント（observer）として参加することを利用している。
  // 最後に存在しないセッション ID ではキューに入る前に拒否されることも確認する。
  it('rechecks a detached client before dispatching a queued mutation', async () => {
    const handle = makeChannel();
    // 【補足】`let release!:` の `!` は明確な代入アサーション（definite assignment assertion）。
    // Promise のコンストラクタ内で代入されることを TypeScript に伝え、「未初期化の可能性」エラーを抑える。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const setter = vi
      .spyOn(handle.agent, 'setSessionConfigOption')
      .mockImplementation(async () => {
        await gate;
        return { configOptions: [] };
      });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'single',
    });
    try {
      const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const observer = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(observer.sessionId).toBe(owner.sessionId);
      expect(observer.clientId).not.toBe(owner.clientId);
      const request = {
        sessionId: owner.sessionId,
        configId: 'workflow_mode',
        value: 'on',
      };
      const first = bridge.setSessionConfigOption(owner.sessionId, request, {
        clientId: owner.clientId,
      });
      // 【補足】catch でエラーを値として受け取っておく。後で await するまで放置すると
      // 「未処理の Promise 拒否（unhandled rejection）」として vitest に検出されるのを防ぐため。
      const firstResult = first.catch((error: unknown) => error);
      await vi.waitFor(() => expect(setter).toHaveBeenCalledOnce());
      const queued = bridge.setSessionConfigOption(
        owner.sessionId,
        { ...request, value: 'off' },
        { clientId: owner.clientId },
      );
      const queuedResult = queued.catch((error: unknown) => error);
      await bridge.detachClient(owner.sessionId, owner.clientId);
      release();
      expect(await firstResult).toBeInstanceOf(Error);
      expect(await queuedResult).toBeInstanceOf(Error);
      expect(setter).toHaveBeenCalledOnce();
      await expect(
        bridge.setSessionConfigOption('missing', request),
      ).rejects.toThrow();
      expect(setter).toHaveBeenCalledOnce();
    } finally {
      release();
      await bridge.shutdown();
    }
  });

  // 【補足】setSessionConfigOption の第 4 引数 assertCanCommit（呼び出し元が捕捉したランタイム世代がまだ有効かを確かめる関数）が、
  // キュー待ちの後・実行直前に再評価されることを確認する。2 件目を積んだ後で generationOpen を false にして世代を失効させると、
  // 1 件目は成功するが 2 件目は 'retired generation' で拒否され、setter は 1 回しか呼ばれない。
  // 本番では packages/cli/src/serve/routes/session.ts が captureRuntimeGenerationAssertion(runtime) で作った関数を渡す。
  it('rechecks the captured runtime generation before a queued mutation dispatches', async () => {
    const handle = makeChannel();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const setter = vi
      .spyOn(handle.agent, 'setSessionConfigOption')
      .mockImplementation(async () => {
        await gate;
        return { configOptions: [] };
      });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    let generationOpen = true;
    const assertGeneration = () => {
      if (!generationOpen) throw new Error('retired generation');
    };
    try {
      const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const request = {
        sessionId: owner.sessionId,
        configId: 'workflow_mode',
        value: 'on',
      };
      const first = bridge.setSessionConfigOption(owner.sessionId, request);
      await vi.waitFor(() => expect(setter).toHaveBeenCalledOnce());
      const queued = bridge.setSessionConfigOption(
        owner.sessionId,
        request,
        { clientId: owner.clientId },
        assertGeneration,
      );
      const result = queued.catch((error: unknown) => error);
      generationOpen = false;
      release();
      await first;
      expect(await result).toEqual(
        expect.objectContaining({ message: 'retired generation' }),
      );
      expect(setter).toHaveBeenCalledOnce();
    } finally {
      release();
      await bridge.shutdown();
    }
  });
});
