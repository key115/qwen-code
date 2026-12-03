/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】このファイルの役割: fast-path.ts（`qwen serve` の高速起動経路）のうち、
// `--open`（起動後にブラウザで Web Shell を開く）と `--open-with-auth`（認証トークン付きで開く）
// に関する「import の境界」を検証するテスト。
// 起動を速くするため、重いモジュール（commands/serve.ts、open-with-auth.ts）は必要になるまで
// 動的 import（`await import(...)`）しない設計になっている。テストでは vi.doMock で
// それらのモジュールを差し替え、ファクトリ関数が呼ばれた＝import された、というフラグで
// 「いつ import されたか」を観察する。
// 実際の HTTP サーバーは起動せず、run-qwen-serve.js の runQwenServe もモックにしている。

// 【補足】テストが書き換える環境変数の元の値を、モジュール読み込み時に保存しておく（afterEach で復元）。
const originalQwenHome = process.env['QWEN_HOME'];
const originalSystemSettingsPath =
  process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
const originalSystemDefaultsPath =
  process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
const originalTrustedFoldersPath =
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
const originalServerToken = process.env['QWEN_SERVER_TOKEN'];
const originalSettingsMarker = process.env['FAST_PATH_OPEN_SETTINGS_MARKER'];

describe('serve fast path --open import boundary', () => {
  let tempQwenHome: string | undefined;

  // 【補足】一時ディレクトリを QWEN_HOME（設定ファイル等の置き場所）にし、システム設定・
  // 既定値・信頼済みフォルダ（trusted folders）のパスもその中に向ける。開発者の実際の
  // ~/.qwen 設定がテスト結果に影響しないよう隔離するため。realpathSync は macOS の
  // /var → /private/var のようなシンボリックリンクを解決してパス比較を安定させる。
  function useTempQwenHome(): void {
    tempQwenHome = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-fast-path-open-')),
    );
    process.env['QWEN_HOME'] = tempQwenHome;
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
      tempQwenHome,
      'system-settings.json',
    );
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
      tempQwenHome,
      'system-defaults.json',
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
      tempQwenHome,
      'trustedFolders.json',
    );
  }

  // 【補足】各テスト後の後始末: モックの解除、モジュールキャッシュのリセット
  // （vi.resetModules — 次のテストの動的 import で再評価させ、doMock を効かせるため）、
  // 環境変数の復元、一時ディレクトリの削除。
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('./run-qwen-serve.js');
    vi.doUnmock('../commands/serve.js');
    vi.doUnmock('./open-with-auth.js');
    vi.resetModules();
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    if (originalSystemSettingsPath === undefined) {
      delete process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
    } else {
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] =
        originalSystemSettingsPath;
    }
    if (originalSystemDefaultsPath === undefined) {
      delete process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
    } else {
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] =
        originalSystemDefaultsPath;
    }
    if (originalTrustedFoldersPath === undefined) {
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    } else {
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
        originalTrustedFoldersPath;
    }
    if (originalServerToken === undefined) {
      delete process.env['QWEN_SERVER_TOKEN'];
    } else {
      process.env['QWEN_SERVER_TOKEN'] = originalServerToken;
    }
    if (originalSettingsMarker === undefined) {
      delete process.env['FAST_PATH_OPEN_SETTINGS_MARKER'];
    } else {
      process.env['FAST_PATH_OPEN_SETTINGS_MARKER'] = originalSettingsMarker;
    }
    if (tempQwenHome) {
      fs.rmSync(tempQwenHome, { recursive: true, force: true });
      tempQwenHome = undefined;
    }
  });

  // 【補足】`--open` 指定時、ブラウザを開く処理を持つ commands/serve.js は、デーモンの
  // ランタイム準備完了（runtimeReady が resolve）までは import されないことを検証する。
  // 手順: runQwenServe が呼ばれる → まだ import されていない → runtimeReady を resolve →
  // openBrowser が呼ばれ、この時点で import 済みになっている。
  // deferRuntimeUntilFirstHealth: false は、--open 時はランタイムの起動を
  // 最初のヘルスチェックまで遅延させない（すぐ起動する）ことを表す。
  it('defers importing the full serve command opener until runtime is ready', async () => {
    useTempQwenHome();

    let resolveRuntime: (() => void) | undefined;
    const runtimeReady = new Promise<void>((resolve) => {
      resolveRuntime = resolve;
    });
    const runQwenServe = vi.fn(async (_options: unknown, _deps?: unknown) => ({
      runtimeReady,
      close: vi.fn().mockResolvedValue(undefined),
    }));
    let serveCommandImported = false;
    const openBrowser = vi.fn(async () => undefined);
    vi.doMock('./run-qwen-serve.js', () => ({ runQwenServe }));
    vi.doMock('../commands/serve.js', () => {
      serveCommandImported = true;
      return { maybeOpenWebShellBrowser: openBrowser };
    });

    const { tryRunServeFastPath } = await import('./fast-path.js');
    void tryRunServeFastPath([
      'serve',
      '--port',
      '0',
      '--hostname',
      '127.0.0.1',
      '--open',
      '--no-web',
    ]);

    // The chain before runQwenServe is called spans dynamic imports
    // (fast-path-settings.js, run-qwen-serve.js) and fs-bound settings/trust
    // bootstrap; vi.waitFor's 1s default expires under CI contention before
    // the chain reaches the call. Give the poll a real wall-clock budget.
    //
    // 日本語
    // runQwenServe が呼ばれるまでの処理連鎖には、動的 import（fast-path-settings.js、
    // run-qwen-serve.js）とファイルシステムを使う設定/信頼情報の初期化が含まれる。
    // vi.waitFor の既定の 1 秒では、CI が混雑していると呼び出しに到達する前に期限切れになる。
    // そのためポーリングに実時間で十分な猶予（10 秒）を与えている。
    await vi.waitFor(() => expect(runQwenServe).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });
    expect(runQwenServe).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ deferRuntimeUntilFirstHealth: false }),
    );
    await Promise.resolve();
    expect(serveCommandImported).toBe(false);

    resolveRuntime?.();
    await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });
    expect(serveCommandImported).toBe(true);
  });

  // 【補足】認証なしの `--open` だけなら、open-with-auth.js（認証付きで開く補助モジュール）は
  // import されないことを検証する。不要なモジュール読み込みで起動が遅くなるのを防ぐ。
  // runtimeReady は永遠に resolve しない Promise にして、起動後の処理に進ませない。
  it('does not import the authenticated-open helper for bare --open', async () => {
    useTempQwenHome();

    const runtimeReady = new Promise<void>(() => undefined);
    const runQwenServe = vi.fn(
      async (_options: { token?: string }, _deps?: unknown) => ({
        runtimeReady,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    );
    let openWithAuthImported = false;
    vi.doMock('./run-qwen-serve.js', () => ({ runQwenServe }));
    vi.doMock('./open-with-auth.js', () => {
      openWithAuthImported = true;
      return { applyOpenWithAuth: vi.fn() };
    });

    const { tryRunServeFastPath } = await import('./fast-path.js');
    void tryRunServeFastPath(['serve', '--open', '--no-web']);

    await vi.waitFor(() => expect(runQwenServe).toHaveBeenCalledTimes(1));
    expect(openWithAuthImported).toBe(false);
  });

  // 【補足】`--open-with-auth` 指定時、applyOpenWithAuth（トークン生成などでオプションを書き換える）が
  // デーモン起動（runQwenServe）より前に呼ばれ、生成されたトークンが起動時のオプションに
  // 反映されていることを検証する。順序が逆だと、トークンなしでデーモンが起動してしまう。
  it('applies authenticated open before starting the daemon', async () => {
    useTempQwenHome();

    const runtimeReady = new Promise<void>(() => undefined);
    let tokenAtBoot: string | undefined;
    const runQwenServe = vi.fn(
      async (options: { token?: string }, _deps?: unknown) => {
        tokenAtBoot = options.token;
        return {
          runtimeReady,
          close: vi.fn().mockResolvedValue(undefined),
        };
      },
    );
    const applyOpenWithAuth = vi.fn((options: { token?: string }) => {
      options.token = 'generated-token';
    });
    vi.doMock('./run-qwen-serve.js', () => ({ runQwenServe }));
    vi.doMock('./open-with-auth.js', () => ({
      applyOpenWithAuth,
    }));

    const { tryRunServeFastPath } = await import('./fast-path.js');
    void tryRunServeFastPath(['serve', '--open-with-auth']);

    await vi.waitFor(() => expect(runQwenServe).toHaveBeenCalledTimes(1));
    expect(applyOpenWithAuth).toHaveBeenCalledOnce();
    expect(tokenAtBoot).toBe('generated-token');
    expect(runQwenServe).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ deferRuntimeUntilFirstHealth: false }),
    );
  });

  // 【補足】settings.json の env セクションに書いた環境変数が、applyOpenWithAuth の実行前に
  // process.env に読み込まれていることを検証する。applyOpenWithAuth が設定由来の環境変数
  // （例: QWEN_SERVER_TOKEN）を参照できるようにするための順序保証。
  it('loads settings environment before applying authenticated open', async () => {
    useTempQwenHome();
    fs.writeFileSync(
      path.join(tempQwenHome!, 'settings.json'),
      JSON.stringify({
        env: { FAST_PATH_OPEN_SETTINGS_MARKER: 'from-settings' },
      }),
    );
    delete process.env['FAST_PATH_OPEN_SETTINGS_MARKER'];

    const runtimeReady = new Promise<void>(() => undefined);
    const runQwenServe = vi.fn(
      async (_options: { token?: string }, _deps?: unknown) => ({
        runtimeReady,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    );
    const applyOpenWithAuth = vi.fn(() => {
      expect(process.env['FAST_PATH_OPEN_SETTINGS_MARKER']).toBe(
        'from-settings',
      );
    });
    vi.doMock('./run-qwen-serve.js', () => ({ runQwenServe }));
    vi.doMock('./open-with-auth.js', () => ({
      applyOpenWithAuth,
    }));

    const { tryRunServeFastPath } = await import('./fast-path.js');
    void tryRunServeFastPath(['serve', '--open-with-auth']);

    await vi.waitFor(() => expect(runQwenServe).toHaveBeenCalledTimes(1));
    expect(applyOpenWithAuth).toHaveBeenCalledOnce();
  });

  // 【補足】認証付きオープンの準備が失敗した場合（例: ループバック以外のホスト名）、
  // ポートを listen する前（runQwenServe を呼ぶ前）にエラーメッセージを stderr に出して
  // 終了コード 1 で終了することを検証する。process.exit は本当に終了すると
  // テストランナーごと止まるので、例外を投げるモックに差し替えて観察している。
  it('exits before listen when authenticated-open preparation fails', async () => {
    useTempQwenHome();

    const runQwenServe = vi.fn();
    vi.doMock('./run-qwen-serve.js', () => ({ runQwenServe }));
    vi.doMock('./open-with-auth.js', () => ({
      applyOpenWithAuth: vi.fn(() => {
        throw new Error('--open-with-auth requires a loopback --hostname.');
      }),
    }));
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((code) => {
      throw new Error(`process.exit ${code}`);
    }) as typeof process.exit);

    const { tryRunServeFastPath } = await import('./fast-path.js');
    await expect(
      tryRunServeFastPath(['serve', '--open-with-auth']),
    ).rejects.toThrow('process.exit 1');

    expect(runQwenServe).not.toHaveBeenCalled();
    expect(stderrWrites.join('')).toContain(
      '--open-with-auth requires a loopback --hostname.',
    );
  });

  // 【補足】`--open-with-auth` の場合、ブラウザを開く関数 maybeOpenWebShellBrowser に
  // 第 2 引数 open=true と第 3 引数 manualFallbackWhenIneligible=true が渡されることを検証する。
  // 後者は、ブラウザを自動起動できない環境（SSH 先など）でもトークン付き URL を表示して
  // 手動で開けるようにするためのフラグ（commands/serve.ts の maybeOpenWebShellBrowser 参照）。
  it('forwards authenticated manual fallback to the browser opener', async () => {
    useTempQwenHome();

    const handle = {
      runtimeReady: Promise.resolve(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const runQwenServe = vi.fn(async () => handle);
    const openBrowser = vi.fn(async () => undefined);
    vi.doMock('./run-qwen-serve.js', () => ({ runQwenServe }));
    vi.doMock('./open-with-auth.js', () => ({
      applyOpenWithAuth: vi.fn(),
    }));
    vi.doMock('../commands/serve.js', () => ({
      maybeOpenWebShellBrowser: openBrowser,
    }));

    const { tryRunServeFastPath } = await import('./fast-path.js');
    void tryRunServeFastPath(['serve', '--open-with-auth']);

    await vi.waitFor(() =>
      expect(openBrowser).toHaveBeenCalledWith(handle, true, true),
    );
  });

  // 【補足】ランタイムの起動が失敗（runtimeReady が reject）した場合、commands/serve.js は
  // 最後まで import されず、ブラウザも開かず、デーモンを close して終了コード 1 で終了することを検証する。
  it('skips importing the full serve command opener when runtime startup fails', async () => {
    useTempQwenHome();

    let rejectRuntime: ((err: Error) => void) | undefined;
    const runtimeReady = new Promise<void>((_resolve, reject) => {
      rejectRuntime = reject;
    });
    const close = vi.fn().mockResolvedValue(undefined);
    const runQwenServe = vi.fn(async () => ({
      runtimeReady,
      close,
    }));
    let serveCommandImported = false;
    const openBrowser = vi.fn(async () => undefined);
    vi.doMock('./run-qwen-serve.js', () => ({ runQwenServe }));
    vi.doMock('../commands/serve.js', () => {
      serveCommandImported = true;
      return { maybeOpenWebShellBrowser: openBrowser };
    });
    vi.spyOn(process, 'exit').mockImplementation(((code) => {
      throw new Error(`process.exit ${code}`);
    }) as typeof process.exit);

    const { tryRunServeFastPath } = await import('./fast-path.js');
    const fastPathPromise = tryRunServeFastPath([
      'serve',
      '--port',
      '0',
      '--hostname',
      '127.0.0.1',
      '--open',
      '--no-web',
    ]);

    await vi.waitFor(() => expect(runQwenServe).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });
    expect(runQwenServe).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ deferRuntimeUntilFirstHealth: false }),
    );
    await Promise.resolve();
    expect(serveCommandImported).toBe(false);

    rejectRuntime?.(new Error('runtime boom'));
    await expect(fastPathPromise).rejects.toThrow('process.exit 1');
    expect(openBrowser).not.toHaveBeenCalled();
    expect(serveCommandImported).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
