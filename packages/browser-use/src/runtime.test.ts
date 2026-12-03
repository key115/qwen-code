/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { arePermissionBitsEnforced } from './test-utils/permission-bits.js';

// 【補足】このファイルの役割: runtime.ts の createBrowserBackend()（Browser Use のバックエンド生成。
// sdk/context.ts から呼ばれる）の単体テスト。Chrome Native Messaging Host のインストーラーと
// Chrome プロファイル探索をモックし、process.platform と環境変数を差し替えて、
// (1) Host 登録の要否判定（管理されたエンドポイント指定時は登録しない）、
// (2) 登録失敗・他プログラム所有のマニフェスト等のエラーメッセージ、
// (3) Host を登録できない OS（win32）では接続待ちを即座に打ち切ること、を検証する。
// vi.useFakeTimers() で時間を進め、35 秒の接続待ちを実時間で待たずに確認している。
// 【補足】installer はインストーラーのモック。既定では ready: true（登録成功）を返す。
// vi.hoisted() により、ファイル先頭に巻き上げられる vi.mock() のファクトリから参照できる。
const installer = vi.hoisted(() => ({
  ensure: vi.fn(async () => ({
    launcherPath: '/tmp/qwen-home/.qwen/browser-use/host.sh',
    manifestPaths: [] as string[],
    installedPaths: [] as string[],
    ready: true,
    skippedForeignPaths: [] as string[],
  })),
  home: vi.fn(() => '/tmp/qwen-home'),
}));

vi.mock('./native-host-installer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./native-host-installer.js')>()),
  ensureChromeNativeHost: installer.ensure,
  describeChromeProfiles: vi.fn(async () => new Map()),
  nativeHostInstallHome: installer.home,
}));

// No published endpoint anywhere, so a wait can only end at its deadline. The
// poll loop, the deadline and the platform guard stay the real ones.
// 公開されたエンドポイントはどこにも無いので、待機は期限切れでしか終わらない。
// ポーリングループ・期限・プラットフォームのガードは本物のまま使う。
const discovery = vi.hoisted(() => ({
  discover: vi.fn(async (): Promise<never[]> => []),
}));

vi.mock('./bridge/discovery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./bridge/discovery.js')>()),
  discoverChromeProfiles: discovery.discover,
}));

import { createBrowserBackend } from './runtime.js';

