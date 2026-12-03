/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../config/settings.js';
import {
  AppEvent,
  appEvents,
  type StartupIdeConnectionStatus,
} from '../utils/events.js';
import {
  startEarlyStartupPrefetches,
  startPostRenderPrefetches,
  UPDATE_CHECK_DELAY_MS,
} from './startup-prefetch.js';

// 【補足】このファイルの役割: startup/startup-prefetch.ts の単体テスト。startup-prefetch.ts は CLI 起動時の
// 「先回り処理（prefetch）」を担う:
//   - startEarlyStartupPrefetches(config): src/llm.tsx から呼ばれ、LLM API への事前接続（preconnect）を開始
//   - startPostRenderPrefetches(config, settings, opts): ui/startInteractiveUI.tsx などから初回描画の後に呼ばれ、
//     更新チェック（UPDATE_CHECK_DELAY_MS 待ってから）・自動更新・IDE 接続・テレメトリ初期化・
//     バックグラウンドの掃除（housekeeping）・バッチ結果の自動収集を、描画を止めずに裏で開始する
// 依存モジュール（core、更新チェック、IDE 接続など）はすべて vi.mock で置き換え、どの処理が
// どの条件で呼ばれたか・失敗が握りつぶされて起動を妨げないかを検証する。
// タイマーは vi.useFakeTimers() で偽物にし、待ち時間を advanceTimersByTimeAsync で一気に進める。
//
// 【補足】以下のモック関数は vi.hoisted() で作る。vi.mock() のファクトリはファイル先頭へ巻き上げられて
// import より前に実行されるため、通常の const だと未初期化のまま参照してしまう（AGENTS.md の注意点）。
const mockDebug = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
const mockPreconnectApi = vi.hoisted(() => vi.fn());
const mockRecordStartupEvent = vi.hoisted(() => vi.fn());
const mockCheckForUpdatesDetailed = vi.hoisted(() => vi.fn());
const mockHandleAutoUpdate = vi.hoisted(() => vi.fn());
const mockRequestUpdateOnExit = vi.hoisted(() => vi.fn());
const mockGetInstallationInfo = vi.hoisted(() => vi.fn());
const mockUpdateEventEmit = vi.hoisted(() => vi.fn());
const mockConnectIdeForStartup = vi.hoisted(() => vi.fn());
const mockDisconnectIde = vi.hoisted(() => vi.fn());
const mockGetIdeClientInstance = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ disconnect: mockDisconnectIde }),
);
const mockInitializeTelemetry = vi.hoisted(() => vi.fn());
const mockStartBackgroundHousekeeping = vi.hoisted(() => vi.fn());
const mockStartBatchAutoCollect = vi.hoisted(() => vi.fn());
const mockResolveEndpoint = vi.hoisted(() =>
  vi.fn((..._args: unknown[]) => ({
    apiKey: 'k',
    baseUrl: 'http://b',
    model: 'm',
  })),
);

// 【補足】core パッケージは、ロガー・IDE クライアント・テレメトリ初期化だけを持つ偽物に差し替える
// （本物を読み込むと core 全体が評価されて重く、副作用もあるため）。
vi.mock('@qwen-code/qwen-code-core', () => ({
  createDebugLogger: () => ({
    debug: mockDebug,
    warn: mockWarn,
  }),
  IdeClient: { getInstance: () => mockGetIdeClientInstance() },
  initializeTelemetry: (...args: unknown[]) => mockInitializeTelemetry(...args),
}));

vi.mock('../utils/apiPreconnect.js', () => ({
  preconnectApi: (...args: unknown[]) => mockPreconnectApi(...args),
}));

vi.mock('../utils/startupProfiler.js', () => ({
  recordStartupEvent: (...args: unknown[]) => mockRecordStartupEvent(...args),
}));

// 【補足】importOriginal で本物のモジュールを取り込み、checkForUpdatesDetailed だけを差し替える
// （UpdateCheckTimeoutError など本物のクラス・定数はテストでも使うため）。
vi.mock('../ui/utils/updateCheck.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/utils/updateCheck.js')>()),
  checkForUpdatesDetailed: (...args: unknown[]) =>
    mockCheckForUpdatesDetailed(...args),
}));

