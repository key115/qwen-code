/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// VS Code 拡張のエントリポイント activate()（src/extension.ts）の初期化処理を検証する。
// 拡張の起動時に VS Code が activate(context) を呼び、そこでコマンド登録、サイドバーの Webview 登録、
// 出力チャンネル作成、初回インストール通知、Marketplace への更新確認、差分エディタの承認/却下コマンドの
// 振り分けなどが行われる。`vscode` モジュールと core の IDE 判定（detectIdeFromEnv）をモックし、
// context（ExtensionContext）も最小限の偽物を毎回作り直して、各副作用が起きるかを確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { DiffManager } from './diff-manager.js';
import { activate } from './extension.js';
import { ChatProviderRegistry } from './webview/providers/ChatProviderRegistry.js';
import { IDE_DEFINITIONS, detectIdeFromEnv } from '@qwen-code/qwen-code-core';

// 【補足】core の実装は残しつつ detectIdeFromEnv だけを差し替え、既定では「VS Code 上で動作中」とする。
// 一部テストで Cloud Shell や Firebase Studio に切り替える。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    detectIdeFromEnv: vi.fn(() => actual.IDE_DEFINITIONS.vscode),
  };
});

vi.mock('vscode', () => ({
  version: '1.94.0',
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
    })),
    showInformationMessage: vi.fn(),
    createTerminal: vi.fn(() => ({
      show: vi.fn(),
      sendText: vi.fn(),
    })),
    onDidChangeActiveTextEditor: vi.fn(),
    activeTextEditor: undefined,
    tabGroups: {
      all: [],
      close: vi.fn(),
    },
    showTextDocument: vi.fn(),
    showWorkspaceFolderPick: vi.fn(),
    registerWebviewPanelSerializer: vi.fn(() => ({
      dispose: vi.fn(),
    })),
    registerWebviewViewProvider: vi.fn(() => ({
      dispose: vi.fn(),
    })),
  },
  workspace: {
    workspaceFolders: [],
    onDidCloseTextDocument: vi.fn(),
    registerTextDocumentContentProvider: vi.fn(),
    onDidChangeWorkspaceFolders: vi.fn(),
    onDidGrantWorkspaceTrust: vi.fn(),
    registerFileSystemProvider: vi.fn(() => ({
      dispose: vi.fn(),
    })),
  },
  commands: {
    registerCommand: vi.fn(),
    executeCommand: vi.fn(),
  },
  Uri: {
    joinPath: vi.fn(),
  },
  ExtensionMode: {
    Development: 1,
    Production: 2,
  },
  EventEmitter: vi.fn(() => ({
    event: vi.fn(),
    fire: vi.fn(),
    dispose: vi.fn(),
  })),
  extensions: {
    getExtension: vi.fn(),
  },
}));

