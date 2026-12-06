/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuiltinPluginContext } from '@qwen-code/core';
import { QwenInstallationPlugin } from './plugin.js';
import { AUTO_UPDATE_DELAY_MS } from './update/updateTypes.js';

// 【補足】このファイルの役割: plugin.ts の QwenInstallationPlugin（CLI に組み込まれる
// インストール管理プラグイン）の単体テスト。起動後のバックグラウンド更新確認が
// 「いつ始まり・いつ始まらないか」と、設定に応じて通知のみ／自動更新に分かれることを検証する。
// 実際の確認・更新処理（qwen/operations.ts）と UI へのイベント通知はモックに置き換え、
// フェイクタイマーで AUTO_UPDATE_DELAY_MS（起動後の待ち時間）を一瞬で進める。

// 【補足】vi.hoisted() で作ったモック関数は、ファイル先頭へ巻き上げられる vi.mock() からも参照できる。
// check = 最新版の確認、update = 更新の実行、paused = ロールバック後の一時停止中か、emit = UI 通知。
const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  update: vi.fn(),
  paused: vi.fn(),
  emit: vi.fn(),
}));
vi.mock('./qwen/operations.js', () => ({
  createQwenInstallation: () => ({
    check: mocks.check,
    update: mocks.update,
    isPaused: mocks.paused,
  }),
}));
vi.mock('../utils/updateEventEmitter.js', () => ({
  updateEventEmitter: { emit: mocks.emit },
}));

