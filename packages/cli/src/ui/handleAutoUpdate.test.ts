/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getInstallationInfo,
  getHomebrewLatestVersion,
  PackageManager,
} from '../utils/installationInfo.js';
import { updateEventEmitter } from '../utils/updateEventEmitter.js';
import type { UpdateObject } from './utils/updateCheck.js';
import type { LoadedSettings } from '../config/settings.js';
import EventEmitter from 'node:events';
import { handleAutoUpdate, setUpdateHandler } from './handleAutoUpdate.js';
import { performStandaloneUpdate } from './standalone-update.js';
import { MessageType } from './types.js';
import os from 'node:os';
import * as npmRuntime from '../utils/npm-runtime.js';

// 【補足】このファイルの役割: handleAutoUpdate.ts のユニットテスト。
// - handleAutoUpdate: 更新情報とインストール方法（npm / pnpm / Homebrew / スタンドアロン）に応じて、
//   通知だけ出すか、子プロセスで更新を実行するかを決める。結果は updateEventEmitter に
//   'update-received' / 'update-success' / 'update-failed' などのイベントとして流れる。
// - setUpdateHandler: それらのイベントを購読して履歴（チャット欄）にメッセージを追加する。
//   モデル応答中（非アイドル）は割り込まないようキューに貯め、flush() でまとめて出す。
// 実際にコマンドを起動しないよう、spawn 関数は引数で注入したモック（mockSpawn）を使い、
// 子プロセスは EventEmitter で作った偽物（MockChildProcess）で 'close' / 'error' を手動発火させる。

// 【補足】i18n の t() のモック。`{{key}}` を values で置換するだけの恒等的な翻訳関数（identityT）。
// vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み（vi.mock は巻き上げられるため、
// 通常の const を参照すると未初期化エラーになる）。
const { mockT, identityT } = vi.hoisted(() => {
  const identityT = (message: string, values?: Record<string, unknown>) =>
    message.replace(/\{\{(\w+)\}\}/g, (placeholder, key: string) =>
      values?.[key] === undefined ? placeholder : String(values[key]),
    );
  return { identityT, mockT: vi.fn(identityT) };
});

vi.mock('../i18n/index.js', () => ({ t: mockT }));

// 【補足】インストール方法の判定と Homebrew の最新版問い合わせだけモックし、
// PackageManager 列挙などの他の export は本物（vi.importActual）を使う。
vi.mock('../utils/installationInfo.js', async () => {
  const actual = await vi.importActual('../utils/installationInfo.js');
  return {
    ...actual,
    getInstallationInfo: vi.fn(),
    getHomebrewLatestVersion: vi.fn(),
  };
});

vi.mock('./standalone-update.js', () => ({
  performStandaloneUpdate: vi.fn(),
}));

// 【補足】スタンドアロン版の更新処理（ダウンロード・展開）はモックにして結果だけ制御する。
// updateEventEmitter はテスト専用の新しい EventEmitter に差し替え、emit を spy して観察する。
vi.mock('../utils/updateEventEmitter.js', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    updateEventEmitter: new EventEmitter(),
  };
});

// 【補足】handleAutoUpdate が使う子プロセスの最小限の形（stdin の write/end と stderr）だけを定義した偽の型。
interface MockChildProcess extends EventEmitter {
  stdin: EventEmitter & {
    write: Mock;
    end: Mock;
  };
  stderr: EventEmitter;
}

// 【補足】vi.mocked() は型だけをモック型にキャストするヘルパー（実行時は同じ関数）。
const mockGetInstallationInfo = vi.mocked(getInstallationInfo);
const mockGetHomebrewLatestVersion = vi.mocked(getHomebrewLatestVersion);
const mockPerformStandaloneUpdate = vi.mocked(performStandaloneUpdate);

