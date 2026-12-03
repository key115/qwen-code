/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { SettingsWatcher } from './settingsWatcher.js';
import {
  SettingScope,
  type LoadedSettings,
  type SettingsFile,
  type Settings,
} from './settings.js';
import type { SettingsChangeEvent } from './settingsWatcher.js';

// 【補足】このファイルの役割: SettingsWatcher（settingsWatcher.ts）の単体テスト。
// SettingsWatcher は CLI 実行中に settings.json（ユーザー: ~/.qwen、ワークスペース: <project>/.qwen）を
// chokidar（Node.js のファイル監視ライブラリ）で監視し、外部から編集されたら再読み込みして
// リスナーに変更イベントを通知する（ホットリロード）。llm.tsx の起動処理で new SettingsWatcher(settings) される。
// 処理の流れ:
//   1. chokidar の 'all' イベントで settings.json の変更を受け取る（.tmp や無関係ファイルは無視）
//   2. デバウンス（debounce: 短時間の連続イベントを 1 回にまとめる。DEBOUNCE_MS = 300ms）
//   3. reloadScopeFromDisk() で再読み込みし、前後の設定を比較（semantic diff）
//   4. 実際に変わったキーがあり、かつ再起動不要（requiresRestart: false）のキーを含む場合だけ通知
// テストでは chokidar・node:fs・ロガーをモックし、イベントを手動で発火させ（fireAllEvent）、
// vi.useFakeTimers() で時間を進めてデバウンスを再現する。実ファイルは一切使わない。

type EventHandler = (...args: unknown[]) => void;

interface MockWatcherEntry {
  dir: string;
  handlers: Record<string, EventHandler>;
  instance: {
    on: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}

// 【補足】vi.hoisted() 内で作った値は、ファイル先頭へ巻き上げられる vi.mock() のファクトリからも参照できる。
// mockWatch は chokidar.watch の偽物で、呼ばれるたびに監視対象ディレクトリと登録されたイベントハンドラーを
// mockWatchers 配列に記録する。テストは mockWatchers[i].handlers['all'] を直接呼んでファイル変更を模擬する。
// on() が instance 自身を返すのは、chokidar の watch(...).on(...).on(...) というメソッドチェーンに合わせるため。
const { mockWatchers, mockExistsSync, mockMkdirSync, mockWatch } = vi.hoisted(
  () => {
    const mockWatchers: MockWatcherEntry[] = [];
    const mockExistsSync = vi.fn().mockReturnValue(true);
    const mockMkdirSync = vi.fn();

    const mockWatch = vi.fn().mockImplementation((dir: string) => {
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
      mockWatchers.push({ dir, handlers, instance });
      return instance;
    });

    return { mockWatchers, mockExistsSync, mockMkdirSync, mockWatch };
  },
);
const { mockDebugWarn } = vi.hoisted(() => ({
  mockDebugWarn: vi.fn(),
}));

// 【補足】core のロガーだけ差し替え、warn の呼び出しを mockDebugWarn で検証できるようにする（他の export は本物のまま）。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: () => ({
      isEnabled: () => true,
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockDebugWarn,
      error: vi.fn(),
    }),
  };
});

vi.mock('chokidar', () => ({
  watch: mockWatch,
}));

// 【補足】existsSync（.qwen ディレクトリの有無）と mkdirSync（ディレクトリを勝手に作らないことの確認）だけ差し替える。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: mockExistsSync,
    mkdirSync: mockMkdirSync,
  };
});

function s(obj: Record<string, unknown>): Settings {
  return obj as unknown as Settings;
}

function makeSettingsFile(overrides: Partial<SettingsFile> = {}): SettingsFile {
  return {
    settings: {},
    originalSettings: {},
    path: '/home/user/.qwen/settings.json',
    rawJson: '{}',
    ...overrides,
  };
}

// 【補足】LoadedSettings のスタブ。user と workspace の SettingsFile を持ち、reloadScopeFromDisk は vi.fn() なので、
// 各テストが mockImplementation で「再読み込み後にメモリ上の設定がどう変わるか」を自由に設定できる。
// workspaceSettingsActive が false のとき（未信頼ワークスペースなど）はワークスペース側を監視しない。
function makeLoadedSettings(
  overrides: {
    user?: Partial<SettingsFile>;
    workspace?: Partial<SettingsFile>;
    workspaceSettingsActive?: boolean;
  } = {},
): LoadedSettings {
  const user = makeSettingsFile({
    path: '/home/user/.qwen/settings.json',
    ...overrides.user,
  });
  const workspace = makeSettingsFile({
    path: '/project/.qwen/settings.json',
    ...overrides.workspace,
  });
  return {
    user,
    workspace,
    forScope: vi.fn((scope: SettingScope) => {
      if (scope === SettingScope.User) return user;
      return workspace;
    }),
    reloadScopeFromDisk: vi.fn(),
    merged: {},
    workspaceSettingsActive: overrides.workspaceSettingsActive ?? true,
  } as unknown as LoadedSettings;
}

