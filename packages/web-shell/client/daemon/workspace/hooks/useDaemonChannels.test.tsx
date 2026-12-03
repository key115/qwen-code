/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useDaemonChannels.ts（Channel = Telegram/DingTalk 等の外部チャット連携の
// 設定一覧読み込み・作成/更新・削除・起動停止・ペアリング・QR ログイン操作をまとめた React フック）の単体テスト。
// jsdom 上で小さなテスト用コンポーネントを描画し、フックの戻り値と、どのデーモン呼び出しが使われたかを検証する。
// 主な検証点:
//   1. Provider と同じワークスペースなら actions、別ワークスペースなら client.workspaceByCwd() 経由で呼ぶこと
//   2. 変更系操作の成功後は一覧を再読み込みし、失敗時は再読み込みしないこと
//   3. ワークスペース切り替え中に前のワークスペースのデータを見せないこと
//   4. QR ログイン系の呼び出しにこのタブの clientId が正しく付くこと

// 【補足】vi.mock() のファクトリから参照するモックは vi.hoisted() で先に作る（vi.mock は import より先に評価されるため）。
//   - qualifiedWorkspace: 別ワークスペース用クライアント（WorkspaceDaemonClient）のメソッド群のモック
//   - client.workspaceByCwd: 上記 qualifiedWorkspace を返す
//   - actions: Provider ワークスペース用の操作群（DaemonWorkspaceProvider が提供する actions）のモック
//   - context.current: Provider 側の workspaceCwd。テスト中に書き換えてワークスペース切り替えを再現する
const { actions, client, context, qualifiedWorkspace } = vi.hoisted(() => {
  const qualifiedWorkspace = {
    workspaceChannelTypes: vi.fn(),
    workspaceChannels: vi.fn(),
    upsertWorkspaceChannel: vi.fn(),
    deleteWorkspaceChannel: vi.fn(),
    setWorkspaceChannelStartup: vi.fn(),
    startWorkspaceChannel: vi.fn(),
    stopWorkspaceChannel: vi.fn(),
    restartWorkspaceChannel: vi.fn(),
    workspaceChannelPairingRequests: vi.fn(),
    approveWorkspaceChannelPairing: vi.fn(),
    workspaceChannelPairingApprovals: vi.fn(),
    revokeWorkspaceChannelPairingApproval: vi.fn(),
    startWorkspaceChannelQrLogin: vi.fn(),
    workspaceChannelQrLogin: vi.fn(),
    cancelWorkspaceChannelQrLogin: vi.fn(),
  };
  const client = {
    workspaceByCwd: vi.fn(() => qualifiedWorkspace),
  };
  return {
    actions: {
      loadChannels: vi.fn(),
      upsertChannel: vi.fn(),
      removeChannel: vi.fn(),
      setChannelStartup: vi.fn(),
      startChannel: vi.fn(),
      stopChannel: vi.fn(),
      restartChannel: vi.fn(),
      channelPairing: {
        list: vi.fn(),
        approve: vi.fn(),
        approvals: vi.fn(),
        revoke: vi.fn(),
      },
      channelQrLogin: {
        start: vi.fn(),
        state: vi.fn(),
        cancel: vi.fn(),
        release: vi.fn(),
      },
    },
    context: {
      current: {
        workspaceCwd: '/workspace-a' as string | undefined,
        client,
      },
    },
    client,
    qualifiedWorkspace,
  };
});

// 【補足】useDaemonWorkspace() を差し替え、context.current（可変）と actions を返す。
// context.current を書き換えて再描画すると、Provider のワークスペースが変わった状況を再現できる。
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({
    ...context.current,
    actions,
  }),
}));

// 【補足】モック登録後に動的 import でテスト対象を読み込む。
const { useDaemonChannels } = await import('./useDaemonChannels.js');

// 【補足】指定名の Channel インスタンスを 1 つだけ持つテストデータを作る。
// catalog は利用可能な Channel 種別（ここでは DingTalk のみ）、snapshot は設定済みインスタンスと revision
// （楽観的排他制御用のバージョン。更新時に expectedRevision として送る）。
// `'stopped' as const` は文字列をリテラル型 'stopped' として扱わせ、ユニオン型の state に代入可能にする。
function channelData(name: string) {
  return {
    catalog: [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ],
    snapshot: {
      revision: '1',
      instances: {
        [name]: {
          name,
          config: { type: 'dingtalk' },
          secrets: {},
          startsWithServe: false,
          runtime: { state: 'stopped' as const },
        },
      },
    },
  };
}