// 【補足】npm 等のパッケージマネージャー経由インストール時の基本動作のテスト群。
describe('handleAutoUpdate', () => {
  let mockSpawn: Mock;
  let mockUpdateInfo: UpdateObject;
  let mockSettings: LoadedSettings;
  let mockChildProcess: MockChildProcess;
  let emitSpy: ReturnType<typeof vi.spyOn>;

  // 【補足】毎回「1.0.0 → 2.0.0 の更新あり」「自動更新有効」の状態と、偽の子プロセスを返す spawn を用意する。
  beforeEach(() => {
    mockSpawn = vi.fn();
    vi.clearAllMocks();
    emitSpy = vi.spyOn(updateEventEmitter, 'emit');
    mockUpdateInfo = {
      update: {
        latest: '2.0.0',
        current: '1.0.0',
        type: 'major',
        name: '@qwen-code/qwen-code',
      },
      message: 'An update is available!',
    };

    mockSettings = {
      merged: {
        general: {
          enableAutoUpdate: true,
        },
      },
    } as LoadedSettings;

    mockChildProcess = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        write: vi.fn(),
        end: vi.fn(),
      }),
      stderr: new EventEmitter(),
    }) as MockChildProcess;

    mockSpawn.mockReturnValue(
      mockChildProcess as unknown as ReturnType<typeof mockSpawn>,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】更新がない（null）ときは、インストール情報の取得・通知・プロセス起動のいずれもしない。
  it('should do nothing if update info is null', () => {
    handleAutoUpdate(null, mockSettings, '/root', mockSpawn);
    expect(mockGetInstallationInfo).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('should show manual update message when enableAutoUpdate is false', () => {
    // When enableAutoUpdate is false, llm.tsx won't call checkForUpdates(),
    // but if handleAutoUpdate is still called, it should show a manual update message.
    // enableAutoUpdate が false の場合 llm.tsx は checkForUpdates() を呼ばないが、
    // それでも handleAutoUpdate が呼ばれたなら、手動更新を促すメッセージを表示すべきである。
    mockSettings.merged.general!.enableAutoUpdate = false;
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm i -g @qwen-code/qwen-code@latest',
      updateMessage:
        'Please run npm i -g @qwen-code/qwen-code@latest to update',
      isGlobal: true,
      packageManager: PackageManager.NPM,
    });

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);

    // Should still emit update-received with manual update message
    // 手動更新メッセージ付きの update-received は発行される
    expect(emitSpy).toHaveBeenCalledWith('update-received', {
      message:
        'An update is available!\nPlease run npm i -g @qwen-code/qwen-code@latest to update',
    });
    // Should NOT spawn update when enableAutoUpdate is false
    // enableAutoUpdate が false なので更新プロセスは起動しない
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  // 【補足】更新コマンドが特定できないインストール形態では、通知だけして更新は試みない。
  it('should emit "update-received" but not update if no update command is found', () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: undefined,
      updateMessage: 'Cannot determine update command.',
      isGlobal: false,
      packageManager: PackageManager.NPM,
    });

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);

    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).toHaveBeenCalledWith('update-received', {
      message: 'An update is available!\nCannot determine update command.',
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  // 【補足】通知メッセージは「更新情報のメッセージ + 改行 + インストール形態ごとの案内」の形で結合される。
  it('should combine update messages correctly', () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: undefined, // No command to prevent spawn （コマンドなしにして spawn を防ぐ）
      updateMessage: 'This is an additional message.',
      isGlobal: false,
      packageManager: PackageManager.NPM,
    });

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);

    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).toHaveBeenCalledWith('update-received', {
      message: 'An update is available!\nThis is an additional message.',
    });
  });

  // 【補足】自動更新が有効でコマンドもある場合は、spawn が 1 回呼ばれる（更新プロセスを起動する）。
  it('should attempt to perform an update when conditions are met', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm i -g @qwen-code/qwen-code@latest',
      updateMessage: 'This is an additional message.',
      isGlobal: false,
      packageManager: PackageManager.NPM,
    });

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);

    expect(mockSpawn).toHaveBeenCalledOnce();
  });

  // 【補足】子プロセスが終了コード 1 で閉じたら、戻り値の Promise は false で解決し 'update-failed' を発行する。
  // `!` は戻り値が undefined でないと断言する非 null アサーション（更新実行時は Promise が返る）。
  it('should emit "update-failed" when the update process fails', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm i -g @qwen-code/qwen-code@latest',
      updateMessage: 'This is an additional message.',
      isGlobal: false,
      packageManager: PackageManager.NPM,
    });
    const update = handleAutoUpdate(
      mockUpdateInfo,
      mockSettings,
      '/root',
      mockSpawn,
    )!;
    mockChildProcess.stderr.emit('data', 'An error occurred');
    mockChildProcess.emit('close', 1);

    await expect(update).resolves.toBe(false);
    expect(emitSpy).toHaveBeenCalledWith('update-failed', {
      message: 'Automatic update failed. Please try updating manually.',
    });
  });

  // 【補足】プロセス起動自体の失敗（'error' イベント）でも同様に失敗扱いにする。
  it('should emit "update-failed" when the spawn function throws an error', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm i -g @qwen-code/qwen-code@latest',
      updateMessage: 'This is an additional message.',
      isGlobal: false,
      packageManager: PackageManager.NPM,
    });
    const update = handleAutoUpdate(
      mockUpdateInfo,
      mockSettings,
      '/root',
      mockSpawn,
    )!;
    mockChildProcess.emit('error', new Error('Spawn error'));

    await expect(update).resolves.toBe(false);
    expect(emitSpy).toHaveBeenCalledWith('update-failed', {
      message: 'Automatic update failed. Please try updating manually.',
    });
  });

  // 【補足】npm の場合は直接 npm を叩くのではなく、現在の Node（process.execPath）で CLI 自身
  // （process.argv[1]）を detached（親から切り離し）で起動し、環境変数 QWEN_CODE_MANAGED_NPM_UPDATE_VERSION で
  // 入れるバージョンを伝える（cli.ts がこれを検知して更新ワーカーとして動く）。nightly 版ならそのバージョン文字列を渡す。
  it('should use the "@nightly" tag for nightly updates', async () => {
    mockUpdateInfo.update.latest = '2.0.0-nightly';
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm i -g @qwen-code/qwen-code@latest',
      updateMessage: 'This is an additional message.',
      isGlobal: false,
      packageManager: PackageManager.NPM,
    });

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);

    expect(mockSpawn).toHaveBeenCalledWith(
      process.execPath,
      [process.argv[1]],
      {
        detached: true,
        env: expect.objectContaining({
          QWEN_CODE_MANAGED_NPM_UPDATE_VERSION: '2.0.0-nightly',
        }),
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      },
    );
  });

  // 【補足】npm が使う Node（getNpmNodePath）が分かる場合は、そのインタープリターで更新ワーカーを起動する。
  it('starts a detached npm update worker with the original Node interpreter', () => {
    vi.spyOn(npmRuntime, 'getNpmNodePath').mockReturnValue('/original/node');
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
      isGlobal: true,
      packageManager: PackageManager.NPM,
    });
    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);
    expect(mockSpawn).toHaveBeenCalledWith(
      '/original/node',
      [process.argv[1]],
      expect.objectContaining({
        detached: true,
        env: expect.objectContaining({
          QWEN_CODE_MANAGED_NPM_UPDATE_VERSION: '2.0.0',
        }),
      }),
    );
  });

  // 【補足】Windows でも同じ方式（現在の Node で起動、windowsHide でコンソール窓を出さない）になることを確認する。
  it('runs npm through the active Node.js runtime on Windows', () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
      isGlobal: true,
      packageManager: PackageManager.NPM,
    });

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);

    expect(mockSpawn).toHaveBeenCalledWith(
      process.execPath,
      [process.argv[1]],
      {
        detached: true,
        env: expect.objectContaining({
          QWEN_CODE_MANAGED_NPM_UPDATE_VERSION: '2.0.0',
        }),
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      },
    );
  });

  // 【補足】pnpm など npm 以外は `bash -c <更新コマンド>` で実行し、`@latest` は具体的なバージョン（@2.0.0）に置き換える。
  it('runs non-npm package-manager updates through the shell', () => {
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'pnpm add -g @qwen-code/qwen-code@latest',
      isGlobal: true,
      packageManager: PackageManager.PNPM,
    });

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);

    expect(mockSpawn).toHaveBeenCalledWith(
      'bash',
      ['-c', 'pnpm add -g @qwen-code/qwen-code@2.0.0'],
      {
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
  });

  // 【補足】終了コード 0 なら true で解決し、「次回起動時から新バージョン」という成功通知を出す。
  it('should emit "update-success" when the update process succeeds', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm i -g @qwen-code/qwen-code@latest',
      updateMessage: 'This is an additional message.',
      isGlobal: false,
      packageManager: PackageManager.NPM,
    });
    const update = handleAutoUpdate(
      mockUpdateInfo,
      mockSettings,
      '/root',
      mockSpawn,
    )!;
    mockChildProcess.emit('close', 0);

    await expect(update).resolves.toBe(true);

    expect(emitSpy).toHaveBeenCalledWith('update-success', {
      message:
        'Update successful! The new version will be used on your next run.',
    });
  });
});