// 【補足】プラグインに渡すホスト側コンテキスト（BuiltinPluginContext）の偽物を作るヘルパー。
// - abort: アプリ終了などを表す中断シグナル（AbortController）。
// - ready: whenReady() が返す Promise を外から解決する関数。初回の権限確認などが終わって
//   「バックグラウンド処理を始めてよい」状態になったことを表す。`let ready!:` の `!` は
//   「後で必ず代入される」ことを TypeScript に伝える明確な代入アサーション。
// - settings: getSetting() のモック。既定は自動更新・通知ともに有効。
function host(mode: 'interactive' | 'headless' = 'interactive') {
  const abort = new AbortController();
  let ready!: () => void;
  const permission = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const settings = vi.fn(async () => ({
    enableAutoUpdate: true,
    enableAutoUpdateNotification: true,
  }));
  const value: BuiltinPluginContext = {
    mode,
    signal: abort.signal,
    localSession: true,
    runtime: { prepare: vi.fn(async () => {}), getSetting: settings },
    whenReady: () => permission,
    getLaunchSetting: () => undefined,
    isSettingSourceAllowed: () => true,
    notifyChanged: async () => {},
  };
  return { value, ready, abort, settings };
}
// 【補足】共通の前準備: フェイクタイマーを有効化し、リリース配布元 URL を設定（未設定だと
// 更新機能が無効なビルドとみなされる）、DEV=false にして開発モードの除外を外す。
// 既定では「一時停止なし・1.0.0 → 1.0.1 が利用可能・更新成功」を返す。
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('QWEN_CODE_RELEASE_BASE_URL', 'https://qwen.example.test/1.x');
  vi.stubEnv('DEV', false);
  mocks.paused.mockResolvedValue(false);
  mocks.check.mockResolvedValue({
    current: '1.0.0',
    latest: '1.0.1',
    available: true,
  });
  mocks.update.mockResolvedValue({ version: '1.0.1', changed: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

// 【補足】プラグインを初期化して ready を解決し、更新確認用のタイマーが 1 個登録されるまで待つ。
async function start(
  plugin: QwenInstallationPlugin,
  context: ReturnType<typeof host>,
) {
  await plugin.initialize(context.value);
  context.ready();
  // Let readiness and the lazy release-configuration import settle before the timer.
  // タイマーを進める前に、準備処理とリリース設定の遅延インポートが完了するのを待つ。
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
}
describe('Qwen installation plugin', () => {
  // 【補足】install / update / rollback / configure-path の 4 サブコマンドを 'local' 起動
  // （ローカルだけで完結するコマンド）として宣言し、コマンド定義の取得だけでは更新確認が走らないこと。
  it('declares local commands without starting background work', () => {
    expect(
      new QwenInstallationPlugin()
        .getTerminalCommands()
        .map(({ command, startup }) => [command.name(), startup]),
    ).toEqual([
      ['install', 'local'],
      ['update', 'local'],
      ['rollback', 'local'],
      ['configure-path', 'local'],
    ]);
    expect(mocks.check).not.toHaveBeenCalled();
  });
  // 【補足】ready になる前はタイマーを登録しないこと。待ち時間経過後は、確認で得た版（1.0.1）を
  // 明示して自動更新すること（確認と更新の間に最新版が変わっても、確認した版に固定するため）。
  // 設定は workspaceRoot の 'general' から読み、runtime.prepare()（重い初期化）は呼ばないこと。
  it('waits for readiness and pins the checked release when updating', async () => {
    const plugin = new QwenInstallationPlugin('/workspace');
    const context = host();
    await plugin.initialize(context.value);
    expect(vi.getTimerCount()).toBe(0);
    await start(plugin, context);
    await vi.advanceTimersByTimeAsync(AUTO_UPDATE_DELAY_MS);
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
      version: '1.0.1',
      automatic: true,
    });
    expect(context.settings).toHaveBeenCalledWith('/workspace', 'general');
    expect(context.value.runtime?.prepare).not.toHaveBeenCalled();
    await plugin.dispose();
  });
  // 【補足】自動更新が無効で通知だけ有効な設定なら、更新は実行せず 'update-received' イベントで
  // 新しい版の存在だけを UI に知らせること（isUpdating: true は付かない）。
  it('supports notification-only settings without installing', async () => {
    const plugin = new QwenInstallationPlugin();
    const context = host();
    context.settings.mockResolvedValue({
      enableAutoUpdate: false,
      enableAutoUpdateNotification: true,
    });
    await start(plugin, context);
    await vi.advanceTimersByTimeAsync(AUTO_UPDATE_DELAY_MS);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.emit).toHaveBeenCalledWith(
      'update-received',
      expect.not.objectContaining({ isUpdating: true }),
    );
    await plugin.dispose();
  });
  // 【補足】ユーザーがロールバックした直後の一時停止期間中は、更新確認自体を行わないこと
  // （ロールバックした版がすぐ自動更新で上書きされるのを防ぐ）。
  it('does not check during the rollback pause', async () => {
    mocks.paused.mockResolvedValue(true);
    const plugin = new QwenInstallationPlugin();
    await start(plugin, host());
    await vi.advanceTimersByTimeAsync(AUTO_UPDATE_DELAY_MS);
    expect(mocks.check).not.toHaveBeenCalled();
    await plugin.dispose();
  });
  // 【補足】待ち時間中に中断シグナルが発火したら、予約済みの更新確認を取り消すこと。
  it('cancels pending work on abort', async () => {
    const plugin = new QwenInstallationPlugin();
    const context = host();
    await start(plugin, context);
    context.abort.abort();
    await vi.advanceTimersByTimeAsync(AUTO_UPDATE_DELAY_MS);
    expect(mocks.check).not.toHaveBeenCalled();
    await plugin.dispose();
  });
  // 【補足】非対話（headless）モードの場合や、配布元 URL が設定されていないビルドの場合は、
  // 対話モードであっても更新確認を一切開始しないこと。
  it('does not start for headless entries or an unconfigured build', async () => {
    for (const mode of ['headless', 'interactive'] as const) {
      vi.stubEnv('QWEN_CODE_RELEASE_BASE_URL', '');
      const plugin = new QwenInstallationPlugin();
      const context = host(mode);
      await plugin.initialize(context.value);
      context.ready();
      await vi.advanceTimersByTimeAsync(AUTO_UPDATE_DELAY_MS * 2);
      await plugin.dispose();
    }
    expect(mocks.check).not.toHaveBeenCalled();
  });
});
