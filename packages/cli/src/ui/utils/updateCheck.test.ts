/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import * as installationInfo from '../../utils/installationInfo.js';
import * as npmRuntime from '../../utils/npm-runtime.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as runtimeInfo from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  checkForUpdates,
  checkForUpdatesDetailed,
  classifyUpdateCheckError,
  fetchGlobalNpmUpdateInfo,
  FETCH_TIMEOUT_MS,
  runGlobalNpm,
  UpdateCheckTimeoutError,
} from './updateCheck.js';

// 【補足】このファイルの役割: updateCheck.ts（Qwen Code 自身の新バージョン確認）のテスト。
// - checkForUpdates / checkForUpdatesDetailed: 現在のバージョンと npm レジストリの dist-tag
//   （latest / nightly）を比べ、更新の有無を返す。startup/startup-prefetch.ts（起動時の先読み）や
//   ui/commands/update-command.ts（/update コマンド）から呼ばれる。
// - runGlobalNpm / fetchGlobalNpmUpdateInfo: `npm view ... --global` を子プロセスで実行して最新版を取得する。
//   スタンドアロン版（Bun ランタイム）では npm を使わず、fetch でレジストリに直接問い合わせる。
// - classifyUpdateCheckError: 失敗原因を timeout / offline / registry に分類する（ユーザー向け表示用）。
// npm 実行やネットワークは注入可能な関数（fetchGlobalNpm, run など）や vi.stubGlobal('fetch') でモックし、
// 実際の通信は行わない。タイムアウトは偽タイマー（vi.useFakeTimers）で時間を進めて検証する。

// 【補足】vi.mock() のファクトリはファイル読み込み時（import より前）に巻き上げられて実行されるため、
// そこで参照するモック関数は vi.hoisted() で同じく先に作っておく必要がある。
const getPackageJson = vi.hoisted(() => vi.fn());
vi.mock('../../utils/package.js', () => ({
  getPackageJson,
}));

