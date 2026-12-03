/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  useExtensionUpdates,
  useSettingInputRequests,
  useConfirmUpdateRequests,
  usePluginChoiceRequests,
} from './useExtensionUpdates.js';
import {
  QWEN_DIR,
  type ExtensionManager,
  type Extension,
  type ExtensionUpdateInfo,
  ExtensionUpdateState,
} from '@qwen-code/qwen-code-core';
import { renderHook, waitFor, act } from '@testing-library/react';
import { MessageType } from '../types.js';

// 【補足】このファイルの役割: useExtensionUpdates.ts に入っている 4 つのフックのテスト。
//   - useConfirmUpdateRequests: 拡張機能の更新／インストール時の確認ダイアログ要求のキュー
//     （AbortSignal による中断、isCurrent() による失効、アンマウント時の後始末を含む）
//   - useSettingInputRequests: 拡張機能の設定値（API キー等）入力ダイアログ要求のキュー
//   - useExtensionUpdates: 起動時の更新確認と、自動更新／「更新があります」通知
//   - usePluginChoiceRequests: マーケットプレイスからプラグインを選ぶダイアログ要求のキュー
// キュー系フックは「要求を積む → ユーザーが応答したらキューから外して元のコールバックを呼ぶ」が共通の検証点。
// 呼び出し元はいずれも ui/AppContainer.tsx。
//
// 【補足】os.homedir() をモックし、拡張機能ディレクトリ（~/.qwen/extensions）を一時ディレクトリに向けるために使う。
vi.mock('os', async (importOriginal) => {
  const mockedOs = await importOriginal<typeof os>();
  return {
    ...mockedOs,
    homedir: vi.fn(),
  };
});

// 【補足】テスト用の Extension オブジェクトを作るヘルパー。overrides で必要な項目だけ上書きできる
// （Partial<Extension> は「全プロパティを省略可能にした型」。Java のビルダーで一部だけ設定するのに近い）。
function createMockExtension(overrides: Partial<Extension> = {}): Extension {
  return {
    id: 'test-extension-id',
    name: 'test-extension',
    version: '1.0.0',
    path: '/some/path',
    isActive: true,
    config: {
      name: 'test-extension',
      version: '1.0.0',
    },
    contextFiles: [],
    installMetadata: {
      type: 'git',
      source: 'https://some/repo',
      autoUpdate: false,
    },
    ...overrides,
  };
}

// 【補足】テスト用の ExtensionManager を作るヘルパー。
// - checkCallback: 更新確認（checkForAllExtensionUpdates）時に、拡張機能ごとの状態をどう通知するかをテスト側で指定する。
// - updateResult: updateExtension()（自動更新）が返す結果（旧バージョン → 新バージョン、警告など）。
function createMockExtensionManager(
  extensions: Extension[],
  checkCallback?: (
    callback: (extensionName: string, state: ExtensionUpdateState) => void,
  ) => Promise<void>,
  updateResult?: ExtensionUpdateInfo | undefined,
): ExtensionManager {
  return {
    getLoadedExtensions: vi.fn(() => extensions),
    checkForAllExtensionUpdates: vi.fn(
      async (
        callback: (extensionName: string, state: ExtensionUpdateState) => void,
      ) => {
        if (checkCallback) {
          await checkCallback(callback);
        }
      },
    ),
    updateExtension: vi.fn(async () => updateResult),
  } as unknown as ExtensionManager;
}