// 【補足】npm を使わない「スタンドアロン版」（インストーラーで ~/.local/lib/qwen-code 等に展開したもの）の
// 更新経路のテスト群。この場合は spawn ではなく performStandaloneUpdate() が使われる。
// 結果 'done'（即時適用）/ 'deferred'（終了後に適用）/ 例外 で通知内容が変わる。
// performStandaloneUpdate は非同期なので、vi.waitFor() で emit が呼ばれるまで待ってから検証する。
describe('handleAutoUpdate — standalone path', () => {
  let mockSpawn: Mock;
  let mockUpdateInfo: UpdateObject;
  let mockSettings: LoadedSettings;
  let emitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockSpawn = vi.fn();
    vi.clearAllMocks();
    emitSpy = vi.spyOn(updateEventEmitter, 'emit');
    mockUpdateInfo = {
      update: {
        latest: '2.0.0',
        current: '1.0.0',
        type: 'major',
        name: '@qwen-code/qwen-code',
      },
      message: 'An update is available!',
    };
    mockSettings = {
      merged: { general: { enableAutoUpdate: true } },
    } as LoadedSettings;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】updateCommand があってもスタンドアロン版なら npm を起動せず、インストール先と最新版を渡して更新する。
  it('calls performStandaloneUpdate and does NOT spawn npm', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm i -g @qwen-code/qwen-code@latest',
      updateMessage: '',
      isGlobal: false,
      isStandalone: true,
      standaloneDir: '/home/user/.local/lib/qwen-code',
      packageManager: PackageManager.NPM,
    });
    mockPerformStandaloneUpdate.mockResolvedValue('done');

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);
    await vi.waitFor(() =>
      expect(emitSpy).toHaveBeenCalledWith('update-success', expect.anything()),
    );

    expect(mockPerformStandaloneUpdate).toHaveBeenCalledWith(
      '/home/user/.local/lib/qwen-code',
      '2.0.0',
    );
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('emits deferred message when result is "deferred"', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: undefined,
      updateMessage: '',
      isGlobal: false,
      isStandalone: true,
      standaloneDir: '/home/user/.local/lib/qwen-code',
      packageManager: PackageManager.NPM,
    });
    mockPerformStandaloneUpdate.mockResolvedValue('deferred');

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);
    await vi.waitFor(() =>
      expect(emitSpy).toHaveBeenCalledWith('update-success', expect.anything()),
    );

    expect(emitSpy).toHaveBeenCalledWith('update-success', {
      message:
        'Update downloaded. It will be applied after you exit this session.',
    });
  });

  it('emits "done" success message when result is "done"', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: undefined,
      updateMessage: '',
      isGlobal: false,
      isStandalone: true,
      standaloneDir: '/home/user/.local/lib/qwen-code',
      packageManager: PackageManager.NPM,
    });
    mockPerformStandaloneUpdate.mockResolvedValue('done');

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);
    await vi.waitFor(() =>
      expect(emitSpy).toHaveBeenCalledWith('update-success', expect.anything()),
    );

    expect(emitSpy).toHaveBeenCalledWith('update-success', {
      message:
        'Update successful! The new version will be used on your next run.',
    });
  });

  // 【補足】更新が例外で失敗した場合は、エラー内容と「インストーラーを再実行して」という案内を含む失敗通知を出す。
  it('emits update-failed on rejection', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: undefined,
      updateMessage: '',
      isGlobal: false,
      isStandalone: true,
      standaloneDir: '/home/user/.local/lib/qwen-code',
      packageManager: PackageManager.NPM,
    });
    mockPerformStandaloneUpdate.mockRejectedValue(new Error('Download failed'));

    handleAutoUpdate(mockUpdateInfo, mockSettings, '/root', mockSpawn);
    await vi.waitFor(() =>
      expect(emitSpy).toHaveBeenCalledWith('update-failed', expect.anything()),
    );

    expect(emitSpy).toHaveBeenCalledWith('update-failed', {
      message:
        'Automatic update failed: Download failed. Re-run the installer to update manually.',
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

// 【補足】更新イベント → 履歴メッセージ変換のテスト群。
// isIdleRef（React の useRef 相当の { current } オブジェクト）が true なら即座に addItem、
// false（モデル応答中など）ならキューに保留し、flush() で順番どおりに出す。
// cleanup() はリスナー解除と保留キューの破棄を行う。
describe('setUpdateHandler', () => {
  let addItem: Mock;
  let setUpdateInfo: Mock;

  beforeEach(() => {
    addItem = vi.fn();
    setUpdateInfo = vi.fn();
    updateEventEmitter.removeAllListeners();
  });

  afterEach(() => {
    updateEventEmitter.removeAllListeners();
  });

  it('should call addItem immediately when idle', () => {
    const isIdleRef = { current: true };
    const { cleanup } = setUpdateHandler(addItem, setUpdateInfo, isIdleRef);

    updateEventEmitter.emit('update-success', {
      message: 'Update successful!',
    });

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: 'Update successful!',
      },
      expect.any(Number),
    );

    cleanup();
  });

  it('should use default success message when update-success has no message', () => {
    const isIdleRef = { current: true };
    const { cleanup } = setUpdateHandler(addItem, setUpdateInfo, isIdleRef);

    updateEventEmitter.emit('update-success', {});

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: 'Update successful! The new version will be used on your next run.',
      },
      expect.any(Number),
    );

    cleanup();
  });

  it('should use default failure message when update-failed has no message', () => {
    const isIdleRef = { current: true };
    const { cleanup } = setUpdateHandler(addItem, setUpdateInfo, isIdleRef);

    updateEventEmitter.emit('update-failed', {});

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.ERROR,
        text: 'Automatic update failed. Please try updating manually.',
      },
      expect.any(Number),
    );

    cleanup();
  });

  // 【補足】レジストリに届かず更新チェックを飛ばしただけ等の軽微な失敗は、severity: 'warning' で
  // エラーではなく警告として表示する（#7049 の対応）。
  it('should render update-failed with warning severity as a warning (#7049)', () => {
    const isIdleRef = { current: true };
    const { cleanup } = setUpdateHandler(addItem, setUpdateInfo, isIdleRef);

    updateEventEmitter.emit('update-failed', {
      message:
        'Update check skipped (registry unreachable) — run /update to retry.',
      severity: 'warning',
    });

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.WARNING,
        text: 'Update check skipped (registry unreachable) — run /update to retry.',
      },
      expect.any(Number),
    );

    cleanup();
  });

  it('should keep rendering update-failed as an error when severity is explicit error', () => {
    const isIdleRef = { current: true };
    const { cleanup } = setUpdateHandler(addItem, setUpdateInfo, isIdleRef);

    updateEventEmitter.emit('update-failed', {
      message: 'Automatic update failed. Please try updating manually.',
      severity: 'error',
    });

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.ERROR,
        text: 'Automatic update failed. Please try updating manually.',
      },
      expect.any(Number),
    );

    cleanup();
  });

  // 【補足】非アイドル中は表示しない（ストリーミング出力の途中に通知が割り込むのを防ぐ）。
  it('should defer addItem when not idle (update-success)', () => {
    const isIdleRef = { current: false };
    const { cleanup } = setUpdateHandler(addItem, setUpdateInfo, isIdleRef);

    updateEventEmitter.emit('update-success', {
      message: 'Update successful!',
    });

    expect(addItem).not.toHaveBeenCalled();

    cleanup();
  });

  it('should defer addItem when not idle (update-failed)', () => {
    const isIdleRef = { current: false };
    const { cleanup } = setUpdateHandler(addItem, setUpdateInfo, isIdleRef);

    updateEventEmitter.emit('update-failed', {
      message: 'Update failed',
    });

    expect(addItem).not.toHaveBeenCalled();

    cleanup();
  });

  it('should flush deferred notifications when flush is called', () => {
    const isIdleRef = { current: false };
    const { cleanup, flush } = setUpdateHandler(
      addItem,
      setUpdateInfo,
      isIdleRef,
    );

    updateEventEmitter.emit('update-success', {
      message: 'Update successful!',
    });

    expect(addItem).not.toHaveBeenCalled();

    isIdleRef.current = true;
    flush();

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: 'Update successful!',
      },
      expect.any(Number),
    );

    cleanup();
  });

  it('should flush update-failed notifications correctly', () => {
    const isIdleRef = { current: false };
    const { cleanup, flush } = setUpdateHandler(
      addItem,
      setUpdateInfo,
      isIdleRef,
    );

    updateEventEmitter.emit('update-failed', {
      message: 'Update failed',
    });

    expect(addItem).not.toHaveBeenCalled();

    flush();

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.ERROR,
        text: 'Update failed',
      },
      expect.any(Number),
    );

    cleanup();
  });

  // 【補足】保留した複数の通知は発生順（FIFO）に出ることを確認する。
  it('should flush multiple deferred notifications in order', () => {
    const isIdleRef = { current: false };
    const { cleanup, flush } = setUpdateHandler(
      addItem,
      setUpdateInfo,
      isIdleRef,
    );

    updateEventEmitter.emit('update-info', { message: 'Info message' });
    updateEventEmitter.emit('update-success', { message: 'Success!' });

    expect(addItem).not.toHaveBeenCalled();

    flush();

    expect(addItem).toHaveBeenCalledTimes(2);
    expect(addItem).toHaveBeenNthCalledWith(
      1,
      { type: MessageType.INFO, text: 'Info message' },
      expect.any(Number),
    );
    expect(addItem).toHaveBeenNthCalledWith(
      2,
      {
        type: MessageType.INFO,
        text: 'Success!',
      },
      expect.any(Number),
    );

    cleanup();
  });

  it('should clear pending notifications on cleanup', () => {
    const isIdleRef = { current: false };
    const { cleanup, flush } = setUpdateHandler(
      addItem,
      setUpdateInfo,
      isIdleRef,
    );

    updateEventEmitter.emit('update-success', { message: 'Success!' });
    expect(addItem).not.toHaveBeenCalled();

    cleanup();
    flush();

    // Pending queue was cleared by cleanup, so addItem should not be called
    // 保留キューは cleanup で破棄されたので、addItem は呼ばれないはず
    expect(addItem).not.toHaveBeenCalled();
  });

  it('should be a no-op when flushing an empty queue', () => {
    const isIdleRef = { current: true };
    const { cleanup, flush } = setUpdateHandler(
      addItem,
      setUpdateInfo,
      isIdleRef,
    );

    flush();

    expect(addItem).not.toHaveBeenCalled();

    cleanup();
  });

  it('should deliver immediately after transitioning from busy to idle', () => {
    const isIdleRef = { current: false };
    const { cleanup, flush } = setUpdateHandler(
      addItem,
      setUpdateInfo,
      isIdleRef,
    );

    // First event while busy — deferred
    // 処理中に来た最初のイベントは保留される
    updateEventEmitter.emit('update-info', { message: 'Deferred msg' });
    expect(addItem).not.toHaveBeenCalled();

    // Transition to idle
    // アイドル状態へ遷移
    isIdleRef.current = true;

    // Next event while idle — delivered immediately
    // アイドル中に来た次のイベントは即座に配信される
    updateEventEmitter.emit('update-info', { message: 'Immediate msg' });
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(addItem).toHaveBeenCalledWith(
      { type: MessageType.INFO, text: 'Immediate msg' },
      expect.any(Number),
    );

    // The earlier deferred message should still be in the queue
    // 先に保留したメッセージはまだキューに残っているはず（flush で出る）
    flush();
    expect(addItem).toHaveBeenCalledTimes(2);
    expect(addItem).toHaveBeenNthCalledWith(
      2,
      { type: MessageType.INFO, text: 'Deferred msg' },
      expect.any(Number),
    );

    cleanup();
  });
});

