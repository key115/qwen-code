/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（runQwenServe、run-qwen-serve.ts）を実際に起動して、
// Live 機能の discovery ファイル（`<runtimeBaseDir>/live/daemon.json`、discovery.ts）の
// 公開・削除・引き継ぎを確認する結合テスト。本物の HTTP サーバーをポート 0（空きポート自動割り当て）で
// 立ち上げ、fetch で /live/status 等を叩く。ネイティブ Host アプリ側はこの discovery ファイルを読んで
// 接続先デーモンの URL・トークンを知るため、内容・権限・後片付けが正しいことが重要。
import * as fs from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, afterAll, describe, expect, it, vi } from 'vitest';
import { resetHomeEnvBootstrapForTesting } from '../../config/settings.js';
import { isSlowTestHost } from '../../test-utils/slow-test-host.js';
import { runQwenServe } from '../run-qwen-serve.js';
import { getLiveDiscoveryPath } from './discovery.js';
import { LIVE_HOST_PROTOCOL_VERSION } from './types.js';

// 【補足】writeLiveDiscoveryFile を「本物の実装を呼びつつ呼び出し引数を記録する」スパイ代わりのモックにする。
// これでどのベースディレクトリへ書き込んだかを検証でき、テスト外（実 HOME など）へ書いていないことも確認できる。
// vi.mock ファクトリから参照するため vi.hoisted() で先に生成している。
const trackedWriteLiveDiscoveryFile = vi.hoisted(() => vi.fn());

vi.mock('./discovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./discovery.js')>();
  trackedWriteLiveDiscoveryFile.mockImplementation(
    actual.writeLiveDiscoveryFile,
  );
  return {
    ...actual,
    writeLiveDiscoveryFile: trackedWriteLiveDiscoveryFile,
  };
});

const temporaryDirectories: string[] = [];

// Live serve startup exceeds the ordinary budget on saturated shared
// hosts; the gate env -i child does not carry RUNNER_NAME, so key on
// saturation too. Mirrors server-default-bridge-wiring.test.ts.
//
// 日本語
// Live 付きの serve 起動は、負荷の高い共有ホストでは通常のタイムアウト予算を超えることがある。
// ゲートで使う `env -i` の子プロセスには RUNNER_NAME が引き継がれないため、
// 環境変数だけでなくホストの飽和状態（負荷）でも遅いホストかを判定する。
// server-default-bridge-wiring.test.ts と同じ方針。
const liveTimeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: liveTimeoutMs, hookTimeout: liveTimeoutMs });

// The settings/discovery bootstrap also touches the real HOME; some
// runners — including the review-address verification gate's clean child —
// inherit a HOME the test process cannot write to. Ordinary CI already
// overrides HOME, so point it at a scratch directory for this file.
//
// 日本語
// 設定や discovery の初期化処理は実際の HOME にも触れる。一部のランナー（レビュー対応の検証ゲートの
// クリーンな子プロセスを含む）は、テストプロセスが書き込めない HOME を引き継いでいる。
// 通常の CI はすでに HOME を上書きしているので、このファイルでも一時ディレクトリを HOME に向ける。
// 【補足】モジュール読み込み時（テスト開始前）に差し替え、afterAll で元に戻して一時ディレクトリを消す。
const savedHome = process.env['HOME'];
const liveTestHome = mkdtempSync(
  path.join(os.tmpdir(), 'qwen-serve-live-home-'),
);
process.env['HOME'] = liveTestHome;

afterAll(() => {
  if (savedHome === undefined) {
    delete process.env['HOME'];
  } else {
    process.env['HOME'] = savedHome;
  }
  rmSync(liveTestHome, { recursive: true, force: true });
});

