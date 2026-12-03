/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import type { Config, ExtensionMutationEvent } from '@qwen-code/qwen-code-core';
import { ExtensionFileWatcher } from './extension-file-watcher.js';
import { ExtensionRefreshState } from './extension-refresh-state.js';

// 【補足】このファイルの役割: extension-file-watcher.ts の ExtensionFileWatcher の単体テスト。
// ExtensionFileWatcher は llm.tsx で生成され、拡張機能ディレクトリ（~/.qwen/extensions）、
// 拡張ストアの state.json、link でインストールした拡張のソースを chokidar で監視する。
// 変更されたファイルの種類に応じて ExtensionRefreshState に知らせる:
//   - markExtensionsChanged()（stale）: マニフェスト、フック、有効化設定、コンテキストファイル等。
//     ユーザーに再読み込みを促す。
//   - markExtensionContentChanged()（content）: commands / skills / agents / workflows 配下。自動で読み直す。
// また別プロセスによる変更を拾うため state.json の generation（世代番号）を 30 秒ごとにポーリングし、
// CLI 自身による拡張の変更中（mutation）は通知を抑止する。
//
// 【補足】モックの意図:
// - chokidar.watch() を偽物にし、生成した監視インスタンスを mockWatchers に記録する。
//   各インスタンスの handlers['all'] を fireAllEvent() で呼べば、任意のファイルイベントを発生させられる。
// - node:fs の existsSync / readFileSync を差し替え、ファイルの有無と state.json の内容
//   （{"generation":N}）をテストから自由に変えられるようにする。
type EventHandler = (...args: unknown[]) => void;