// 【補足】Homebrew でインストールした場合のテスト群（#9493 の対応）。
// 更新チェックは npm レジストリの最新版を見るが、Homebrew の formula 更新は遅れることがある。
// その間に「更新あり」と通知しても `brew upgrade` では何も起きず、通知が消えなくなるため、
// Homebrew 側の最新版（getHomebrewLatestVersion）も確認して通知を抑止する。
describe('handleAutoUpdate — Homebrew installs (#9493)', () => {
  let mockSettings: LoadedSettings;
  let mockUpdateInfo: UpdateObject;
  let emitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockT.mockImplementation(identityT);
    emitSpy = vi.spyOn(updateEventEmitter, 'emit');
    mockSettings = {
      merged: { general: { enableAutoUpdate: true } },
    } as LoadedSettings;
    // npm registry reports a newer version than the installed one...
    // npm レジストリはインストール済みより新しいバージョンを報告している…
    mockUpdateInfo = {
      update: {
        latest: '0.21.14',
        current: '0.21.13',
        type: 'patch',
        name: '@qwen-code/qwen-code',
      },
      message: 'Qwen Code update available! 0.21.13 → 0.21.14',
    };
    mockGetInstallationInfo.mockReturnValue({
      packageManager: PackageManager.HOMEBREW,
      isGlobal: true,
      updateMessage:
        'Installed via Homebrew. Please update with "brew upgrade".',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not notify when Homebrew offers nothing newer than the installed version', async () => {
    // ...but the Homebrew formula is still at the installed version, so
    // `brew upgrade` is a no-op and the npm-based notification can never be
    // cleared (#9493). It must be suppressed.
    // …しかし Homebrew の formula はまだインストール済みのバージョンのままなので、
    // `brew upgrade` は何もせず、npm 基準の通知はいつまでも消せない（#9493）。よって通知を抑止しなければならない。
    mockGetHomebrewLatestVersion.mockResolvedValue('0.21.13');

    await handleAutoUpdate(mockUpdateInfo, mockSettings, '/root');

    expect(emitSpy).not.toHaveBeenCalledWith(
      'update-received',
      expect.anything(),
    );
  });

  // 【補足】Homebrew にも新版がある場合は通知し、Homebrew 向け案内文は t() で翻訳されたものが使われることも確認する。
  it('still notifies when Homebrew offers a newer version', async () => {
    mockGetHomebrewLatestVersion.mockResolvedValue('0.21.14');
    mockT.mockImplementation((message: string) =>
      message.startsWith('Installed via Homebrew')
        ? 'translated Homebrew guidance'
        : message,
    );

    await handleAutoUpdate(mockUpdateInfo, mockSettings, '/root');

    expect(emitSpy).toHaveBeenCalledWith('update-received', {
      message:
        'Qwen Code update available! 0.21.13 → 0.21.14\n' +
        'translated Homebrew guidance',
    });
  });

  // 【補足】Homebrew の最新版が取得できない（null）ときは、安全側として通知を出す。
  it('still notifies when the Homebrew version cannot be determined', async () => {
    mockGetHomebrewLatestVersion.mockResolvedValue(null);

    await handleAutoUpdate(mockUpdateInfo, mockSettings, '/root');

    expect(emitSpy).toHaveBeenCalledWith('update-received', {
      message:
        'Qwen Code update available! 0.21.13 → 0.21.14\n' +
        'Installed via Homebrew. Please update with "brew upgrade".',
    });
  });

  // 【補足】Homebrew 以外のインストールでは無駄な brew 問い合わせをしない。
  it('does not query Homebrew for non-Homebrew installs', async () => {
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: undefined,
      updateMessage: 'Cannot determine update command.',
      isGlobal: false,
      packageManager: PackageManager.NPM,
    });

    await handleAutoUpdate(mockUpdateInfo, mockSettings, '/root');

    expect(mockGetHomebrewLatestVersion).not.toHaveBeenCalled();
  });
});
