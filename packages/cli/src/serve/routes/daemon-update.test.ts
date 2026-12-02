/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearerAuth, createMutationGate } from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import { tagListener } from '../local-control/listener-identity.js';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/daemon-update.ts の registerDaemonUpdateRoutes() が登録する
// デーモン（qwen serve）のワンクリック自己アップデート API のテスト。
//   GET  /daemon/update          : 更新状況の取得（?refresh=true で再チェック）
//   POST /daemon/update/prepare  : 新バージョンのダウンロード・展開（ステージング）。202 で受け付けて裏で進める
//   POST /daemon/update/restart  : ステージ済みの版を有効化（activate）し、新しい版で再起動する
// 更新チェック（レジストリ問い合わせ）・設定読み込み・インストール形態の判定・スタンドアロン版/npm 版のステージングと有効化・
// 再起動処理はすべてモックし、状態遷移（available → installing → ready → restarting / error）と、
// キャッシュ・同時実行の集約・後片付け（cleanup）・認可（オペレーター以外には見せない）の規則を検証する。
// 認証まわり（bearerAuth / createMutationGate / CredentialStore）は本物を使う。
// 本番での登録元は packages/cli/src/serve/server.ts の registerDaemonUpdateRoutes() 呼び出し。

// 【補足】vi.mock のファクトリーから参照するモック関数群。主な対応:
// check=更新チェック、settings=loadSettings、installation=インストール形態の判定、
// standalone=スタンドアロン版のステージング（activate/cleanup を持つオブジェクトを返す）、
// npm/activateNpm/cleanupNpm=npm 系のステージング・有効化・後片付け、restart=デーモンの再起動。
const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  installation: vi.fn(),
  settings: vi.fn(),
  standalone: vi.fn(),
  npm: vi.fn(),
  activate: vi.fn(),
  cleanup: vi.fn(),
  activateNpm: vi.fn(),
  cleanupNpm: vi.fn(),
  restart: vi.fn(),
}));
vi.mock('../../ui/utils/updateCheck.js', () => ({
  checkForUpdatesDetailed: mocks.check,
  describeUpdateCheckFailure: () => 'registry unreachable',
}));
vi.mock('../../config/settings.js', () => ({ loadSettings: mocks.settings }));
vi.mock('../../utils/installationInfo.js', () => ({
  getInstallationInfo: mocks.installation,
  PackageManager: { NPM: 'npm', PNPM: 'pnpm', YARN: 'yarn', BUN: 'bun' },
  formatUpdateInstructions: () => ['npm install -g @qwen-code/qwen-code@2.0.0'],
}));
vi.mock('../../ui/standalone-update.js', () => ({
  prepareStandaloneUpdate: mocks.standalone,
}));
vi.mock('../../utils/managed-npm-update.js', () => ({
  stageManagedNpmUpdate: mocks.npm,
  activateManagedNpmUpdate: mocks.activateNpm,
  cleanupManagedNpmUpdate: mocks.cleanupNpm,
}));

// 【補足】更新チェックの結果例: 1.0.0 → 2.0.0 のメジャー更新あり。release() は latest だけ差し替えた結果を作る。
const available = {
  status: 'update',
  info: {
    message: 'Update available',
    update: {
      current: '1.0.0',
      latest: '2.0.0',
      name: 'qwen',
      type: 'major',
    },
  },
};
const release = (latest: string) => ({
  ...available,
  info: {
    ...available.info,
    update: { ...available.info.update, latest },
  },
});
// 【補足】外から resolve/reject できる Promise を作るヘルパー（Deferred パターン）。非同期処理を任意のタイミングで
// 完了させて途中状態を検証するために使う。`let resolve!:` の ! は「確実に代入される」と型チェッカーに伝える明確な代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
// 【補足】更新ルートを登録した express アプリを作る。
// - daemon-update.js を毎回動的 import するのは、beforeEach の vi.resetModules() と組み合わせて、モジュールレベルに
//   保持される更新状態（processUpdate）をテストごとに作り直すため（同じテスト内で makeApp を 2 回呼ぶと状態は共有される）
// - 資格情報にはペアリング用トークン（'pairing'）と Web Shell 端末用トークン（'web-shell-device'）を登録し、
//   オペレーター以外の資格情報での拒否を検証できるようにする
// - secondary: true ならソケットのサーバーを local-control リスナーとしてタグ付けし、二次リスナー経由のアクセスを模擬する
// - events を渡すと /restart の応答送信完了（'finish'）を記録し、「応答が有効化より先」という順序を検証できる
// - restart: false なら restartForUpdate を渡さない（埋め込み利用など、再起動できない構成）
async function makeApp(
  options: {
    trusted?: boolean;
    token?: string;
    restart?: boolean;
    secondary?: boolean;
    events?: string[];
  } = {},
) {
  const { registerDaemonUpdateRoutes } = await import('./daemon-update.js');
  const app = express();
  const credentials = new CredentialStore(options.token);
  credentials.addPairingToken('device', 'pairing');
  credentials.addWebShellToken('paired-device', 'web-shell-device');
  app.use((req, res, next) => {
    if (options.secondary)
      tagListener(
        (req.socket as typeof req.socket & { server: Server }).server,
        { kind: 'local-control' },
      );
    if (req.path.endsWith('/restart'))
      res.once('finish', () => options.events?.push('finish'));
    next();
  });
  app.use(bearerAuth(credentials));
  app.use(express.json());
  registerDaemonUpdateRoutes(app, {
    currentVersion: '1.0.0',
    runtimeToken: options.token,
    restartForUpdate: options.restart === false ? undefined : mocks.restart,
    mutate: createMutationGate({
      tokenConfigured: Boolean(options.token),
      requireAuth: false,
      trustedLoopbackMode: options.trusted ?? true,
    }),
  });
  return app;
}
// 【補足】prepare を受け付けさせ（202）、状態が 'ready'（ステージング完了）になるまでポーリングして待つヘルパー。
async function ready(app: express.Application) {
  await request(app).post('/daemon/update/prepare').send({}).expect(202);
  await vi.waitFor(async () =>
    expect((await request(app).get('/daemon/update')).body.state).toBe('ready'),
  );
}

