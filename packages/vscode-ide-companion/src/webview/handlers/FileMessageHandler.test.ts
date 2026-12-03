/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QwenAgentManager } from '../../services/qwenAgentManager.js';
import type { ConversationStore } from '../../services/conversationStore.js';
import { FileMessageHandler } from './FileMessageHandler.js';
import { registerNewCommands } from '../../commands/index.js';
import * as vscode from 'vscode';

// 【補足】このファイルの役割: FileMessageHandler（handlers/FileMessageHandler.ts）の単体テスト。
// FileMessageHandler は Webview（チャット画面）からのファイル操作系メッセージを処理する:
//   - 'getWorkspaceFiles': 入力欄で `@` を打ったときのファイル候補一覧を返す
//   - 'openFile': 回答中のファイルパス（path:行:列）をクリックしたときにエディターで開く
//   - 'createAndOpenTempFile': 内容を読み取り専用の仮想ファイルとして開く
//   - 'openDiff' / 'closeDiff': AI の変更差分を VS Code の diff 画面で開閉する
// 【補足】モックの構成:
//   - shouldIgnoreFileMock / fileSearchMock: packages/core の FileDiscoveryService（.gitignore 判定）と
//     FileSearchFactory（あいまい検索）の差し替え先。呼ばれ方と返り値をテストごとに制御する
//   - vscodeMock: 'vscode' モジュールの代用品。Uri / Position / Selection / Range は本物と同じ形の最小クラスで、
//     Position は本物同様に負の値で例外を投げる（行・列の 0 未満を検出するため）
// どれも vi.mock() のファクトリーから参照するので vi.hoisted() で巻き上げて先に作っている。
const shouldIgnoreFileMock = vi.hoisted(() => vi.fn());
const fileSearchMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  search: vi.fn(),
}));

const vscodeMock = vi.hoisted(() => {
  class Uri {
    fsPath: string;
    constructor(fsPath: string) {
      this.fsPath = fsPath;
    }
    static file(fsPath: string) {
      return new Uri(fsPath);
    }
    static joinPath(base: Uri, ...pathSegments: string[]) {
      return new Uri(`${base.fsPath}/${pathSegments.join('/')}`);
    }
  }

  class Position {
    line: number;
    character: number;
    constructor(line: number, character: number) {
      if (line < 0 || character < 0) {
        throw new Error('Position line and character must be non-negative');
      }
      this.line = line;
      this.character = character;
    }
  }

  class Selection {
    anchor: Position;
    active: Position;
    constructor(anchor: Position, active: Position) {
      this.anchor = anchor;
      this.active = active;
    }
  }

  class Range {
    start: Position;
    end: Position;
    constructor(start: Position, end: Position) {
      this.start = start;
      this.end = end;
    }
  }

  return {
    Uri,
    Position,
    Selection,
    Range,
    TextEditorRevealType: { InCenter: 2 },
    ViewColumn: { Active: -1, One: 1, Two: 2, Three: 3, Beside: -2 },
    workspace: {
      findFiles: vi.fn(),
      getWorkspaceFolder: vi.fn(),
      asRelativePath: vi.fn(),
      openTextDocument: vi.fn(),
      workspaceFolders: [] as vscode.WorkspaceFolder[],
      createFileSystemWatcher: vi.fn(() => ({
        onDidCreate: vi.fn(),
        onDidDelete: vi.fn(),
        onDidChange: vi.fn(),
        dispose: vi.fn(),
      })),
      onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
    },
    window: {
      activeTextEditor: undefined,
      showTextDocument: vi.fn(),
      showErrorMessage: vi.fn(),
      tabGroups: {
        all: [] as Array<{
          tabs: Array<{ input: unknown }>;
          viewColumn: number;
        }>,
      },
    },
    commands: {
      registerCommand: vi.fn(),
      executeCommand: vi.fn(),
    },
  };
});

// 【補足】@qwen-code/qwen-code-core は importOriginal で本物を読み込んだうえで、ファイル探索まわりだけを差し替える
// （部分モック）。crawlCache.clear も、実際のキャッシュに触らないよう空の関数にしている。
vi.mock('vscode', () => vscodeMock);
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    FileDiscoveryService: class {
      shouldIgnoreFile(filePath: string, options?: unknown) {
        return shouldIgnoreFileMock(filePath, options);
      }
    },
    FileSearchFactory: {
      create: () => fileSearchMock,
    },
    crawlCache: {
      ...actual.crawlCache,
      clear: vi.fn(),
    },
  };
});