// 【補足】環境変数名の定数は本物と同じ値で用意する（テストでは process.env に直接その名前で設定するため）。
vi.mock('../utils/processUtils.js', () => ({
  CUSTOM_SANDBOX_IMAGE_ENV_VAR: 'QWEN_CODE_CUSTOM_SANDBOX_IMAGE',
  HOST_UPDATE_RELAUNCH_ENV_VAR: 'QWEN_CODE_HOST_UPDATE_RELAUNCH',
  SKIP_UPDATE_CHECK_ENV_VAR: 'QWEN_CODE_SKIP_UPDATE_CHECK_ONCE',
  requestUpdateOnExit: (...args: unknown[]) => mockRequestUpdateOnExit(...args),
}));

vi.mock('../ui/handleAutoUpdate.js', () => ({
  handleAutoUpdate: (...args: unknown[]) => mockHandleAutoUpdate(...args),
}));

vi.mock('../utils/installationInfo.js', () => ({
  getInstallationInfo: (...args: unknown[]) => mockGetInstallationInfo(...args),
}));

vi.mock('../utils/updateEventEmitter.js', () => ({
  updateEventEmitter: {
    emit: (...args: unknown[]) => mockUpdateEventEmit(...args),
  },
}));

// 【補足】翻訳関数 t() は、キー文字列の {{name}} をパラメータで埋めるだけの簡易版にする。
// 翻訳ファイルに依存せず、英語のキーそのものをメッセージとして検証できる。
vi.mock('../i18n/index.js', () => ({
  t: (key: string, params?: Record<string, string | number>) =>
    params
      ? key.replace(/\{\{(\w+)\}\}/g, (match, name) =>
          name in params ? String(params[name]) : match,
        )
      : key,
}));

vi.mock('../core/initializer.js', () => ({
  connectIdeForStartup: (...args: unknown[]) =>
    mockConnectIdeForStartup(...args),
}));

vi.mock('../services/housekeeping/scheduler.js', () => ({
  startBackgroundHousekeeping: (...args: unknown[]) =>
    mockStartBackgroundHousekeeping(...args),
}));

vi.mock('../commands/batch-auto-collect.js', () => ({
  startBatchAutoCollect: (...args: unknown[]) =>
    mockStartBatchAutoCollect(...args),
}));

vi.mock('../commands/batch.js', () => ({
  resolveEndpoint: (...args: unknown[]) => mockResolveEndpoint(...args),
}));

// 【補足】テストに必要なメソッドだけを持つ Config の偽物を作る。`as unknown as Config` は
// 「一度 unknown を経由して強制的に型を合わせる」二重の型アサーションで、本物の Config の全メソッドを
// 実装しなくてもコンパイルを通すための常套手段（実行時のチェックはない）。
// 既定は IDE モード有効・対話モード（interactive）。
function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    getModelsConfig: () => ({
      getCurrentAuthType: () => 'openai',
      getGenerationConfig: () => ({ baseUrl: 'https://api.openai.com/v1' }),
    }),
    getProxy: () => 'http://proxy.example',
    getProjectRoot: () => '/repo',
    getWorkingDir: () => '/repo',
    getIdeMode: () => true,
    isInteractive: () => true,
    ...overrides,
  } as unknown as Config;
}

// 【補足】general.enableAutoUpdate だけを指定できる LoadedSettings の偽物。undefined なら未設定（既定 = 有効扱い）。
function makeSettings(
  enableAutoUpdate: boolean | undefined = undefined,
): LoadedSettings {
  return {
    merged: {
      general: enableAutoUpdate === undefined ? {} : { enableAutoUpdate },
    },
  } as LoadedSettings;
}