// 【補足】watcherIndex 番目に作られたウォッチャーの 'all' ハンドラーを呼び、chokidar からのイベント
// （'change' / 'add' / 'unlink' / 'addDir' / 'unlinkDir' など）を模擬する。通常は 0 がユーザー、1 がワークスペース。
function fireAllEvent(
  watcherIndex: number,
  event: string,
  changedPath: string,
) {
  const entry = mockWatchers[watcherIndex];
  entry.handlers['all']?.(event, changedPath);
}

describe('SettingsWatcher', () => {
  let settings: LoadedSettings;
  let watcher: SettingsWatcher;

  beforeEach(() => {
    vi.useFakeTimers();
    mockWatchers.length = 0;
    mockExistsSync.mockReturnValue(true);
    mockMkdirSync.mockReset();
    mockWatch.mockClear();
    mockDebugWarn.mockClear();
    settings = makeLoadedSettings();
    watcher = new SettingsWatcher(settings);
  });

  afterEach(() => {
    watcher.stopWatching();
    vi.useRealTimers();
  });

  // 【補足】監視の開始・停止、監視対象ディレクトリ、ignored フィルターの設定内容を検証する。
  describe('lifecycle', () => {
    // 【補足】macOS ではプロセス終了時にネイティブのファイル監視（FSEvents）を close() すると問題が起きる【推測】ため、
    // prepareFileWatchersForProcessExit() 後の停止では close() を呼ばずにリスナーだけ外すことを確認する。
    // 'error' リスナーは残す（終了間際のエラーで未処理例外にならないように）。
    // vi.resetModules() で core のクリーンアップ状態を新しく読み込み直し、他のテストへ影響させない。
    it('detaches settings events without native close during macOS process exit', async () => {
      vi.resetModules();
      const { SettingsWatcher: FreshSettingsWatcher } = await import(
        './settingsWatcher.js'
      );
      const { prepareFileWatchersForProcessExit } = await import(
        '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js'
      );
      const platform = process.platform;
      const nativeWatcher = Object.assign(new EventEmitter(), {
        close: vi.fn().mockResolvedValue(undefined),
      });
      mockWatch.mockReturnValueOnce(nativeWatcher);
      const freshWatcher = new FreshSettingsWatcher(
        makeLoadedSettings({ workspaceSettingsActive: false }),
      );
      try {
        freshWatcher.startWatching();
        expect(nativeWatcher.listenerCount('all')).toBe(1);
        expect(nativeWatcher.listenerCount('error')).toBe(1);
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        prepareFileWatchersForProcessExit();

        freshWatcher.stopWatching();

        expect(nativeWatcher.close).not.toHaveBeenCalled();
        expect(nativeWatcher.listenerCount('all')).toBe(0);
        expect(nativeWatcher.listenerCount('error')).toBe(1);
      } finally {
        freshWatcher.stopWatching();
        Object.defineProperty(process, 'platform', { value: platform });
        vi.resetModules();
      }
    });

    it('should create chokidar watchers for user and workspace directories', () => {
      watcher.startWatching();

      expect(mockWatch).toHaveBeenCalledTimes(2);
      expect(mockWatch).toHaveBeenCalledWith(
        '/home/user/.qwen',
        expect.objectContaining({ ignoreInitial: true, depth: 0 }),
      );
      expect(mockWatch).toHaveBeenCalledWith(
        '/project/.qwen',
        expect.objectContaining({ ignoreInitial: true, depth: 0 }),
      );
    });

    it('should skip workspace watcher when workspace settings are inactive', () => {
      const inactiveSettings = makeLoadedSettings({
        workspaceSettingsActive: false,
      });
      const inactiveWatcher = new SettingsWatcher(inactiveSettings);

      inactiveWatcher.startWatching();

      expect(mockWatch).toHaveBeenCalledTimes(1);
      expect(mockWatch).toHaveBeenCalledWith(
        '/home/user/.qwen',
        expect.objectContaining({ ignoreInitial: true, depth: 0 }),
      );

      inactiveWatcher.stopWatching();
    });

    it('should watch active workspace even when settings file does not exist', () => {
      const noWorkspaceFileSettings = makeLoadedSettings({
        workspace: { rawJson: undefined, settings: {} },
        workspaceSettingsActive: true,
      });
      const noWorkspaceFileWatcher = new SettingsWatcher(
        noWorkspaceFileSettings,
      );

      noWorkspaceFileWatcher.startWatching();

      expect(mockWatch).toHaveBeenCalledTimes(2);
      expect(mockWatch).toHaveBeenCalledWith(
        '/project/.qwen',
        expect.objectContaining({ ignoreInitial: true, depth: 0 }),
      );

      noWorkspaceFileWatcher.stopWatching();
    });

    it('should be idempotent on double start', () => {
      watcher.startWatching();
      watcher.startWatching();

      expect(mockWatch).toHaveBeenCalledTimes(2);
    });

    it('should close all watchers on stop', () => {
      watcher.startWatching();
      watcher.stopWatching();

      expect(mockWatchers[0].instance.close).toHaveBeenCalled();
      expect(mockWatchers[1].instance.close).toHaveBeenCalled();
    });

    it('should be idempotent on double stop', () => {
      watcher.startWatching();
      watcher.stopWatching();
      watcher.stopWatching();

      expect(mockWatchers[0].instance.close).toHaveBeenCalledTimes(1);
    });

    it('should never create missing directories', () => {
      mockExistsSync.mockReturnValue(false);
      watcher.startWatching();

      expect(mockMkdirSync).not.toHaveBeenCalled();
    });

    it('should register error handler on each watcher', () => {
      watcher.startWatching();

      expect(mockWatchers[0].instance.on).toHaveBeenCalledWith(
        'error',
        expect.any(Function),
      );
    });

    // 【補足】ignored は chokidar に渡す除外判定関数（true を返したパスは監視しない）。
    // .qwen 内の sessions など無関係なファイルや、保存時の一時ディレクトリ（.write-private）まで監視すると
    // 無駄なイベントやファイルハンドル消費が発生するため、settings.json とその親ディレクトリだけを許可する。
    it('watches only the settings file and its parent directory', () => {
      watcher.startWatching();

      const ignored = mockWatch.mock.calls[0][1].ignored as (
        filePath: string,
      ) => boolean;
      expect(ignored('/home/user/.qwen')).toBe(false);
      expect(ignored('/home/user/.qwen/settings.json')).toBe(false);
      for (const unrelated of [
        'installation_id',
        'output-language.md',
        'sessions',
        'sessions/settings.json',
        'settings.json.write-private',
      ]) {
        expect(ignored(`/home/user/.qwen/${unrelated}`)).toBe(true);
      }
    });

    it('normalizes the configured target path before filtering', () => {
      const customPath = path.normalize('/custom/config/preferences.json');
      const customWatcher = new SettingsWatcher(
        makeLoadedSettings({
          user: { path: customPath },
          workspaceSettingsActive: false,
        }),
      );
      customWatcher.startWatching();
      const ignored = mockWatch.mock.calls[0][1].ignored as (
        filePath: string,
      ) => boolean;
      expect(ignored('/custom/config')).toBe(false);
      expect(ignored('/custom/config/preferences.json')).toBe(false);
      expect(ignored('/custom/config/settings.json')).toBe(true);
      customWatcher.stopWatching();
    });

    it('should pass ignored filter that rejects special file types', () => {
      watcher.startWatching();

      const watchCall = mockWatch.mock.calls[0] as [
        string,
        {
          ignored: (
            p: string,
            s?: { isFile(): boolean; isDirectory(): boolean },
          ) => boolean;
        },
      ];
      const ignoredFn = watchCall[1].ignored;

      expect(
        ignoredFn('/home/user/.qwen/settings.json', {
          isFile: () => true,
          isDirectory: () => false,
        }),
      ).toBe(false);
      expect(
        ignoredFn('/home/user/.qwen/settings.json', {
          isFile: () => false,
          isDirectory: () => false,
        }),
      ).toBe(true);
    });
  });

  // 【補足】イベントのパスが settings.json そのものの場合だけ再読み込みすること（エディタやアトミック書き込みが作る
  // .tmp / .orig などの一時ファイルでは反応しない）を確認する。
  describe('path filtering', () => {
    it('should trigger refresh only for settings.json basename', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          settings.forScope(scope).settings = s({ ui: { theme: 'dark' } });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(settings.reloadScopeFromDisk).toHaveBeenCalledWith(
        SettingScope.User,
      );
      expect(listener).toHaveBeenCalled();
    });

    it('should ignore .tmp files', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json.tmp');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(settings.reloadScopeFromDisk).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    });

    it('should ignore .orig files', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json.orig');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(settings.reloadScopeFromDisk).not.toHaveBeenCalled();
    });

    it('should ignore unrelated files in the same directory', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      fireAllEvent(0, 'change', '/home/user/.qwen/other-file.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(settings.reloadScopeFromDisk).not.toHaveBeenCalled();
    });
  });

  // 【補足】vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10) で偽タイマーを進め、デバウンス期間の経過を再現する。
  // エディタの保存は短時間に複数イベントを出すことがあるため、まとめて 1 回だけ再読み込みする。
  describe('debouncing', () => {
    it('should coalesce multiple rapid events into one reload', async () => {
      watcher.startWatching();

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          settings.forScope(scope).settings = s({ count: 1 });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');

      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(settings.reloadScopeFromDisk).toHaveBeenCalledTimes(1);
    });

    it('should batch changes from different scopes in one debounce window', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          settings.forScope(scope).settings = s({
            scope: scope.toString(),
          });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      fireAllEvent(1, 'change', '/project/.qwen/settings.json');

      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(settings.reloadScopeFromDisk).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledTimes(1);
      const events: SettingsChangeEvent[] = listener.mock.calls[0][0];
      expect(events).toHaveLength(2);
    });
  });

  // 【補足】ファイルイベントが来ても、再読み込み前後で設定の中身（解決後の値）が同じなら通知しない。
  // CLI 自身の setValue() による保存は、先にメモリを書き換えてからディスクに書くため、差分ゼロとなり自然に抑制される。
  describe('semantic diff', () => {
    it('should not notify when content is unchanged', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(settings.reloadScopeFromDisk).toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    });

    it('should notify when content changes', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          settings.forScope(scope).settings = s({ newKey: 'newValue' });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).toHaveBeenCalledTimes(1);
      const events: SettingsChangeEvent[] = listener.mock.calls[0][0];
      expect(events).toHaveLength(1);
      expect(events[0].scope).toBe(SettingScope.User);
      expect(events[0].changeType).toBe('modified');
    });

    it('should suppress self-writes (setValue mutates memory before disk write)', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ theme: 'dark' });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => true);

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).not.toHaveBeenCalled();
    });

    it('should not notify on format/comment-only changes (resolved settings identical)', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => true);

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).not.toHaveBeenCalled();
    });
  });

  // 【補足】自分の保存（theme: 'dark'）と同時に外部エディタが別の値（'light'）を書いた場合は、差分があるので通知する。
  describe('self-write with concurrent external edit', () => {
    it('should notify when external edit changes content beyond the self-write', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ theme: 'dark' });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        userFile.settings = s({ theme: 'light' });
        return true;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).toHaveBeenCalledTimes(1);
      const events: SettingsChangeEvent[] = listener.mock.calls[0][0];
      expect(events[0].changeType).toBe('modified');
    });
  });

  // 【補足】スキーマで requiresRestart: true のキー（env、認証情報など起動時に一度だけ読むもの）だけが変わった場合は
  // 通知しない。通知すると、反映されない値をリスナーが「更新した」と誤解するため。
  // 一方、スキーマに無い未知のキーや、ホットリロード可能なキーが 1 つでも含まれていれば通知する（安全側）。
  describe('restart-required suppression', () => {
    it('should suppress when only restart-required keys change (env)', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ env: { FOO: 'a' } });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        userFile.settings = s({ env: { FOO: 'b' } });
        return true;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).not.toHaveBeenCalled();
    });

    it('should suppress when only credentials change (security.auth.apiKey)', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ security: { auth: { apiKey: 'old' } } });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        userFile.settings = s({ security: { auth: { apiKey: 'new' } } });
        return true;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).not.toHaveBeenCalled();
    });

    it('should notify when a hot-reloadable key changes (ui.theme)', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ ui: { theme: 'dark' } });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        userFile.settings = s({ ui: { theme: 'light' } });
        return true;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should notify when a hot-reloadable key changes alongside a restart-required one', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ ui: { theme: 'dark' }, env: { FOO: 'a' } });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        userFile.settings = s({ ui: { theme: 'light' }, env: { FOO: 'b' } });
        return true;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should notify on an unknown (non-schema) key change rather than silently suppress', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ someCustomKey: 1 });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        userFile.settings = s({ someCustomKey: 2 });
        return true;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should notify when only mcpServers changes (sub-task 3 hot-reload)', async () => {
      // Regression guard for the watcher↔schema integration: mcpServers is now
      // requiresRestart:false, so an MCP-server-only edit must reach the
      // listener that drives reinitializeMcpServers. Before the schema flip
      // this change was suppressed and the runtime reconcile never fired.
      //
      // 日本語
      // ウォッチャーとスキーマの連携の回帰テスト。mcpServers は現在
      // requiresRestart:false なので、MCP サーバーだけの編集も
      // reinitializeMcpServers を呼ぶリスナーに届く必要がある。スキーマ変更前は
      // この変更が抑制され、ランタイムに反映されなかった。
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ mcpServers: { foo: { command: 'a' } } });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        userFile.settings = s({
          mcpServers: { foo: { command: 'a' }, bar: { command: 'b' } },
        });
        return true;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should notify when only mcp.excluded changes (sub-task 3 gating hot-reload)', async () => {
      // mcp.excluded / mcp.allowed feed mcpGatingEqual; the leaf is now
      // requiresRestart:false even though the mcp parent stays true (the
      // watcher resolves the longest-matching schema key, so the leaf wins).
      //
      // 日本語
      // mcp.excluded と mcp.allowed は mcpGatingEqual に渡る。親の mcp は true のままだが、
      // 末端の設定は requiresRestart:false になった。ウォッチャーは
      // 最長で一致するキーを採用するので、末端の設定が優先される。
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ mcp: { excluded: ['a'] } });

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        userFile.settings = s({ mcp: { excluded: ['a', 'b'] } });
        return true;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】通知イベントの changeType（'created' / 'modified' / 'deleted'）は、再読み込み前後で
  // rawJson（ファイルの生テキスト）が存在したかどうかで判定される。
  describe('change type classification', () => {
    it('should report created when file appears', async () => {
      const noFileSettings = makeLoadedSettings({
        user: { rawJson: undefined, settings: {} },
      });
      const w = new SettingsWatcher(noFileSettings);
      w.startWatching();
      const listener = vi.fn();
      w.addChangeListener(listener);

      vi.mocked(noFileSettings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          const file = noFileSettings.forScope(scope);
          file.settings = s({ key: 'value' });
          file.rawJson = '{"key":"value"}';
          return true;
        },
      );

      const userIdx = mockWatchers.length - 2;
      fireAllEvent(userIdx, 'add', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      const events: SettingsChangeEvent[] = listener.mock.calls[0][0];
      expect(events[0].changeType).toBe('created');

      w.stopWatching();
    });

    it('should report deleted when file disappears', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      // Seed real (hot-reloadable) content so the deletion actually removes a
      // key — deleting an empty-content file has nothing to hot-reload.
      //
      // 日本語
      // ホットリロード可能な実データを入れ、ファイルを削除したときに
      // キーが実際に消えるようにする。空のファイルの削除には反映する内容がない。
      const userFile = settings.forScope(SettingScope.User);
      userFile.settings = s({ ui: { theme: 'dark' } });
      userFile.rawJson = '{"ui":{"theme":"dark"}}';

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          const file = settings.forScope(scope);
          file.settings = {};
          file.rawJson = undefined;
          return true;
        },
      );

      fireAllEvent(0, 'unlink', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      const events: SettingsChangeEvent[] = listener.mock.calls[0][0];
      expect(events[0].changeType).toBe('deleted');
    });
  });

  // 【補足】リスナーの登録解除、1 つのリスナーの失敗が他に波及しないこと、ハングするリスナーに
  // タイムアウト（LISTENER_TIMEOUT_MS = 30 秒）を設けて監視処理全体が止まらないことを検証する。
  describe('listener management', () => {
    it('should support unsubscribe', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      const unsub = watcher.addChangeListener(listener);

      unsub();

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          settings.forScope(scope).settings = s({ a: 1 });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).not.toHaveBeenCalled();
    });

    it('should isolate listener errors', async () => {
      watcher.startWatching();
      const failingListener = vi.fn().mockRejectedValue(new Error('boom'));
      const goodListener = vi.fn();
      watcher.addChangeListener(failingListener);
      watcher.addChangeListener(goodListener);

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          settings.forScope(scope).settings = s({ changed: true });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(failingListener).toHaveBeenCalled();
      expect(goodListener).toHaveBeenCalled();
    });

    it('should enforce listener timeout', async () => {
      watcher.startWatching();
      const slowListener = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, SettingsWatcher.LISTENER_TIMEOUT_MS + 5000);
          }),
      );
      watcher.addChangeListener(slowListener);

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          settings.forScope(scope).settings = s({ slow: true });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(
        SettingsWatcher.DEBOUNCE_MS + SettingsWatcher.LISTENER_TIMEOUT_MS + 100,
      );

      expect(slowListener).toHaveBeenCalled();
    });
  });

  // 【補足】権限エラーなどで一方のスコープの監視作成に失敗しても、もう一方のスコープは監視を続けること。
  describe('watcher creation failure', () => {
    it('should continue with remaining scopes when chokidar throws', () => {
      let callCount = 0;
      mockWatch.mockImplementation((dir: string) => {
        callCount++;
        if (callCount === 1) {
          throw new Error('EACCES: permission denied');
        }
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
        mockWatchers.push({ dir, handlers, instance });
        return instance;
      });

      watcher.startWatching();

      expect(mockWatchers).toHaveLength(1);
      expect(mockWatchers[0].dir).toBe('/project/.qwen');
    });

    it('should continue with bootstrap watcher when target dir is missing', () => {
      mockExistsSync.mockReturnValue(false);

      watcher.startWatching();

      // No directory is ever created on the user's behalf.
      //
      // 日本語
      // ユーザーに代わってディレクトリを作成することはない。
      expect(mockMkdirSync).not.toHaveBeenCalled();
      // Both scopes bootstrap-watch their parent dirs.
      //
      // 日本語
      // 両方のスコープで、まず親ディレクトリの監視を始める。
      expect(mockWatch).toHaveBeenCalledTimes(2);
      expect(mockWatch).toHaveBeenCalledWith(
        '/home/user',
        expect.objectContaining({ ignoreInitial: true, depth: 0 }),
      );
      expect(mockWatch).toHaveBeenCalledWith(
        '/project',
        expect.objectContaining({ ignoreInitial: true, depth: 0 }),
      );
    });
  });

  // 【補足】.qwen ディレクトリがまだ無い場合の「遅延監視」の検証。ディレクトリを勝手に作らず、
  // 1. 親ディレクトリ（例: /home/user）を「ブートストラップ監視」し、.qwen の作成だけを待つ
  // 2. .qwen が作られたら（addDir）ブートストラップ監視を閉じ、.qwen 自体の監視へ昇格（promote）する
  // 3. .qwen が削除されたら（unlinkDir）親の監視へ降格（demote）する
  // TOCTOU（Time Of Check To Time Of Use: 存在確認から監視開始までの隙間に状態が変わる競合）への対策と、
  // 古いウォッチャーから遅れて届くイベントを世代（generation）番号で無視する仕組みもテストしている。
  describe('lazy directory watching', () => {
    // promote/demote await chokidar's async close(); flush microtasks/timers.
    //
    // 日本語
    // 監視対象の切り替えで chokidar の非同期 close() を待つので、マイクロタスクとタイマーを消化する。
    const flush = () => vi.advanceTimersByTimeAsync(0);

    function lastWatchOptions(): {
      ignored?: (p: string, stats?: unknown) => boolean;
    } {
      const calls = mockWatch.mock.calls;
      return calls[calls.length - 1][1] as {
        ignored?: (p: string, stats?: unknown) => boolean;
      };
    }

    it('should never create the settings directory', () => {
      mockExistsSync.mockReturnValue(false);

      watcher.startWatching();

      expect(mockMkdirSync).not.toHaveBeenCalled();
    });

    it('should bootstrap-watch the parent when the dir is missing', () => {
      const workspaceOnly = makeLoadedSettings({
        workspaceSettingsActive: false,
      });
      const w = new SettingsWatcher(workspaceOnly);
      mockExistsSync.mockReturnValue(false);

      w.startWatching();

      expect(mockWatch).toHaveBeenCalledTimes(1);
      expect(mockWatch).toHaveBeenCalledWith(
        '/home/user',
        expect.objectContaining({ ignoreInitial: true, depth: 0 }),
      );

      w.stopWatching();
    });

    it('bootstrap ignored predicate allows only the .qwen entry', () => {
      const workspaceOnly = makeLoadedSettings({
        workspaceSettingsActive: false,
        user: { path: '/home/user/.qwen/settings.json' },
      });
      const w = new SettingsWatcher(workspaceOnly);
      mockExistsSync.mockReturnValue(false);

      w.startWatching();

      const { ignored } = lastWatchOptions();
      expect(ignored).toBeTypeOf('function');
      // Watch root and the target dir are allowed (not ignored).
      //
      // 日本語
      // 監視のルートと対象ディレクトリは、無視対象にしない。
      expect(ignored!('/home/user')).toBe(false);
      expect(ignored!('/home/user/.qwen')).toBe(false);
      // Unrelated top-level entries are ignored.
      //
      // 日本語
      // 無関係なトップレベルの項目は無視する。
      expect(ignored!('/home/user/Documents')).toBe(true);
      expect(ignored!('/home/user/.bashrc')).toBe(true);

      w.stopWatching();
    });

    it('should promote to a target watcher when .qwen appears', async () => {
      const workspaceOnly = makeLoadedSettings({
        workspaceSettingsActive: false,
      });
      const w = new SettingsWatcher(workspaceOnly);
      mockExistsSync.mockReturnValue(false);
      w.startWatching();

      // Bootstrap watcher on the parent.
      //
      // 日本語
      // 親ディレクトリの初期監視を始める。
      expect(mockWatchers).toHaveLength(1);
      expect(mockWatchers[0].dir).toBe('/home/user');

      // `.qwen` is created.
      //
      // 日本語
      // `.qwen` が作られる。
      fireAllEvent(0, 'addDir', '/home/user/.qwen');
      await flush();

      // Bootstrap closed, target watcher opened on `.qwen`.
      //
      // 日本語
      // 親の初期監視を閉じ、`.qwen` 自体の監視を始める。
      expect(mockWatchers[0].instance.close).toHaveBeenCalled();
      expect(mockWatchers).toHaveLength(2);
      expect(mockWatchers[1].dir).toBe('/home/user/.qwen');

      // A settings.json already inside `.qwen` is picked up via a refresh.
      //
      // 日本語
      // `.qwen` にすでにある settings.json は再読み込み時に検出する。
      vi.mocked(workspaceOnly.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          workspaceOnly.forScope(scope).settings = s({ promoted: true });
          return true;
        },
      );
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);
      expect(workspaceOnly.reloadScopeFromDisk).toHaveBeenCalledWith(
        SettingScope.User,
      );

      w.stopWatching();
    });

    it('should promote immediately when .qwen appears during the TOCTOU window', async () => {
      const workspaceOnly = makeLoadedSettings({
        workspaceSettingsActive: false,
      });
      const w = new SettingsWatcher(workspaceOnly);
      // Branch check: missing; TOCTOU re-check: now present.
      //
      // 日本語
      // 最初の判定では存在せず、TOCTOU 対策の再確認では存在する。
      mockExistsSync.mockReturnValueOnce(false).mockReturnValue(true);

      w.startWatching();
      await flush();

      // Bootstrap on parent, then immediate promote to `.qwen` without an event.
      //
      // 日本語
      // 親の監視を始めた後、イベントを待たずにすぐ `.qwen` の監視に切り替える。
      expect(mockWatchers).toHaveLength(2);
      expect(mockWatchers[0].dir).toBe('/home/user');
      expect(mockWatchers[1].dir).toBe('/home/user/.qwen');

      w.stopWatching();
    });

    it('ignores private save directories and their child events without rebootstrap', async () => {
      const loaded = makeLoadedSettings({ workspaceSettingsActive: false });
      const watcher = new SettingsWatcher(loaded);
      watcher.startWatching();
      for (const [event, changed] of [
        ['addDir', '/home/user/.qwen/settings.json.write-private'],
        [
          'add',
          '/home/user/.qwen/settings.json.write-private/settings.json.tmp',
        ],
        [
          'change',
          '/home/user/.qwen/settings.json.write-private/settings.json.orig',
        ],
        [
          'unlink',
          '/home/user/.qwen/settings.json.write-private/settings.json.tmp',
        ],
        ['unlinkDir', '/home/user/.qwen/settings.json.write-private'],
      ])
        fireAllEvent(0, event, changed);
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);
      expect(loaded.reloadScopeFromDisk).not.toHaveBeenCalled();
      expect(mockWatchers).toHaveLength(1);
      expect(mockWatchers[0].instance.close).not.toHaveBeenCalled();
      watcher.stopWatching();
    });

    it('should demote back to bootstrap when .qwen is removed', async () => {
      const workspaceOnly = makeLoadedSettings({
        workspaceSettingsActive: false,
      });
      const w = new SettingsWatcher(workspaceOnly);
      // dir exists at startup -> target watcher; gone afterwards so the
      // post-demote TOCTOU re-check does not immediately re-promote.
      //
      // 日本語
      // 起動時はディレクトリが存在するので対象を直接監視する。その後で消えるため、
      // 親の監視に戻した後の TOCTOU 再確認で、すぐに対象の監視へ戻ることはない。
      mockExistsSync.mockReturnValueOnce(true).mockReturnValue(false);
      w.startWatching();

      expect(mockWatchers).toHaveLength(1);
      expect(mockWatchers[0].dir).toBe('/home/user/.qwen');

      // `.qwen` directory itself is removed.
      //
      // 日本語
      // `.qwen` ディレクトリ自体が削除される。
      fireAllEvent(0, 'unlinkDir', '/home/user/.qwen');
      await flush();

      // Re-bootstrapped on the parent.
      //
      // 日本語
      // 親の監視を再開した。
      expect(mockWatchers[0].instance.close).toHaveBeenCalled();
      expect(mockWatchers).toHaveLength(2);
      expect(mockWatchers[1].dir).toBe('/home/user');

      // A subsequent re-create promotes again.
      //
      // 日本語
      // その後にディレクトリが再作成されると、再び直接監視に切り替わる。
      fireAllEvent(1, 'addDir', '/home/user/.qwen');
      await flush();
      expect(mockWatchers).toHaveLength(3);
      expect(mockWatchers[2].dir).toBe('/home/user/.qwen');

      w.stopWatching();
    });

    it('should not double-promote from a stale bootstrap callback', async () => {
      const workspaceOnly = makeLoadedSettings({
        workspaceSettingsActive: false,
      });
      const w = new SettingsWatcher(workspaceOnly);
      mockExistsSync.mockReturnValue(false);
      w.startWatching();

      // First promotion.
      //
      // 日本語
      // 最初の監視切り替え。
      fireAllEvent(0, 'addDir', '/home/user/.qwen');
      await flush();
      expect(mockWatchers).toHaveLength(2);

      // A stale event from the already-closed bootstrap watcher must be ignored
      // by the generation guard — no second target watcher is created.
      //
      // 日本語
      // すでに閉じた初期ウォッチャーから遅れて届くイベントは世代チェックで無視し、
      // 対象のウォッチャーを二重に作らない。
      fireAllEvent(0, 'addDir', '/home/user/.qwen');
      await flush();
      expect(mockWatchers).toHaveLength(2);
      const targetWatchers = mockWatchers.filter(
        (m) => m.dir === '/home/user/.qwen',
      );
      expect(targetWatchers).toHaveLength(1);

      w.stopWatching();
    });
  });

  // 【補足】再読み込みの失敗時: 内部で例外を捕捉して旧状態を保った場合は差分が無いので通知しない。
  // 例外が外に漏れた場合はデバッグログに警告を出し、監視自体は止めない。
  describe('reloadScopeFromDisk failure', () => {
    it('should not notify when reload preserves old state (internal catch)', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => false);

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(listener).not.toHaveBeenCalled();
    });

    it('should log rejected refreshes', async () => {
      watcher.startWatching();
      const error = new Error('reload failed');
      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        throw error;
      });

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(mockDebugWarn).toHaveBeenCalledWith(
        'Settings watcher refresh error:',
        error,
      );
    });
  });

  // 【補足】デバウンス待ちの最中に停止したら、保留中のタイマーも取り消され、停止後に再読み込みや通知が起きないこと。
  describe('stopWatching clears pending state', () => {
    it('should cancel pending debounce timer on stop', async () => {
      watcher.startWatching();
      const listener = vi.fn();
      watcher.addChangeListener(listener);

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          settings.forScope(scope).settings = s({ pending: true });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');

      watcher.stopWatching();

      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 100);

      expect(settings.reloadScopeFromDisk).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('path resolution', () => {
    it('should use resolved paths from LoadedSettings (supports QWEN_HOME redirect)', () => {
      const customSettings = makeLoadedSettings({
        user: { path: '/custom/qwen-home/settings.json' },
      });
      const w = new SettingsWatcher(customSettings);
      w.startWatching();

      expect(mockWatch).toHaveBeenCalledWith(
        '/custom/qwen-home',
        expect.any(Object),
      );

      w.stopWatching();
    });
  });

  // 【補足】変更処理（handleChange）は非同期なので、前の処理が終わる前に次のイベントが来ても並行実行せず、
  // 順番に処理する（processing フラグと pendingScopeChanges のキューで直列化）。
  describe('serialization', () => {
    it('should not overlap handleChange runs', async () => {
      watcher.startWatching();
      let callCount = 0;

      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(
        (scope: SettingScope) => {
          callCount++;
          settings.forScope(scope).settings = s({ call: callCount });
          return true;
        },
      );

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      fireAllEvent(0, 'change', '/home/user/.qwen/settings.json');
      await vi.advanceTimersByTimeAsync(SettingsWatcher.DEBOUNCE_MS + 10);

      expect(settings.reloadScopeFromDisk).toHaveBeenCalledTimes(2);
    });
  });
});