afterEach(async () => {
  trackedWriteLiveDiscoveryFile.mockClear();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe('qwen serve Live Host discovery', () => {
  // 【補足】基本の流れを検証する:
  // 1. settings.json で liveVoice を有効にして serve を起動すると、discovery ファイルに
  //    URL・トークン・プロトコル版・PID・nonce が書かれ、権限は 0600（他ユーザーから読めない）になる。
  // 2. /live/status にベアラートークン付きで問い合わせられる（API キーはダミーなので available=false）。
  // 3. POST /live/setup で無効化すると discovery ファイルが消え、/capabilities から realtime_voice が外れる。
  // 4. close 後も自分のレコードが残っていない（他プロセスのものは消さない＝ "only its own"）。
  it('publishes the authenticated listener and removes only its own record', async () => {
    const runtime = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-'),
    );
    temporaryDirectories.push(runtime);
    const workspace = path.join(runtime, 'workspace');
    const qwenHome = path.join(runtime, 'settings-home');
    await fs.mkdir(workspace);
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    const token = 'integration-test-token';
    const discoveryPath = getLiveDiscoveryPath(runtime);
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          maxSessions: 1,
          token,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtime, 'debug'),
          liveDiscoveryStableBaseDir: runtime,
          runtimePlatform: 'darwin',
        },
      );

      const record = JSON.parse(
        await fs.readFile(discoveryPath, 'utf8'),
      ) as Record<string, unknown>;
      expect(record).toMatchObject({
        url: handle.url,
        token,
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        pid: process.pid,
      });
      expect(record['instanceNonce']).toMatch(/^[A-Za-z0-9_-]{16,256}$/);
      // Windows has no POSIX permission bits; the discovery read side
      // already skips the mode check there.
      // 日本語: Windows には POSIX のパーミッションビットがない。discovery の読み取り側も Windows ではモード検査を省いている。
      if (process.platform !== 'win32') {
        expect((await fs.stat(discoveryPath)).mode & 0o777).toBe(0o600);
      }

      const statusResponse = await fetch(`${handle.url}/live/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(statusResponse.status).toBe(200);
      expect(await statusResponse.json()).toMatchObject({
        v: 1,
        available: false,
        state: 'unavailable',
      });
      expect(
        trackedWriteLiveDiscoveryFile.mock.calls.map(([baseDir]) =>
          path.resolve(String(baseDir)),
        ),
      ).toEqual([path.resolve(runtime)]);

      const disabled = await fetch(`${handle.url}/live/setup`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toMatchObject({ enabled: false });
      await expect(fs.stat(discoveryPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const capabilities = await fetch(`${handle.url}/capabilities`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(
        ((await capabilities.json()) as { features: string[] }).features,
      ).not.toContain('realtime_voice');
    } finally {
      await handle?.close();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      resetHomeEnvBootstrapForTesting();
    }

    await expect(fs.stat(discoveryPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】QWEN_RUNTIME_DIR でランタイムディレクトリを変えている場合、Host アプリが常に探せる
  // 「安定した場所（stable）」にも同じレコードを書くことを検証する。
  // 事前に死んだプロセス（pid 999_999）の古いレコードを置き、process.kill(pid, 0)（生存確認）を
  // ESRCH（プロセスなし）で失敗させることで、古いレコードを上書きしてよいと判断させている。
  // 終了時は runtime 側・stable 側の両方が消えることも確認する。
  it('publishes a stable Host locator alongside a custom runtime record', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-stable-'),
    );
    temporaryDirectories.push(root);
    const runtime = path.join(root, 'custom-runtime');
    const stable = path.join(root, 'stable-qwen-home');
    const qwenHome = path.join(root, 'settings-home');
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    const previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_RUNTIME_DIR'] = runtime;
    resetHomeEnvBootstrapForTesting();
    const runtimeDiscoveryPath = getLiveDiscoveryPath(runtime);
    await fs.mkdir(path.dirname(runtimeDiscoveryPath), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(
      runtimeDiscoveryPath,
      `${JSON.stringify({
        url: 'http://127.0.0.1:1',
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        pid: 999_999,
        instanceNonce: 'stale_runtime_owner_nonce_0001',
      })}\n`,
      { mode: 0o600 },
    );
    const stableDiscoveryPath = getLiveDiscoveryPath(stable);
    await fs.mkdir(path.dirname(stableDiscoveryPath), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(
      stableDiscoveryPath,
      await fs.readFile(runtimeDiscoveryPath),
      { mode: 0o600 },
    );

    const kill = process.kill.bind(process);
    const killSpy = vi
      .spyOn(process, 'kill')
      .mockImplementation((pid, signal) => {
        if (pid === 999_999 && signal === 0) {
          throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
        }
        return kill(pid, signal);
      });
    let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;
    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          liveDiscoveryStableBaseDir: stable,
          runtimePlatform: 'darwin',
        },
      );

      const runtimeRecord = JSON.parse(
        await fs.readFile(getLiveDiscoveryPath(runtime), 'utf8'),
      ) as Record<string, unknown>;
      const stableRecord = JSON.parse(
        await fs.readFile(getLiveDiscoveryPath(stable), 'utf8'),
      ) as Record<string, unknown>;
      expect(runtimeRecord).toMatchObject({
        url: handle.url,
        pid: process.pid,
      });
      expect(stableRecord).toEqual(runtimeRecord);
      const writtenBaseDirs = trackedWriteLiveDiscoveryFile.mock.calls.map(
        ([baseDir]) => path.resolve(String(baseDir)),
      );
      expect(writtenBaseDirs).toEqual([
        path.resolve(runtime),
        path.resolve(stable),
      ]);
      expect(
        writtenBaseDirs.every(
          (baseDir) =>
            baseDir === path.resolve(root) ||
            baseDir.startsWith(`${path.resolve(root)}${path.sep}`),
        ),
      ).toBe(true);
    } finally {
      await handle?.close();
      killSpy.mockRestore();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      if (previousRuntimeDir === undefined)
        delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
      resetHomeEnvBootstrapForTesting();
    }

    await expect(fs.stat(getLiveDiscoveryPath(runtime))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(getLiveDiscoveryPath(stable))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】2 つのデーモンが同じ stable 場所を取り合うケース。先に起動した first が所有者となり、
  // first を閉じると、待機していた second が再試行（liveDiscoveryRetryDelayMs=20ms 間隔）で
  // 所有権を引き継いで自分の URL を書き込むことを vi.waitFor でポーリングして確認する。
  // これがないと、最初のデーモン終了後に Host アプリが接続先を見失う。
  it('hands stable discovery ownership to a waiting enabled daemon', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-live-handoff-'),
    );
    temporaryDirectories.push(root);
    const stable = path.join(root, 'stable-qwen-home');
    const qwenHome = path.join(root, 'settings-home');
    const workspaceOne = path.join(root, 'workspace-one');
    const workspaceTwo = path.join(root, 'workspace-two');
    const runtimeOne = path.join(root, 'runtime-one');
    const runtimeTwo = path.join(root, 'runtime-two');
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.mkdir(workspaceOne, { recursive: true });
    await fs.mkdir(workspaceTwo, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    let first: Awaited<ReturnType<typeof runQwenServe>> | undefined;
    let second: Awaited<ReturnType<typeof runQwenServe>> | undefined;
    try {
      first = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: workspaceOne,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtimeOne, 'debug'),
          liveDiscoveryStableBaseDir: stable,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
        },
      );
      second = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: workspaceTwo,
          maxSessions: 1,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(runtimeTwo, 'debug'),
          liveDiscoveryStableBaseDir: stable,
          liveDiscoveryRetryDelayMs: 20,
          runtimePlatform: 'darwin',
        },
      );
      const stablePath = getLiveDiscoveryPath(stable);
      expect(JSON.parse(await fs.readFile(stablePath, 'utf8'))).toMatchObject({
        url: first.url,
      });

      await first.close();
      first = undefined;

      await vi.waitFor(
        async () => {
          expect(
            JSON.parse(await fs.readFile(stablePath, 'utf8')),
          ).toMatchObject({ url: second!.url });
        },
        { timeout: 5_000, interval: 20 },
      );
      expect(
        trackedWriteLiveDiscoveryFile.mock.calls.every(([baseDir]) => {
          const resolved = path.resolve(String(baseDir));
          return (
            resolved === path.resolve(root) ||
            resolved.startsWith(`${path.resolve(root)}${path.sep}`)
          );
        }),
      ).toBe(true);
    } finally {
      await second?.close();
      await first?.close();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      resetHomeEnvBootstrapForTesting();
    }

    await expect(fs.stat(getLiveDiscoveryPath(stable))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