describe('startupPrefetch', () => {
  // 【補足】各テストの前にモックの呼び出し履歴を消し、更新関連の環境変数を削除し、偽タイマーを有効にする。
  // 既定のモック応答は「最新版（up-to-date）」「npm でインストール」「IDE 接続成功」。
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['QWEN_CODE_CUSTOM_SANDBOX_IMAGE'];
    delete process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'];
    delete process.env['QWEN_CODE_SKIP_UPDATE_CHECK_ONCE'];
    vi.useFakeTimers();
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'up-to-date',
      currentVersion: '1.0.0',
    });
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
      packageManager: 'npm',
      isStandalone: false,
    });
    mockRequestUpdateOnExit.mockReturnValue(true);
    mockConnectIdeForStartup.mockResolvedValue(undefined);
    mockDisconnectIde.mockResolvedValue(undefined);
    mockGetIdeClientInstance.mockResolvedValue({
      disconnect: mockDisconnectIde,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // The update check waits UPDATE_CHECK_DELAY_MS before it starts.
  //
  // 日本語
  // 更新の確認は UPDATE_CHECK_DELAY_MS だけ待ってから始まる。
  async function settle() {
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_DELAY_MS);
    await vi.dynamicImportSettled();
  }

  // 【補足】アプリ全体のイベントバス appEvents に流れる「起動時 IDE 接続状態」イベントを配列に記録する。
  // UI はこのイベントで「接続中 / 接続済み / 失敗」を表示する。stop() でリスナーを外す（他テストへの漏れ防止）。
  function captureIdeConnectionStatuses() {
    const statuses: StartupIdeConnectionStatus[] = [];
    const listener = (status: StartupIdeConnectionStatus) => {
      statuses.push(status);
    };
    appEvents.on(AppEvent.StartupIdeConnectionStatusChanged, listener);
    return {
      statuses,
      stop: () => {
        appEvents.off(AppEvent.StartupIdeConnectionStatusChanged, listener);
      },
    };
  }

  // 【補足】事前接続には、現在の認証タイプ・baseUrl・プロキシ設定が渡される。最初の LLM リクエストの
  // TCP/TLS 接続確立の待ち時間を減らすため。
  it('starts API preconnect with resolved auth config', () => {
    const config = makeConfig();

    startEarlyStartupPrefetches(config);

    expect(mockPreconnectApi).toHaveBeenCalledWith('openai', {
      resolvedBaseUrl: 'https://api.openai.com/v1',
      proxy: 'http://proxy.example',
    });
  });

  // 【補足】preconnect は「完了」イベントを記録しないので、「開始」だけを記録すると起動プロファイラーの
  // 開始/完了の対応が崩れる。そのため開始イベントも記録しないことを確認する。
  it('does not record an unbalanced lifecycle event for API preconnect', () => {
    const config = makeConfig();

    startEarlyStartupPrefetches(config);

    expect(mockRecordStartupEvent).not.toHaveBeenCalledWith(
      'startup_prefetch_started',
      { name: 'api_preconnect' },
    );
  });

  // 【補足】同じ config で 2 回呼んでも 1 回しか実行しない（多重接続を防ぐ冪等性）。
  it('starts early prefetch only once per config', () => {
    const config = makeConfig();

    startEarlyStartupPrefetches(config);
    startEarlyStartupPrefetches(config);

    expect(mockPreconnectApi).toHaveBeenCalledTimes(1);
  });

  // 【補足】設定の取得で例外が出ても起動を止めず、デバッグログに残すだけにする（事前接続は最適化にすぎないため）。
  it('skips preconnect errors without throwing', () => {
    const config = makeConfig({
      getModelsConfig: () => {
        throw new Error('bad config');
      },
    } as Partial<Config>);

    expect(() => startEarlyStartupPrefetches(config)).not.toThrow();
    expect(mockPreconnectApi).not.toHaveBeenCalled();
    expect(mockDebug).toHaveBeenCalled();
  });

  // 【補足】遅延タスク（ここでは update_check）が成功すると、起動プロファイラーに開始と完了のイベントが記録される。
  // 非対話モードでは終了時の更新要求（requestUpdateOnExit）は行わない。
  it('records completed profiler lifecycle events for successful deferred tasks', async () => {
    const config = makeConfig({
      isInteractive: () => false,
    } as Partial<Config>);

    startPostRenderPrefetches(config, makeSettings());

    await settle();

    expect(mockCheckForUpdatesDetailed).toHaveBeenCalledTimes(1);
    expect(mockRequestUpdateOnExit).not.toHaveBeenCalled();
    expect(mockRecordStartupEvent).toHaveBeenCalledWith(
      'startup_prefetch_started',
      { name: 'update_check' },
    );
    expect(mockRecordStartupEvent).toHaveBeenCalledWith(
      'startup_prefetch_completed',
      { name: 'update_check' },
    );
  });

  // 【補足】更新チェックは起動直後の重い処理と競合しないよう遅らせる。1ms 手前ではまだ呼ばれず、
  // 待ち時間を過ぎると呼ばれることを確認する。
  it('waits UPDATE_CHECK_DELAY_MS before checking for updates', async () => {
    startPostRenderPrefetches(makeConfig(), makeSettings());

    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_DELAY_MS - 1);
    await vi.dynamicImportSettled();
    expect(mockCheckForUpdatesDetailed).not.toHaveBeenCalled();

    await settle();
    expect(mockCheckForUpdatesDetailed).toHaveBeenCalledTimes(1);
  });

  // 【補足】以下、更新が見つかった場合の分岐を検証する。npm でのインストールなら handleAutoUpdate
  // （裏で npm install を実行する）が呼ばれる。
  it('installs npm updates in the background after first render', async () => {
    const config = makeConfig();
    const settings = makeSettings();
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
    });

    startPostRenderPrefetches(config, settings);

    await settle();

    expect(mockHandleAutoUpdate).toHaveBeenCalledWith(
      {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
      settings,
      '/repo',
    );
    expect(mockRequestUpdateOnExit).not.toHaveBeenCalled();
  });

  // 【補足】更新コマンドがない（sudo が必要など）npm インストールでも handleAutoUpdate に任せ、
  // そこで手動手順の案内を表示させる。
  it('keeps manual guidance for npm installs without an update command', async () => {
    mockGetInstallationInfo.mockReturnValue({
      packageManager: 'npm',
      isGlobal: true,
      updateMessage: 'Update requires sudo.',
    });
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
    });

    startPostRenderPrefetches(makeConfig(), makeSettings());
    await settle();

    expect(mockHandleAutoUpdate).toHaveBeenCalledOnce();
    expect(mockRequestUpdateOnExit).not.toHaveBeenCalled();
  });

  // 【補足】pnpm などでインストールされていて、終了時に更新してくれる親プロセス（supervisor）もない場合は、
  // 「/update を実行してください」という案内メッセージを出す。
  it('prompts non-npm installs when no parent supervisor is available', async () => {
    mockRequestUpdateOnExit.mockReturnValue(false);
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'pnpm add -g @qwen-code/qwen-code@latest',
      packageManager: 'pnpm',
      isGlobal: true,
    });
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
    });

    startPostRenderPrefetches(makeConfig(), makeSettings());
    await settle();

    expect(mockUpdateEventEmit).toHaveBeenCalledWith('update-info', {
      message: 'Update available\nRun /update to install the update.',
    });
  });

  // 【補足】スタンドアロン版（単体バイナリ）は実行中に自分自身を置き換えられないため、終了時の更新を予約する。
  it('defers standalone updates until the session exits', async () => {
    const config = makeConfig();
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
    });
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'standalone update',
      packageManager: 'standalone',
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });

    startPostRenderPrefetches(config, makeSettings());

    await settle();

    expect(mockRequestUpdateOnExit).toHaveBeenCalledTimes(1);
    expect(mockHandleAutoUpdate).not.toHaveBeenCalled();
  });

  // 【補足】サンドボックスのコンテナ内で動いている場合（QWEN_CODE_HOST_UPDATE_RELAUNCH が設定されている）、
  // コンテナ内では更新せず、ホスト側で /update するよう案内する。'false' の場合は次のテストのとおり手動更新の案内。
  it('keeps a container running until the user updates the host', async () => {
    process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'] = 'true';
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
    });

    startPostRenderPrefetches(makeConfig(), makeSettings());
    await settle();

    expect(mockRequestUpdateOnExit).not.toHaveBeenCalled();
    expect(mockGetInstallationInfo).not.toHaveBeenCalled();
    expect(mockUpdateEventEmit).toHaveBeenCalledWith('update-info', {
      message:
        'Update available\nRun /update to install the update on the host.',
    });
  });

  it('keeps a container running when the host requires manual updates', async () => {
    process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'] = 'false';
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
    });

    startPostRenderPrefetches(makeConfig(), makeSettings());
    await settle();

    expect(mockRequestUpdateOnExit).not.toHaveBeenCalled();
    expect(mockHandleAutoUpdate).not.toHaveBeenCalled();
    expect(mockUpdateEventEmit).toHaveBeenCalledWith('update-info', {
      message:
        'Update available\nUpdate Qwen Code on the host, then restart the sandbox.',
    });
  });

  // 【補足】更新後の再起動直後は、もう一度更新チェックしても無意味なので 1 回だけスキップする。
  it('skips one automatic update check after an update relaunch', async () => {
    process.env['QWEN_CODE_SKIP_UPDATE_CHECK_ONCE'] = 'true';

    try {
      startPostRenderPrefetches(makeConfig(), makeSettings());
      await settle();

      expect(mockCheckForUpdatesDetailed).not.toHaveBeenCalled();
    } finally {
      delete process.env['QWEN_CODE_SKIP_UPDATE_CHECK_ONCE'];
    }
  });

  // 【補足】ユーザーが独自のサンドボックスイメージを指定している場合、バージョン管理はユーザーに任せ、更新チェックをしない。
  it('leaves explicitly configured sandbox images user-managed', async () => {
    process.env['QWEN_CODE_CUSTOM_SANDBOX_IMAGE'] =
      'example.com/custom-qwen:1.0.0';

    try {
      startPostRenderPrefetches(makeConfig(), makeSettings());
      await settle();

      expect(mockCheckForUpdatesDetailed).not.toHaveBeenCalled();
      expect(mockRequestUpdateOnExit).not.toHaveBeenCalled();
    } finally {
      delete process.env['QWEN_CODE_CUSTOM_SANDBOX_IMAGE'];
    }
  });

  // 【補足】更新チェックが永遠に終わらない（解決しない Promise）場合でも、IDE 接続や housekeeping は開始される。
  // 各タスクが互いの完了を待たずに並行して動くことの確認。
  it('starts post-render tasks without awaiting completion', async () => {
    const config = makeConfig();
    const updatePromise = new Promise<null>(() => {});
    mockCheckForUpdatesDetailed.mockReturnValue(updatePromise);

    startPostRenderPrefetches(config, makeSettings(), { connectIde: true });

    await settle();

    expect(mockCheckForUpdatesDetailed).toHaveBeenCalledTimes(1);
    expect(mockConnectIdeForStartup).toHaveBeenCalledWith(config);
    expect(mockStartBackgroundHousekeeping).toHaveBeenCalledWith(
      config,
      expect.any(Object),
    );
  });

  it('does not run update check when auto-update is disabled', async () => {
    const config = makeConfig();

    startPostRenderPrefetches(config, makeSettings(false), {
      connectIde: true,
    });

    await settle();

    expect(mockCheckForUpdatesDetailed).not.toHaveBeenCalled();
    expect(mockConnectIdeForStartup).toHaveBeenCalledWith(config);
  });

  // 【補足】以下 3 つは、更新チェック失敗の理由（レジストリのエラー / タイムアウト / ネットワーク不通）ごとに
  // 適切な警告メッセージが UI へ通知されることを確認する。失敗しても起動は継続する。
  it('surfaces update check errors as a warning through the update event emitter', async () => {
    const config = makeConfig();
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'error',
      error: new Error('registry unavailable'),
    });

    startPostRenderPrefetches(config, makeSettings());

    await settle();

    expect(mockUpdateEventEmit).toHaveBeenCalledWith('update-failed', {
      message: 'Update check skipped (registry error) — run /update to retry.',
      severity: 'warning',
    });
    expect(mockRequestUpdateOnExit).not.toHaveBeenCalled();
  });

  it('reports a timeout-specific reason when the update check times out', async () => {
    const config = makeConfig();
    const { UpdateCheckTimeoutError, FETCH_TIMEOUT_MS } = await import(
      '../ui/utils/updateCheck.js'
    );
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'error',
      error: new UpdateCheckTimeoutError(FETCH_TIMEOUT_MS, 'latest'),
    });

    startPostRenderPrefetches(config, makeSettings());

    await settle();

    expect(mockUpdateEventEmit).toHaveBeenCalledWith('update-failed', {
      message: `Update check skipped (registry did not respond within ${Math.round(FETCH_TIMEOUT_MS / 1000)}s) — run /update to retry.`,
      severity: 'warning',
    });
  });

  it('reports an offline-specific reason when the registry is unreachable', async () => {
    const config = makeConfig();
    const error = new Error('getaddrinfo failed') as NodeJS.ErrnoException;
    error.code = 'ENOTFOUND';
    mockCheckForUpdatesDetailed.mockResolvedValue({
      status: 'error',
      error,
    });

    startPostRenderPrefetches(config, makeSettings());

    await settle();

    expect(mockUpdateEventEmit).toHaveBeenCalledWith('update-failed', {
      message:
        'Update check skipped (registry unreachable) — run /update to retry.',
      severity: 'warning',
    });
  });

  // 【補足】以下は IDE（VS Code など）との接続処理。opts.connectIde: true かつ IDE モード有効のときだけ接続する。
  it('requires connectIde option before connecting IDE', async () => {
    const config = makeConfig();
    const { statuses, stop } = captureIdeConnectionStatuses();

    try {
      startPostRenderPrefetches(config, makeSettings());

      await settle();

      expect(mockConnectIdeForStartup).not.toHaveBeenCalled();
      expect(statuses).toEqual([]);
    } finally {
      stop();
    }
  });

  it('does not connect IDE when IDE mode is disabled', async () => {
    const config = makeConfig({ getIdeMode: () => false } as Partial<Config>);
    const { statuses, stop } = captureIdeConnectionStatuses();

    try {
      startPostRenderPrefetches(config, makeSettings(), { connectIde: true });

      await settle();

      expect(mockConnectIdeForStartup).not.toHaveBeenCalled();
      expect(statuses).toEqual([]);
    } finally {
      stop();
    }
  });

  it('emits IDE connecting and connected statuses for deferred IDE startup', async () => {
    const config = makeConfig();
    const { statuses, stop } = captureIdeConnectionStatuses();

    try {
      startPostRenderPrefetches(config, makeSettings(), { connectIde: true });

      await settle();

      expect(statuses).toEqual([
        { state: 'connecting' },
        { state: 'connected' },
      ]);
    } finally {
      stop();
    }
  });

  // 【補足】IDE 接続が応答しないまま 15 秒経つとタイムアウトとして失敗状態を通知し、中途半端な接続を
  // disconnect で後始末する。
  it('fails deferred IDE connection when the startup connect hangs', async () => {
    vi.useFakeTimers();
    const config = makeConfig();
    const hangingConnect = new Promise<void>(() => {});
    mockConnectIdeForStartup.mockReturnValue(hangingConnect);
    const { statuses, stop } = captureIdeConnectionStatuses();

    try {
      startPostRenderPrefetches(config, makeSettings(), { connectIde: true });

      await settle();
      await vi.advanceTimersByTimeAsync(15_000);

      expect(statuses).toEqual([
        { state: 'connecting' },
        {
          state: 'failed',
          message: 'ide_connect timed out after 15000ms',
        },
      ]);
      expect(mockRecordStartupEvent).toHaveBeenCalledWith(
        'startup_prefetch_failed',
        { name: 'ide_connect' },
      );
      expect(mockWarn).toHaveBeenCalledWith(
        'ide_connect failed:',
        expect.objectContaining({
          message: 'ide_connect timed out after 15000ms',
        }),
      );
      expect(mockDisconnectIde).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  // 【補足】タイムアウト後に遅れて接続が成功した場合も、すでに失敗扱いにしているので再度 disconnect する
  // （UI の状態と実際の接続状態が食い違うのを防ぐ）。`let resolveConnect!:` の `!` は「後で必ず代入される」
  // ことをコンパイラに伝える明確な代入アサーション。
  it('disconnects IDE again if startup connect succeeds after timeout', async () => {
    vi.useFakeTimers();
    const config = makeConfig();
    let resolveConnect!: () => void;
    const delayedSuccess = new Promise<void>((resolve) => {
      resolveConnect = resolve;
    });
    mockConnectIdeForStartup.mockReturnValue(delayedSuccess);

    startPostRenderPrefetches(config, makeSettings(), { connectIde: true });

    await settle();
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();

    expect(mockDisconnectIde).toHaveBeenCalledTimes(1);

    resolveConnect();
    await settle();

    expect(mockDisconnectIde).toHaveBeenCalledTimes(2);
    expect(mockWarn).toHaveBeenCalledWith(
      'ide_connect failed:',
      expect.objectContaining({
        message: 'ide_connect timed out after 15000ms',
      }),
    );
  });

  // 【補足】タイムアウト前に接続が失敗した場合は、そのエラーメッセージで失敗状態を通知する（disconnect は不要）。
  it('fails deferred IDE connection when the startup connect rejects quickly', async () => {
    const config = makeConfig();
    const error = new Error('connection refused');
    mockConnectIdeForStartup.mockRejectedValue(error);
    const { statuses, stop } = captureIdeConnectionStatuses();

    try {
      startPostRenderPrefetches(config, makeSettings(), { connectIde: true });

      await settle();

      expect(statuses).toEqual([
        { state: 'connecting' },
        { state: 'failed', message: 'connection refused' },
      ]);
      expect(mockRecordStartupEvent).toHaveBeenCalledWith(
        'startup_prefetch_failed',
        { name: 'ide_connect' },
      );
      expect(mockWarn).toHaveBeenCalledWith('ide_connect failed:', error);
      expect(mockDisconnectIde).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  // 【補足】タイムアウト後に届いた本来のエラーは、未処理の Promise 拒否にせずデバッグログに残す。
  it('logs the underlying IDE connection error after timeout', async () => {
    vi.useFakeTimers();
    const config = makeConfig();
    let rejectConnect!: (error: Error) => void;
    const delayedFailure = new Promise<void>((_, reject) => {
      rejectConnect = reject;
    });
    mockConnectIdeForStartup.mockReturnValue(delayedFailure);

    startPostRenderPrefetches(config, makeSettings(), { connectIde: true });

    await settle();
    await vi.advanceTimersByTimeAsync(15_000);

    const underlyingError = new Error('socket closed');
    rejectConnect(underlyingError);
    await settle();

    expect(mockWarn).toHaveBeenCalledWith(
      'ide_connect failed:',
      expect.objectContaining({
        message: 'ide_connect timed out after 15000ms',
      }),
    );
    expect(mockDebug).toHaveBeenCalledWith(
      'ide_connect underlying error after timeout:',
      underlyingError,
    );
  });

  // 【補足】以下 3 つはテレメトリ（利用状況の計測）の初期化。opts.initializeTelemetry: true のときだけ行い、
  // 失敗しても例外を外へ出さず警告ログにとどめる。
  it('initializes telemetry when requested', async () => {
    const config = makeConfig();

    startPostRenderPrefetches(config, makeSettings(), {
      initializeTelemetry: true,
    });

    await settle();

    expect(mockInitializeTelemetry).toHaveBeenCalledWith(config);
  });

  it('does not initialize telemetry unless requested', async () => {
    const config = makeConfig();

    startPostRenderPrefetches(config, makeSettings());

    await settle();

    expect(mockInitializeTelemetry).not.toHaveBeenCalled();
  });

  it('swallows telemetry initialization failures', async () => {
    const config = makeConfig();
    const error = new Error('otel unavailable');
    mockInitializeTelemetry.mockImplementation(() => {
      throw error;
    });

    expect(() =>
      startPostRenderPrefetches(config, makeSettings(), {
        initializeTelemetry: true,
      }),
    ).not.toThrow();

    await settle();

    expect(mockWarn).toHaveBeenCalledWith('telemetry_init failed:', error);
  });

  // 【補足】更新チェックの Promise 自体が reject しても、例外は呼び出し元へ伝わらず、警告ログと UI への通知になる。
  it('swallows deferred task failures', async () => {
    const config = makeConfig();
    const error = new Error('network down');
    mockCheckForUpdatesDetailed.mockRejectedValue(error);

    expect(() =>
      startPostRenderPrefetches(config, makeSettings()),
    ).not.toThrow();

    await settle();

    expect(mockWarn).toHaveBeenCalledWith('update_check failed:', error);
    expect(mockUpdateEventEmit).toHaveBeenCalledWith('update-failed', {
      message: 'Update check skipped (registry error) — run /update to retry.',
      severity: 'warning',
    });
  });

  // 【補足】非対話モード（パイプ実行など）は短命なので、バックグラウンドの掃除処理を始めない。
  it('does not start housekeeping for non-interactive configs', async () => {
    const config = makeConfig({
      isInteractive: () => false,
    } as Partial<Config>);

    startPostRenderPrefetches(config, makeSettings());

    await settle();

    expect(mockStartBackgroundHousekeeping).not.toHaveBeenCalled();
  });

  // 【補足】対話セッションでは既定でバッチタスクの結果自動収集を開始する。収集の範囲・API エンドポイントの解決方法・
  // 通知の経路が正しく渡されているかを、startBatchAutoCollect に渡されたオプションを取り出して検証する。
  it('starts batch auto-collect for interactive sessions by default', async () => {
    // Update check off: when it and auto-collect import the mocked update
    // emitter in the same tick, vitest hands one of them the real module.
    //
    // 日本語
    // 更新確認が無効な場合の検査。更新確認と自動収集が同じ tick でモックの更新通知モジュールを
    // インポートすると、Vitest は一方に実物のモジュールを渡す。
    const settings = makeSettings(false);
    // The working directory, not the project root, scopes the collector.
    //
    // 日本語
    // 収集対象の範囲は作業ディレクトリで決まる。プロジェクトのルートとは限らない。
    startPostRenderPrefetches(
      makeConfig({ getWorkingDir: () => '/repo/sub' } as Partial<Config>),
      settings,
    );

    await vi.dynamicImportSettled();

    expect(mockStartBatchAutoCollect).toHaveBeenCalledTimes(1);
    const options = mockStartBatchAutoCollect.mock.calls[0][0] as {
      projectRoot: string;
      notify: (message: string) => void;
    };
    expect(options).toMatchObject({ projectRoot: '/repo/sub' });
    expect(
      (
        options as unknown as { resolveEndpoint: () => unknown }
      ).resolveEndpoint(),
    ).toMatchObject({ baseUrl: 'http://b' });
    // The session's own loaded settings, not a re-read from disk.
    //
    // 日本語
    // 現在のセッションが読み込んだ設定を使う。ディスクから読み直さない。
    expect(mockResolveEndpoint).toHaveBeenCalledWith(
      process.env,
      expect.objectContaining({ settings: settings.merged }),
    );
    // Notices go through the update-notice channel, deferred while streaming.
    //
    // 日本語
    // 更新通知は専用の経路で送り、ストリーミング中は表示を待つ。
    options.notify('Batch task t: 2 result(s) delivered.');
    expect(mockUpdateEventEmit).toHaveBeenCalledWith('update-info', {
      message: 'Batch task t: 2 result(s) delivered.',
    });
  });

  // 【補足】設定で無効化されている場合と非対話モードの場合は、自動収集を開始しない。
  it('honors general.batchAutoCollect and skips non-interactive sessions', async () => {
    startPostRenderPrefetches(makeConfig(), {
      merged: { general: { batchAutoCollect: false } },
    } as LoadedSettings);
    startPostRenderPrefetches(
      makeConfig({ isInteractive: () => false } as Partial<Config>),
      makeSettings(),
    );
    await vi.dynamicImportSettled();
    expect(mockStartBatchAutoCollect).not.toHaveBeenCalled();
  });

  // 【補足】同じ config で 2 回呼んでも各タスクは 1 回しか起動しない（再描画などで重複起動しないため）。
  it('starts post-render prefetch only once per config', async () => {
    const config = makeConfig();

    startPostRenderPrefetches(config, makeSettings());
    startPostRenderPrefetches(config, makeSettings());

    await settle();

    expect(mockCheckForUpdatesDetailed).toHaveBeenCalledTimes(1);
    expect(mockStartBatchAutoCollect).toHaveBeenCalledTimes(1);
  });
});