describe('checkForUpdates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    // Clear DEV environment variable before each test
    // 各テストの前に DEV 環境変数を消しておく（DEV=true だと更新確認自体がスキップされるため）。
    delete process.env['DEV'];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】ソースから実行中（npm run dev）は更新確認をしない。package.json 読み込みも npm 問い合わせも呼ばれないことを確認。
  it('should return null when running from source (DEV=true)', async () => {
    process.env['DEV'] = 'true';
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn();
    const result = await checkForUpdates(fetchGlobalNpm);
    expect(result).toBeNull();
    expect(getPackageJson).not.toHaveBeenCalled();
    expect(fetchGlobalNpm).not.toHaveBeenCalled();
  });

  it('should return null if package.json is missing', async () => {
    getPackageJson.mockResolvedValue(null);
    const result = await checkForUpdates();
    expect(result).toBeNull();
  });

  it('should return null if there is no update', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockResolvedValue({
      current: '1.0.0',
      latest: '1.0.0',
      type: 'latest',
      name: 'test-package',
    });
    const result = await checkForUpdates(fetchGlobalNpm);
    expect(result).toBeNull();
  });

  it('should return a message if a newer version is available', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockResolvedValue({
      current: '1.0.0',
      latest: '1.1.0',
      type: 'latest',
      name: 'test-package',
    });

    const result = await checkForUpdates(fetchGlobalNpm);
    expect(result?.message).toContain('1.0.0 → 1.1.0');
    expect(result?.update).toEqual({
      current: '1.0.0',
      latest: '1.1.0',
      type: 'latest',
      name: 'test-package',
    });
  });

  it('should return null if the latest version is the same as the current version', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockResolvedValue({
      current: '1.0.0',
      latest: '1.0.0',
      type: 'latest',
      name: 'test-package',
    });
    const result = await checkForUpdates(fetchGlobalNpm);
    expect(result).toBeNull();
  });

  it('should return null if the latest version is older than the current version', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.1.0',
    });
    const fetchGlobalNpm = vi.fn().mockResolvedValue({
      current: '1.1.0',
      latest: '1.0.0',
      type: 'latest',
      name: 'test-package',
    });
    const result = await checkForUpdates(fetchGlobalNpm);
    expect(result).toBeNull();
  });

  it('should return null if fetchInfo rejects', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockRejectedValue(new Error('Timeout'));

    const result = await checkForUpdates(fetchGlobalNpm);
    expect(result).toBeNull();
  });

  // 【補足】ここからは checkForUpdatesDetailed() のテスト。こちらは null ではなく
  // status（skipped / up-to-date / error / update）付きの判別可能なユニオン型（discriminated union）を返し、
  // 「最新」と「確認失敗」を区別できる（/update コマンドで失敗理由を表示するため）。
  it('should return a detailed skipped result in DEV mode', async () => {
    process.env['DEV'] = 'true';

    const result = await checkForUpdatesDetailed();

    expect(result).toEqual({ status: 'skipped', reason: 'development mode' });
    expect(getPackageJson).not.toHaveBeenCalled();
  });

  it('should return a detailed skipped result if package metadata is missing', async () => {
    getPackageJson.mockResolvedValue(null);

    const result = await checkForUpdatesDetailed();

    expect(result).toEqual({
      status: 'skipped',
      reason: 'package metadata unavailable',
    });
  });

  it('should return a detailed up-to-date result when there is no update', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockResolvedValue({
      current: '1.0.0',
      latest: '1.0.0',
      type: 'latest',
      name: 'test-package',
    });

    const result = await checkForUpdatesDetailed(fetchGlobalNpm);

    expect(result).toEqual({ status: 'up-to-date', currentVersion: '1.0.0' });
  });

  it('should return a detailed error result if fetchInfo rejects', async () => {
    const error = new Error('Timeout');
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockRejectedValue(error);

    const result = await checkForUpdatesDetailed(fetchGlobalNpm);

    expect(result).toEqual({
      status: 'error',
      error,
      currentVersion: '1.0.0',
    });
  });

  it('should return a detailed update result when a newer version is available', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockResolvedValue({
      current: '1.0.0',
      latest: '1.1.0',
      type: 'latest',
      name: 'test-package',
    });

    const result = await checkForUpdatesDetailed(fetchGlobalNpm);

    expect(result).toEqual({
      status: 'update',
      info: {
        message: 'Qwen Code update available! 1.0.0 → 1.1.0',
        update: {
          current: '1.0.0',
          latest: '1.1.0',
          type: 'latest',
          name: 'test-package',
        },
      },
    });
  });

  // 【補足】npm は `node <npm-cli.js> ...` の形で起動する。そのとき使う node 実行ファイルと、
  // npm-cli.js の場所を探す基準の node が同じ（getNpmNodePath() が返す元の Node）であることを確認する。
  // `as unknown as NonNullable<Parameters<typeof runGlobalNpm>[1]>` は、vi.fn() を
  // runGlobalNpm の第 2 引数の型として渡すための型アサーション（実行時には何もしない）。
  it('uses the original Node identity for both npm executable and CLI resolution', async () => {
    vi.spyOn(npmRuntime, 'getNpmNodePath').mockReturnValue('/original/node');
    const run = vi.fn().mockResolvedValue({ stdout: '"1.1.0"\n', stderr: '' });
    const resolveNpm = vi.fn().mockReturnValue('/original/npm-cli.js');
    await expect(
      runGlobalNpm(
        ['view', '@qwen-code/qwen-code', '--global'],
        run as unknown as NonNullable<Parameters<typeof runGlobalNpm>[1]>,
        'linux',
        undefined,
        resolveNpm,
      ),
    ).resolves.toBe('"1.1.0"');
    expect(resolveNpm).toHaveBeenCalledExactlyOnceWith(
      '/original/node',
      'linux',
    );
    expect(run).toHaveBeenCalledWith(
      '/original/node',
      ['/original/npm-cli.js', 'view', '@qwen-code/qwen-code', '--global'],
      expect.objectContaining({ timeout: FETCH_TIMEOUT_MS }),
    );
  });

  // 【補足】`--global` を付けてグローバル npm の設定で問い合わせること、`dist-tags.latest --json` で
  // 最新版文字列だけを取得していること、タイムアウトが渡されていることを確認する。
  it('checks npm updates in the global npm context', async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: '"1.1.0"\n',
      stderr: '',
    });

    await expect(
      fetchGlobalNpmUpdateInfo(
        '@qwen-code/qwen-code',
        '1.0.0',
        'latest',
        run as unknown as NonNullable<
          Parameters<typeof fetchGlobalNpmUpdateInfo>[3]
        >,
      ),
    ).resolves.toMatchObject({ current: '1.0.0', latest: '1.1.0' });
    const npmArgs = [
      'view',
      '@qwen-code/qwen-code',
      'dist-tags.latest',
      '--json',
      '--global',
    ];
    expect(run).toHaveBeenCalledWith(
      process.execPath,
      [expect.stringMatching(/npm-cli\.js$/), ...npmArgs],
      expect.objectContaining({
        timeout: FETCH_TIMEOUT_MS,
      }),
    );
  });

  it('always resolves the update check via npm view, regardless of installation type (#7515)', async () => {
    // update-notifier's fetchInfo() requests the abbreviated npm metadata
    // format, which registry.npmjs.org now rejects with an empty HTTP 406
    // for every install type, not just global ones. The check must always
    // go through fetchGlobalNpm (npm view), never fall back to update-notifier.
    //
    // 日本語
    // update-notifier の fetchInfo() は npm メタデータの省略形式（abbreviated format）を要求するが、
    // registry.npmjs.org は現在これを空の HTTP 406 で拒否する。グローバルインストールに限らず
    // すべてのインストール形態で起きるため、確認は常に fetchGlobalNpm（npm view）経由で行い、
    // update-notifier には決してフォールバックしない。
    getPackageJson.mockResolvedValue({
      name: '@qwen-code/qwen-code',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockResolvedValue({
      current: '1.0.0',
      latest: '1.1.0',
      type: 'latest',
      name: '@qwen-code/qwen-code',
    });

    await expect(
      checkForUpdatesDetailed(fetchGlobalNpm),
    ).resolves.toMatchObject({
      status: 'update',
      info: { update: { current: '1.0.0', latest: '1.1.0' } },
    });

    expect(fetchGlobalNpm).toHaveBeenCalledWith(
      '@qwen-code/qwen-code',
      '1.0.0',
      'latest',
    );
  });

  // 【補足】Windows でも npm.cmd をシェル経由（shell: true）で起動せず、node.exe で npm-cli.js を直接実行する。
  // シェルを通すとパスの空白（"Program Files"）や引数のエスケープ問題、コマンドインジェクションの危険があるため。
  it('runs the Windows npm CLI through Node without a shell', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: '"1.1.0"', stderr: '' });
    const resolveNpmCliPath = vi
      .fn()
      .mockReturnValue(
        'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
      );

    await runGlobalNpm(
      ['view', '@qwen-code/qwen-code'],
      run as unknown as NonNullable<Parameters<typeof runGlobalNpm>[1]>,
      'win32',
      'C:\\Program Files\\nodejs\\node.exe',
      resolveNpmCliPath,
    );

    expect(run).toHaveBeenCalledWith(
      'C:\\Program Files\\nodejs\\node.exe',
      [
        'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
        'view',
        '@qwen-code/qwen-code',
      ],
      expect.not.objectContaining({ shell: true }),
    );
    expect(resolveNpmCliPath).toHaveBeenCalledWith(
      'C:\\Program Files\\nodejs\\node.exe',
      'win32',
    );
  });

  // 【補足】npm view が失敗したら別手段に切り替えず、エラーをそのまま投げる（呼び出し側で error として扱う）。
  it('does not fall back when the global npm query fails', async () => {
    const run = vi.fn().mockRejectedValue(new Error('npm view failed'));

    await expect(
      fetchGlobalNpmUpdateInfo(
        '@qwen-code/qwen-code',
        '1.0.0',
        'latest',
        run as unknown as NonNullable<
          Parameters<typeof fetchGlobalNpmUpdateInfo>[3]
        >,
      ),
    ).rejects.toThrow('npm view failed');
  });

  // 【補足】その dist-tag（ここでは nightly）が存在しないと npm は空出力を返す。これは「更新なし」とみなす。
  it('treats an empty dist-tag response as no update', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: '\n', stderr: '' });

    await expect(
      fetchGlobalNpmUpdateInfo(
        '@qwen-code/qwen-code',
        '1.0.0',
        'nightly',
        run as unknown as NonNullable<
          Parameters<typeof fetchGlobalNpmUpdateInfo>[3]
        >,
      ),
    ).resolves.toMatchObject({ current: '1.0.0', latest: '1.0.0' });
  });

  it('accepts array-wrapped dist-tag output from npm 11+ (#7515)', async () => {
    // npm 11+ prints `npm view <pkg> dist-tags.<tag> --json` as ["0.20.1"]
    // instead of "0.20.1"; rejecting it re-broke the update check with
    // "Invalid npm latest version response".
    //
    // 日本語
    // npm 11 以降は `npm view <pkg> dist-tags.<tag> --json` の出力を "0.20.1" ではなく
    // ["0.20.1"]（配列）で出す。これを拒否していたため、"Invalid npm latest version response"
    // エラーで更新確認が再び壊れていた。要素 1 つの配列も受け付けることを確認する。
    const run = vi
      .fn()
      .mockResolvedValue({ stdout: '[\n"1.1.0"\n]\n', stderr: '' });

    await expect(
      fetchGlobalNpmUpdateInfo(
        '@qwen-code/qwen-code',
        '1.0.0',
        'latest',
        run as unknown as NonNullable<
          Parameters<typeof fetchGlobalNpmUpdateInfo>[3]
        >,
      ),
    ).resolves.toMatchObject({ current: '1.0.0', latest: '1.1.0' });
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 要素が複数の配列・文字列でない値・文字列でない要素の配列は、不正な応答としてエラーになることを確認する。
  it.each([
    ['a multi-element array', '["1.1.0","1.2.0"]'],
    ['a non-string value', '42'],
    ['an array of non-strings', '[42]'],
  ])('rejects %s as an invalid dist-tag response', async (_desc, stdout) => {
    const run = vi
      .fn()
      .mockResolvedValue({ stdout: `${stdout}\n`, stderr: '' });

    await expect(
      fetchGlobalNpmUpdateInfo(
        '@qwen-code/qwen-code',
        '1.0.0',
        'latest',
        run as unknown as NonNullable<
          Parameters<typeof fetchGlobalNpmUpdateInfo>[3]
        >,
      ),
    ).rejects.toThrow('Invalid npm latest version response');
  });

  it('should pass the exact package name and version to fetchGlobalNpm', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    const fetchGlobalNpm = vi.fn().mockResolvedValue({
      current: '1.0.0',
      latest: '1.0.0',
      type: 'latest',
      name: 'test-package',
    });

    await checkForUpdatesDetailed(fetchGlobalNpm);

    expect(fetchGlobalNpm).toHaveBeenCalledWith(
      'test-package',
      '1.0.0',
      'latest',
    );
  });

  it('should handle errors gracefully', async () => {
    getPackageJson.mockRejectedValue(new Error('test error'));
    const result = await checkForUpdates();
    expect(result).toBeNull();
  });

  // 【補足】現在のバージョンが nightly 版なら、nightly タグの最新版と比較して通知することを確認する。
  // モックは distTag 引数に応じて別のバージョンを返す。
  describe('nightly updates', () => {
    it('should notify for a newer nightly version when current is nightly', async () => {
      getPackageJson.mockResolvedValue({
        name: 'test-package',
        version: '1.2.3-nightly.1',
      });

      const fetchGlobalNpm = vi
        .fn()
        .mockImplementation(
          async (
            name: string,
            current: string,
            distTag: 'latest' | 'nightly',
          ) => ({
            latest: distTag === 'nightly' ? '1.2.3-nightly.2' : '1.2.3',
            current,
            type: 'latest' as const,
            name,
          }),
        );

      const result = await checkForUpdates(fetchGlobalNpm);
      expect(result?.message).toContain('1.2.3-nightly.1 → 1.2.3-nightly.2');
      expect(result?.update.latest).toBe('1.2.3-nightly.2');
    });
  });

  describe('fetchInfo timeout (#6857)', () => {
    it('returns a detailed error when fetchInfo does not resolve within FETCH_TIMEOUT_MS', async () => {
      // npm view is bounded by its own execFile timeout (see runGlobalNpm),
      // but we still race it here as a second, independent bound — this
      // asserts the timer actually fires and surfaces a real error rather
      // than silently reporting "up to date".
      //
      // 日本語
      // npm view 自体にも execFile のタイムアウトがある（runGlobalNpm 参照）が、ここでは独立した
      // 2 つ目の上限としてタイマーとの競争（race）も行っている。このテストは、そのタイマーが実際に発火し、
      // 黙って「最新です」と報告するのではなく本物のエラーとして表面化することを確認する。
      // 【補足】`new Promise(() => {})` は永遠に解決しない Promise。偽タイマーを
      // FETCH_TIMEOUT_MS + 1 ミリ秒進めて、タイムアウト側が勝つことを確かめる。
      getPackageJson.mockResolvedValue({
        name: 'test-package',
        version: '1.0.0',
      });
      const fetchGlobalNpm = vi.fn().mockReturnValue(new Promise(() => {})); // never resolves （決して解決しない）

      const resultPromise = checkForUpdatesDetailed(fetchGlobalNpm);
      await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);
      const result = await resultPromise;

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error).toBeInstanceOf(UpdateCheckTimeoutError);
        expect(result.error.message).toContain(`${FETCH_TIMEOUT_MS}ms`);
        // Non-nightly path only queries the `latest` dist-tag; the message
        // must name it so oncall can tell which registry endpoint stalled.
        // nightly でない場合は `latest` の dist-tag しか問い合わせない。障害対応担当（oncall）が
        // どのレジストリの問い合わせが止まったか分かるよう、メッセージにタグ名が含まれている必要がある。
        expect(result.error.message).toContain('for latest');
        expect(result.currentVersion).toBe('1.0.0');
      }
    });

    it('still resolves the update path when fetchInfo returns before the timeout', async () => {
      // Guards against the timer accidentally firing on a healthy fast fetch —
      // if it did, every /update call would silently drop back to error.
      // 正常で速い取得のときにタイマーが誤って発火しないことを保証する。
      // もし発火すると、/update の呼び出しがすべて黙ってエラー扱いになってしまう。
      getPackageJson.mockResolvedValue({
        name: 'test-package',
        version: '1.0.0',
      });
      const fetchGlobalNpm = vi.fn().mockResolvedValue({
        current: '1.0.0',
        latest: '1.1.0',
        type: 'latest',
        name: 'test-package',
      });

      const result = await checkForUpdatesDetailed(fetchGlobalNpm);

      expect(result.status).toBe('update');
      if (result.status === 'update') {
        expect(result.info.update.latest).toBe('1.1.0');
      }
    });

    it('surfaces a timeout when only the nightly dist-tag stalls', async () => {
      // The nightly path fires `latest` and `nightly` fetches concurrently via
      // Promise.all — if the timer wiring is wrong (e.g. only the outer race
      // has one, or the reject reaches Promise.all and Promise.all doesn't
      // propagate), a single stalled fetch would let /update silently degrade.
      // Assert Promise.all propagates the timeout AND names the exact dist-tag
      // that stalled so oncall reading logs can point at the endpoint.
      //
      // 日本語
      // nightly の場合は `latest` と `nightly` の取得を Promise.all で並行に行う。タイマーの配線が誤っている
      // （例: 外側の race にしかタイマーが無い、あるいは reject が Promise.all に届いても伝播しない）と、
      // 片方の取得が止まっただけで /update が黙って劣化してしまう。
      // Promise.all がタイムアウトを伝播すること、そして止まった dist-tag 名をメッセージに含めることを確認し、
      // ログを読む oncall が問題のエンドポイントを特定できるようにする。
      getPackageJson.mockResolvedValue({
        name: 'test-package',
        version: '1.0.0-nightly.1',
      });
      const fetchGlobalNpm = vi
        .fn()
        .mockImplementation(
          async (
            name: string,
            current: string,
            distTag: 'latest' | 'nightly',
          ) =>
            distTag === 'nightly'
              ? new Promise(() => {}) // never resolves （決して解決しない）
              : { current, latest: '1.0.0', type: 'latest' as const, name },
        );

      const resultPromise = checkForUpdatesDetailed(fetchGlobalNpm);
      await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);
      const result = await resultPromise;

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error).toBeInstanceOf(UpdateCheckTimeoutError);
        expect(result.error.message).toContain('for nightly');
        expect(result.currentVersion).toBe('1.0.0-nightly.1');
      }
    });

    it('surfaces a timeout when both nightly dist-tags stall', async () => {
      // Full outage / offline network — both fetches hang, both timers fire.
      // The first rejection Promise.all sees wins; assert only that we get a
      // typed UpdateCheckTimeoutError for one of the two dist-tags (either is
      // a valid symptom of the same failure).
      //
      // 日本語
      // 完全な障害やオフラインの状況。両方の取得が止まり、両方のタイマーが発火する。
      // Promise.all は最初に届いた reject を採用するので、どちらの dist-tag かは問わず、
      // 型付きの UpdateCheckTimeoutError が得られることだけを確認する（どちらも同じ障害の正しい症状）。
      getPackageJson.mockResolvedValue({
        name: 'test-package',
        version: '1.0.0-nightly.1',
      });
      const fetchGlobalNpm = vi.fn().mockReturnValue(new Promise(() => {}));

      const resultPromise = checkForUpdatesDetailed(fetchGlobalNpm);
      await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);
      const result = await resultPromise;

      expect(result.status).toBe('error');
      if (result.status === 'error') {
        expect(result.error).toBeInstanceOf(UpdateCheckTimeoutError);
        expect(result.error.message).toMatch(/for (nightly|latest)/);
      }
    });
  });

  // 【補足】遅いレジストリ（社内ミラー等）でも誤ってタイムアウトしないよう、上限が 5 秒以上あることを固定する回帰テスト。
  describe('timeout budget (#7049)', () => {
    it('allows at least 5 seconds for slow registries', () => {
      expect(FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);
    });
  });
});