interface MockWatcherEntry {
  target: string | string[];
  options: Record<string, unknown>;
  handlers: Record<string, EventHandler>;
  instance: {
    on: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}

const { mockWatchers, mockWatch, mockExistsSync, mockReadFileSync } =
  vi.hoisted(() => {
    const mockWatchers: MockWatcherEntry[] = [];
    const mockExistsSync = vi.fn().mockReturnValue(true);
    const mockReadFileSync = vi.fn().mockReturnValue('{"generation":1}');
    const mockWatch = vi
      .fn()
      .mockImplementation(
        (target: string | string[], options: Record<string, unknown>) => {
          const handlers: Record<string, EventHandler> = {};
          const instance = {
            on: vi
              .fn()
              .mockImplementation((event: string, handler: EventHandler) => {
                handlers[event] = handler;
                return instance;
              }),
            close: vi.fn().mockResolvedValue(undefined),
          };
          mockWatchers.push({ target, options, handlers, instance });
          return instance;
        },
      );
    return { mockWatchers, mockWatch, mockExistsSync, mockReadFileSync };
  });

vi.mock('chokidar', () => ({
  watch: mockWatch,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: mockExistsSync,
    readFileSync: mockReadFileSync,
  };
});

// 【補足】指定した拡張一覧を返すだけの最小限の Config を作る補助関数。
function configWithExtensions(extensions: unknown[]): Config {
  return {
    getExtensions: () => extensions,
    getActiveExtensions: () => extensions,
    getExtensionManager: () => ({
      addMutationListener: vi.fn(() => vi.fn()),
    }),
  } as unknown as Config;
}

// 【補足】ExtensionRefreshState の各メソッドを vi.fn() にした偽物。どのメソッドが何回呼ばれたかで
// 「stale と判定されたか / content と判定されたか」を検証する。本物の状態遷移を確かめたいテストでは
// new ExtensionRefreshState() を直接使っている。
function createRefreshState(): ExtensionRefreshState {
  return {
    markExtensionContentChanged: vi.fn(),
    markExtensionsChanged: vi.fn().mockReturnValue(true),
    needsExtensionRefresh: vi.fn().mockReturnValue(false),
    isSuppressed: vi.fn().mockReturnValue(false),
    beginSuppression: vi.fn((onSettle?: () => void) => () => onSettle?.()),
  } as unknown as ExtensionRefreshState;
}

// 【補足】watcherIndex 番目に作られた監視インスタンスに、chokidar の 'all' イベント
// （event 名: add / change / unlink / addDir / unlinkDir など）を送る。
function fireAllEvent(
  watcherIndex: number,
  event: string,
  changedPath: string,
) {
  mockWatchers[watcherIndex].handlers['all']?.(event, changedPath);
}

describe('ExtensionFileWatcher', () => {
  const extensionsDir = path.resolve('/home/user/.qwen/extensions');

  beforeEach(() => {
    vi.clearAllMocks();
    mockWatchers.length = 0;
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('{"generation":1}');
  });

  // 【補足】監視対象は「拡張ディレクトリ、拡張ストアの state.json、link 拡張のソース（絶対パスに解決）」の 3 つ。
  // ignoreInitial（開始時の既存ファイルをイベントにしない）、followSymlinks: false も確認する。
  it('watches the extensions directory and linked extension sources', () => {
    const linkedSource = path.resolve('relative-linked-extension');
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([
        {
          path: linkedSource,
          config: {},
          installMetadata: {
            type: 'link',
            source: 'relative-linked-extension',
          },
          contextFiles: [],
        },
      ]),
      extensionsDir,
      refreshState,
    );

    watcher.startWatching();

    expect(mockWatch).toHaveBeenCalledOnce();
    expect(mockWatchers[0].target).toEqual([
      extensionsDir,
      path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
      linkedSource,
    ]);
    expect(mockWatchers[0].options).toEqual(
      expect.objectContaining({
        ignoreInitial: true,
        followSymlinks: false,
      }),
    );
  });

  it('marks refresh needed for manual extension add and remove events', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'addDir', `${extensionsDir}/new-extension`);
    fireAllEvent(0, 'unlinkDir', `${extensionsDir}/old-extension`);

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(2);
  });

  it('marks refresh needed when another process commits a store generation', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(
      0,
      'change',
      path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
    );

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
      'extension store generation changed',
    );
  });

  // 【補足】ファイル監視はイベントを取りこぼすことがあるため、30 秒ごとに state.json を読み直す。
  // 偽のタイマーで 30 秒進め、世代が変わっていれば stale 通知が出ることを確認する。
  it('polls generation every 30 seconds to recover missed file events', () => {
    vi.useFakeTimers();
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      mockReadFileSync.mockReturnValue('{"generation":2}');

      vi.advanceTimersByTime(30_000);

      expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
        'extension store generation changed',
      );
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  // 【補足】CLI 自身の拡張インストール（mutation の start → end）直後は抑止期間中なので、
  // state.json の変更イベントでは通知しない。しかし次のポーリングで同じ世代変更を改めて検出し、
  // 再読み込み待ちにする（抑止で無視した変更を最終的に取りこぼさない）。
  it('retries a generation suppressed after an internal mutation', () => {
    vi.useFakeTimers();
    const refreshState = new ExtensionRefreshState();
    let mutationListener: ((event: ExtensionMutationEvent) => void) | undefined;
    const manager = {
      addMutationListener: vi.fn(
        (listener: (event: ExtensionMutationEvent) => void) => {
          mutationListener = listener;
          return vi.fn();
        },
      ),
    };
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getExtensionManager: () => manager,
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      mutationListener?.({
        id: 1,
        phase: 'start',
        operation: 'installExtension',
      });
      mutationListener?.({
        id: 1,
        phase: 'end',
        operation: 'installExtension',
      });
      mockReadFileSync.mockReturnValue('{"generation":2}');

      fireAllEvent(
        mockWatchers.length - 1,
        'change',
        path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
      );
      expect(refreshState.needsExtensionRefresh()).toBe(false);

      vi.advanceTimersByTime(30_000);

      expect(refreshState.needsExtensionRefresh()).toBe(true);
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  // 【補足】再読み込み中かつ抑止中にポーリングで見つけた世代変更は、その時点では反映されない。
  // 再読み込み完了後の次のポーリングで再度検出され、再読み込み待ちになることを確認する。
  it('retries a suppressed generation after an active reload completes', () => {
    vi.useFakeTimers();
    const refreshState = new ExtensionRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      refreshState.markExtensionsChanged('reload pending');
      refreshState.notifyExtensionsReloadStarted();
      const endSuppression = refreshState.beginSuppression();
      mockReadFileSync.mockReturnValue('{"generation":2}');

      vi.advanceTimersByTime(30_000);
      endSuppression();
      refreshState.clearExtensionsChanged();
      expect(refreshState.needsExtensionRefresh()).toBe(false);

      vi.advanceTimersByTime(30_000);

      expect(refreshState.needsExtensionRefresh()).toBe(true);
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  // 【補足】最初の読み込みが失敗しても、後で初めて読めた値は「基準値」として扱い、変更とはみなさない。
  it('establishes baseline on first successful generation read and detects subsequent changes', () => {
    vi.useFakeTimers();
    mockReadFileSync.mockImplementationOnce(() => {
      throw new Error('state unavailable');
    });
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    mockReadFileSync.mockReturnValue('{"generation":2}');

    try {
      watcher.startWatching();

      // First successful read establishes baseline (undefined→2), no change.
      //
      // 日本語
      // 最初に読み取れた世代（undefined → 2）は比較の基準になり、変更とは扱わない。
      expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();

      // A subsequent real generation change IS detected.
      //
      // 日本語
      // その後、実際に世代が変わった場合は検出する。
      mockReadFileSync.mockReturnValue('{"generation":3}');
      vi.advanceTimersByTime(30_000);

      expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
        'extension store generation changed',
      );
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  it('does not fire a change notification when the store writes its first snapshot on a fresh install', () => {
    // Fresh install: state.json does not exist yet, so baseline is undefined.
    //
    // 日本語
    // 新規インストールでは state.json がまだ存在しないため、比較の基準は undefined。
    mockReadFileSync.mockImplementationOnce(() => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    // The extension store initializes and writes generation:0.
    //
    // 日本語
    // 拡張機能ストアが初期化され、generation:0 を書き込む。
    mockReadFileSync.mockReturnValue('{"generation":0}');

    try {
      watcher.startWatching();

      // undefined→0 is baseline establishment, not a change (#7029).
      //
      // 日本語
      // undefined → 0 は比較の基準を作る処理であり、変更ではない（#7029）。
      expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
    } finally {
      watcher.stopWatching();
    }
  });

  // 【補足】ファイルイベントで既に検出した世代を記録しておき、直後のポーリングで同じ変更を二重に通知しない。
  it('records state-file event generations to avoid duplicate poll refreshes', () => {
    vi.useFakeTimers();
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      mockReadFileSync.mockReturnValue('{"generation":2}');
      fireAllEvent(
        0,
        'change',
        path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
      );
      vi.advanceTimersByTime(30_000);

      expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(1);
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  // 【補足】restartWatching() で監視を作り直しても、前回観測した世代を保持しているので、
  // 再起動中に起きた世代変更を検出できる。
  it('preserves the observed generation across internal restarts', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      mockReadFileSync.mockReturnValue('{"generation":2}');

      watcher.restartWatching();

      expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
        'extension store generation changed',
      );
    } finally {
      watcher.stopWatching();
    }
  });

  // 【補足】ファイル種別ごとの分類テスト。マニフェスト（qwen-extension.json）、hooks.json、
  // 有効化設定（extension-enablement.json）は stale（ユーザーによる再読み込みが必要）。
  it('marks stale refresh needed for inventory and hook files', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([
        {
          path: `${extensionsDir}/alpha`,
          config: {},
          installMetadata: undefined,
          contextFiles: [],
        },
      ]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', `${extensionsDir}/alpha/qwen-extension.json`);
    fireAllEvent(0, 'change', `${extensionsDir}/alpha/hooks/hooks.json`);
    fireAllEvent(0, 'change', `${extensionsDir}/extension-enablement.json`);

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(3);
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーの好み設定やマーケットプレイスの情報は、実行中の拡張の動作に影響しないので無視する。
  it('does not mark preferences or marketplace metadata as stale', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', `${extensionsDir}/extension-preferences.json`);
    fireAllEvent(0, 'change', `${extensionsDir}/marketplaces.json`);

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  // 【補足】コマンド・スキル・エージェント・ワークフローの中身の変更は content 扱いで自動反映する。
  it('auto-refreshes command, skill, agent, and workflow content changes', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'add', `${extensionsDir}/alpha/commands/run.toml`);
    fireAllEvent(0, 'unlink', `${extensionsDir}/alpha/skills/demo/SKILL.md`);
    fireAllEvent(0, 'change', `${extensionsDir}/alpha/agents/reviewer.md`);
    fireAllEvent(0, 'add', `${extensionsDir}/alpha/workflows/audit.js`);

    expect(refreshState.markExtensionContentChanged).toHaveBeenCalledTimes(4);
    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
  });

  // 【補足】マニフェストが存在しない（拡張ごと削除された等）なら、中身の変更でも stale に格上げする。
  it('treats content events as stale when the extension manifest is gone', () => {
    mockExistsSync.mockImplementation(
      (filePath: string) =>
        !filePath.endsWith(path.join('alpha', 'qwen-extension.json')),
    );
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'unlink', `${extensionsDir}/alpha/commands/run.toml`);

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledOnce();
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  // 【補足】コンテキストファイル（モデルに渡す説明文書）の追加は stale。どのファイル名を対象にするかは
  // 拡張の contextFileName 設定で決まり、未指定・空配列なら既定の QWEN.md と AGENTS.md になる。
  it.each([
    ['omitted', {}, ['QWEN.md', 'AGENTS.md']],
    ['empty array', { contextFileName: [] }, ['QWEN.md', 'AGENTS.md']],
    ['string override', { contextFileName: 'GUIDE.md' }, ['GUIDE.md']],
    ['array override', { contextFileName: ['GUIDE.md'] }, ['GUIDE.md']],
  ])(
    'marks newly added context files as stale (contextFileName: %s)',
    (_label, config, staleFiles) => {
      const extensionPath = path.join(extensionsDir, 'alpha');
      const refreshState = createRefreshState();
      const watcher = new ExtensionFileWatcher(
        configWithExtensions([
          { path: extensionPath, config, contextFiles: [] },
        ]),
        extensionsDir,
        refreshState,
      );
      try {
        watcher.startWatching();

        for (const name of ['QWEN.md', 'AGENTS.md', 'GUIDE.md']) {
          vi.mocked(refreshState.markExtensionsChanged).mockClear();
          fireAllEvent(0, 'add', path.join(extensionPath, name));
          expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(
            staleFiles.includes(name) ? 1 : 0,
          );
        }
        expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
      } finally {
        watcher.stopWatching();
      }
    },
  );

  // 【補足】link 拡張のソース側でも同じ分類が適用される（マニフェストとコンテキストファイルは stale、
  // commands は content）。
  it('marks refresh needed for linked source changes and context files', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([
        {
          path: '/tmp/linked-extension',
          config: {},
          installMetadata: { type: 'link', source: '/tmp/linked-extension' },
          contextFiles: ['/tmp/linked-extension/GEMINI.md'],
        },
      ]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', '/tmp/linked-extension/qwen-extension.json');
    fireAllEvent(0, 'change', '/tmp/linked-extension/GEMINI.md');
    fireAllEvent(0, 'change', '/tmp/linked-extension/commands/run.toml');

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(2);
    expect(refreshState.markExtensionContentChanged).toHaveBeenCalledOnce();
  });

  // 【補足】拡張の設定でフックや LSP 設定を外部ファイルとして指定した場合、そのファイル
  // （相対パスは拡張ディレクトリ基準、絶対パスはそのまま）の変更も stale として扱う。
  it('marks refresh needed for file-backed hook and LSP config changes', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([
        {
          path: `${extensionsDir}/alpha`,
          config: {
            hooks: 'config/hooks.json',
            lspServers: '/tmp/alpha-lsp.json',
          },
          installMetadata: undefined,
          contextFiles: [],
        },
      ]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', `${extensionsDir}/alpha/config/hooks.json`);
    fireAllEvent(0, 'change', '/tmp/alpha-lsp.json');

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(2);
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  // 【補足】無効化された（getActiveExtensions に含まれない）link 拡張のソースは監視対象にせず、
  // イベントが来ても無視する。
  it('does not watch inactive linked extension sources or context files', () => {
    const activeSource = path.resolve('/tmp/active-linked-extension');
    const inactiveSource = path.resolve('/tmp/inactive-linked-extension');
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [
          {
            path: activeSource,
            config: {},
            installMetadata: { type: 'link', source: activeSource },
            contextFiles: [`${activeSource}/QWEN.md`],
          },
          {
            path: inactiveSource,
            config: {},
            installMetadata: { type: 'link', source: inactiveSource },
            contextFiles: [`${inactiveSource}/QWEN.md`],
          },
        ],
        getActiveExtensions: () => [
          {
            path: activeSource,
            config: {},
            installMetadata: { type: 'link', source: activeSource },
            contextFiles: [`${activeSource}/QWEN.md`],
          },
        ],
        getExtensionManager: () => ({
          addMutationListener: vi.fn(() => vi.fn()),
        }),
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    expect(mockWatchers[0].target).toEqual([
      extensionsDir,
      path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
      activeSource,
    ]);

    fireAllEvent(0, 'change', `${inactiveSource}/QWEN.md`);
    fireAllEvent(0, 'change', `${inactiveSource}/commands/run.toml`);

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  // 【補足】README や node_modules、.DS_Store などは無視する。chokidar に渡す ignored 関数が
  // Windows 形式のパス（C:/...）でも .git や node_modules を除外することも確認する。
  it('ignores unrelated files', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', `${extensionsDir}/alpha/README.md`);
    fireAllEvent(0, 'change', `${extensionsDir}/alpha/node_modules/pkg/x.js`);
    fireAllEvent(0, 'change', `${extensionsDir}/alpha/.DS_Store`);

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();

    const ignored = mockWatchers[0].options['ignored'] as (
      filePath: string,
    ) => boolean;
    expect(ignored('C:/Users/me/.qwen/extensions/alpha/.git/config')).toBe(
      true,
    );
    expect(
      ignored('C:/Users/me/.qwen/extensions/alpha/node_modules/pkg/index.js'),
    ).toBe(true);
  });

  // 【補足】拡張ディレクトリがまだ無い場合は、親ディレクトリ（~/.qwen）を depth: 0 で監視し、
  // ディレクトリが作られるのを待つ（state.json の監視は別インスタンス）。
  it('bootstraps on the parent when the extensions directory does not exist', () => {
    mockExistsSync.mockReturnValue(false);
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );

    watcher.startWatching();

    expect(mockWatch).toHaveBeenCalledTimes(2);
    expect(mockWatchers[0].target).toEqual([
      path.resolve('/home/user/.qwen/extension-store/state.json'),
    ]);
    expect(mockWatchers[1].target).toBe(path.resolve('/home/user/.qwen'));
    expect(mockWatchers[1].options).toEqual(
      expect.objectContaining({
        ignoreInitial: true,
        followSymlinks: false,
        depth: 0,
      }),
    );
  });

  // 【補足】拡張マネージャーの変更（インストール等）が終わったら、監視対象が変わりうるので
  // 監視を作り直す（古いインスタンスを close し、新しく watch する）。
  it('restarts watching after extension manager mutations settle', () => {
    const refreshState = createRefreshState();
    let mutationListener:
      | ((event: {
          id: number;
          phase: 'start' | 'end';
          operation: string;
        }) => void)
      | undefined;
    const manager = {
      addMutationListener: vi.fn(
        (
          listener: (event: {
            id: number;
            phase: 'start' | 'end';
            operation: string;
          }) => void,
        ) => {
          mutationListener = listener;
          return vi.fn();
        },
      ),
    };
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getExtensionManager: () => manager,
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    mutationListener?.({
      id: 1,
      phase: 'start',
      operation: 'installExtension',
    });
    mutationListener?.({
      id: 1,
      phase: 'end',
      operation: 'installExtension',
    });

    expect(mockWatch).toHaveBeenCalledTimes(2);
    expect(mockWatchers[0].instance.close).toHaveBeenCalledOnce();
  });

  // 【補足】作り直す前の古い監視インスタンスから遅れて届いたイベントは無視する。
  it('ignores buffered events from stopped watchers', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();
    const oldWatcherIndex = 0;
    watcher.restartWatching();

    fireAllEvent(oldWatcherIndex, 'addDir', `${extensionsDir}/old-buffered`);

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
  });

  // 【補足】複数の変更操作が重なっても、id で start と end を対応付け、それぞれの抑止を 1 回ずつ終了する。
  it('pairs overlapping extension manager mutations by id', () => {
    const refreshState = createRefreshState();
    let mutationListener:
      | ((event: {
          id: number;
          phase: 'start' | 'end';
          operation: string;
        }) => void)
      | undefined;
    const endSuppressions = new Map<number, () => void>();
    vi.mocked(refreshState.beginSuppression).mockImplementation((onSettle) => {
      const endSuppression = vi.fn(() => onSettle?.());
      endSuppressions.set(endSuppressions.size + 1, endSuppression);
      return endSuppression;
    });
    const manager = {
      addMutationListener: vi.fn(
        (
          listener: (event: {
            id: number;
            phase: 'start' | 'end';
            operation: string;
          }) => void,
        ) => {
          mutationListener = listener;
          return vi.fn();
        },
      ),
    };
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getExtensionManager: () => manager,
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    mutationListener?.({ id: 1, phase: 'start', operation: 'enableExtension' });
    mutationListener?.({
      id: 2,
      phase: 'start',
      operation: 'disableExtension',
    });
    mutationListener?.({ id: 1, phase: 'end', operation: 'enableExtension' });
    mutationListener?.({ id: 2, phase: 'end', operation: 'disableExtension' });

    expect(endSuppressions.get(1)).toHaveBeenCalledOnce();
    expect(endSuppressions.get(2)).toHaveBeenCalledOnce();
  });

  // 【補足】変更操作の途中で監視を止めた場合も、開始済みの抑止を終了させる（抑止が残りっぱなしになると
  // 以降の通知がすべて無視されてしまうため）。
  it('ends pending mutation suppressions when watching stops', () => {
    const refreshState = createRefreshState();
    const endSuppression = vi.fn();
    vi.mocked(refreshState.beginSuppression).mockReturnValue(endSuppression);
    let mutationListener:
      | ((event: {
          id: number;
          phase: 'start' | 'end';
          operation: string;
        }) => void)
      | undefined;
    const manager = {
      addMutationListener: vi.fn(
        (
          listener: (event: {
            id: number;
            phase: 'start' | 'end';
            operation: string;
          }) => void,
        ) => {
          mutationListener = listener;
          return vi.fn();
        },
      ),
    };
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getExtensionManager: () => manager,
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    mutationListener?.({
      id: 1,
      phase: 'start',
      operation: 'installExtension',
    });
    watcher.stopWatching();

    expect(endSuppression).toHaveBeenCalledOnce();
  });
});
