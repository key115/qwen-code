/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// VS Code 拡張のコマンド登録関数 registerNewCommands（src/commands/index.ts、extension.ts の
// activate() から呼ばれる）が、各コマンド（新規チャットタブ、認証、サブスクリプションの
// logout/upgrade、チャットへのフォーカス、差分表示 showDiff / closeDiff）を正しく登録し、
// ハンドラが WebView プロバイダや DiffManager に正しい引数で処理を委譲するかを検証する。
// 実際の VS Code API は使えないので、`vscode` モジュール全体を vi.mock で差し替える。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  authCommand,
  closeDiffCommand,
  focusChatCommand,
  openNewChatTabCommand,
  registerNewCommands,
  showDiffCommand,
} from './index.js';

// 【補足】vi.mock のファクトリはファイル先頭へ巻き上げられるため、そこで参照するモック関数を
// vi.hoisted() でまとめて先に作る。registerCommand は登録されたハンドラを記録するだけにし、
// joinPath は `<base>/<path>` を返す簡易版、workspaceMock.workspaceFolders はテストごとに書き換える。
const {
  registerCommand,
  executeCommand,
  showWarningMessage,
  showInformationMessage,
  joinPath,
  workspaceMock,
} = vi.hoisted(() => ({
  registerCommand: vi.fn(
    (_id: string, handler: (...args: unknown[]) => unknown) => ({
      dispose: vi.fn(),
      handler,
    }),
  ),
  executeCommand: vi.fn(),
  showWarningMessage: vi.fn(),
  showInformationMessage: vi.fn(),
  joinPath: vi.fn((base: { fsPath: string }, filePath: string) => ({
    fsPath: `${base.fsPath}/${filePath}`,
  })),
  workspaceMock: {
    workspaceFolders: [] as Array<{
      uri: { fsPath: string };
      name: string;
      index: number;
    }>,
  },
}));

vi.mock('vscode', () => ({
  commands: {
    registerCommand,
    executeCommand,
  },
  window: {
    showWarningMessage,
    showInformationMessage,
  },
  workspace: workspaceMock,
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
    joinPath,
  },
}));

// 【補足】registerCommand のモックに記録された呼び出しから、指定コマンド ID のハンドラを取り出す。
// これを直接呼ぶことで、利用者がコマンドを実行したときの動作を再現する。
function getRegisteredHandler(commandId: string) {
  const call = registerCommand.mock.calls.find(([id]) => id === commandId);
  if (!call) {
    throw new Error(`Command ${commandId} was not registered`);
  }
  return call[1] as (...args: unknown[]) => Promise<void>;
}