// 【補足】確認ダイアログ要求のキューの基本動作: 追加、応答時の削除と元コールバックの呼び出し、複数要求の順序（FIFO）。
describe('useConfirmUpdateRequests', () => {
  it('should add a confirmation request', () => {
    const { result } = renderHook(() => useConfirmUpdateRequests());

    const onConfirm = vi.fn();
    act(() => {
      result.current.addConfirmUpdateExtensionRequest({
        prompt: 'Test prompt',
        onConfirm,
      });
    });

    expect(result.current.confirmUpdateExtensionRequests).toHaveLength(1);
    expect(result.current.confirmUpdateExtensionRequests[0].prompt).toBe(
      'Test prompt',
    );
  });

  it('should remove a confirmation request when confirmed', () => {
    const { result } = renderHook(() => useConfirmUpdateRequests());

    const onConfirm = vi.fn();
    act(() => {
      result.current.addConfirmUpdateExtensionRequest({
        prompt: 'Test prompt',
        onConfirm,
      });
    });

    expect(result.current.confirmUpdateExtensionRequests).toHaveLength(1);

    // Confirm the request
    // 要求に応答（承認）する。
    act(() => {
      result.current.confirmUpdateExtensionRequests[0].onConfirm(true);
    });

    expect(result.current.confirmUpdateExtensionRequests).toHaveLength(0);
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('should handle multiple confirmation requests', () => {
    const { result } = renderHook(() => useConfirmUpdateRequests());

    const onConfirm1 = vi.fn();
    const onConfirm2 = vi.fn();

    act(() => {
      result.current.addConfirmUpdateExtensionRequest({
        prompt: 'Prompt 1',
        onConfirm: onConfirm1,
      });
      result.current.addConfirmUpdateExtensionRequest({
        prompt: 'Prompt 2',
        onConfirm: onConfirm2,
      });
    });

    expect(result.current.confirmUpdateExtensionRequests).toHaveLength(2);

    // Confirm first request
    // 1 つ目の要求に応答する。
    act(() => {
      result.current.confirmUpdateExtensionRequests[0].onConfirm(false);
    });

    expect(result.current.confirmUpdateExtensionRequests).toHaveLength(1);
    expect(result.current.confirmUpdateExtensionRequests[0].prompt).toBe(
      'Prompt 2',
    );
    expect(onConfirm1).toHaveBeenCalledWith(false);
  });
});

// 【補足】AbortSignal や isCurrent() を持つ要求（フックが寿命を管理する「所有された」要求）のライフサイクルを検証する。
// 要求元の処理がキャンセル・失効した後に、ユーザーが古いダイアログで「はい」を押しても承認扱いにならないことが重要
// （例: 既に中止したインストールが勝手に続行されるのを防ぐ）。
describe('owned confirmation lifetime', () => {
  // 【補足】A だけを中断すると、A は false で 1 回だけ決着してキューから消え、B は残る。
  // 中断後に古い A のコールバック（lateA）を呼んでも無視され（二重決着しない）、B は通常どおり応答できる。
  it('aborts only A and ignores its late answers while B remains usable', () => {
    const { result } = renderHook(() => useConfirmUpdateRequests());
    const controller = new AbortController();
    const a = vi.fn();
    const b = vi.fn();
    act(() => {
      result.current.addConfirmUpdateExtensionRequest({
        prompt: 'A',
        signal: controller.signal,
        onConfirm: a,
      });
      result.current.addConfirmUpdateExtensionRequest({
        prompt: 'B',
        onConfirm: b,
      });
    });
    const lateA = result.current.confirmUpdateExtensionRequests[0].onConfirm;
    act(() => controller.abort());
    expect(a.mock.calls).toEqual([[false]]);
    expect(
      result.current.confirmUpdateExtensionRequests.map((r) => r.prompt),
    ).toEqual(['B']);
    act(() => {
      lateA(true);
      lateA(false);
    });
    expect(a.mock.calls).toEqual([[false]]);
    expect(b).not.toHaveBeenCalled();
    act(() => result.current.confirmUpdateExtensionRequests[0].onConfirm(true));
    expect(b.mock.calls).toEqual([[true]]);
  });

  // 【補足】isCurrent() が false になった（要求が失効した）場合を 2 通りで検証する。
  // 'rerender': 再描画後の effect で失効が検出されて false で決着。'late yes': 再描画なしで遅れて「はい」が押されても
  // settle() 内で isCurrent() を再確認するので false になる。どちらも onConfirm は false で 1 回だけ。
  it.each(['rerender', 'late yes'] as const)(
    'rejects current loss through %s',
    (mode) => {
      let current = true;
      const onConfirm = vi.fn();
      const { result, rerender } = renderHook(() => useConfirmUpdateRequests());
      act(() =>
        result.current.addConfirmUpdateExtensionRequest({
          prompt: 'A',
          isCurrent: () => current,
          onConfirm,
        }),
      );
      const late = result.current.confirmUpdateExtensionRequests[0].onConfirm;
      current = false;
      if (mode === 'rerender') rerender();
      act(() => late(true));
      expect(onConfirm.mock.calls).toEqual([[false]]);
      expect(result.current.confirmUpdateExtensionRequests).toHaveLength(0);
    },
  );

  // 【補足】(1) 追加前に既に中断済みの要求はキューに積まず即座に false で決着する。
  // (2) アンマウント時に残っていた所有要求は false で決着し、その後の abort や遅れた応答は無視される。
  // アンマウントで要求元の Promise が永遠に未解決のまま残るのを防ぐため。
  it('rejects pre-aborted requests and settles owned pending requests on unmount', () => {
    const dead = new AbortController();
    dead.abort();
    const pending = new AbortController();
    const denied = vi.fn();
    const abandoned = vi.fn();
    const { result, unmount } = renderHook(() => useConfirmUpdateRequests());
    act(() => {
      result.current.addConfirmUpdateExtensionRequest({
        prompt: 'dead',
        signal: dead.signal,
        onConfirm: denied,
      });
      result.current.addConfirmUpdateExtensionRequest({
        prompt: 'pending',
        signal: pending.signal,
        onConfirm: abandoned,
      });
    });
    expect(denied.mock.calls).toEqual([[false]]);
    expect(
      result.current.confirmUpdateExtensionRequests.map((r) => r.prompt),
    ).toEqual(['pending']);
    const late = result.current.confirmUpdateExtensionRequests[0].onConfirm;
    unmount();
    pending.abort();
    late(true);
    expect(abandoned.mock.calls).toEqual([[false]]);
  });
});

// 【補足】設定値入力ダイアログ要求のキュー: 送信（onSubmit）とキャンセル（onCancel）のどちらでもキューから外れ、
// 対応する方のコールバックだけが呼ばれること。sensitive=true は入力値を伏せ字表示する指定。
describe('useSettingInputRequests', () => {
  it('should add a setting input request', () => {
    const { result } = renderHook(() => useSettingInputRequests());

    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    act(() => {
      result.current.addSettingInputRequest({
        settingName: 'API_KEY',
        settingDescription: 'Enter your API key',
        sensitive: true,
        onSubmit,
        onCancel,
      });
    });

    expect(result.current.settingInputRequests).toHaveLength(1);
    expect(result.current.settingInputRequests[0].settingName).toBe('API_KEY');
    expect(result.current.settingInputRequests[0].settingDescription).toBe(
      'Enter your API key',
    );
    expect(result.current.settingInputRequests[0].sensitive).toBe(true);
  });

  it('should remove a setting input request when submitted', () => {
    const { result } = renderHook(() => useSettingInputRequests());

    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    act(() => {
      result.current.addSettingInputRequest({
        settingName: 'API_KEY',
        settingDescription: 'Enter your API key',
        sensitive: true,
        onSubmit,
        onCancel,
      });
    });

    expect(result.current.settingInputRequests).toHaveLength(1);

    // Submit the value
    // 値を送信する。
    act(() => {
      result.current.settingInputRequests[0].onSubmit('my-secret-key');
    });

    expect(result.current.settingInputRequests).toHaveLength(0);
    expect(onSubmit).toHaveBeenCalledWith('my-secret-key');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('should remove a setting input request when cancelled', () => {
    const { result } = renderHook(() => useSettingInputRequests());

    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    act(() => {
      result.current.addSettingInputRequest({
        settingName: 'API_KEY',
        settingDescription: 'Enter your API key',
        sensitive: true,
        onSubmit,
        onCancel,
      });
    });

    expect(result.current.settingInputRequests).toHaveLength(1);

    // Cancel the request
    // 要求をキャンセルする。
    act(() => {
      result.current.settingInputRequests[0].onCancel();
    });

    expect(result.current.settingInputRequests).toHaveLength(0);
    expect(onCancel).toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('should handle multiple setting input requests in sequence', () => {
    const { result } = renderHook(() => useSettingInputRequests());

    const onSubmit1 = vi.fn();
    const onCancel1 = vi.fn();
    const onSubmit2 = vi.fn();
    const onCancel2 = vi.fn();

    act(() => {
      result.current.addSettingInputRequest({
        settingName: 'USERNAME',
        settingDescription: 'Enter username',
        sensitive: false,
        onSubmit: onSubmit1,
        onCancel: onCancel1,
      });
      result.current.addSettingInputRequest({
        settingName: 'PASSWORD',
        settingDescription: 'Enter password',
        sensitive: true,
        onSubmit: onSubmit2,
        onCancel: onCancel2,
      });
    });

    expect(result.current.settingInputRequests).toHaveLength(2);

    // Submit first request
    // 1 つ目の要求を送信する。
    act(() => {
      result.current.settingInputRequests[0].onSubmit('john_doe');
    });

    expect(result.current.settingInputRequests).toHaveLength(1);
    expect(result.current.settingInputRequests[0].settingName).toBe('PASSWORD');
    expect(onSubmit1).toHaveBeenCalledWith('john_doe');

    // Submit second request
    // 2 つ目の要求を送信する。
    act(() => {
      result.current.settingInputRequests[0].onSubmit('secret123');
    });

    expect(result.current.settingInputRequests).toHaveLength(0);
    expect(onSubmit2).toHaveBeenCalledWith('secret123');
  });
});

// 【補足】起動時の更新確認フック。checkForAllExtensionUpdates のコールバックで UPDATE_AVAILABLE を通知させ、
// autoUpdate の設定に応じて「自動更新して結果を表示」または「更新があります、という案内を表示」になるかを検証する。
// addItem（履歴への表示）の呼び出し内容で結果を確認する。
describe('useExtensionUpdates', () => {
  let tempHomeDir: string;
  let userExtensionsDir: string;

  beforeEach(() => {
    tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cli-test-home-'));
    vi.mocked(os.homedir).mockReturnValue(tempHomeDir);
    userExtensionsDir = path.join(tempHomeDir, QWEN_DIR, 'extensions');
    fs.mkdirSync(userExtensionsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempHomeDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('should check for updates and log a message if an update is available', async () => {
    const extension = createMockExtension({
      name: 'test-extension',
      installMetadata: {
        type: 'git',
        source: 'https://some/repo',
        autoUpdate: false,
      },
    });
    const addItem = vi.fn();
    const cwd = '/test/cwd';

    const extensionManager = createMockExtensionManager(
      [extension],
      async (callback) => {
        callback('test-extension', ExtensionUpdateState.UPDATE_AVAILABLE);
      },
    );

    renderHook(() => useExtensionUpdates(extensionManager, addItem, cwd));

    await waitFor(() => {
      expect(addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'You have 1 extension with an update available, run "/extensions list" for more information.',
        },
        expect.any(Number),
      );
    });
  });

  it('should check for updates and automatically update if autoUpdate is true', async () => {
    const extension = createMockExtension({
      name: 'test-extension',
      installMetadata: {
        type: 'git',
        source: 'https://some.git/repo',
        autoUpdate: true,
      },
    });

    const addItem = vi.fn();

    const extensionManager = createMockExtensionManager(
      [extension],
      async (callback) => {
        callback('test-extension', ExtensionUpdateState.UPDATE_AVAILABLE);
      },
      {
        originalVersion: '1.0.0',
        updatedVersion: '1.1.0',
        name: 'test-extension',
      },
    );

    renderHook(() =>
      useExtensionUpdates(extensionManager, addItem, tempHomeDir),
    );

    await waitFor(
      () => {
        expect(addItem).toHaveBeenCalledWith(
          {
            type: MessageType.INFO,
            text: 'Extension "test-extension" successfully updated: 1.0.0 → 1.1.0.',
          },
          expect.any(Number),
        );
      },
      { timeout: 4000 },
    );
  });

  // 【補足】自動更新が警告付きで成功した場合（例: キーチェーンが使えず設定の移行に失敗）、
  // 成功メッセージではなく WARNING として警告内容を表示すること。
  it('should surface automatic update warnings', async () => {
    const extension = createMockExtension({
      name: 'test-extension',
      installMetadata: {
        type: 'git',
        source: 'https://some.git/repo',
        autoUpdate: true,
      },
    });
    const addItem = vi.fn();
    const extensionManager = createMockExtensionManager(
      [extension],
      async (callback) => {
        callback('test-extension', ExtensionUpdateState.UPDATE_AVAILABLE);
      },
      {
        originalVersion: '1.0.0',
        updatedVersion: '1.1.0',
        name: 'test-extension',
        warnings: [
          {
            code: 'extension_settings_legacy_sync_failed',
            error: 'keychain unavailable',
          },
        ],
      },
    );

    renderHook(() =>
      useExtensionUpdates(extensionManager, addItem, tempHomeDir),
    );

    await waitFor(() => {
      expect(addItem).toHaveBeenCalledWith(
        {
          type: MessageType.WARNING,
          text: 'Extension "test-extension" updated with warnings: extension_settings_legacy_sync_failed: keychain unavailable.',
        },
        expect.any(Number),
      );
    });
  });

  // 【補足】自動更新対象が複数ある場合、拡張機能ごとに成功メッセージが 1 件ずつ（計 2 件）表示されること。
  it('should batch update notifications for multiple extensions', async () => {
    const extension1 = createMockExtension({
      id: 'test-extension-1-id',
      name: 'test-extension-1',
      version: '1.0.0',
      installMetadata: {
        type: 'git',
        source: 'https://some.git/repo1',
        autoUpdate: true,
      },
    });
    const extension2 = createMockExtension({
      id: 'test-extension-2-id',
      name: 'test-extension-2',
      version: '2.0.0',
      installMetadata: {
        type: 'git',
        source: 'https://some.git/repo2',
        autoUpdate: true,
      },
    });

    const addItem = vi.fn();
    let updateCallCount = 0;

    const extensionManager = {
      getLoadedExtensions: vi.fn(() => [extension1, extension2]),
      checkForAllExtensionUpdates: vi.fn(
        async (
          callback: (
            extensionName: string,
            state: ExtensionUpdateState,
          ) => void,
        ) => {
          callback('test-extension-1', ExtensionUpdateState.UPDATE_AVAILABLE);
          callback('test-extension-2', ExtensionUpdateState.UPDATE_AVAILABLE);
        },
      ),
      updateExtension: vi.fn(async () => {
        updateCallCount++;
        if (updateCallCount === 1) {
          return {
            originalVersion: '1.0.0',
            updatedVersion: '1.1.0',
            name: 'test-extension-1',
          };
        }
        return {
          originalVersion: '2.0.0',
          updatedVersion: '2.1.0',
          name: 'test-extension-2',
        };
      }),
    } as unknown as ExtensionManager;

    renderHook(() =>
      useExtensionUpdates(extensionManager, addItem, tempHomeDir),
    );

    await waitFor(
      () => {
        expect(addItem).toHaveBeenCalledTimes(2);
        expect(addItem).toHaveBeenCalledWith(
          {
            type: MessageType.INFO,
            text: 'Extension "test-extension-1" successfully updated: 1.0.0 → 1.1.0.',
          },
          expect.any(Number),
        );
        expect(addItem).toHaveBeenCalledWith(
          {
            type: MessageType.INFO,
            text: 'Extension "test-extension-2" successfully updated: 2.0.0 → 2.1.0.',
          },
          expect.any(Number),
        );
      },
      { timeout: 4000 },
    );
  });

  // 【補足】自動更新しない拡張機能が複数ある場合、確認が全部終わるまで（BATCH_CHECK_END まで）通知を待ち、
  // 「2 つの拡張機能に更新があります」という案内を 1 件だけ出すこと。
  // 2 つの通知の間に 50ms の待ちを入れ、途中で 1 件分の案内が出てしまわないかを確かめている。
  it('should batch update notifications for multiple extensions with autoUpdate: false', async () => {
    const extension1 = createMockExtension({
      id: 'test-extension-1-id',
      name: 'test-extension-1',
      version: '1.0.0',
      installMetadata: {
        type: 'git',
        source: 'https://some/repo1',
        autoUpdate: false,
      },
    });
    const extension2 = createMockExtension({
      id: 'test-extension-2-id',
      name: 'test-extension-2',
      version: '2.0.0',
      installMetadata: {
        type: 'git',
        source: 'https://some/repo2',
        autoUpdate: false,
      },
    });

    const addItem = vi.fn();
    const cwd = '/test/cwd';

    const extensionManager = createMockExtensionManager(
      [extension1, extension2],
      async (callback) => {
        callback('test-extension-1', ExtensionUpdateState.UPDATE_AVAILABLE);
        await new Promise((r) => setTimeout(r, 50));
        callback('test-extension-2', ExtensionUpdateState.UPDATE_AVAILABLE);
      },
    );

    renderHook(() => useExtensionUpdates(extensionManager, addItem, cwd));

    await waitFor(() => {
      expect(addItem).toHaveBeenCalledTimes(1);
      expect(addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'You have 2 extensions with an update available, run "/extensions list" for more information.',
        },
        expect.any(Number),
      );
    });
  });
});

// 【補足】マーケットプレイスのプラグイン選択ダイアログ要求のキュー: 選択（onSelect）またはキャンセルでキューから外れること。
describe('usePluginChoiceRequests', () => {
  it('should add a plugin choice request', () => {
    const { result } = renderHook(() => usePluginChoiceRequests());

    const onSelect = vi.fn();
    const onCancel = vi.fn();
    act(() => {
      result.current.addPluginChoiceRequest({
        marketplaceName: 'test-marketplace',
        plugins: [
          { name: 'plugin1', description: 'First plugin' },
          { name: 'plugin2', description: 'Second plugin' },
        ],
        onSelect,
        onCancel,
      });
    });

    expect(result.current.pluginChoiceRequests).toHaveLength(1);
    expect(result.current.pluginChoiceRequests[0].marketplaceName).toBe(
      'test-marketplace',
    );
    expect(result.current.pluginChoiceRequests[0].plugins).toHaveLength(2);
  });

  it('should remove a plugin choice request when a plugin is selected', () => {
    const { result } = renderHook(() => usePluginChoiceRequests());

    const onSelect = vi.fn();
    const onCancel = vi.fn();
    act(() => {
      result.current.addPluginChoiceRequest({
        marketplaceName: 'test-marketplace',
        plugins: [{ name: 'plugin1' }],
        onSelect,
        onCancel,
      });
    });

    expect(result.current.pluginChoiceRequests).toHaveLength(1);

    // Select a plugin
    // プラグインを選択する。
    act(() => {
      result.current.pluginChoiceRequests[0].onSelect('plugin1');
    });

    expect(result.current.pluginChoiceRequests).toHaveLength(0);
    expect(onSelect).toHaveBeenCalledWith('plugin1');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('should remove a plugin choice request when cancelled', () => {
    const { result } = renderHook(() => usePluginChoiceRequests());

    const onSelect = vi.fn();
    const onCancel = vi.fn();
    act(() => {
      result.current.addPluginChoiceRequest({
        marketplaceName: 'test-marketplace',
        plugins: [{ name: 'plugin1' }],
        onSelect,
        onCancel,
      });
    });

    expect(result.current.pluginChoiceRequests).toHaveLength(1);

    // Cancel the request
    // 要求をキャンセルする。
    act(() => {
      result.current.pluginChoiceRequests[0].onCancel();
    });

    expect(result.current.pluginChoiceRequests).toHaveLength(0);
    expect(onCancel).toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('should handle multiple plugin choice requests', () => {
    const { result } = renderHook(() => usePluginChoiceRequests());

    const onSelect1 = vi.fn();
    const onCancel1 = vi.fn();
    const onSelect2 = vi.fn();
    const onCancel2 = vi.fn();

    act(() => {
      result.current.addPluginChoiceRequest({
        marketplaceName: 'marketplace-1',
        plugins: [{ name: 'plugin1' }],
        onSelect: onSelect1,
        onCancel: onCancel1,
      });
      result.current.addPluginChoiceRequest({
        marketplaceName: 'marketplace-2',
        plugins: [{ name: 'plugin2' }],
        onSelect: onSelect2,
        onCancel: onCancel2,
      });
    });

    expect(result.current.pluginChoiceRequests).toHaveLength(2);

    // Select from first request
    // 1 つ目の要求から選択する。
    act(() => {
      result.current.pluginChoiceRequests[0].onSelect('plugin1');
    });

    expect(result.current.pluginChoiceRequests).toHaveLength(1);
    expect(result.current.pluginChoiceRequests[0].marketplaceName).toBe(
      'marketplace-2',
    );
    expect(onSelect1).toHaveBeenCalledWith('plugin1');
  });
});