// 【補足】各テスト前に偽タイマーを有効化し、DISCOVERY_DIR を空にする。テスト後はモック・スパイ・
// 環境変数・タイマーをすべて元に戻し、テスト間の干渉を防ぐ。
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', '');
});

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('createBrowserBackend', () => {
  // 【補足】空白だけの環境変数は「管理されたエンドポイント指定なし」とみなし、Host を登録すること。
  it('sets up the Host when managed endpoint overrides contain only whitespace', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', ' \t ');
    vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', ' \t ');
    await createBrowserBackend();
    expect(installer.ensure).toHaveBeenCalledOnce();
  });
  // 【補足】どのプロファイルにも登録できない（ready: false）場合、後でタイムアウトするのではなく
  // 「Chrome を一度起動して」という案内付きで即座に失敗すること。
  it('reports a Chrome without any profile root instead of timing out later', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    installer.ensure.mockResolvedValue({
      ...(await installer.ensure()),
      ready: false,
    });
    await expect(createBrowserBackend()).rejects.toThrow(
      /could not register its Native Host.*Start Chrome once/,
    );
  });

  // 【補足】より新しいプロトコルの Host が既にあり、ダウングレードを拒否した例外をそのまま伝えること。
  it('surfaces a refused downgrade of a newer installed Host', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    installer.ensure.mockRejectedValueOnce(
      new Error('The installed Browser Use Native Host speaks protocol 4'),
    );
    await expect(createBrowserBackend()).rejects.toThrow(/protocol 4/);
  });

  // 【補足】拡張機能の設定ファイルが無くても Host を登録でき、インストーラーに homeDir と
  // native-host.js のパスが渡されること。
  it('sets up the Host without requiring installed extension preferences', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');

    await expect(createBrowserBackend()).resolves.toBeDefined();

    expect(installer.ensure).toHaveBeenCalledWith({
      homeDir: '/tmp/qwen-home',
      nativeHostPath: expect.stringMatching(/native-host\.js$/),
    });
  });

  // 【補足】Chrome の Secure Preferences が読めない（mode 000）場合でも初期化に成功すること。
  // パーミッションが効かない環境（root / Windows）では検証にならないので skip する。
  it.skipIf(!arePermissionBitsEnforced())(
    'initializes when Chrome preference files are unreadable',
    async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qbu-init-'));
      const profile = path.join(
        home,
        'Library/Application Support/Google/Chrome/Default',
      );
      fs.mkdirSync(profile, { recursive: true });
      const preferences = path.join(profile, 'Secure Preferences');
      fs.writeFileSync(preferences, '{}', { mode: 0o000 });
      installer.home.mockReturnValue(home);
      try {
        expect(() => fs.readFileSync(preferences)).toThrow();
        await expect(createBrowserBackend()).resolves.toBeDefined();
        expect(installer.ensure).toHaveBeenCalledOnce();
      } finally {
        fs.chmodSync(preferences, 0o600);
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  // 【補足】登録が EACCES で拒否された場合、「Chrome が無い」と誤報せず元の例外をそのまま投げること。
  it('reports a denied Host registration instead of claiming Chrome is missing', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    const error = Object.assign(new Error('Host manifest access denied'), {
      code: 'EACCES',
    });
    installer.ensure.mockRejectedValueOnce(error);

    await expect(createBrowserBackend()).rejects.toBe(error);
  });

  // 【補足】他プログラムが所有するマニフェストを飛ばした場合、stderr に 1 回だけ警告し、処理は続行すること。
  it('warns about a skipped foreign manifest without aborting', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    const foreign =
      '/tmp/qwen-home/.config/google-chrome/NativeMessagingHosts/com.qwen.browser_use.json';
    installer.ensure.mockResolvedValue({
      ...(await installer.ensure()),
      skippedForeignPaths: [foreign],
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    await expect(createBrowserBackend()).resolves.toBeDefined();

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]![0]).toContain(foreign);
    expect(stderr.mock.calls[0]![0]).toContain(
      'another program owns the Chrome Native Messaging manifest',
    );
  });

  // 【補足】他プログラム所有のマニフェストが原因で ready にならない場合、そのパスを名指しして
  // 「削除または移動して」と案内するエラーになること。
  it('identifies a foreign manifest when it prevents installation from being ready', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    const foreign = '/tmp/other-owned/com.qwen.browser_use.json';
    installer.ensure.mockResolvedValue({
      ...(await installer.ensure()),
      ready: false,
      skippedForeignPaths: [foreign],
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    await expect(createBrowserBackend()).rejects.toThrow(
      new RegExp('Another program owns ' + foreign + '; remove or move it'),
    );
    expect(stderr.mock.calls[0]![0]).toContain(foreign);
  });

  // 【補足】管理されたソケットパス / 探索ディレクトリが指定されていれば、Host をインストールしないこと。
  it.each([
    ['QWEN_BROWSER_USE_SOCKET_PATH', '/tmp/managed.sock'],
    ['QWEN_BROWSER_USE_DISCOVERY_DIR', '/tmp/managed-discovery'],
  ])(
    'does not install when a managed %s is configured',
    async (name, value) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
      vi.stubEnv(name, value);

      await createBrowserBackend();

      expect(installer.ensure).not.toHaveBeenCalled();
    },
  );

  // 【補足】Host を登録できない OS（win32 として偽装）では、browsers.list が 1 秒以内に空配列で
  // 解決すること。偽タイマーを 1 秒進め、解決までの経過時間を記録して確認している。
  it('lists no browsers at once where no Native Host can be registered', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', '');

    const backend = await createBrowserBackend();
    expect(installer.ensure).not.toHaveBeenCalled();

    const startedAt = Date.now();
    let settledAfterMs = Number.NaN;
    const listing = backend.dispatch('browsers.list', {}).then(
      (value) => {
        settledAfterMs = Date.now() - startedAt;
        return value;
      },
      (error: unknown) => {
        settledAfterMs = Date.now() - startedAt;
        throw error;
      },
    );
    // Nothing can publish an endpoint on this platform, so the honest answer
    // must be available at once instead of after the transport's whole 35s
    // connect budget (#13692).
    // このプラットフォームではエンドポイントを公開できるものが無いので、正直な答えは
    // トランスポートの接続待ち予算（35 秒）を丸ごと待った後ではなく、即座に返さなければならない（#13692）。
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settledAfterMs).toBeLessThanOrEqual(1_000);
    await expect(listing).resolves.toEqual([]);
  });

  // 【補足】同じ条件で browsers.get も 1 秒以内に BROWSER_DISCONNECTED で失敗すること。
  it('rejects a start at once where no Native Host can be registered', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', '');

    const backend = await createBrowserBackend();
    const startedAt = Date.now();
    let settledAfterMs = Number.NaN;
    const getting = backend.dispatch('browsers.get', { id: 'chrome:x' }).then(
      () => {
        settledAfterMs = Date.now() - startedAt;
        return undefined;
      },
      (error: { code?: string }) => {
        settledAfterMs = Date.now() - startedAt;
        return error;
      },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settledAfterMs).toBeLessThanOrEqual(1_000);
    await expect(getting).resolves.toMatchObject({
      code: 'BROWSER_DISCONNECTED',
    });
  });

  it.each([
    ['QWEN_BROWSER_USE_SOCKET_PATH', '/tmp/managed.sock'],
    ['QWEN_BROWSER_USE_DISCOVERY_DIR', '/tmp/managed-discovery'],
  ])(
    'still waits out the connect budget for a managed %s on such a platform',
    async (name, value) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
      vi.stubEnv(name, value);

      const backend = await createBrowserBackend();
      expect(installer.ensure).not.toHaveBeenCalled();

      let settled = false;
      void backend
        .dispatch('browsers.list', {})
        .then(() => (settled = true))
        .catch(() => (settled = true));
      // Something else publishes a managed endpoint and it may still appear,
      // so the guard above must not short-circuit this wait.
      // 管理されたエンドポイントは別の何かが公開するので、まだ現れる可能性がある。
      // そのため上記の即時打ち切りガードはこの待機を短絡してはならない（1 秒後も未解決のまま）。
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(false);
    },
  );

  // 【補足】Host を登録できる OS（linux）では、空の探索結果でもすぐには諦めず接続待ちを続けること。
  it('still waits out the connect budget where a Native Host is registered', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('QWEN_BROWSER_USE_SOCKET_PATH', '');
    vi.stubEnv('QWEN_BROWSER_USE_DISCOVERY_DIR', '');

    const backend = await createBrowserBackend();
    expect(installer.ensure).toHaveBeenCalledOnce();

    let settled = false;
    void backend
      .dispatch('browsers.list', {})
      .then(() => (settled = true))
      .catch(() => (settled = true));
    // Chrome relaunches its Host on a 30s alarm, so an empty snapshot is not
    // proof that no browser exists on a platform that can register one.
    // Chrome は 30 秒間隔のアラームで Host を再起動するので、Host を登録できるプラットフォームでは、
    // 空のスナップショットはブラウザが存在しない証拠にならない。
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
  });
});