describe('registerNewCommands', () => {
  const context = { subscriptions: [] as Array<{ dispose: () => void }> };
  const diffManager = { showDiff: vi.fn() };
  const log = vi.fn();

  // 【補足】各テストが独立するよう、記録された呼び出しとワークスペース設定を毎回リセットする。
  beforeEach(() => {
    context.subscriptions = [];
    registerCommand.mockClear();
    executeCommand.mockClear();
    showWarningMessage.mockClear();
    showInformationMessage.mockClear();
    joinPath.mockClear();
    diffManager.showDiff.mockClear();
    log.mockClear();
    workspaceMock.workspaceFolders = [];
  });

  // 【補足】サブスクリプションの logout / upgrade コマンドが登録されることを確認する。
  it.each(['logout', 'upgrade'])(
    'registers the native subscription %s command',
    (action) => {
      registerNewCommands(
        context as never,
        log,
        diffManager as never,
        () => [],
        vi.fn() as never,
      );
      expect(registerCommand.mock.calls.map(([id]) => id)).toContain(
        `qwen-code.${action}`,
      );
    },
  );

  // 【補足】同コマンドが package.json に宣言され、コマンドパレットには
  // コンテキストキー qwen-code.subscriptionEnabled が真のときだけ表示されることを確認する。
  it.each(['logout', 'upgrade'])(
    'exposes subscription %s in the command palette',
    (action) => {
      const manifest = JSON.parse(
        readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
      ) as {
        contributes: {
          commands: Array<{ command: string; title: string }>;
          menus: { commandPalette: Array<{ command: string; when: string }> };
        };
      };
      expect(manifest.contributes.commands).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            command: `qwen-code.${action}`,
            title: expect.any(String),
          }),
        ]),
      );
      expect(manifest.contributes.menus.commandPalette).toContainEqual({
        command: `qwen-code.${action}`,
        when: 'qwen-code.subscriptionEnabled',
      });
    },
  );

  // 【補足】新規チャットタブを開くと、新しい WebView プロバイダを作って show() するだけで、
  // 明示的な createNewSession() は呼ばない（show 時に自動で 1 つ作られるため、二重作成を防ぐ）。
  // 引数の initialModelId はプロバイダへ引き継がれる。
  it('openNewChatTab opens a new provider without creating a second session explicitly', async () => {
    const provider = {
      show: vi.fn().mockResolvedValue(undefined),
      createNewSession: vi.fn().mockResolvedValue(undefined),
      startInteractiveAuth: vi.fn().mockResolvedValue(undefined),
      setInitialModelId: vi.fn(),
    };

    registerNewCommands(
      context as never,
      log,
      diffManager as never,
      () => [],
      () => provider as never,
    );

    await getRegisteredHandler(openNewChatTabCommand)({
      initialModelId: 'glm-5',
    });

    expect(provider.show).toHaveBeenCalledTimes(1);
    expect(provider.createNewSession).not.toHaveBeenCalled();
    expect(provider.setInitialModelId).toHaveBeenCalledWith('glm-5');
  });

  // 【補足】認証コマンドは VS Code の設定画面を開く（executeCommand）のではなく、
  // チャット画面内の対話的なプロバイダ設定フロー（startInteractiveAuth）を開始することを確認する。
  it('auth opens the interactive provider setup flow instead of VS Code settings', async () => {
    const provider = {
      show: vi.fn().mockResolvedValue(undefined),
      startInteractiveAuth: vi.fn().mockResolvedValue(undefined),
    };

    registerNewCommands(
      context as never,
      log,
      diffManager as never,
      () => [provider as never],
      vi.fn(() => provider as never),
    );

    await getRegisteredHandler(authCommand)();

    expect(provider.show).toHaveBeenCalledTimes(1);
    expect(provider.startInteractiveAuth).toHaveBeenCalledTimes(1);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  // 【補足】コマンドパレットからの logout / upgrade は、アクティブなプロバイダを表示したうえで
  // startSubscriptionAction(action) に振り分けられ、通常の認証フローは開始しないことを確認する。
  it.each(['logout', 'upgrade'] as const)(
    'routes palette %s to the active provider native action',
    async (action) => {
      const provider = {
        show: vi.fn().mockResolvedValue(undefined),
        startSubscriptionAction: vi.fn().mockResolvedValue(undefined),
        startInteractiveAuth: vi.fn(),
      };
      registerNewCommands(
        context as never,
        log,
        diffManager as never,
        () => [provider as never],
        vi.fn(() => provider as never),
      );
      await getRegisteredHandler(`qwen-code.${action}`)();
      expect(provider.show).toHaveBeenCalledOnce();
      expect(provider.startSubscriptionAction).toHaveBeenCalledWith(action);
      expect(provider.startInteractiveAuth).not.toHaveBeenCalled();
    },
  );

  // 【補足】focusChat はアクティビティバー（サイドバー）のチャットビューに対し、VS Code が
  // ビューごとに自動生成する `<viewId>.focus` コマンドを実行することを確認する。
  it('focusChat focuses the Activity Bar chat view', async () => {
    registerNewCommands(
      context as never,
      log,
      diffManager as never,
      () => [],
      vi.fn() as never,
    );

    await getRegisteredHandler(focusChatCommand)();

    expect(executeCommand).toHaveBeenCalledWith(
      'qwen-code.chatView.sidebar.focus',
    );
  });

  // 【補足】以下の showDiff / closeDiff のテスト群はパス解決の規則を確認する:
  //  - 相対パスはワークスペースの先頭フォルダを基準に Uri.joinPath で絶対パス化する
  //  - 絶対パスや Windows の UNC パス（\\server\share\...）はそのまま使う
  // CLI（エージェント）側から相対パスで差分表示を依頼されることがあるため。
  it('showDiff resolves relative paths against the workspace', async () => {
    workspaceMock.workspaceFolders = [
      { uri: { fsPath: '/workspace' }, name: 'workspace', index: 0 },
    ];

    registerNewCommands(
      context as never,
      log,
      diffManager as never,
      () => [],
      vi.fn() as never,
    );

    await getRegisteredHandler(showDiffCommand)({
      path: 'src/app.ts',
      oldText: 'old',
      newText: 'new',
    });

    expect(joinPath).toHaveBeenCalledWith(
      { fsPath: '/workspace' },
      'src/app.ts',
    );
    expect(diffManager.showDiff).toHaveBeenCalledWith(
      '/workspace/src/app.ts',
      'old',
      'new',
      { readOnly: false, permissionRequestId: undefined },
    );
  });

  it('closeDiff resolves relative paths against the workspace', async () => {
    workspaceMock.workspaceFolders = [
      { uri: { fsPath: '/workspace' }, name: 'workspace', index: 0 },
    ];
    const closeDiff = vi.fn().mockResolvedValue(undefined);

    registerNewCommands(
      context as never,
      log,
      { showDiff: vi.fn(), closeDiff } as never,
      () => [],
      vi.fn() as never,
    );

    await getRegisteredHandler(closeDiffCommand)('src/foo.ts');

    expect(joinPath).toHaveBeenCalledWith(
      { fsPath: '/workspace' },
      'src/foo.ts',
    );
    expect(closeDiff).toHaveBeenCalledWith(
      '/workspace/src/foo.ts',
      true,
      undefined,
    );
  });

  it('closeDiff keeps absolute paths unchanged', async () => {
    workspaceMock.workspaceFolders = [
      { uri: { fsPath: '/workspace' }, name: 'workspace', index: 0 },
    ];
    const closeDiff = vi.fn().mockResolvedValue(undefined);

    registerNewCommands(
      context as never,
      log,
      { showDiff: vi.fn(), closeDiff } as never,
      () => [],
      vi.fn() as never,
    );

    await getRegisteredHandler(closeDiffCommand)('/workspace/src/foo.ts');

    expect(joinPath).not.toHaveBeenCalled();
    expect(closeDiff).toHaveBeenCalledWith(
      '/workspace/src/foo.ts',
      true,
      undefined,
    );
  });

  it('showDiff keeps UNC paths absolute', async () => {
    workspaceMock.workspaceFolders = [
      { uri: { fsPath: '/workspace' }, name: 'workspace', index: 0 },
    ];

    registerNewCommands(
      context as never,
      log,
      diffManager as never,
      () => [],
      vi.fn() as never,
    );

    await getRegisteredHandler(showDiffCommand)({
      path: '\\\\server\\share\\app.ts',
      oldText: 'old',
      newText: 'new',
    });

    expect(joinPath).not.toHaveBeenCalled();
    expect(diffManager.showDiff).toHaveBeenCalledWith(
      '\\\\server\\share\\app.ts',
      'old',
      'new',
      { readOnly: false, permissionRequestId: undefined },
    );
  });

  // R3-2: every existing showDiff case leaves permissionRequestId undefined, so
  // the hop that binds a diff to a pending approval was never exercised.
  // （訳）R3-2: 既存の showDiff のケースはどれも permissionRequestId が undefined だったので、
  // 差分表示を保留中の承認（権限リクエスト）に結びつける受け渡しが一度も検証されていなかった。
  it('showDiff forwards a defined permission request id', async () => {
    workspaceMock.workspaceFolders = [
      { uri: { fsPath: '/workspace' }, name: 'workspace', index: 0 },
    ];

    registerNewCommands(
      context as never,
      log,
      diffManager as never,
      () => [],
      vi.fn() as never,
    );

    await getRegisteredHandler(showDiffCommand)({
      path: '/workspace/src/app.ts',
      oldText: 'old',
      newText: 'new',
      readOnly: true,
      permissionRequestId: 'req-42',
    });

    expect(diffManager.showDiff).toHaveBeenCalledWith(
      '/workspace/src/app.ts',
      'old',
      'new',
      { readOnly: true, permissionRequestId: 'req-42' },
    );
  });

  // R3-3: the close side of the same binding. Without the id, closeDiff would
  // close any diff for that path, including one owned by another approval.
  // （訳）R3-3: 同じ結びつけの「閉じる」側。ID が無いと closeDiff はそのパスのどの差分でも閉じてしまい、
  // 別の承認が所有している差分まで閉じてしまう。
  it('closeDiff forwards a defined permission request id', async () => {
    workspaceMock.workspaceFolders = [
      { uri: { fsPath: '/workspace' }, name: 'workspace', index: 0 },
    ];
    const closeDiff = vi.fn().mockResolvedValue(undefined);

    registerNewCommands(
      context as never,
      log,
      { showDiff: vi.fn(), closeDiff } as never,
      () => [],
      vi.fn() as never,
    );

    await getRegisteredHandler(closeDiffCommand)('src/foo.ts', 'req-42');

    expect(closeDiff).toHaveBeenCalledWith(
      '/workspace/src/foo.ts',
      true,
      'req-42',
    );
  });

  // 【補足】readOnly フラグ（差分エディタを編集不可で開く）が DiffManager へそのまま渡ることを確認する。
  it('showDiff forwards the readOnly flag', async () => {
    workspaceMock.workspaceFolders = [
      { uri: { fsPath: '/workspace' }, name: 'workspace', index: 0 },
    ];

    registerNewCommands(
      context as never,
      log,
      diffManager as never,
      () => [],
      vi.fn() as never,
    );

    await getRegisteredHandler(showDiffCommand)({
      path: '/workspace/src/app.ts',
      oldText: 'old',
      newText: 'new',
      readOnly: true,
    });

    expect(diffManager.showDiff).toHaveBeenCalledWith(
      '/workspace/src/app.ts',
      'old',
      'new',
      { readOnly: true, permissionRequestId: undefined },
    );
  });
});