describe('useDaemonChannels', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】各テスト前に描画先を作り直し、全モックを mockReset() で初期化する
  // （mockReset は呼び出し履歴に加えて mockResolvedValue 等の戻り値設定も消す）。
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    context.current = { workspaceCwd: '/workspace-a', client };
    client.workspaceByCwd.mockClear();
    for (const action of [
      actions.loadChannels,
      actions.upsertChannel,
      actions.removeChannel,
      actions.setChannelStartup,
      actions.startChannel,
      actions.stopChannel,
      actions.restartChannel,
      actions.channelPairing.list,
      actions.channelPairing.approve,
      actions.channelPairing.approvals,
      actions.channelPairing.revoke,
      qualifiedWorkspace.workspaceChannelTypes,
      qualifiedWorkspace.workspaceChannels,
      qualifiedWorkspace.upsertWorkspaceChannel,
      qualifiedWorkspace.deleteWorkspaceChannel,
      qualifiedWorkspace.setWorkspaceChannelStartup,
      qualifiedWorkspace.startWorkspaceChannel,
      qualifiedWorkspace.stopWorkspaceChannel,
      qualifiedWorkspace.restartWorkspaceChannel,
      qualifiedWorkspace.workspaceChannelPairingRequests,
      qualifiedWorkspace.approveWorkspaceChannelPairing,
      qualifiedWorkspace.workspaceChannelPairingApprovals,
      qualifiedWorkspace.revokeWorkspaceChannelPairingApproval,
      qualifiedWorkspace.startWorkspaceChannelQrLogin,
      qualifiedWorkspace.workspaceChannelQrLogin,
      qualifiedWorkspace.cancelWorkspaceChannelQrLogin,
      actions.channelQrLogin.start,
      actions.channelQrLogin.state,
      actions.channelQrLogin.cancel,
      actions.channelQrLogin.release,
    ]) {
      action.mockReset();
    }
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】autoLoad: true なら描画時に Provider ワークスペースの一覧を 1 回読み込み、
  // catalog / channels / snapshot を取り出しやすい形で返すことを検証する。
  it('auto-loads the selected workspace and exposes normalized data', async () => {
    actions.loadChannels.mockResolvedValue(channelData('bot-a'));
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(actions.loadChannels).toHaveBeenCalledOnce();
    expect(result?.catalog.map((item) => item.type)).toEqual(['dingtalk']);
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-a']);
    expect(result?.snapshot?.revision).toBe('1');
  });

  // 【補足】workspaceCwd で別ワークスペースを指定した場合、actions ではなく workspaceByCwd() の
  // クライアント経由で読み込み・更新することを検証する。workspaceChannels が 2 回なのは
  // 「初回読み込み + 更新成功後の再読み込み」のため。
  it('loads and mutates an explicitly selected registered workspace', async () => {
    const data = channelData('bot-b');
    qualifiedWorkspace.workspaceChannelTypes.mockResolvedValue(data.catalog);
    qualifiedWorkspace.workspaceChannels.mockResolvedValue(data.snapshot);
    qualifiedWorkspace.upsertWorkspaceChannel.mockResolvedValue({
      snapshot: data.snapshot,
      instance: data.snapshot.instances['bot-b'],
    });
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({
        autoLoad: true,
        workspaceCwd: '/workspace-b',
      });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    await act(async () => {
      await result?.createOrUpdate('bot-b', {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      });
    });

    expect(client.workspaceByCwd).toHaveBeenCalledWith('/workspace-b');
    expect(actions.loadChannels).not.toHaveBeenCalled();
    expect(qualifiedWorkspace.upsertWorkspaceChannel).toHaveBeenCalledWith(
      'bot-b',
      {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      },
    );
    expect(qualifiedWorkspace.workspaceChannels).toHaveBeenCalledTimes(2);
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
  });

  // 【補足】読み込み失敗時は error に例外が入り、loading が false に戻ること（スピナーが出続けない）を検証する。
  it('reports errors when loading Channel data fails', async () => {
    actions.loadChannels.mockRejectedValue(new Error('network down'));
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(result?.error?.message).toBe('network down');
    expect(result?.loading).toBe(false);
  });

  // 【補足】autoLoad 無しでは勝手に読み込まず、画面が undefined チェック無しで使える
  // 安全な既定値（空配列・空オブジェクト）を返すことを検証する。
  it('stays idle with safe defaults until explicitly loaded', async () => {
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels();
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(actions.loadChannels).not.toHaveBeenCalled();
    expect(result?.catalog).toEqual([]);
    expect(result?.channels).toEqual({});
    expect(result?.snapshot).toBeUndefined();
  });

  // 【補足】設定変更（createOrUpdate / setStartup / remove）とライフサイクル操作（start / stop / restart）の
  // それぞれの成功後に一覧を読み直すことを検証する。loadChannels が 7 回 = 初回 1 回 + 操作 6 回分。
  it('reloads after configuration and lifecycle mutations', async () => {
    const data = channelData('bot');
    actions.loadChannels.mockResolvedValue(data);
    actions.upsertChannel.mockResolvedValue({
      snapshot: data.snapshot,
      instance: data.snapshot.instances.bot,
    });
    actions.setChannelStartup.mockResolvedValue({
      snapshot: data.snapshot,
      instance: data.snapshot.instances.bot,
    });
    actions.restartChannel.mockResolvedValue({
      snapshot: data.snapshot,
      instance: data.snapshot.instances.bot,
    });
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    await act(async () => {
      await result?.createOrUpdate('bot', {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      });
      await result?.setStartup('bot', {
        expectedRevision: '1',
        enabled: true,
      });
      await result?.remove('bot', { expectedRevision: '1' });
      await result?.start('bot');
      await result?.stop('bot');
      await result?.restart('bot');
    });

    expect(actions.upsertChannel).toHaveBeenCalledOnce();
    expect(actions.setChannelStartup).toHaveBeenCalledOnce();
    expect(actions.removeChannel).toHaveBeenCalledOnce();
    expect(actions.startChannel).toHaveBeenCalledOnce();
    expect(actions.stopChannel).toHaveBeenCalledOnce();
    expect(actions.restartChannel).toHaveBeenCalledOnce();
    expect(actions.loadChannels).toHaveBeenCalledTimes(7);
  });

  // 【補足】変更操作が失敗（例: revision 競合）したら例外を呼び出し側へ伝え、再読み込みはしない
  // （loadChannels は初回の 1 回のまま）ことを検証する。
  it('propagates mutation errors without reloading', async () => {
    actions.loadChannels.mockResolvedValue(channelData('bot'));
    actions.upsertChannel.mockRejectedValue(new Error('conflict'));
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await expect(
      result?.createOrUpdate('bot', {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      }),
    ).rejects.toThrow('conflict');
    expect(actions.loadChannels).toHaveBeenCalledOnce();
  });

  // 【補足】Provider のワークスペースが A → B に変わったとき、B の読み込み完了までは A のデータ（bot-a）を
  // 見せず空にすることを検証する。2 回目の loadChannels は resolve を外に取り出して保留させている。
  it('does not expose stale Channel data while the workspace changes', async () => {
    let resolveWorkspaceB!: (value: ReturnType<typeof channelData>) => void;
    actions.loadChannels
      .mockResolvedValueOnce(channelData('bot-a'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveWorkspaceB = resolve;
          }),
      );
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ autoLoad: true });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-a']);

    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    expect(result?.channels).toEqual({});

    await act(async () => {
      resolveWorkspaceB(channelData('bot-b'));
    });
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
  });

  // 【補足】autoLoad 無しでも、一度手動で reload() した後にワークスペースが変わったら自動で読み直すことを検証する
  // （実装の requestedRef / previousWorkspaceRef による挙動）。
  it('reloads a new workspace after a manual load', async () => {
    actions.loadChannels
      .mockResolvedValueOnce(channelData('bot-a'))
      .mockResolvedValueOnce(channelData('bot-b'));
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels();
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    await act(async () => {
      await result?.reload();
    });

    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(actions.loadChannels).toHaveBeenCalledTimes(2);
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
  });

  // 【補足】enabled=false の間にワークスペースが変わっても、再び有効になった時点で新しいワークスペースを
  // 読み直すことを検証する（無効中の変更を取りこぼさない）。
  it('reloads a workspace changed while the hook was disabled', async () => {
    actions.loadChannels
      .mockResolvedValueOnce(channelData('bot-a'))
      .mockResolvedValueOnce(channelData('bot-b'));
    let enabled = true;
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ enabled });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));
    await act(async () => {
      await result?.reload();
    });

    enabled = false;
    context.current = { workspaceCwd: '/workspace-b', client };
    await act(async () => root.render((<TestComponent />) as ReactNode));
    enabled = true;
    await act(async () => root.render((<TestComponent />) as ReactNode));

    expect(actions.loadChannels).toHaveBeenCalledTimes(2);
    expect(Object.keys(result?.channels ?? {})).toEqual(['bot-b']);
  });

  // 【補足】ペアリング（Channel 経由で話しかけてきた外部ユーザーの承認）操作は Channel 設定を変えないので、
  // 結果をそのまま返し、設定一覧の再読み込みはしないことを検証する。
  it('exposes pairing operations without reloading Channel settings', async () => {
    const pairing = { requests: [] };
    const approval = {
      ...pairing,
      approved: {
        senderId: 'sender-1',
        senderName: 'Alice',
        code: 'ABCDEFGH',
        createdAt: 1,
      },
    };
    actions.channelPairing.list.mockResolvedValue(pairing);
    actions.channelPairing.approve.mockResolvedValue(approval);
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels();
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await expect(result?.pairing.list('bot')).resolves.toBe(pairing);
    await expect(result?.pairing.approve('bot', 'ABCDEFGH')).resolves.toBe(
      approval,
    );
    expect(actions.loadChannels).not.toHaveBeenCalled();
  });

  it('attributes QR-login calls to this tab on the workspace client', async () => {
    // Without the client id the daemon treats every tab as one client, so a
    // peer tab reattaches this login and may cancel it.
    //
    // 日本語
    // client id（タブの識別子）が無いと、デーモンはすべてのタブを 1 つのクライアントとして扱うため、
    // 別のタブがこのログインに再接続し、キャンセルしてしまう可能性がある。
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({
        workspaceCwd: '/workspace-b',
        clientId: 'tab-a',
      });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await act(async () => {
      await result?.qrLogin.start('bot');
      await result?.qrLogin.state('login-1');
      await result?.qrLogin.cancel('login-1');
    });

    expect(
      qualifiedWorkspace.startWorkspaceChannelQrLogin,
    ).toHaveBeenCalledWith('bot', { clientId: 'tab-a' });
    expect(qualifiedWorkspace.workspaceChannelQrLogin).toHaveBeenCalledWith(
      'login-1',
      { clientId: 'tab-a' },
    );
    expect(
      qualifiedWorkspace.cancelWorkspaceChannelQrLogin,
    ).toHaveBeenCalledWith('login-1', { clientId: 'tab-a' });
  });

  // 【補足】Provider ワークスペース側（actions 経由）でも、QR ログインの start/state/cancel に
  // clientId が引数として渡されることを検証する。
  it('attributes QR-login calls on the provider-workspace fallback', async () => {
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ clientId: 'tab-a' });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await act(async () => {
      await result?.qrLogin.start('bot');
      await result?.qrLogin.state('login-1');
      await result?.qrLogin.cancel('login-1');
    });

    expect(actions.channelQrLogin.start).toHaveBeenCalledWith('bot', 'tab-a');
    expect(actions.channelQrLogin.state).toHaveBeenCalledWith(
      'login-1',
      'tab-a',
    );
    expect(actions.channelQrLogin.cancel).toHaveBeenCalledWith(
      'login-1',
      'tab-a',
    );
  });

  it('sends no client id when none is attached', async () => {
    // An invented id would be rejected by the daemon's known-client gate, so
    // the absence of one must stay an absence rather than become a guess.
    //
    // 日本語
    // でっち上げた id はデーモンの「既知クライアントか」のチェックで拒否されるため、
    // id が無いときは推測で埋めず、無いまま（undefined）送らなければならない。
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({ workspaceCwd: '/workspace-b' });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await act(async () => {
      await result?.qrLogin.start('bot');
    });

    expect(
      qualifiedWorkspace.startWorkspaceChannelQrLogin,
    ).toHaveBeenCalledWith('bot', { clientId: undefined });
  });

  it('routes the pagehide release at the selected workspace with the tab id', async () => {
    // The release goes through the keepalive REST path, not the SDK method, so
    // it must be pointed at the workspace this hook is scoped to.
    //
    // 日本語
    // release（解放）は SDK のメソッドではなく keepalive 付き REST 経路で送られるため、
    // このフックの対象ワークスペースを明示的に指定しなければならない。
    // 【補足】pagehide はタブを閉じる/離れるときのイベント。ページ破棄後も送信が完了するよう
    // fetch の keepalive を使うので、実装は actions.channelQrLogin.release に workspaceCwd を渡している。
    let result: ReturnType<typeof useDaemonChannels> | undefined;

    function TestComponent() {
      result = useDaemonChannels({
        workspaceCwd: '/workspace-b',
        clientId: 'tab-a',
      });
      return null;
    }

    await act(async () => root.render((<TestComponent />) as ReactNode));

    await act(async () => {
      await result?.qrLogin.release('login-1');
    });

    expect(actions.channelQrLogin.release).toHaveBeenCalledWith(
      'login-1',
      'tab-a',
      '/workspace-b',
    );
  });
});