describe('daemon update routes', () => {
  let fixture: string | undefined;
  let workdir: string | undefined;
  let standaloneDir = '';
  // 【補足】各テストの前にモジュールとモックをリセットし、環境変数（npm ランチャー関連）を空にし、
  // 「更新あり・自動更新有効・スタンドアロン版（bin/qwen 実行ファイルあり）」の標準状態を一時ディレクトリに作る。
  beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.stubEnv('QWEN_CODE_CLI', '');
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', '');
    mocks.check.mockResolvedValue(available);
    mocks.settings.mockReturnValue({
      merged: { general: { enableAutoUpdate: true } },
    });
    workdir = await mkdtemp(join(tmpdir(), 'qwen-daemon-update-'));
    standaloneDir = join(workdir, 'share', 'qwen-code');
    await mkdir(join(standaloneDir, 'bin'), { recursive: true });
    await writeFile(join(standaloneDir, 'bin', 'qwen'), '#!/usr/bin/env sh\n', {
      mode: 0o755,
    });
    mocks.installation.mockReturnValue({
      isGlobal: true,
      isStandalone: true,
      standaloneDir,
    });
    mocks.standalone.mockImplementation(async () => ({
      activate: mocks.activate,
      cleanup: mocks.cleanup,
    }));
    mocks.activate.mockResolvedValue('done');
    mocks.restart.mockResolvedValue(undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (fixture) await rm(fixture, { recursive: true, force: true });
    if (workdir) await rm(workdir, { recursive: true, force: true });
    fixture = undefined;
    workdir = undefined;
  });

  // 【補足】GET はダウンロードせずにチェックだけ行い（応答は no-store）、結果を 15 分キャッシュする。
  // 2 回目の GET はキャッシュを返し、?refresh=true で強制再チェック、Date.now を 15 分超進めると再チェックされる。
  it('checks without downloading, caches for 15 minutes, and refreshes explicitly', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const app = await makeApp();
    const first = await request(app).get('/daemon/update').expect(200);
    expect(first.body).toEqual({
      state: 'available',
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      canInstall: true,
    });
    expect(first.headers['cache-control']).toBe('no-store');
    await request(app).get('/daemon/update').expect(200);
    expect(mocks.check).toHaveBeenCalledTimes(1);
    await request(app).get('/daemon/update?refresh=true').expect(200);
    expect(mocks.check).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_900_001);
    await request(app).get('/daemon/update').expect(200);
    expect(mocks.check).toHaveBeenCalledTimes(3);
    expect(mocks.standalone).not.toHaveBeenCalled();
    expect(mocks.activate).not.toHaveBeenCalled();
  });

  // 【補足】同時に来た 2 つのチェック要求（片方は refresh=true）は、実行中のチェック 1 回を共有する（重複問い合わせしない）。
  it('shares concurrent checks', async () => {
    const pending = deferred<typeof available>();
    mocks.check.mockReturnValue(pending.promise);
    const app = await makeApp();
    const requests = [
      request(app).get('/daemon/update'),
      request(app).get('/daemon/update?refresh=true'),
    ].map((operation) => operation.then((response) => response));
    await vi.waitFor(() => expect(mocks.check).toHaveBeenCalledTimes(1));
    pending.resolve(available);
    expect(
      (await Promise.all(requests)).map((response) => response.body.state),
    ).toEqual(['available', 'available']);
    expect(mocks.check).toHaveBeenCalledTimes(1);
  });

  // 【補足】チェック結果の種類ごとの応答: 最新 → 'up-to-date'、スキップ（開発モード等）→ 'unavailable' + 理由、
  // エラー → 'error' + 説明文。いずれも canInstall: false で、インストール形態の判定は行わない。
  it.each([
    [
      { status: 'up-to-date', currentVersion: '1.0.0' },
      'up-to-date',
      undefined,
    ],
    [
      { status: 'skipped', reason: 'development mode' },
      'unavailable',
      'development mode',
    ],
    [
      { status: 'error', error: new Error('offline') },
      'error',
      'registry unreachable',
    ],
  ])('reports check outcome %j', async (result, state, message) => {
    mocks.check.mockResolvedValue(result);
    const response = await request(await makeApp())
      .get('/daemon/update')
      .expect(200);
    expect(response.body).toEqual({
      state,
      currentVersion: '1.0.0',
      canInstall: false,
      ...(message ? { message } : {}),
    });
    expect(mocks.installation).not.toHaveBeenCalled();
  });

  // 【補足】再起動手段が無い（埋め込み利用）か、設定で自動更新が無効な場合は 'unavailable' を返し、
  // チェックもステージングも行わず、prepare は 409 で拒否する。
  it.each(['embedding', 'disabled'])(
    'does not check or prepare when %s',
    async (reason) => {
      if (reason === 'disabled')
        mocks.settings.mockReturnValue({
          merged: { general: { enableAutoUpdate: false } },
        });
      const app = await makeApp({ restart: reason !== 'embedding' });
      expect((await request(app).get('/daemon/update')).body).toEqual({
        state: 'unavailable',
        currentVersion: '1.0.0',
        canInstall: false,
      });
      await request(app).post('/daemon/update/prepare').send({}).expect(409);
      expect(mocks.check).not.toHaveBeenCalled();
      expect(mocks.standalone).not.toHaveBeenCalled();
    },
  );

  // 【補足】同時の prepare 2 件はダウンロード 1 回にまとめられ（どちらも 'installing'）、有効化はしない。
  // アプリ（express）を作り直しても、モジュールレベルの状態により 'ready' が保たれ、2 回目の prepare は 200（準備済み）になる。
  it('stages one download without activation and retains readiness across app replacement', async () => {
    const pending = deferred<{
      activate: typeof mocks.activate;
      cleanup: typeof mocks.cleanup;
    }>();
    mocks.standalone.mockReturnValue(pending.promise);
    const app = await makeApp();
    const responses = await Promise.all([
      request(app).post('/daemon/update/prepare').send({}).expect(202),
      request(app).post('/daemon/update/prepare').send({}).expect(202),
    ]);
    expect(responses.map((response) => response.body.state)).toEqual([
      'installing',
      'installing',
    ]);
    await vi.waitFor(() => expect(mocks.standalone).toHaveBeenCalledTimes(1));
    expect(mocks.standalone).toHaveBeenCalledWith(standaloneDir, '2.0.0');
    pending.resolve({ activate: mocks.activate, cleanup: mocks.cleanup });
    const replacement = await makeApp();
    await vi.waitFor(async () =>
      expect(
        (await request(replacement).get('/daemon/update?refresh=true')).body
          .state,
      ).toBe('ready'),
    );
    await request(replacement)
      .post('/daemon/update/prepare')
      .send({})
      .expect(200);
    expect(mocks.check).toHaveBeenCalledTimes(1);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  // 【補足】restart の手順を検証する: ①先に 202 'restarting' を返す（finish が activate より先）②連打された restart は 1 回にまとめる
  // ③有効化が完了してから cleanup → 再起動の順に進む ④再起動にはスタンドアロン版の bin/qwen を使う。
  // 最後の cleanupDaemonUpdate（通常終了時の後片付け）は、既に済んだ cleanup を重複実行しない。
  it('responds before activating, coalesces restart clicks, and restarts only after activation', async () => {
    const events: string[] = [];
    const activation = deferred<void>();
    mocks.activate.mockImplementation(async () => {
      events.push('activate');
      await activation.promise;
    });
    mocks.cleanup.mockImplementation(() => {
      events.push('cleanup');
    });
    mocks.restart.mockImplementation(async () => {
      events.push('restart');
    });
    const app = await makeApp({ events });
    await ready(app);
    const first = await request(app)
      .post('/daemon/update/restart')
      .send({})
      .expect(202);
    expect(first.body.state).toBe('restarting');
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    expect(mocks.activate).toHaveBeenCalledTimes(1);
    expect(mocks.restart).not.toHaveBeenCalled();
    expect(events.slice(0, 2)).toEqual(['finish', 'activate']);
    activation.resolve();
    await vi.waitFor(() =>
      expect(mocks.restart).toHaveBeenCalledWith(
        join(standaloneDir, 'bin', 'qwen'),
      ),
    );
    expect(events.slice(-2)).toEqual(['cleanup', 'restart']);
    await (app.locals['cleanupDaemonUpdate'] as () => Promise<void>)();
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });

  // 【補足】restart のクリック時にレジストリを再確認し、準備時（2.0.0）より新しい版（3.0.0）が出ていれば
  // それをステージングし直して有効化する。旧版・新版の成果物はどちらも最後に片付けられ、状態の latestVersion も 3.0.0 になる。
  it('activates the current latest, not the release pinned when it prepared', async () => {
    const activated: string[] = [];
    const cleaned: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => ({
        activate: async () => {
          activated.push(version);
        },
        cleanup: async () => {
          cleaned.push(version);
        },
      }),
    );
    const app = await makeApp();
    await ready(app);
    expect(mocks.standalone).toHaveBeenCalledWith(standaloneDir, '2.0.0');
    // Another release ships while the daemon sits in `ready`.
    // デーモンが `ready` で待っている間に、別のリリースが公開される。
    mocks.check.mockResolvedValue(release('3.0.0'));
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    expect(mocks.standalone).toHaveBeenCalledWith(standaloneDir, '3.0.0');
    expect(activated).toEqual(['3.0.0']);
    expect(cleaned).toEqual(['2.0.0', '3.0.0']);
    expect((await request(app).get('/daemon/update')).body).toMatchObject({
      state: 'restarting',
      latestVersion: '3.0.0',
    });
  });

  // 【補足】npm 系（管理ランチャー経由）のインストールでも、restart 時に新しい版へ再ステージングして有効化し、
  // 準備済みだった旧版のステージング成果物を片付ける。
  it('re-resolves a newer release for managed npm installs too', async () => {
    const launcher = await stubManagedLauncher();
    mocks.installation.mockReturnValue({
      isGlobal: true,
      packageManager: 'npm',
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
    });
    mocks.npm.mockImplementation(async (version: string) => ({
      stagingDir: `/staged-${version}`,
    }));
    const app = await makeApp();
    await ready(app);
    expect(mocks.npm).toHaveBeenCalledWith('2.0.0', launcher);
    mocks.check.mockResolvedValue(release('3.0.0'));
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() =>
      expect(mocks.activateNpm).toHaveBeenCalledWith(
        { stagingDir: '/staged-3.0.0' },
        '3.0.0',
        launcher,
      ),
    );
    expect(mocks.cleanupNpm).toHaveBeenCalledWith({
      stagingDir: '/staged-2.0.0',
    });
  });

  // 【補足】'ready' の間は、GET（refresh 含む）で新しい版が見えても準備済みの版（2.0.0）を固定したまま再ステージングしない。
  // 新しい版への切り替えは restart のクリック時にだけ行う。
  it('keeps the prepared release pinned while polling, and only re-resolves on click', async () => {
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue(release('3.0.0'));
    await request(app).get('/daemon/update').expect(200);
    await request(app).get('/daemon/update?refresh=true').expect(200);
    expect(mocks.standalone).toHaveBeenCalledTimes(1);
    expect((await request(app).get('/daemon/update')).body).toMatchObject({
      state: 'ready',
      latestVersion: '2.0.0',
    });
  });

  // 【補足】restart 時の再確認でレジストリに到達できなくても、準備済みの版（2.0.0）で再起動を続行し、
  // 「re-resolve failed」と原因を stderr に記録する。process.stderr.write はスパイして出力を捕まえる。
  it('applies the prepared release and logs when the registry is unreachable', async () => {
    const activated: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => ({
        activate: async () => {
          activated.push(version);
        },
        cleanup: async () => {},
      }),
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const app = await makeApp();
    await ready(app);
    // The real check resolves an error result for a registry outage; it does
    // not throw. Pinning the thrown shape would test the mock, not the product.
    // 本物のチェック処理は、レジストリ障害時に例外を投げずに error 結果を返す。例外を投げる形でテストすると、
    // 製品ではなくモックを検証することになってしまう。
    mocks.check.mockResolvedValue({
      status: 'error',
      error: new Error('offline'),
      currentVersion: '1.0.0',
    });
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    expect(activated).toEqual(['2.0.0']);
    expect(mocks.standalone).toHaveBeenCalledTimes(1);
    const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
    expect(logged).toContain('update re-resolve failed');
    expect(logged).toContain('registry unreachable');
    stderr.mockRestore();
  });

  // 【補足】新しい版の再ステージング自体が失敗した場合、ログには「restage failed」と原因を書き、レジストリの問題（re-resolve failed）とは区別する。
  // 失敗しても準備済みの版で再起動は続行される。
  it('names staging, not the registry, when the restage itself throws', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue(release('3.0.0'));
    mocks.standalone.mockRejectedValueOnce(new Error('Download failed'));
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
    expect(logged).toContain('update restage failed');
    expect(logged).toContain('Download failed');
    expect(logged).not.toContain('re-resolve failed');
    stderr.mockRestore();
  });

  // 【補足】restart 時の再チェックで「最新」と言われた場合は、準備済みの版（2.0.0）をそのまま適用する。
  it('applies the prepared release when the registry reports nothing newer', async () => {
    const activated: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => ({
        activate: async () => {
          activated.push(version);
        },
        cleanup: async () => {},
      }),
    );
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue({
      status: 'up-to-date',
      currentVersion: '1.0.0',
    });
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    expect(activated).toEqual(['2.0.0']);
    expect(mocks.standalone).toHaveBeenCalledTimes(1);
  });

  // 【補足】restart 時にレジストリが返した版が、準備済みの版より「新しい」と言えない場合は再ステージングしない:
  // プレリリース（2.0.0-nightly.1 は 2.0.0 より前）、ロールバック（1.9.0）、ビルドメタデータだけの違い（+build.9 は優先順位に影響しない）、
  // 不正な版文字列。semver（セマンティックバージョニング）の比較規則に従う。
  it.each([
    ['2.0.0-nightly.1', 'a prerelease below the prepared release'],
    ['1.9.0', 'a registry rollback'],
    ['2.0.0+build.9', 'build metadata that does not change precedence'],
    ['not-a-version', 'a malformed registry value'],
  ])('never restages to %s (%s)', async (latest) => {
    const activated: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => ({
        activate: async () => {
          activated.push(version);
        },
        cleanup: async () => {},
      }),
    );
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue(release(latest));
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    expect(activated).toEqual(['2.0.0']);
    expect(mocks.standalone).toHaveBeenCalledTimes(1);
  });

  // 【補足】新しい版（3.0.0）のステージングが失敗した場合は、準備済みの版（2.0.0）を有効化してから片付ける。
  it('applies the prepared release when staging the newer one fails', async () => {
    const events: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => {
        if (version === '3.0.0') throw new Error('Download failed');
        return {
          activate: async () => {
            events.push(`activate:${version}`);
          },
          cleanup: async () => {
            events.push(`cleanup:${version}`);
          },
        };
      },
    );
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue(release('3.0.0'));
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    // The prepared payload must survive the failed restage and be activated
    // before anything cleans it.
    // 準備済みの成果物は再ステージングの失敗後も残っていなければならず、何かがそれを片付けるより先に有効化される必要がある。
    expect(events).toEqual(['activate:2.0.0', 'cleanup:2.0.0']);
  });

  // 【補足】restart 時にインストール形態がワンクリック非対応へ変わっていた場合も、準備済みの版を適用する（新しい版はステージングしない）。
  it('applies the prepared release when the newer one has no one-click path', async () => {
    const activated: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => ({
        activate: async () => {
          activated.push(version);
        },
        cleanup: async () => {},
      }),
    );
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue(release('3.0.0'));
    mocks.installation.mockReturnValue({
      isGlobal: false,
      isStandalone: false,
    });
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    expect(activated).toEqual(['2.0.0']);
    expect(mocks.standalone).toHaveBeenCalledTimes(1);
  });

  // 【補足】新しい版（3.0.0）の有効化が失敗した場合: 状態は 'error'、再起動しない、旧版・新版の両方のステージング成果物を片付ける。
  it('cleans the restaged payload when activation of the newer release fails', async () => {
    const cleaned: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => ({
        activate: async () => {
          if (version === '3.0.0') throw new Error('Activation failed');
        },
        cleanup: async () => {
          cleaned.push(version);
        },
      }),
    );
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue(release('3.0.0'));
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(async () =>
      expect((await request(app).get('/daemon/update')).body).toMatchObject({
        state: 'error',
        message: 'Activation failed',
      }),
    );
    expect(mocks.restart).not.toHaveBeenCalled();
    expect(cleaned).toEqual(['2.0.0', '3.0.0']);
  });

  // 【補足】旧版（2.0.0）の成果物の破棄に失敗しても、新しい版（3.0.0）の有効化は続行し、旧版にはフォールバックしない。
  it('still activates the newer release when discarding the old payload fails', async () => {
    const events: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => ({
        activate: async () => {
          events.push(`activate:${version}`);
        },
        cleanup: async () => {
          events.push(`cleanup:${version}`);
          if (version === '2.0.0') throw new Error('rm failed');
        },
      }),
    );
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue(release('3.0.0'));
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    // Committing to the newer payload must not depend on discarding the old
    // one: a failed discard leaks disk, but must not orphan the new payload
    // and fall back to a possibly half-removed old one.
    // 新しい成果物に切り替えることが、古い成果物の破棄の成否に左右されてはならない: 破棄の失敗はディスクを無駄にするだけだが、
    // 新しい成果物を孤立させて、途中まで削除されたかもしれない古い成果物にフォールバックすることがあってはならない。
    expect(events).toContain('activate:3.0.0');
    expect(events).not.toContain('activate:2.0.0');
  });

  // 【補足】一度認可された restart（新しい版の有効化中）は、その後に自動更新が無効化されても、
  // GET・refresh・prepare・restart の再送・通常のシャットダウン処理によって妨げられず、最後まで完了することを検証する。
  it('keeps a restart in flight when the operator disables automatic updates', async () => {
    const activation = deferred<void>();
    const events: string[] = [];
    mocks.standalone.mockImplementation(
      async (_dir: string, version: string) => ({
        activate: async () => {
          events.push(`activate:${version}`);
          await activation.promise;
        },
        cleanup: async () => {
          events.push(`cleanup:${version}`);
        },
      }),
    );
    const app = await makeApp();
    await ready(app);
    mocks.check.mockResolvedValue(release('3.0.0'));
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(events).toContain('activate:3.0.0'));
    expect(events).toEqual(['cleanup:2.0.0', 'activate:3.0.0']);
    // Restaging widened the window between the authority check and process
    // replacement to minutes. The operator turning updates off mid-flight,
    // other clients polling and retrying, and an ordinary shutdown must none
    // of them disturb the restart that was already authorized.
    // 再ステージングによって、権限チェックからプロセス置き換えまでの時間が数分単位に広がった。その間に
    // オペレーターが更新を無効にすること、他のクライアントのポーリングや再試行、通常のシャットダウンのいずれも、
    // すでに認可された再起動を乱してはならない。
    mocks.settings.mockReturnValue({
      merged: { general: { enableAutoUpdate: false } },
    });
    expect((await request(app).get('/daemon/update')).body.state).toBe(
      'restarting',
    );
    expect(
      (await request(app).get('/daemon/update?refresh=true')).body.state,
    ).toBe('restarting');
    await request(app).post('/daemon/update/prepare').send({}).expect(202);
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await (app.locals['cleanupDaemonUpdate'] as () => Promise<void>)();
    expect(events).toEqual(['cleanup:2.0.0', 'activate:3.0.0']);
    activation.resolve();
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    expect(events).toEqual([
      'cleanup:2.0.0',
      'activate:3.0.0',
      'cleanup:3.0.0',
    ]);
  });

  // 【補足】スタンドアロン版に bin/qwen ランチャーが無い場合、このインストールを指す PATH 上のラッパースクリプト
  // （<prefix>/bin/qwen。中身にインストール先パスを含む）を使って再起動する。ラッパーは削除しない。
  it('restarts a launcher-less standalone install through its PATH wrapper', async () => {
    await rm(join(standaloneDir, 'bin'), { recursive: true, force: true });
    await mkdir(join(standaloneDir, 'lib'), { recursive: true });
    await writeFile(join(standaloneDir, 'lib', 'cli-entry.js'), '');
    await mkdir(join(standaloneDir, 'node', 'bin'), { recursive: true });
    await writeFile(join(standaloneDir, 'node', 'bin', 'node'), '', {
      mode: 0o755,
    });
    const wrapper = join(dirname(standaloneDir), '..', 'bin', 'qwen');
    await mkdir(dirname(wrapper), { recursive: true });
    await writeFile(
      wrapper,
      `#!/usr/bin/env sh\nexec '${join(standaloneDir, 'node', 'bin', 'node')}' '${join(standaloneDir, 'lib', 'cli-entry.js')}' "$@"\n`,
      { mode: 0o755 },
    );
    const app = await makeApp();
    await ready(app);
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledWith(wrapper));
    expect(existsSync(wrapper)).toBe(true);
  });

  // 【補足】PATH 上のラッパーが別のインストールを指している場合は使わず、自分のインストールの bin/qwen で再起動する。
  it('ignores a PATH wrapper that targets another install', async () => {
    const wrapper = join(dirname(standaloneDir), '..', 'bin', 'qwen');
    await mkdir(dirname(wrapper), { recursive: true });
    await writeFile(
      wrapper,
      '#!/usr/bin/env sh\nexec /elsewhere/bin/qwen "$@"\n',
      { mode: 0o755 },
    );
    const app = await makeApp();
    await ready(app);
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() =>
      expect(mocks.restart).toHaveBeenCalledWith(
        join(standaloneDir, 'bin', 'qwen'),
      ),
    );
  });

  // 【補足】再起動に使えるランチャーが無いスタンドアロン版は、ワンクリック不可（canInstall: false）として手動手順を返し、prepare は 409。
  it('keeps a standalone install without a restartable launcher manual', async () => {
    await rm(join(standaloneDir, 'bin'), { recursive: true, force: true });
    const app = await makeApp();
    const response = await request(app).get('/daemon/update').expect(200);
    expect(response.body).toMatchObject({
      state: 'available',
      canInstall: false,
      instructions: ['npm install -g @qwen-code/qwen-code@2.0.0'],
    });
    await request(app).post('/daemon/update/prepare').send({}).expect(409);
    expect(mocks.standalone).not.toHaveBeenCalled();
  });

  // 【補足】有効化が失敗したら 'error' にして再起動せず、ステージング成果物を片付ける。エラーキャッシュ（1 分）経過後は
  // 再チェック → 再ステージング → restart で回復できる（ステージングは計 2 回）。
  it('keeps the daemon usable after activation failure and restages for retry', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    mocks.activate.mockRejectedValueOnce(new Error('Activation failed'));
    const app = await makeApp();
    await ready(app);
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(async () =>
      expect((await request(app).get('/daemon/update')).body).toMatchObject({
        state: 'error',
        message: 'Activation failed',
      }),
    );
    expect(mocks.restart).not.toHaveBeenCalled();
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_060_001);
    await request(app).get('/daemon/update');
    await ready(app);
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(1));
    expect(mocks.standalone).toHaveBeenCalledTimes(2);
  });

  // 【補足】ダウンロード失敗は 'error' として表示し続け、refresh=true の再チェック後に再度 prepare して 'ready' にできる。
  it('keeps download errors visible and permits a new check', async () => {
    mocks.standalone.mockRejectedValueOnce(new Error('Download failed'));
    const app = await makeApp();
    await request(app).post('/daemon/update/prepare').send({}).expect(202);
    await vi.waitFor(async () =>
      expect((await request(app).get('/daemon/update')).body).toMatchObject({
        state: 'error',
        message: 'Download failed',
      }),
    );
    expect(mocks.check).toHaveBeenCalledTimes(1);
    await request(app).get('/daemon/update?refresh=true');
    await ready(app);
  });

  // 【補足】再起動処理の中で後片付け（cleanupDaemonUpdate）が走った後に、処理中の作業の排出（drain）が失敗したケース。
  // 状態は 'error' になるが、その後の再チェック・再準備・再 restart で回復できることを検証する（後片付けで更新機能が使えなくならない）。
  it('keeps update recovery available when restart cleanup runs before a failed drain', async () => {
    const app = await makeApp();
    mocks.restart.mockImplementationOnce(async () => {
      await (app.locals['cleanupDaemonUpdate'] as () => Promise<void>)();
      throw new Error('Drain failed');
    });
    await ready(app);
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(async () =>
      expect((await request(app).get('/daemon/update')).body).toMatchObject({
        state: 'error',
        message: 'Drain failed',
      }),
    );
    await request(app).get('/daemon/update?refresh=true');
    await ready(app);
    await request(app).post('/daemon/update/restart').send({}).expect(202);
    await vi.waitFor(() => expect(mocks.restart).toHaveBeenCalledTimes(2));
  });

  // 【補足】'ready' の後でオペレーターが自動更新を無効にしたら、状態は 'unavailable' になり、restart は 409。
  // 準備済みの成果物は片付け、有効化も再起動もしない。
  it('discards readiness if the operator disables automatic updates', async () => {
    const app = await makeApp();
    await ready(app);
    mocks.settings.mockReturnValue({
      merged: { general: { enableAutoUpdate: false } },
    });
    expect((await request(app).get('/daemon/update')).body.state).toBe(
      'unavailable',
    );
    await request(app).post('/daemon/update/restart').send({}).expect(409);
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  // 【補足】GET（check）または restart の最中に設定の読み込みが失敗した場合、'error' を返し、準備済みのダウンロードを片付ける。
  // 1 分後の再試行では新たにステージングし直し、その前に古い成果物の cleanup が済んでいる（invocationCallOrder で順序を確認）。
  // restart の場合は最初の設定読み込みは成功させ、2 回目で失敗させている。
  it.each(['check', 'restart'] as const)(
    'cleans a prepared download after a settings failure during %s before retrying',
    async (action) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const app = await makeApp();
      await ready(app);
      if (action === 'restart')
        mocks.settings.mockReturnValueOnce({
          merged: { general: { enableAutoUpdate: true } },
        });
      mocks.settings.mockImplementationOnce(() => {
        throw new Error('Invalid settings.json');
      });
      const response =
        action === 'check'
          ? await request(app).get('/daemon/update').expect(200)
          : await request(app)
              .post('/daemon/update/restart')
              .send({})
              .expect(409);
      expect(response.body).toMatchObject({
        state: 'error',
        message: 'Invalid settings.json',
      });
      expect(mocks.cleanup).toHaveBeenCalledTimes(1);
      expect(mocks.standalone).toHaveBeenCalledTimes(1);
      expect(mocks.activate).not.toHaveBeenCalled();
      expect(mocks.restart).not.toHaveBeenCalled();
      now.mockReturnValue(1_060_001);
      await ready(app);
      expect(mocks.standalone).toHaveBeenCalledTimes(2);
      expect(mocks.cleanup).toHaveBeenCalledTimes(1);
      expect(mocks.cleanup.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.standalone.mock.invocationCallOrder[1]!,
      );
      await (app.locals['cleanupDaemonUpdate'] as () => Promise<void>)();
      expect(mocks.cleanup).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】通常のシャットダウン（cleanupDaemonUpdate）では、準備済みの成果物を有効化せずに片付ける。
  // ダウンロード中にシャットダウンした場合も、後からダウンロードが完了した時点で片付ける（成果物を取り残さない）。
  it('cleans a ready or late-finishing download on ordinary shutdown without activation', async () => {
    const app = await makeApp();
    await ready(app);
    await (app.locals['cleanupDaemonUpdate'] as () => Promise<void>)();
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect((await request(app).get('/daemon/update')).body.state).toBe(
      'unavailable',
    );
    vi.resetModules();
    const pending = deferred<{
      activate: typeof mocks.activate;
      cleanup: typeof mocks.cleanup;
    }>();
    mocks.standalone.mockReturnValue(pending.promise);
    const next = await makeApp();
    await request(next).post('/daemon/update/prepare').send({}).expect(202);
    await (next.locals['cleanupDaemonUpdate'] as () => Promise<void>)();
    pending.resolve({ activate: mocks.activate, cleanup: mocks.cleanup });
    await vi.waitFor(() => expect(mocks.cleanup).toHaveBeenCalledTimes(2));
    expect(mocks.activate).not.toHaveBeenCalled();
  });

  // 【補足】設定はオペレーター（ユーザー/システム）レベルのみを読み、クエリの workspace=/other は無視して process.cwd() を使う。
  // ワンクリック非対応のインストール（グローバルでない npm）には手動の更新手順（instructions）を返し、prepare は 409。
  it('reads operator settings only and provides manual instructions for unsupported installs', async () => {
    mocks.installation.mockReturnValue({
      isGlobal: false,
      packageManager: 'npm',
    });
    const app = await makeApp();
    const response = await request(app)
      .get('/daemon/update?workspace=/other')
      .expect(200);
    expect(mocks.settings).toHaveBeenCalledWith(process.cwd(), {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
    });
    expect(mocks.installation).toHaveBeenCalledWith(process.cwd(), false);
    expect(response.body).toMatchObject({
      state: 'available',
      canInstall: false,
      instructions: ['npm install -g @qwen-code/qwen-code@2.0.0'],
    });
    await request(app).post('/daemon/update/prepare').send({}).expect(409);
    expect(mocks.npm).not.toHaveBeenCalled();
  });

  // 【補足】npm 版のワンクリック更新は、有効な管理ランチャー（公開パッケージ @qwen-code/qwen-code の cli-entry.js で、
  // 環境変数 QWEN_CODE_CLI と QWEN_CODE_MANAGED_NPM_PIN が一致）がある場合だけ提供する。private なパッケージなら無効。
  // 有効なら ready 後の restart で、ステージング成果物・版・ランチャー実パスを渡して activateNpm が呼ばれる。
  it.each([true, false])(
    'stages npm only for a valid managed launcher (%s)',
    async (valid) => {
      fixture = await mkdtemp(join(tmpdir(), 'qwen-daemon-update-'));
      const bootstrap = join(fixture, 'cli-entry.js');
      await writeFile(bootstrap, '');
      await writeFile(
        join(fixture, 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', private: !valid }),
      );
      vi.stubEnv('QWEN_CODE_CLI', bootstrap);
      vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', JSON.stringify({ bootstrap }));
      mocks.installation.mockReturnValue({
        isGlobal: true,
        packageManager: 'npm',
        updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
      });
      const descriptor = { stagingDir: '/staged' };
      mocks.npm.mockResolvedValue(descriptor);
      const app = await makeApp();
      expect((await request(app).get('/daemon/update')).body.canInstall).toBe(
        valid,
      );
      if (!valid) {
        await request(app).post('/daemon/update/prepare').send({}).expect(409);
        return;
      }
      await ready(app);
      expect(mocks.activateNpm).not.toHaveBeenCalled();
      await request(app).post('/daemon/update/restart').send({}).expect(202);
      const launcher = await realpath(bootstrap);
      await vi.waitFor(() =>
        expect(mocks.activateNpm).toHaveBeenCalledWith(
          descriptor,
          '2.0.0',
          launcher,
        ),
      );
    },
  );

  // 【補足】ランチャーの刻印（QWEN_CODE_MANAGED_NPM_PIN）が無ければ、npm のグローバルインストールでもワンクリック不可。
  it('does not offer npm installation without a launcher stamp', async () => {
    mocks.installation.mockReturnValue({
      isGlobal: true,
      packageManager: 'npm',
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
    });
    expect(
      (await request(await makeApp()).get('/daemon/update')).body.canInstall,
    ).toBe(false);
  });

  // 【補足】有効な管理ランチャー（cli-entry.js と公開パッケージの package.json）を一時ディレクトリに用意し、
  // 環境変数を設定して、ランチャーの実パスを返すヘルパー。
  async function stubManagedLauncher() {
    fixture = await mkdtemp(join(tmpdir(), 'qwen-daemon-update-'));
    const bootstrap = join(fixture, 'cli-entry.js');
    await writeFile(bootstrap, '');
    await writeFile(
      join(fixture, 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code' }),
    );
    vi.stubEnv('QWEN_CODE_CLI', bootstrap);
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', JSON.stringify({ bootstrap }));
    return realpath(bootstrap);
  }

  // 【補足】管理ランチャーがあれば、pnpm / yarn / bun のグローバルインストールでもワンクリック更新を提供する
  // （ステージングは共通の stageManagedNpmUpdate で行い、prepare 時点では有効化しない）。
  it.each(['pnpm', 'yarn', 'bun'])(
    'offers one-click for global %s installations with a managed launcher',
    async (packageManager) => {
      const launcher = await stubManagedLauncher();
      mocks.installation.mockReturnValue({
        isGlobal: true,
        packageManager,
        updateCommand: `${packageManager} global update`,
      });
      mocks.npm.mockResolvedValue({ stagingDir: '/staged' });
      const app = await makeApp();
      expect((await request(app).get('/daemon/update')).body.canInstall).toBe(
        true,
      );
      await ready(app);
      expect(mocks.npm).toHaveBeenCalledWith('2.0.0', launcher);
      expect(mocks.activateNpm).not.toHaveBeenCalled();
    },
  );

  // 【補足】npm のプレフィックスが root 所有（sudo が必要）で更新コマンドが無くても、管理ランチャーがあればワンクリック可。
  // 【推測】ステージングと有効化をデーモン自身が行い、グローバルの npm install を実行しないため。
  it('offers one-click for a root-owned npm prefix without an update command', async () => {
    await stubManagedLauncher();
    mocks.installation.mockReturnValue({
      isGlobal: true,
      packageManager: 'npm',
      updateMessage:
        'Update requires sudo. Please run: sudo npm install -g @qwen-code/qwen-code@latest',
    });
    mocks.npm.mockResolvedValue({ stagingDir: '/staged' });
    expect(
      (await request(await makeApp()).get('/daemon/update')).body.canInstall,
    ).toBe(true);
  });

  // 【補足】Homebrew でのインストールは、管理ランチャーがあってもワンクリック不可（【推測】brew 側のパッケージ管理と食い違わないようにするため）。
  it('keeps Homebrew installations manual even with a managed launcher', async () => {
    await stubManagedLauncher();
    mocks.installation.mockReturnValue({
      isGlobal: true,
      packageManager: 'homebrew',
      updateMessage:
        'Installed via Homebrew. Please update with "brew upgrade".',
    });
    const response = await request(await makeApp())
      .get('/daemon/update')
      .expect(200);
    expect(response.body).toMatchObject({
      state: 'available',
      canInstall: false,
      instructions: ['npm install -g @qwen-code/qwen-code@2.0.0'],
    });
    await request(await makeApp())
      .post('/daemon/update/prepare')
      .send({})
      .expect(409);
    expect(mocks.npm).not.toHaveBeenCalled();
  });

  // 【補足】グローバルでない（プロジェクトローカルの）インストールも、管理ランチャーがあってもワンクリック不可。
  it('keeps non-global installations manual even with a managed launcher', async () => {
    await stubManagedLauncher();
    mocks.installation.mockReturnValue({
      isGlobal: false,
      packageManager: 'pnpm',
      updateCommand: 'pnpm add -g @qwen-code/qwen-code@latest',
    });
    const response = await request(await makeApp())
      .get('/daemon/update')
      .expect(200);
    expect(response.body).toMatchObject({
      state: 'available',
      canInstall: false,
      instructions: ['npm install -g @qwen-code/qwen-code@2.0.0'],
    });
    await request(await makeApp())
      .post('/daemon/update/prepare')
      .send({})
      .expect(409);
    expect(mocks.npm).not.toHaveBeenCalled();
  });

  // 【補足】認可の検証: 信頼されたループバックでない場合、prepare/restart は 401。トークン設定済みのデーモンでは GET も
  // トークン無しなら 401 で、チェックも行わない。正しい Bearer トークンがあれば prepare は 202。
  it('requires operator authentication for mutations', async () => {
    const untrusted = await makeApp({ trusted: false });
    for (const action of ['prepare', 'restart'])
      await request(untrusted)
        .post(`/daemon/update/${action}`)
        .send({})
        .expect(401);
    const protectedApp = await makeApp({ token: 'secret' });
    await request(protectedApp).get('/daemon/update').expect(401);
    expect(mocks.check).not.toHaveBeenCalled();
    await request(protectedApp)
      .post('/daemon/update/prepare')
      .set('Authorization', 'Bearer secret')
      .send({})
      .expect(202);
  });

  // 【補足】ペアリングした端末が二次リスナー（local-control）経由でアクセスした場合、GET は 'unavailable'、変更系は 403。
  // デーモンの更新・再起動はオペレーター本人だけに許す操作のため。
  it('does not expose updates to paired secondary listeners', async () => {
    const app = await makeApp({ secondary: true });
    expect(
      (
        await request(app)
          .get('/daemon/update')
          .set('Authorization', 'Bearer pairing')
      ).body.state,
    ).toBe('unavailable');
    for (const action of ['prepare', 'restart'])
      await request(app)
        .post(`/daemon/update/${action}`)
        .set('Authorization', 'Bearer pairing')
        .send({})
        .expect(403);
    expect(mocks.check).not.toHaveBeenCalled();
  });

  // 【補足】主リスナーでも、再起動で失効する Web Shell 端末用の資格情報ではアップデートを見せない（GET は 'unavailable'、変更系は 403）。
  // ランタイムトークンなら利用できる。Authorization のスキーム名は大文字小文字を区別せず、空白やタブが混ざっても受け付ける。
  it('does not expose updates to primary paired browsers whose credentials expire on restart', async () => {
    const app = await makeApp({ token: 'runtime-token' });
    expect(
      (
        await request(app)
          .get('/daemon/update')
          .set('Authorization', 'Bearer web-shell-device')
      ).body.state,
    ).toBe('unavailable');
    for (const action of ['prepare', 'restart'])
      await request(app)
        .post(`/daemon/update/${action}`)
        .set('Authorization', 'Bearer web-shell-device')
        .send({})
        .expect(403);
    expect(mocks.check).not.toHaveBeenCalled();
    expect(
      (
        await request(app)
          .get('/daemon/update')
          .set('Authorization', 'bEaReR  \truntime-token')
      ).body.state,
    ).toBe('available');
  });

  // 【補足】任意のパラメーター（version や command）を含む本文は 400、refresh に true 以外を渡すのも 400
  // （外部から任意の版やコマンドを指定させない）。また 'ready' になる前の restart は 409。
  it('rejects arbitrary parameters and restart before a ready download', async () => {
    const app = await makeApp();
    for (const action of ['prepare', 'restart'])
      await request(app)
        .post(`/daemon/update/${action}`)
        .send({ version: '3.0.0', command: 'echo surprise' })
        .expect(400);
    await request(app).get('/daemon/update?refresh=other').expect(400);
    expect(mocks.check).not.toHaveBeenCalled();
    await request(app).post('/daemon/update/restart').send({}).expect(409);
    expect(mocks.activate).not.toHaveBeenCalled();
  });
});