// 【補足】classifyUpdateCheckError: 更新確認の失敗を
// 'timeout'（時間切れ）/ 'offline'（ネットワーク不通）/ 'registry'（その他、レジストリ側の問題）に分類する。
// エラーの種類（独自エラー、fetch の DOMException、execFile のタイムアウト、errno コード、cause）ごとに確認する。
describe('classifyUpdateCheckError', () => {
  it('classifies UpdateCheckTimeoutError as timeout', () => {
    expect(classifyUpdateCheckError(new UpdateCheckTimeoutError(5000))).toBe(
      'timeout',
    );
  });

  it('classifies native fetch TimeoutError DOMExceptions as timeout', () => {
    expect(
      classifyUpdateCheckError(
        new DOMException(
          'The operation was aborted due to timeout',
          'TimeoutError',
        ),
      ),
    ).toBe('timeout');
    expect(
      classifyUpdateCheckError(
        new DOMException('The operation was aborted', 'AbortError'),
      ),
    ).toBe('registry');
  });

  // 【補足】Node の execFile はタイムアウト時に子プロセスを kill し、killed: true と signal を付けたエラーを返す。
  it('classifies execFile timeouts as timeout', () => {
    const error = Object.assign(new Error('Command failed: npm view'), {
      code: null,
      killed: true,
      signal: 'SIGTERM',
    });

    expect(classifyUpdateCheckError(error)).toBe('timeout');
  });

  it.each([
    'ENOTFOUND',
    'ECONNREFUSED',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'ENETUNREACH',
  ])('classifies %s errors as offline', (code) => {
    const error = new Error(`request failed`) as NodeJS.ErrnoException;
    error.code = code;
    expect(classifyUpdateCheckError(error)).toBe('offline');
  });

  it('classifies network codes embedded in the message as offline', () => {
    // npm child-process failures surface the code inside stderr text only.
    // npm を子プロセスで実行した失敗では、エラーコードは stderr のテキスト内にしか現れない。
    expect(
      classifyUpdateCheckError(
        new Error('npm error code ENOTFOUND\nnpm error network'),
      ),
    ).toBe('offline');
  });

  // 【補足】fetch() の失敗は TypeError('fetch failed') で、本当の原因（ENOTFOUND 等）は cause プロパティに入る。
  it('classifies network codes from the error cause as offline', () => {
    const cause = new Error('getaddrinfo failed') as NodeJS.ErrnoException;
    cause.code = 'ENOTFOUND';

    expect(
      classifyUpdateCheckError(new TypeError('fetch failed', { cause })),
    ).toBe('offline');
  });

  it('classifies other errors as registry', () => {
    expect(classifyUpdateCheckError(new Error('404 Not Found'))).toBe(
      'registry',
    );
    expect(classifyUpdateCheckError('not-an-error')).toBe('registry');
  });
});