describe('activate', () => {
  let context: vscode.ExtensionContext;

  beforeEach(() => {
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(
      undefined,
    );
    (
      vscode.workspace as unknown as {
        workspaceFolders: vscode.WorkspaceFolder[];
      }
    ).workspaceFolders = [];
    context = {
      subscriptions: [],
      environmentVariableCollection: {
        replace: vi.fn(),
        get: vi.fn(),
      },
      globalState: {
        get: vi.fn(),
        update: vi.fn(),
      },
      extensionUri: {
        fsPath: '/path/to/extension',
      },
      extension: {
        packageJSON: {
          version: '1.1.0',
        },
      },
      extensionMode: vscode.ExtensionMode.Production,
    } as unknown as vscode.ExtensionContext;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】起動直後、最初の executeCommand として setContext で qwen-code.subscriptionEnabled を
  // 設定し、コマンドパレットのサブスクリプション系コマンドの表示可否を決めることを確認する。
  // また、起動時にエディタ領域のチャットパネルを勝手に作らないことも確認する。
  it.each([
    [vscode.ExtensionMode.Development, true],
    [vscode.ExtensionMode.Production, true],
  ] as const)(
    'sets subscription command visibility at cold activation for mode %s',
    async (extensionMode, enabled) => {
      Object.assign(context, { extensionMode });
      const execute = vi.mocked(vscode.commands.executeCommand);
      execute.mockClear();
      const createEditor = vi.spyOn(
        ChatProviderRegistry.prototype,
        'createEditorProvider',
      );
      await activate(context);
      expect(execute).toHaveBeenNthCalledWith(
        1,
        'setContext',
        'qwen-code.subscriptionEnabled',
        enabled,
      );
      expect(createEditor).not.toHaveBeenCalled();
    },
  );

  // 【補足】globalState に記録が無い（=初回起動）ときだけインストール完了メッセージを出す。
  it('should show the info message on first activation', async () => {
    const showInformationMessageMock = vi
      .mocked(vscode.window.showInformationMessage)
      .mockResolvedValue(undefined as never);
    vi.mocked(context.globalState.get).mockReturnValue(undefined);
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({
      packageJSON: { version: '1.1.0' },
    } as vscode.Extension<unknown>);
    await activate(context);
    expect(showInformationMessageMock).toHaveBeenCalledWith(
      'Qwen Code Companion extension successfully installed.',
    );
  });

  it('writes production logs to the Qwen Code Companion output channel', async () => {
    const appendLine = vi.fn();
    vi.mocked(vscode.window.createOutputChannel).mockReturnValue({
      appendLine,
    } as unknown as vscode.LogOutputChannel);

    await activate(context);

    expect(vscode.window.createOutputChannel).toHaveBeenCalledWith(
      'Qwen Code Companion',
    );
    expect(appendLine).toHaveBeenCalledWith('[INFO] Extension activated');
  });

  // 【補足】マルチルートワークスペースで「Qwen Code を実行」コマンドを使うと、選んだフォルダを cwd に
  // ターミナルを開き、全フォルダのパスを環境変数 QWEN_CODE_IDE_WORKSPACE_PATH（JSON 配列）で
  // CLI に渡すことを確認する。CLI はこれを使って IDE のワークスペースを把握する。
  it('launches Qwen Code with the full multi-root workspace env', async () => {
    vi.mocked(context.globalState.get).mockReturnValue(true);
    const first = {
      name: 'first',
      index: 0,
      uri: { fsPath: '/workspace/first' },
    } as vscode.WorkspaceFolder;
    const second = {
      name: 'second',
      index: 1,
      uri: { fsPath: '/workspace/second' },
    } as vscode.WorkspaceFolder;
    (
      vscode.workspace as unknown as {
        workspaceFolders: vscode.WorkspaceFolder[];
      }
    ).workspaceFolders = [first, second];
    vi.mocked(vscode.window.showWorkspaceFolderPick).mockResolvedValue(second);
    vi.mocked(vscode.Uri.joinPath).mockReturnValue({
      fsPath: '/extension/dist/qwen-cli/cli.js',
    } as vscode.Uri);

    await activate(context);

    const command = vi
      .mocked(vscode.commands.registerCommand)
      .mock.calls.find(([id]) => id === 'qwen-code.runQwenCode')?.[1] as
      | (() => Promise<void>)
      | undefined;
    expect(command).toBeDefined();
    await command!();

    expect(vscode.window.createTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/workspace/second',
        env: {
          QWEN_CODE_IDE_WORKSPACE_PATH: JSON.stringify([
            '/workspace/first',
            '/workspace/second',
          ]),
        },
      }),
    );
  });

  it('should not show the info message on subsequent activations', async () => {
    vi.mocked(context.globalState.get).mockReturnValue(true);
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({
      packageJSON: { version: '1.1.0' },
    } as vscode.Extension<unknown>);
    await activate(context);
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('should register a handler for onDidGrantWorkspaceTrust', async () => {
    await activate(context);
    expect(vscode.workspace.onDidGrantWorkspaceTrust).toHaveBeenCalled();
  });

  // 【補足】Webview ビュープロバイダはサイドバー用の 1 つだけが登録されることを確認する。
  it('should register the webview view provider for the sidebar position', async () => {
    await activate(context);

    const registerCalls = vi.mocked(vscode.window.registerWebviewViewProvider)
      .mock.calls;
    expect(registerCalls).toHaveLength(1);

    const viewIds = registerCalls.map((call) => call[0]);

    expect(viewIds).toContain('qwen-code.chatView.sidebar');
  });

  it('should launch the Qwen Code when the user clicks the button', async () => {
    const showInformationMessageMock = vi
      .mocked(vscode.window.showInformationMessage)
      .mockResolvedValue('Run Qwen Code' as never);
    vi.mocked(context.globalState.get).mockReturnValue(undefined);
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({
      packageJSON: { version: '1.1.0' },
    } as vscode.Extension<unknown>);
    await activate(context);
    expect(showInformationMessageMock).toHaveBeenCalledWith(
      'Qwen Code Companion extension successfully installed.',
    );
  });

  // 【補足】起動時に VS Code Marketplace の API（fetch をモック）で最新版を調べ、現在の版
  // （context.extension.packageJSON.version = 1.1.0）より新しいときだけ更新通知を出す仕組みの検証。
  // Cloud Shell / Firebase Studio のように拡張が管理された環境では通知しない。
  describe('update notification', () => {
    beforeEach(() => {
      // Prevent the "installed" message from showing
      // （訳）「インストール完了」メッセージが出ないようにする（初回起動扱いにしない）
      vi.mocked(context.globalState.get).mockReturnValue(true);
    });

    it('should show an update notification if a newer version is available', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            {
              extensions: [
                {
                  versions: [{ version: '1.2.0' }],
                },
              ],
            },
          ],
        }),
      } as Response);

      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).toHaveBeenCalledWith(
        'A new version (1.2.0) of the Qwen Code Companion extension is available.',
        'Update to latest version',
      );
    });

    it('should not show an update notification if the version is the same', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            {
              extensions: [
                {
                  versions: [{ version: '1.1.0' }],
                },
              ],
            },
          ],
        }),
      } as Response);

      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).not.toHaveBeenCalled();
    });

    it.each([
      {
        ide: IDE_DEFINITIONS.cloudshell,
      },
      { ide: IDE_DEFINITIONS.firebasestudio },
    ])('does not show the notification for $ide.name', async ({ ide }) => {
      vi.mocked(detectIdeFromEnv).mockReturnValue(ide);
      vi.mocked(context.globalState.get).mockReturnValue(undefined);
      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).not.toHaveBeenCalled();
    });

    it('should not show an update notification if the version is older', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            {
              extensions: [
                {
                  versions: [{ version: '1.0.0' }],
                },
              ],
            },
          ],
        }),
      } as Response);

      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).not.toHaveBeenCalled();
    });

    it('should execute the install command when the user clicks "Update"', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            {
              extensions: [
                {
                  versions: [{ version: '1.2.0' }],
                },
              ],
            },
          ],
        }),
      } as Response);
      vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(
        'Update to latest version' as never,
      );
      const executeCommandMock = vi.mocked(vscode.commands.executeCommand);

      await activate(context);

      // Wait for the promise from showInformationMessage.then() to resolve
      // （訳）showInformationMessage(...).then() の Promise が解決するのを待つ
      // 【補足】process.nextTick を 1 回待つことで、then のコールバック（インストールコマンド実行）を走らせる。
      await new Promise(process.nextTick);

      expect(executeCommandMock).toHaveBeenCalledWith(
        'workbench.extensions.installExtension',
        'qwenlm.qwen-code-vscode-ide-companion',
      );
    });

    it('should handle fetch errors gracefully', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).not.toHaveBeenCalled();
    });
  });

  // 【補足】差分エディタのツールバーの承認（qwen.diff.accept）/ 却下（qwen.diff.cancel）コマンドの振り分け。
  // 差分が権限リクエスト（ツール実行の承認待ち）に結びついている場合は、チャットのプロバイダの
  // respondToPendingPermission で承認/キャンセルとして回答し、差分自体の accept/cancel はしない。
  // 結びついていない差分や qwen-diff スキーム以外の Uri では、承認への回答をしない。
  // ChatProviderRegistry と DiffManager のメソッドはプロトタイプを spyOn で差し替えて制御する。
  describe('diff vote command gate', () => {
    it('routes diff votes only when the managed diff has a request id', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const provider = {
        hasPendingPermission: vi.fn(() => true),
        respondToPendingPermission: vi.fn(),
        dispose: vi.fn(),
      };
      const registrySpy = vi
        .spyOn(ChatProviderRegistry.prototype, 'getPermissionAwareProviders')
        .mockReturnValue([provider] as never);

      await activate(context);

      const findHandler = (name: string) =>
        vi
          .mocked(vscode.commands.registerCommand)
          .mock.calls.find(([id]) => id === name)?.[1] as
          | ((uri?: unknown) => void)
          | undefined;
      const acceptHandler = findHandler('qwen.diff.accept');
      expect(acceptHandler).toBeDefined();

      const diffUri = {
        scheme: 'qwen-diff',
        fsPath: '/workspace/src/app.ts',
        toString: () => 'qwen-diff:///workspace/src/app.ts',
      };
      const hasDiff = vi
        .spyOn(DiffManager.prototype, 'hasDiff')
        .mockReturnValue(true);
      const getPermissionRequestId = vi
        .spyOn(DiffManager.prototype, 'getPermissionRequestId')
        .mockReturnValue('req-1');

      await acceptHandler!(diffUri);
      expect(provider.respondToPendingPermission).toHaveBeenCalledWith(
        'allow',
        { fromDiffEditor: true, permissionRequestId: 'req-1' },
      );

      provider.respondToPendingPermission.mockClear();
      const fileUri = {
        scheme: 'file',
        fsPath: '/workspace/src/app.ts',
        toString: () => 'file:///workspace/src/app.ts',
      };
      await acceptHandler!(fileUri);
      expect(provider.respondToPendingPermission).not.toHaveBeenCalled();

      getPermissionRequestId.mockReturnValue(undefined);
      await acceptHandler!(diffUri);
      expect(provider.respondToPendingPermission).not.toHaveBeenCalled();

      hasDiff.mockRestore();
      getPermissionRequestId.mockRestore();
      registrySpy.mockRestore();
    });

    // R3-7: the `!permissionRequestId` guard decides whether the diff editor
    // resolves the diff itself or hands the decision to the approval that owns
    // it. Only the provider half was pinned; without this, dropping the guard
    // would accept the diff *and* vote.
    //
    // 日本語
    // R3-7: `!permissionRequestId` のガードは、差分エディタが自分で差分を確定させるか、所有する承認に
    // 判断を委ねるかを決める。プロバイダ側の半分しか固定されておらず、これが無いとガードを外したときに
    // 差分の受け入れ「と」承認の投票の両方が行われてしまう。
    it('leaves acceptDiff to the approval owner when the diff is request-bound', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const provider = {
        hasPendingPermission: vi.fn(() => true),
        respondToPendingPermission: vi.fn(),
        notifyPermissionDiffClosed: vi.fn(),
        dispose: vi.fn(),
      };
      const registrySpy = vi
        .spyOn(ChatProviderRegistry.prototype, 'getPermissionAwareProviders')
        .mockReturnValue([provider] as never);

      await activate(context);

      const acceptHandler = vi
        .mocked(vscode.commands.registerCommand)
        .mock.calls.find(([id]) => id === 'qwen.diff.accept')?.[1] as (
        uri?: unknown,
      ) => Promise<void>;
      const diffUri = {
        scheme: 'qwen-diff',
        fsPath: '/workspace/src/app.ts',
        toString: () => 'qwen-diff:///workspace/src/app.ts',
      };
      const hasDiff = vi
        .spyOn(DiffManager.prototype, 'hasDiff')
        .mockReturnValue(true);
      const getPermissionRequestId = vi
        .spyOn(DiffManager.prototype, 'getPermissionRequestId')
        .mockReturnValue('req-1');
      const acceptDiff = vi
        .spyOn(DiffManager.prototype, 'acceptDiff')
        .mockResolvedValue(undefined);

      await acceptHandler(diffUri);
      expect(acceptDiff).not.toHaveBeenCalled();

      getPermissionRequestId.mockReturnValue(undefined);
      await acceptHandler(diffUri);
      expect(acceptDiff).toHaveBeenCalledTimes(1);

      hasDiff.mockRestore();
      getPermissionRequestId.mockRestore();
      acceptDiff.mockRestore();
      registrySpy.mockRestore();
    });

    // R3-8: the reject half of the same gate. `qwen.diff.cancel` must resolve a
    // request-bound diff through the approval, not by cancelling the diff.
    // （訳）R3-8: 同じゲートの却下側。`qwen.diff.cancel` は、リクエストに結びついた差分を
    // 差分のキャンセルではなく承認（の cancel 回答）を通じて処理しなければならない。
    it('routes a request-bound reject through the approval instead of cancelDiff', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const provider = {
        hasPendingPermission: vi.fn(() => true),
        respondToPendingPermission: vi.fn(),
        notifyPermissionDiffClosed: vi.fn(),
        dispose: vi.fn(),
      };
      const registrySpy = vi
        .spyOn(ChatProviderRegistry.prototype, 'getPermissionAwareProviders')
        .mockReturnValue([provider] as never);

      await activate(context);

      const cancelHandler = vi
        .mocked(vscode.commands.registerCommand)
        .mock.calls.find(([id]) => id === 'qwen.diff.cancel')?.[1] as (
        uri?: unknown,
      ) => Promise<void>;
      expect(cancelHandler).toBeDefined();

      const diffUri = {
        scheme: 'qwen-diff',
        fsPath: '/workspace/src/app.ts',
        toString: () => 'qwen-diff:///workspace/src/app.ts',
      };
      const hasDiff = vi
        .spyOn(DiffManager.prototype, 'hasDiff')
        .mockReturnValue(true);
      const getPermissionRequestId = vi
        .spyOn(DiffManager.prototype, 'getPermissionRequestId')
        .mockReturnValue('req-1');
      const cancelDiff = vi
        .spyOn(DiffManager.prototype, 'cancelDiff')
        .mockResolvedValue(undefined);

      await cancelHandler(diffUri);
      expect(cancelDiff).not.toHaveBeenCalled();
      expect(provider.respondToPendingPermission).toHaveBeenCalledWith(
        'cancel',
        { fromDiffEditor: true, permissionRequestId: 'req-1' },
      );

      provider.respondToPendingPermission.mockClear();
      getPermissionRequestId.mockReturnValue(undefined);
      await cancelHandler(diffUri);
      expect(cancelDiff).toHaveBeenCalledTimes(1);
      expect(provider.respondToPendingPermission).not.toHaveBeenCalled();

      hasDiff.mockRestore();
      getPermissionRequestId.mockRestore();
      cancelDiff.mockRestore();
      registrySpy.mockRestore();
    });
  });

  describe('permission diff dismissal fan-out', () => {
    // This subscription is the middle hop of the dismissal chain and the only
    // place the two ends connect; dropping it leaves the shell locked on a
    // diff the user already closed (#10557). Pin it by driving the listener
    // `activate` registers and asserting the fan-out reaches the provider.
    //
    // 日本語
    // この購読は「閉じられた」通知の連鎖の中間にあたり、両端（DiffManager とチャットのプロバイダ）を
    // つなぐ唯一の場所である。これが無くなると、利用者が既に閉じた差分に対してシェルが承認待ちのまま
    // ロックされる（#10557）。`activate` が登録したリスナーを実際に呼び、配信がプロバイダまで届くことで固定する。
    it('forwards a closed permission diff to every permission-aware provider', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const provider = {
        hasPendingPermission: vi.fn(() => false),
        respondToPendingPermission: vi.fn(),
        notifyPermissionDiffClosed: vi.fn(),
        dispose: vi.fn(),
      };
      const registrySpy = vi
        .spyOn(ChatProviderRegistry.prototype, 'getPermissionAwareProviders')
        .mockReturnValue([provider] as never);

      // `vscode.EventEmitter` is mocked as `vi.fn(() => ({ event: vi.fn(), … }))`,
      // so the handler registered on `diffManager.onDidClosePermissionDiff` lands
      // in that emitter's `event.mock.calls`. Clear prior activations, then drive
      // every listener captured by this one.
      //
      // 日本語
      // `vscode.EventEmitter` は `vi.fn(() => ({ event: vi.fn(), … }))` としてモックされているので、
      // `diffManager.onDidClosePermissionDiff` に登録したハンドラはそのエミッタの `event.mock.calls` に記録される。
      // 以前の起動の記録を消してから、今回捕捉したすべてのリスナーを呼び出す。
      vi.mocked(vscode.EventEmitter).mockClear();
      await activate(context);

      const emitters = vi
        .mocked(vscode.EventEmitter)
        .mock.results.map((r) => r.value) as unknown as Array<{
        event: { mock: { calls: unknown[][] } };
      }>;
      const listeners = emitters.flatMap((e) => {
        const calls = e.event.mock.calls;
        return calls.map((call) => call[0]) as Array<(arg: unknown) => void>;
      });
      expect(listeners.length).toBeGreaterThan(0);

      for (const listener of listeners) {
        try {
          listener({ permissionRequestId: 'req-1' });
        } catch {
          // Listeners on other emitters expect a different payload shape.
          // （訳）他のエミッタのリスナーは別の形のペイロードを想定しているので、例外は無視する。
        }
      }

      expect(provider.notifyPermissionDiffClosed).toHaveBeenCalledWith('req-1');
      registrySpy.mockRestore();
    });
  });
});