// 【補足】ReadonlyFileSystemProvider（メモリ上の内容を独自 URI スキームで見せる仮想ファイルシステム）のモック。
// createAndOpenTempFile のテストで、ディスクに書かずに URI を作る部分をこれで差し替える。
const readonlyProviderMock = vi.hoisted(() => ({
  createUri: vi.fn(),
  setContent: vi.fn(),
  getInstance: vi.fn(),
}));
vi.mock('../../services/readonlyFileSystemProvider.js', () => ({
  ReadonlyFileSystemProvider: readonlyProviderMock,
}));

describe('FileMessageHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】検索語（query）がある場合は、core のあいまい検索（fuzzy search）で最大 50 件を探し、
  // 結果を 'workspaceFiles' メッセージで返すことを検証する。requestId と query がそのまま返ることも確認する。
  // requestId は Webview 側が「どの要求への応答か」を照合し、古い応答で候補を上書きしないために使う。
  it('searches files using fuzzy search when query is provided', async () => {
    const rootPath = '/workspace';

    vscodeMock.workspace.workspaceFolders = [
      { uri: vscode.Uri.file(rootPath), name: 'workspace', index: 0 },
    ];

    fileSearchMock.initialize.mockResolvedValue(undefined);
    fileSearchMock.search.mockResolvedValue([
      'src/test.txt',
      'docs/readme.txt',
    ]);

    const sendToWebView = vi.fn();
    const handler = new FileMessageHandler(
      {} as QwenAgentManager,
      {} as ConversationStore,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'getWorkspaceFiles',
      data: { query: 'txt', requestId: 7 },
    });

    expect(fileSearchMock.search).toHaveBeenCalledWith('txt', {
      maxResults: 50,
    });

    expect(sendToWebView).toHaveBeenCalledTimes(1);
    const payload = sendToWebView.mock.calls[0]?.[0] as {
      type: string;
      data: {
        files: Array<{ path: string }>;
        query?: string;
        requestId?: number;
      };
    };

    expect(payload.type).toBe('workspaceFiles');
    expect(payload.data.requestId).toBe(7);
    expect(payload.data.query).toBe('txt');
    expect(payload.data.files).toHaveLength(2);
  });

  // 【補足】検索語なし（`@` を打った直後）の場合は、VS Code の findFiles で .git / node_modules を除いた
  // ファイルを最大 20 件取得し、.gitignore 対象（ここでは 'ignored' を含むパス）を除外することを検証する。
  // shouldIgnoreFile は .gitignore を尊重し、.qwenignore は見ない設定で呼ばれることも確認する。
  it('filters ignored paths in non-query mode', async () => {
    const rootPath = '/workspace';
    const allowedPath = `${rootPath}/allowed.txt`;
    const ignoredPath = `${rootPath}/ignored.log`;

    const allowedUri = vscode.Uri.file(allowedPath);
    const ignoredUri = vscode.Uri.file(ignoredPath);

    vscodeMock.workspace.workspaceFolders = [];
    vscodeMock.workspace.findFiles.mockResolvedValue([allowedUri, ignoredUri]);
    vscodeMock.workspace.getWorkspaceFolder.mockImplementation(() => ({
      uri: vscode.Uri.file(rootPath),
    }));
    vscodeMock.workspace.asRelativePath.mockImplementation((uri: vscode.Uri) =>
      uri.fsPath.replace(`${rootPath}/`, ''),
    );

    shouldIgnoreFileMock.mockImplementation((filePath: string) =>
      filePath.includes('ignored'),
    );

    const sendToWebView = vi.fn();
    const handler = new FileMessageHandler(
      {} as QwenAgentManager,
      {} as ConversationStore,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'getWorkspaceFiles',
      data: { requestId: 7 },
    });

    expect(vscodeMock.workspace.findFiles).toHaveBeenCalledWith(
      '**/*',
      '**/{.git,node_modules}/**',
      20,
    );
    expect(shouldIgnoreFileMock).toHaveBeenCalledWith(ignoredPath, {
      respectGitIgnore: true,
      respectQwenIgnore: false,
    });

    const payload = sendToWebView.mock.calls[
      sendToWebView.mock.calls.length - 1
    ]?.[0] as {
      type: string;
      data: {
        files: Array<{ path: string }>;
        query?: string;
        requestId?: number;
      };
    };

    expect(payload.type).toBe('workspaceFiles');
    expect(payload.data.requestId).toBe(7);
  });

  // 【補足】相対パス 'src/app.ts' がワークスペースのルート（/workspace）を基準に絶対パスへ解決されて開かれること。
  it('openFile resolves relative paths against the workspace', async () => {
    vscodeMock.workspace.workspaceFolders = [
      { uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0 },
    ];
    vscodeMock.workspace.openTextDocument.mockResolvedValue({
      uri: vscode.Uri.file('/workspace/src/app.ts'),
    });
    vscodeMock.window.showTextDocument.mockResolvedValue({});

    const handler = new FileMessageHandler(
      {} as QwenAgentManager,
      {} as ConversationStore,
      null,
      vi.fn(),
    );

    await handler.handle({
      type: 'openFile',
      data: { path: 'src/app.ts' },
    });

    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: '/workspace/src/app.ts' }),
    );
  });

  // 【補足】Windows の UNC パス（\\server\share\… 形式のネットワーク共有パス）を相対パスと誤認して
  // ワークスペースと連結せず、そのまま絶対パスとして開くこと。
  // テストコード中の文字列リテラルでは、バックスラッシュをエスケープして二重に書いている。
  it('openFile keeps UNC paths absolute', async () => {
    vscodeMock.workspace.workspaceFolders = [
      { uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0 },
    ];
    vscodeMock.workspace.openTextDocument.mockResolvedValue({
      uri: vscode.Uri.file('\\\\server\\share\\app.ts'),
    });
    vscodeMock.window.showTextDocument.mockResolvedValue({});

    const handler = new FileMessageHandler(
      {} as QwenAgentManager,
      {} as ConversationStore,
      null,
      vi.fn(),
    );

    await handler.handle({
      type: 'openFile',
      data: { path: '\\\\server\\share\\app.ts' },
    });

    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: '\\\\server\\share\\app.ts' }),
    );
  });

  // 【補足】'src/app.ts:0:0' のように行・列が 0 で指定された場合、人間向けの 1 始まりから 1 を引くと -1 になり、
  // vscode.Position が例外を投げてしまう。そうならずに 0 に丸めてファイル先頭を選択・表示することを検証する
  // （エラーダイアログを出さず、選択位置とスクロール位置がともに (0,0) になる）。
  it('openFile clamps zero line and column values to the file start', async () => {
    vscodeMock.workspace.workspaceFolders = [
      { uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0 },
    ];
    vscodeMock.workspace.openTextDocument.mockResolvedValue({
      uri: vscode.Uri.file('/workspace/src/app.ts'),
    });
    const editor = { selection: undefined, revealRange: vi.fn() };
    vscodeMock.window.showTextDocument.mockResolvedValue(editor);

    const handler = new FileMessageHandler(
      {} as QwenAgentManager,
      {} as ConversationStore,
      null,
      vi.fn(),
    );

    await handler.handle({
      type: 'openFile',
      data: { path: 'src/app.ts:0:0' },
    });

    expect(vscodeMock.window.showErrorMessage).not.toHaveBeenCalled();
    expect(editor.selection).toMatchObject({
      anchor: { line: 0, character: 0 },
      active: { line: 0, character: 0 },
    });
    expect(editor.revealRange).toHaveBeenCalledWith(
      expect.objectContaining({
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 },
      }),
      vscodeMock.TextEditorRevealType.InCenter,
    );
  });

  // 【補足】一時ファイルをどのエディターグループ（画面の分割領域）に開くかのテスト群。
  // チャットの Webview タブがあるグループを基準に、左隣 → 右隣 → アクティブなグループの優先順で選ぶ。
  // チャット画面そのものを覆い隠さないための工夫。tabGroups.all を書き換えてグループ配置を再現する。
  describe('createAndOpenTempFile viewColumn selection', () => {
    const chatViewType = 'mainThreadWebview-qwenCode.chat';

    beforeEach(() => {
      vi.clearAllMocks();
      readonlyProviderMock.getInstance.mockReturnValue(readonlyProviderMock);
      readonlyProviderMock.createUri.mockReturnValue(
        vscodeMock.Uri.file('/tmp/temp.txt'),
      );
      readonlyProviderMock.setContent.mockReturnValue(undefined);
      vscodeMock.workspace.openTextDocument.mockResolvedValue({
        uri: vscodeMock.Uri.file('/tmp/temp.txt'),
      });
      vscodeMock.window.showTextDocument.mockResolvedValue(undefined);
      // ensure the existing-tab search finds nothing
      // 既存タブの検索で何も見つからないようにする
      // 【補足】同じ内容のタブが既にあればそれにフォーカスするだけになるため、毎回「新規に開く」経路を通す。
      vscodeMock.window.tabGroups.all = [];
    });

    // 【補足】チャット Webview のタブ（viewType で識別）と通常のタブを作るヘルパー。
    function chatTab() {
      return { input: { viewType: chatViewType as unknown } };
    }

    function regularTab() {
      return { input: { viewType: 'default' as unknown } };
    }

    // 【補足】チャットが 2 列目にあり 1 列目が存在する → 左隣の 1 列目に開く。
    // `as never` はテスト用に型チェックを外すキャスト（'createAndOpenTempFile' の型定義に合わせないため）。
    it('opens in left group when chat webview has a left neighbor', async () => {
      vscodeMock.window.tabGroups.all = [
        { tabs: [regularTab()], viewColumn: 1 },
        { tabs: [chatTab()], viewColumn: 2 },
      ];

      const sendToWebView = vi.fn();
      const handler = new FileMessageHandler(
        {} as QwenAgentManager,
        {} as ConversationStore,
        null,
        sendToWebView,
      );

      await handler.handle({
        type: 'createAndOpenTempFile' as never,
        data: { content: 'hello', fileName: 'test.txt' },
      });

      expect(vscodeMock.window.showTextDocument).toHaveBeenCalledTimes(1);
      const options = vscodeMock.window.showTextDocument.mock.calls[0]?.[1] as {
        viewColumn: number;
      };
      expect(options.viewColumn).toBe(1);
    });

    // 【補足】チャットが 1 列目で左隣が無く、右隣（2 列目）がある → 右隣に開く。
    it('opens in right group when no left neighbor but right exists', async () => {
      vscodeMock.window.tabGroups.all = [
        { tabs: [chatTab()], viewColumn: 1 },
        { tabs: [regularTab()], viewColumn: 2 },
      ];

      const sendToWebView = vi.fn();
      const handler = new FileMessageHandler(
        {} as QwenAgentManager,
        {} as ConversationStore,
        null,
        sendToWebView,
      );

      await handler.handle({
        type: 'createAndOpenTempFile' as never,
        data: { content: 'hello', fileName: 'test.txt' },
      });

      expect(vscodeMock.window.showTextDocument).toHaveBeenCalledTimes(1);
      const options = vscodeMock.window.showTextDocument.mock.calls[0]?.[1] as {
        viewColumn: number;
      };
      expect(options.viewColumn).toBe(2);
    });

    // 【補足】グループがチャットの 1 つだけ → ViewColumn.Active（現在アクティブなグループ）にフォールバックする。
    it('falls back to the active group when neither neighbor exists', async () => {
      vscodeMock.window.tabGroups.all = [{ tabs: [chatTab()], viewColumn: 1 }];

      const sendToWebView = vi.fn();
      const handler = new FileMessageHandler(
        {} as QwenAgentManager,
        {} as ConversationStore,
        null,
        sendToWebView,
      );

      await handler.handle({
        type: 'createAndOpenTempFile' as never,
        data: { content: 'hello', fileName: 'test.txt' },
      });

      expect(vscodeMock.window.showTextDocument).toHaveBeenCalledTimes(1);
      const options = vscodeMock.window.showTextDocument.mock.calls[0]?.[1] as {
        viewColumn: number;
      };
      expect(options.viewColumn).toBe(vscodeMock.ViewColumn.Active);
    });
  });

  // 【補足】'closeDiff' で渡された相対パスがワークスペース基準の絶対パスに解決されてから、
  // DiffManager.closeDiff に渡ることを検証する。ハンドラーは VS Code コマンド（qwenCode.closeDiff）経由で
  // diff を閉じるので、次のようにコマンドの仕組みごと再現している:
  //   1. registerCommand のモックで、登録されたコマンド関数を Map に保存する
  //   2. executeCommand のモックで、Map から関数を取り出して実行する
  //   3. 本物の registerNewCommands() を呼び、closeDiff だけを spy にした DiffManager を渡して登録させる
  // こうすることで「ハンドラー → コマンド → DiffManager」の連携全体を通して検証できる。
  it('closeDiff resolves workspace-relative paths before closing the diff', async () => {
    vscodeMock.workspace.workspaceFolders = [
      { uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0 },
    ];
    const registeredCommands = new Map<
      string,
      (...args: unknown[]) => unknown
    >();
    vscodeMock.commands.registerCommand.mockImplementation(
      (id: string, handler: (...args: unknown[]) => unknown) => {
        registeredCommands.set(id, handler);
        return { dispose: vi.fn() };
      },
    );
    vscodeMock.commands.executeCommand.mockImplementation(
      async (id: string, ...args: unknown[]) =>
        registeredCommands.get(id)?.(...args),
    );
    const closeDiff = vi.fn().mockResolvedValue(undefined);
    registerNewCommands(
      { subscriptions: [] } as never,
      vi.fn(),
      { showDiff: vi.fn(), closeDiff } as never,
      () => [],
      vi.fn() as never,
    );

    const handler = new FileMessageHandler(
      {} as QwenAgentManager,
      {} as ConversationStore,
      null,
      vi.fn(),
    );

    await handler.handle({
      type: 'closeDiff',
      data: { path: 'src/foo.ts' },
    });

    expect(closeDiff).toHaveBeenCalledWith(
      '/workspace/src/foo.ts',
      true,
      undefined,
    );
  });

  // 【補足】'openDiff' の source が 'web-shell' なら読み取り専用（readOnly: true）で diff を開き、
  // それ以外（source なし）なら編集可能（readOnly: false）で開くことを検証する。
  // コマンド登録の再現方法は上の closeDiff のテストと同じ。
  it('maps the web-shell diff source to the readOnly showDiff option', async () => {
    vscodeMock.workspace.workspaceFolders = [
      { uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0 },
    ];
    const registeredCommands = new Map<
      string,
      (...args: unknown[]) => unknown
    >();
    vscodeMock.commands.registerCommand.mockImplementation(
      (id: string, handler: (...args: unknown[]) => unknown) => {
        registeredCommands.set(id, handler);
        return { dispose: vi.fn() };
      },
    );
    vscodeMock.commands.executeCommand.mockImplementation(
      async (id: string, ...args: unknown[]) =>
        registeredCommands.get(id)?.(...args),
    );
    const showDiff = vi.fn().mockResolvedValue(undefined);
    registerNewCommands(
      { subscriptions: [] } as never,
      vi.fn(),
      { showDiff, closeDiff: vi.fn() } as never,
      () => [],
      vi.fn() as never,
    );

    const handler = new FileMessageHandler(
      {} as QwenAgentManager,
      {} as ConversationStore,
      null,
      vi.fn(),
    );

    // Permission diffs from the web shell cannot round-trip edited content
    // to the daemon, so they must be opened read-only.
    // Web Shell からの権限確認用の diff は、編集した内容をデーモンへ戻す手段がないので、
    // 読み取り専用で開かなければならない。
    await handler.handle({
      type: 'openDiff',
      data: {
        path: 'src/foo.ts',
        oldText: 'old',
        newText: 'new',
        source: 'web-shell',
      },
    });

    expect(showDiff).toHaveBeenCalledWith(
      '/workspace/src/foo.ts',
      'old',
      'new',
      {
        readOnly: true,
      },
    );

    showDiff.mockClear();

    // Any other source keeps the writable-in-session behavior.
    // それ以外の source では、セッション内で編集可能という従来の動作を保つ。
    await handler.handle({
      type: 'openDiff',
      data: { path: 'src/foo.ts', oldText: 'old', newText: 'new' },
    });

    expect(showDiff).toHaveBeenCalledWith(
      '/workspace/src/foo.ts',
      'old',
      'new',
      {
        readOnly: false,
      },
    );
  });
});