// 【補足】スタンドアロン版（Bun でビルドされた単一実行ファイル）の更新確認。
// Bun ランタイムでは npm を子プロセスで呼べない前提のため、fetch で npm レジストリの dist-tags API に直接問い合わせる。
// ここでは .npmrc の認証トークン、リダイレクト時の資格情報の扱い、リダイレクト回数の上限を検証する。
// beforeEach では isBunRuntime() を true にし、既存の npm_config_* 環境変数を消して、
// 一時ディレクトリの .npmrc を使うようにしている（開発者の実環境の設定に影響されないため）。
describe('standalone update lookup', () => {
  let configDir: string;
  beforeEach(() => {
    vi.spyOn(runtimeInfo, 'isBunRuntime').mockReturnValue(true);
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-lookup-'));
    for (const key of Object.keys(process.env)) {
      if (/^npm_config_/i.test(key)) vi.stubEnv(key, undefined);
    }
    vi.stubEnv('npm_config_userconfig', path.join(configDir, 'user.npmrc'));
    vi.stubEnv('npm_config_globalconfig', path.join(configDir, 'global.npmrc'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  // 【補足】Node ランタイムで動いている場合は、スタンドアロン版でも通常どおり npm view を使い、fetch は呼ばない。
  // プロキシ・CA 証明書などの npm 設定（環境変数）もそのまま引き継がれ、書き換えられないことを確認する。
  it.each([true, false])(
    'keeps Node npm transport and inherited configuration (standalone=%s)',
    async (isStandalone) => {
      vi.mocked(runtimeInfo.isBunRuntime).mockReturnValue(false);
      vi.spyOn(installationInfo, 'getInstallationInfo').mockReturnValue({
        packageManager: isStandalone
          ? installationInfo.PackageManager.STANDALONE
          : installationInfo.PackageManager.NPM,
        isGlobal: true,
        isStandalone,
      });
      const npmCli = path.join(configDir, 'npm-cli.js');
      vi.spyOn(installationInfo, 'getNpmCliPath').mockReturnValue(npmCli);
      vi.stubEnv('npm_config_registry', 'https://corporate.test/');
      vi.stubEnv('npm_config_https_proxy', 'https://proxy.test/');
      vi.stubEnv('npm_config_cafile', path.join(configDir, 'corporate-ca.pem'));
      fs.writeFileSync(
        path.join(configDir, 'user.npmrc'),
        'registry=https://corporate.test/\n//corporate.test/:_authToken=synthetic-token',
      );
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const run = vi.fn().mockResolvedValue({ stdout: '"1.2.3"' });

      expect(
        await fetchGlobalNpmUpdateInfo(
          '@qwen-code/qwen-code',
          '1.0.0',
          'latest',
          run,
        ),
      ).toMatchObject({ latest: '1.2.3' });
      expect(run).toHaveBeenCalledWith(
        process.execPath,
        [
          npmCli,
          'view',
          '@qwen-code/qwen-code',
          'dist-tags.latest',
          '--json',
          '--global',
        ],
        { encoding: 'utf8', timeout: FETCH_TIMEOUT_MS },
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(process.env['npm_config_https_proxy']).toBe('https://proxy.test/');
      expect(process.env['npm_config_cafile']).toBe(
        path.join(configDir, 'corporate-ca.pem'),
      );
    },
  );

  // 【補足】Bun ランタイムのスタンドアロン版では npm を呼ばず、npm_config_registry で指定されたレジストリの
  // `/-/package/<パッケージ名を URL エンコード>/dist-tags` を fetch して latest / nightly を読むことを確認する。
  it('reads stable and nightly tags without invoking npm', async () => {
    vi.spyOn(installationInfo, 'getInstallationInfo').mockReturnValue({
      packageManager: installationInfo.PackageManager.STANDALONE,
      isGlobal: true,
      isStandalone: true,
    });
    vi.stubEnv('npm_config_registry', 'https://registry.example.test/custom/');
    const fetch = vi
      .fn()
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ latest: '1.2.3', nightly: '1.3.0-nightly.1' }),
          ),
      );
    vi.stubGlobal('fetch', fetch);
    const run = vi.fn();
    for (const tag of ['latest', 'nightly'] as const) {
      expect(
        await fetchGlobalNpmUpdateInfo(
          '@qwen-code/qwen-code',
          '1.0.0',
          tag,
          run,
        ),
      ).toMatchObject({
        latest: tag === 'latest' ? '1.2.3' : '1.3.0-nightly.1',
      });
    }
    expect(run).not.toHaveBeenCalled();
    expect(String(fetch.mock.calls[0][0])).toBe(
      'https://registry.example.test/custom/-/package/%40qwen-code%2Fqwen-code/dist-tags',
    );
  });

  // 【補足】レジストリが 503 等を返したら「最新」ではなくエラーとして扱う。
  it('surfaces registry failures instead of reporting up to date', async () => {
    vi.spyOn(installationInfo, 'getInstallationInfo').mockReturnValue({
      packageManager: installationInfo.PackageManager.STANDALONE,
      isGlobal: true,
      isStandalone: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 503 })),
    );
    await expect(
      fetchGlobalNpmUpdateInfo('@qwen-code/qwen-code', '1.0.0', 'latest'),
    ).rejects.toThrow('HTTP 503');
  });

  // 【補足】セキュリティ上の確認: リダイレクトを手動で追跡する際、同一オリジンなら .npmrc の認証トークン
  // （Authorization ヘッダー）を付け直すが、別オリジンへのリダイレクトではトークンを送らない
  // （第三者のサーバーにトークンが漏れるのを防ぐ）。また全リクエストで同じ中断シグナル（AbortSignal）を共有する。
  it.each(['same-origin', 'cross-origin'])(
    'follows a %s redirect without forwarding credentials across origins',
    async (mode) => {
      vi.spyOn(installationInfo, 'getInstallationInfo').mockReturnValue({
        packageManager: installationInfo.PackageManager.STANDALONE,
        isGlobal: true,
        isStandalone: true,
      });
      fs.writeFileSync(
        path.join(configDir, 'user.npmrc'),
        'registry=https://registry.test/\n//registry.test/:_authToken=dummy-token',
      );
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: {
              location:
                mode === 'same-origin' ? '/tags' : 'https://other.test/tags',
            },
          }),
        )
        .mockResolvedValueOnce(new Response('{"latest":"1.2.3"}'));
      vi.stubGlobal('fetch', fetch);
      expect(
        (
          await fetchGlobalNpmUpdateInfo(
            '@qwen-code/qwen-code',
            '1.0.0',
            'latest',
          )
        ).latest,
      ).toBe('1.2.3');
      expect(fetch.mock.calls[0][1].headers).toEqual({
        Authorization: 'Bearer dummy-token',
      });
      expect(fetch.mock.calls[1][1].headers).toEqual(
        mode === 'same-origin'
          ? { Authorization: 'Bearer dummy-token' }
          : undefined,
      );
      expect(fetch.mock.calls[0][1].signal).toBe(fetch.mock.calls[1][1].signal);
    },
  );

  it.each(['chain', 'loop'])(
    'rejects a six-request redirect %s within the shared request budget',
    async (mode) => {
      vi.spyOn(installationInfo, 'getInstallationInfo').mockReturnValue({
        packageManager: installationInfo.PackageManager.STANDALONE,
        isGlobal: true,
        isStandalone: true,
      });
      // A finite seventh response makes removing the cap fail a business
      // assertion rather than hanging the test or failing in its loader.
      //
      // 日本語
      // 7 回目には有限の（正常な）応答を返すようにしておく。こうすると上限の処理を削除した場合に、
      // テストがハングしたりローダーで失敗したりするのではなく、業務上のアサーション（リダイレクト拒否）で失敗する。
      // 【補足】リダイレクトの連鎖（chain）でもループ（loop）でも、合計 6 リクエストで打ち切り、
      // 'Invalid npm registry redirect' で拒否すること、全リクエストが redirect: 'manual' で同じシグナルを使うことを確認する。
      const fetch = vi.fn();
      fetch.mockImplementation(async () =>
        fetch.mock.calls.length <= 6
          ? new Response(null, {
              status: 302,
              headers: {
                location:
                  mode === 'loop' ? '/loop' : `/hop-${fetch.mock.calls.length}`,
              },
            })
          : new Response('{"latest":"1.2.3"}'),
      );
      vi.stubGlobal('fetch', fetch);
      await expect(
        fetchGlobalNpmUpdateInfo('@qwen-code/qwen-code', '1.0.0', 'latest'),
      ).rejects.toThrow('Invalid npm registry redirect');
      expect(fetch).toHaveBeenCalledTimes(6);
      const signal = fetch.mock.calls[0][1].signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      for (const [, options] of fetch.mock.calls) {
        expect(options.signal).toBe(signal);
        expect(options.redirect).toBe('manual');
      }
    },
  );
});
