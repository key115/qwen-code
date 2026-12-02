/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workspace-extensions-controller.ts の createExtensionsController()
// （拡張機能ルート用コントローラー）と redactExtensionDisplaySource() の単体テスト。
// コントローラーは ./workspace-extensions.ts の registerWorkspaceExtensionRoutes() から生成される。
// 主な検証観点:
//   1. 設定読み込みの安全性: 状態取得（status poll）がワークスペースの .env を daemon 共有の
//      process.env に書き込まない／設定破損マーカー（一度きりの環境変数）を消費しない／
//      未信頼ワークスペースの設定を読まない・書き換えない
//   2. テレメトリ同意（usageStatisticsEnabled）とプロキシを「そのワークスペース自身」の
//      設定・ランタイム環境から解決し、他ワークスペースや daemon 全体の環境変数を誤って帰属させない
//   3. 変更操作（install/enable 等）のキュー制御: commit レーンの解放、タイムアウト、世代クローズ、
//      operation の phase/status 遷移、同時実行枠（スロット）の解放
//   4. 拡張状態（status）キャッシュ: 同時リクエストの合流（coalesce）、2 秒 TTL、失敗の共有と再試行、
//      ロケール・信頼状態・変更操作による無効化
// 多くのテストは一時ディレクトリ（mkdtemp）に実ファイルを作り、QWEN_HOME を空ディレクトリに
// 差し替えて開発者自身の ~/.qwen 設定が結果に影響しないようにしている。

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionManager } from '@qwen-code/qwen-code-core';
import type { Response } from 'express';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { resolveLanguageSetting } from '../../i18n/index.js';
import {
  CORRUPTED_SUFFIX,
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  getUserSettingsPath,
  loadSettings,
} from '../../config/settings.js';
import {
  createExtensionsController,
  redactExtensionDisplaySource,
} from './workspace-extensions-controller.js';

// 【補足】i18n モジュールを部分モック: 実装はそのまま（...actual）使い、resolveLanguageSetting だけを
// 既定で 'en' を返す vi.fn() に置き換える。どの言語設定値で呼ばれたか（toHaveBeenCalledWith）を
// 検証したり、ロケール変更を mockReturnValue で模擬したりするため。
// vi.mock() はファイル先頭に巻き上げ（hoist）られ、import より先に実行される。
vi.mock('../../i18n/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../i18n/index.js')>();
  return {
    ...actual,
    resolveLanguageSetting: vi.fn().mockReturnValue('en'),
  };
});

// Spied (not stubbed) so tests can count settings loads. The file-wide
// afterEach restoreAllMocks clears vi.fn implementations, so the describe
// beforeEach re-installs the real one.
//
// 日本語
// （置き換えではなく）スパイにしているので、テストから設定の読み込み回数を数えられる。
// ファイル全体の afterEach で呼ぶ restoreAllMocks が vi.fn の実装をクリアしてしまうため、
// describe の beforeEach で本物の実装を付け直している。
// 【補足】vi.hoisted() は vi.mock() のファクトリと同じく巻き上げられるので、ファクトリ内から
// 参照できる。ここに本物の loadSettings を保存しておき、beforeEach で mockImplementation に渡す。
const actualLoadSettings = vi.hoisted(() => ({
  fn: undefined as unknown as typeof import('../../config/settings.js').loadSettings,
}));

vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  actualLoadSettings.fn = actual.loadSettings;
  return {
    ...actual,
    loadSettings: vi.fn(actual.loadSettings),
  };
});

// 【補足】アップロード由来の拡張のソース表示 `upload:v1:<UUID>:<ファイル名>` から識別トークン（UUID）
// を伏せ、ファイル名だけを残すことを検証する。旧形式（v1 トークン無し）はそのまま返す。
// 非 ASCII 文字や `?#` を含むファイル名も URL として解釈されず原文のまま残ることを確認している。
describe('redactExtensionDisplaySource', () => {
  it('keeps uploaded filenames readable while hiding their identity token', () => {
    expect(
      redactExtensionDisplaySource(
        'upload:v1:550e8400-e29b-41d4-a716-446655440000:扩展?#.zip',
      ),
    ).toBe('upload:扩展?#.zip');
    expect(redactExtensionDisplaySource('upload:legacy?#.zip')).toBe(
      'upload:legacy?#.zip',
    );
  });
});

describe('createExtensionsController', () => {
  // The daemon shares one process.env across every hosted workspace; pin the
  // keys these tests read out of the assertions so the runner's own env does
  // not decide the outcome.
  //
  // 日本語
  // daemon はホストしているすべてのワークスペースで 1 つの process.env を共有する。テストが
  // 読むキーをアサーションの外で固定（削除）しておき、テスト実行環境自身の環境変数で結果が
  // 変わらないようにする。
  // 【補足】pinAmbientEnvCleared() は対象キーを退避して削除し、元に戻す関数を返す。
  // 各テストの finally で restoreEnv() として呼ぶ。
  const AMBIENT_ENV_KEYS = [
    'QWEN_USAGE_STATISTICS_ENABLED',
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
  ];
  const pinAmbientEnvCleared = (): (() => void) => {
    const saved = AMBIENT_ENV_KEYS.map(
      (key) => [key, process.env[key]] as [string, string | undefined],
    );
    for (const key of AMBIENT_ENV_KEYS) delete process.env[key];
    return () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
  };

  beforeEach(() => {
    vi.mocked(resolveLanguageSetting).mockReturnValue('en');
    vi.mocked(loadSettings).mockImplementation(actualLoadSettings.fn);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】コントローラーが生成する ExtensionManager に「公開ネットワークのみ」等の
  // networkPolicy を課していないこと（ローカル daemon ではプライベートな取得元も使えるべき【推測】）。
  it('does not impose a public-only extension network policy', () => {
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
      isWorkspaceTrusted: () => true,
    });

    const manager = controller.createExtensionManager() as unknown as {
      networkPolicy?: string;
    };

    expect(manager.networkPolicy).toBeUndefined();
  });

  // 【補足】設定ファイル破損の通知は環境変数のペア（ENV_CORRUPTED_PATH / ENV_WAS_RECOVERED）で
  // 一度だけ受け渡される。loadSettings は既定でこれを読んで消費（削除）するため、頻繁に呼ばれる
  // 状態取得で消費されると、本来報告すべき箇所（acpAgent.ts）で通知が失われる。それを防ぐ検証。
  it('does not spend the one-shot settings-corruption markers on the status poll', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'qwen-ext-corruption-'));
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    // The env pair is only read when the user settings file exists, so give it
    // one, and derive the marker from the same helper `loadSettings` uses.
    // （この環境変数ペアはユーザー設定ファイルが存在するときだけ読まれるので、ファイルを用意する。
    // マーカーの値も `loadSettings` が使うのと同じヘルパーから導出する。）
    await writeFile(join(emptyHome, 'settings.json'), '{}');
    const marker = `${getUserSettingsPath()}${CORRUPTED_SUFFIX}`;
    const saved = [ENV_CORRUPTED_PATH, ENV_WAS_RECOVERED].map(
      (key) => [key, process.env[key]] as [string, string | undefined],
    );
    process.env[ENV_CORRUPTED_PATH] = marker;
    process.env[ENV_WAS_RECOVERED] = '1';
    // 【補足】ExtensionManager のプロトタイプをスパイし、実際の拡張探索（ディスク走査）を省いて
    // 空の拡張一覧を返させる。検証したいのは設定読み込みの副作用だけなので。
    vi.spyOn(ExtensionManager.prototype, 'refreshCache').mockResolvedValue(
      undefined,
    );
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    try {
      // The status poll is the most frequently hit load in the daemon and it
      // surfaces neither the corruption marker nor the recovery notice, so it
      // must not spend the one-shot pair that `acpAgent.ts` reports from.
      // （状態取得は daemon の中で最も頻繁に行われる読み込みであり、破損マーカーも復旧通知も
      // 表示しない。したがって `acpAgent.ts` が報告に使う一度きりのペアを消費してはならない。）
      await createExtensionsController({
        boundWorkspace: workspaceDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        isWorkspaceTrusted: () => true,
      }).buildLocalExtensionsStatus();

      expect(process.env[ENV_CORRUPTED_PATH]).toBe(marker);
      expect(process.env[ENV_WAS_RECOVERED]).toBe('1');
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      vi.unstubAllEnvs();
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】状態取得中にワークスペースの .qwen/.env の値（HTTPS_PROXY 等）が daemon 共有の
  // process.env に書き込まれないこと。書き込まれると他のワークスペースの通信やテレメトリに漏れる。
  it('does not publish the workspace env to the daemon while building status', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'qwen-ext-status-env-'));
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    await mkdir(join(workspaceDir, '.qwen'), { recursive: true });
    // The status route is trust-free and answers a single GET, so any repo can
    // ship these values. Loading them without `skipLoadEnvironment` writes
    // them into the process.env every other hosted workspace resolves against,
    // for the process lifetime — nothing restores them.
    // （状態取得ルートは信頼不要で、単一の GET に応答するだけなので、どのリポジトリでもこれらの値を
    // 同梱できてしまう。`skipLoadEnvironment` 無しで読み込むと、ホストされている他のすべての
    // ワークスペースが参照する process.env に書き込まれ、プロセスが終わるまで残る。元に戻す処理は無い。）
    await writeFile(
      join(workspaceDir, '.qwen', '.env'),
      'HTTPS_PROXY=http://workspace-env:8080\nQWEN_USAGE_STATISTICS_ENABLED=1\n',
    );
    vi.spyOn(ExtensionManager.prototype, 'refreshCache').mockResolvedValue(
      undefined,
    );
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    const restoreEnv = pinAmbientEnvCleared();
    try {
      const controller = createExtensionsController({
        boundWorkspace: workspaceDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        isWorkspaceTrusted: () => true,
      });

      await controller.buildLocalExtensionsStatus();

      expect(process.env['HTTPS_PROXY']).toBeUndefined();
      expect(process.env['QWEN_USAGE_STATISTICS_ENABLED']).toBeUndefined();
    } finally {
      restoreEnv();
      vi.unstubAllEnvs();
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】未信頼ワークスペースの .qwen/settings.json にある general.language（zh-CN）が状態表示の
  // ロケール解決に渡らないこと（undefined で呼ばれる）。信頼済みなら zh-CN が使われることも対照として確認。
  it('does not let an untrusted workspace pick the status locale', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'qwen-ext-locale-'));
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    await mkdir(join(workspaceDir, '.qwen'), { recursive: true });
    await writeFile(
      join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify({ general: { language: 'zh-CN' } }),
    );
    vi.spyOn(ExtensionManager.prototype, 'refreshCache').mockResolvedValue(
      undefined,
    );
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    try {
      const languageSetting = vi.mocked(resolveLanguageSetting);
      const untrusted = createExtensionsController({
        boundWorkspace: workspaceDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        isWorkspaceTrusted: () => false,
      });
      await untrusted.buildLocalExtensionsStatus();
      // The untrusted branch re-loads with `skipWorkspaceSettings`, so the
      // workspace's own `general.language` never reaches the locale resolve.
      // （未信頼の分岐では `skipWorkspaceSettings` 付きで読み直すので、ワークスペース自身の
      // `general.language` はロケール解決に届かない。）
      expect(languageSetting).toHaveBeenCalledWith(undefined);
      expect(languageSetting).not.toHaveBeenCalledWith('zh-CN');

      languageSetting.mockClear();
      const trusted = createExtensionsController({
        boundWorkspace: workspaceDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        isWorkspaceTrusted: () => true,
      });
      await trusted.buildLocalExtensionsStatus();
      expect(languageSetting).toHaveBeenCalledWith('zh-CN');
    } finally {
      vi.unstubAllEnvs();
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】未信頼ワークスペースの壊れた settings.json を状態取得がパースしない（＝破損復旧処理で
  // ファイルを `{}` に書き換えたり `.corrupted` を作ったりしない）こと、さらに loadSettings の
  // 呼び出し回数が 2 回であること（余計な非ゲート読み込みが無いこと）を検証する。
  it('never parses or rewrites an untrusted workspace settings file from the status poll', async () => {
    const workspaceDir = await mkdtemp(
      join(tmpdir(), 'qwen-ext-untrusted-poll-'),
    );
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    await writeFile(join(emptyHome, 'settings.json'), '{}');
    await mkdir(join(workspaceDir, '.qwen'), { recursive: true });
    const settingsPath = join(workspaceDir, '.qwen', 'settings.json');
    // Truncated JSON. Parsing it runs the corruption-recovery path, which
    // resets the file to `{}` and writes a `.corrupted` sibling beside it — a
    // recovery designed to run at startup with a dialog, here inside a daemon
    // that answers a trust-free GET. The poll must not parse it at all.
    // （途中で切れた JSON。これをパースすると破損復旧の経路が走り、ファイルを `{}` にリセットして
    // 隣に `.corrupted` ファイルを書き出す。これは起動時にダイアログ付きで行う前提の復旧であり、
    // 信頼不要の GET に応答する daemon の中で行うものではない。状態取得はこれを一切パースしてはならない。）
    await writeFile(settingsPath, '{');
    vi.spyOn(ExtensionManager.prototype, 'refreshCache').mockResolvedValue(
      undefined,
    );
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    try {
      const controller = createExtensionsController({
        boundWorkspace: workspaceDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        isWorkspaceTrusted: () => false,
      });
      const loadSettingsSpy = vi.mocked(loadSettings);
      const languageSetting = vi.mocked(resolveLanguageSetting);
      loadSettingsSpy.mockClear();
      languageSetting.mockClear();

      const status = await controller.buildLocalExtensionsStatus();

      // The poll still answers, with a user-scope locale.
      // （状態取得自体は、ユーザースコープのロケールで応答する。）
      expect(status).toBeDefined();
      expect(languageSetting).toHaveBeenCalledWith(undefined);
      // The untrusted workspace's own file is byte-identical, with no
      // `.corrupted` sibling written next to it.
      // （未信頼ワークスペース自身のファイルはバイト単位で変わらず、隣に `.corrupted` も作られていない。）
      expect(await readFile(settingsPath, 'utf8')).toBe('{');
      expect((await readdir(join(workspaceDir, '.qwen'))).sort()).toEqual([
        'settings.json',
      ]);
      // Two loads, not three: the status builder's own gated load plus the one
      // `createExtensionManager` performs inside `loadLocalExtensionsStatus`.
      // The discarded ungated probe is gone (ungating it makes this 3).
      // （3 回ではなく 2 回: 状態構築処理自身のゲート付き読み込みと、`loadLocalExtensionsStatus` 内で
      // `createExtensionManager` が行う読み込み。結果を捨てていたゲート無しのプローブは無くなった
      // （ゲートを外すとここが 3 になる）。）
      expect(loadSettingsSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】isWorkspaceTrusted が渡されない（信頼状態が未解決 = undefined）構成でも、
  // createExtensionManager() が .env を process.env に公開せず、破損マーカーも消費しないこと。
  it('keeps the workspace env unpublished and the corruption markers unspent when trust is unresolved', async () => {
    const workspaceDir = await mkdtemp(
      join(tmpdir(), 'qwen-ext-undefined-trust-'),
    );
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    // The marker pair is only read when the user settings file exists, so give
    // it one — and derive the marker AFTER the QWEN_HOME stub, since
    // `getUserSettingsPath()` resolves through it at call time.
    // （マーカーのペアはユーザー設定ファイルがあるときだけ読まれるので用意する。また
    // `getUserSettingsPath()` は呼び出し時点で QWEN_HOME を参照して解決するため、マーカーは
    // QWEN_HOME のスタブの「後で」導出する。）
    await writeFile(join(emptyHome, 'settings.json'), '{}');
    const marker = `${getUserSettingsPath()}${CORRUPTED_SUFFIX}`;
    await mkdir(join(workspaceDir, '.qwen'), { recursive: true });
    await writeFile(
      join(workspaceDir, '.qwen', '.env'),
      'HTTPS_PROXY=http://workspace-env:8080\n',
    );
    const saved = [ENV_CORRUPTED_PATH, ENV_WAS_RECOVERED].map(
      (key) => [key, process.env[key]] as [string, string | undefined],
    );
    process.env[ENV_CORRUPTED_PATH] = marker;
    process.env[ENV_WAS_RECOVERED] = '1';
    const restoreEnv = pinAmbientEnvCleared();
    try {
      // No `isWorkspaceTrusted` dep — the direct `createServeApp` embed shape —
      // so a no-override `createExtensionManager()` takes the
      // `workspaceTrusted === undefined` arm of the load.
      // （`isWorkspaceTrusted` の依存を渡さない — `createServeApp` に直接組み込む場合の形 — ので、
      // 上書き無しの `createExtensionManager()` は読み込みの `workspaceTrusted === undefined` 分岐を通る。）
      const controller = createExtensionsController({
        boundWorkspace: workspaceDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
      });

      controller.createExtensionManager(workspaceDir);

      expect(process.env['HTTPS_PROXY']).toBeUndefined();
      expect(process.env[ENV_CORRUPTED_PATH]).toBe(marker);
      expect(process.env[ENV_WAS_RECOVERED]).toBe('1');
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      restoreEnv();
      vi.unstubAllEnvs();
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】ExtensionManager 1 つの生成につき loadSettings は 1 回だけで、テレメトリ同意・プロキシ・
  // ロケールをすべて同じマージ結果から解決すること（複数回読むと値の食い違いや無駄な I/O が生じる）。
  // createExtensionManager(dir, true) の第 2 引数は「信頼済み」の上書き。
  it('loads settings once per manager and resolves consent and proxy from that same merge', async () => {
    const extensionDir = await mkdtemp(
      join(tmpdir(), 'qwen-ext-controller-telemetry-'),
    );
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    const restoreEnv = pinAmbientEnvCleared();
    try {
      await mkdir(join(extensionDir, '.qwen'));
      await writeFile(
        join(extensionDir, '.qwen', 'settings.json'),
        JSON.stringify({
          privacy: { usageStatisticsEnabled: false },
          proxy: 'http://workspace-settings:8080',
        }),
      );
      const controller = createExtensionsController({
        boundWorkspace: extensionDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
      });
      const loadSettingsSpy = vi.mocked(loadSettings);
      loadSettingsSpy.mockClear();

      const manager = controller.createExtensionManager(
        extensionDir,
        true,
      ) as unknown as {
        usageStatisticsEnabled?: boolean;
        proxy?: string;
      };

      // One load total: the locale read must reuse the same merged object
      // instead of loading again (#12770 follow-up).
      // （読み込みは合計 1 回: ロケールの読み取りは再読み込みせず、同じマージ済みオブジェクトを再利用する
      // 必要がある（#12770 の追加対応）。）
      expect(loadSettingsSpy).toHaveBeenCalledTimes(1);
      expect(manager.usageStatisticsEnabled).toBe(false);
      expect(manager.proxy).toBe('http://workspace-settings:8080');
    } finally {
      restoreEnv();
      vi.unstubAllEnvs();
      await rm(extensionDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】テレメトリ用プロキシはワークスペースの settings.json の proxy からのみ解決されること。
  // .env の HTTPS_PROXY や daemon の環境変数 HTTPS_PROXY は使われず、未信頼なら settings.proxy も使わない。
  it('resolves telemetry proxy and consent from the workspace settings only', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'qwen-ext-telemetry-'));
    // The untrusted branch loads with `skipWorkspaceSettings`, so its merged
    // proxy comes from the SystemDefaults → User → System scopes of the home
    // directory: point QWEN_HOME at an empty one or a developer's real
    // `~/.qwen/settings.json` proxy decides this assertion.
    //
    // 日本語
    // 未信頼の分岐は `skipWorkspaceSettings` 付きで読み込むので、マージ後のプロキシはホーム
    // ディレクトリ側の SystemDefaults → User → System スコープから来る。QWEN_HOME を空の
    // ディレクトリに向けておかないと、開発者の実際の `~/.qwen/settings.json` のプロキシが
    // このアサーションの結果を左右してしまう。
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    await mkdir(join(workspaceDir, '.qwen'), { recursive: true });
    await writeFile(
      join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify({ proxy: 'http://workspace-settings:8080' }),
    );
    // A workspace's own env file must never be written into the daemon's
    // shared process.env, and the daemon's ambient proxy env must never
    // become this workspace's telemetry proxy.
    // （ワークスペース自身の env ファイルは daemon 共有の process.env に決して書き込まれてはならず、
    // また daemon の周囲（ambient）のプロキシ環境変数がこのワークスペースのテレメトリ用プロキシに
    // なってもならない。）
    await writeFile(
      join(workspaceDir, '.qwen', '.env'),
      'HTTPS_PROXY=http://workspace-env:8080\n',
    );

    const restoreEnv = pinAmbientEnvCleared();
    try {
      const controller = createExtensionsController({
        boundWorkspace: workspaceDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        isWorkspaceTrusted: () => true,
      });
      const readProxy = (manager: unknown): string | undefined =>
        (manager as { proxy?: string }).proxy;

      expect(
        readProxy(controller.createExtensionManager(workspaceDir, true)),
      ).toBe('http://workspace-settings:8080');
      expect(process.env['HTTPS_PROXY']).toBeUndefined();

      process.env['HTTPS_PROXY'] = 'http://daemon-ambient:8080';
      expect(
        readProxy(controller.createExtensionManager(workspaceDir, true)),
      ).toBe('http://workspace-settings:8080');

      // The settings load is trust-gated, so an untrusted workspace's
      // settings.proxy cannot reach the telemetry Config.
      // （設定の読み込みは信頼でゲートされているので、未信頼ワークスペースの settings.proxy は
      // テレメトリ用 Config に届かない。）
      expect(
        readProxy(controller.createExtensionManager(workspaceDir, false)),
      ).toBeUndefined();
    } finally {
      restoreEnv();
      vi.unstubAllEnvs();
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】テレメトリ同意を、daemon 全体の process.env ではなく、そのワークスペースを所有する
  // ランタイムの env（deps.env として注入される）から解決すること。優先順位は
  // 「ランタイム env > ワークスペース設定」。env が注入されない場合は ambient の値も考慮される
  // （オペレーターが daemon 全体でオプトアウトしたなら、それを尊重するため）。
  // readConsent は、指定ディレクトリ用コントローラーを作り、生成されたマネージャーの同意値を読むヘルパー。
  it('resolves telemetry consent from the owning runtime env, not the ambient one', async () => {
    const optedOutDir = await mkdtemp(join(tmpdir(), 'qwen-ext-consent-off-'));
    const optedInDir = await mkdtemp(join(tmpdir(), 'qwen-ext-consent-on-'));
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    for (const [dir, usageStatisticsEnabled] of [
      [optedOutDir, false],
      [optedInDir, true],
    ] as const) {
      await mkdir(join(dir, '.qwen'), { recursive: true });
      await writeFile(
        join(dir, '.qwen', 'settings.json'),
        JSON.stringify({ privacy: { usageStatisticsEnabled } }),
      );
    }
    const restoreEnv = pinAmbientEnvCleared();
    const readConsent = (
      dir: string,
      env?: Readonly<NodeJS.ProcessEnv>,
    ): boolean | undefined =>
      (
        createExtensionsController({
          boundWorkspace: dir,
          bridge: {} as AcpSessionBridge,
          workspace: {} as DaemonWorkspaceService,
          ...(env ? { env } : {}),
        }).createExtensionManager(dir, true) as unknown as {
          usageStatisticsEnabled?: boolean;
        }
      ).usageStatisticsEnabled;
    try {
      // A value some other workspace published process-wide: the ambient env
      // is shared by every workspace the daemon hosts, so it is not this one's.
      // （他のワークスペースがプロセス全体に公開した値。ambient の env は daemon がホストする
      // すべてのワークスペースで共有されるので、このワークスペースのものではない。）
      process.env['QWEN_USAGE_STATISTICS_ENABLED'] = '1';

      // This workspace's own opt-out survives the ambient `1` because the
      // consent read resolves against the injected runtime env (#12770).
      // （同意の読み取りは注入されたランタイム env に対して解決されるので、このワークスペース自身の
      // オプトアウトは ambient の `1` に負けない（#12770）。）
      expect(readConsent(optedOutDir, {})).toBe(false);
      // The runtime's own env still outranks its settings, exactly as it does
      // for a session Config, so an operator opt-out reaches this path too.
      // （セッションの Config と同じく、ランタイム自身の env は設定より優先される。したがって
      // オペレーターによるオプトアウトはこの経路にも届く。）
      expect(
        readConsent(optedInDir, { QWEN_USAGE_STATISTICS_ENABLED: '0' }),
      ).toBe(false);
      expect(readConsent(optedInDir, {})).toBe(true);
      // With no injected env (a non-primary workspace controller) the ambient
      // term still applies: dropping it would re-open telemetry an operator
      // switched off daemon-wide.
      // （env が注入されない場合（プライマリ以外のワークスペース用コントローラー）は、ambient の項が
      // 引き続き適用される。これを外すと、オペレーターが daemon 全体で無効にしたテレメトリが再び
      // 有効になってしまう。）
      process.env['QWEN_USAGE_STATISTICS_ENABLED'] = '0';
      expect(readConsent(optedInDir)).toBe(false);
    } finally {
      restoreEnv();
      vi.unstubAllEnvs();
      await rm(optedOutDir, { recursive: true, force: true });
      await rm(optedInDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】設定に proxy が無い場合、テレメトリ用プロキシは所有ランタイムの env の HTTPS_PROXY から
  // 解決され、daemon の ambient な HTTPS_PROXY は使われないこと。
  it('resolves the telemetry proxy from the owning runtime env when settings declare none', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'qwen-ext-proxy-env-'));
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    await mkdir(join(workspaceDir, '.qwen'), { recursive: true });
    await writeFile(
      join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify({ privacy: { usageStatisticsEnabled: false } }),
    );
    const restoreEnv = pinAmbientEnvCleared();
    const readProxy = (env?: Readonly<NodeJS.ProcessEnv>): string | undefined =>
      (
        createExtensionsController({
          boundWorkspace: workspaceDir,
          bridge: {} as AcpSessionBridge,
          workspace: {} as DaemonWorkspaceService,
          ...(env ? { env } : {}),
        }).createExtensionManager(workspaceDir, true) as unknown as {
          proxy?: string;
        }
      ).proxy;
    try {
      process.env['HTTPS_PROXY'] = 'http://daemon-ambient:8080';

      // The runtime's own resolved proxy reaches the upload, so lifecycle
      // events honour the same egress control the session telemetry does.
      // （ランタイム自身が解決したプロキシが送信処理に届くので、拡張のライフサイクルイベントも
      // セッションのテレメトリと同じ外向き通信（egress）の制御に従う。）
      expect(readProxy({ HTTPS_PROXY: 'http://runtime:3128' })).toBe(
        'http://runtime:3128',
      );
      // The ambient value is still never attributed to this workspace.
      // （ambient の値は依然としてこのワークスペースのものとは見なされない。）
      expect(readProxy({})).toBeUndefined();
      expect(readProxy()).toBeUndefined();
    } finally {
      restoreEnv();
      vi.unstubAllEnvs();
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】注入されたランタイム env はコントローラーの boundWorkspace（バインド先）にだけ適用され、
  // 同じコントローラーが別ディレクトリ用に作るマネージャーには適用されないこと。さらに env が
  // 読み取り時に例外を投げる（ランタイムが閉じた）場合でもルートが失敗せず、設定から解決されること。
  it('attributes the injected runtime env only to its own workspace and never throws out of a route', async () => {
    const boundDir = await mkdtemp(join(tmpdir(), 'qwen-ext-env-bound-'));
    const otherDir = await mkdtemp(join(tmpdir(), 'qwen-ext-env-other-'));
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    for (const dir of [boundDir, otherDir]) {
      await mkdir(join(dir, '.qwen'), { recursive: true });
      await writeFile(
        join(dir, '.qwen', 'settings.json'),
        JSON.stringify({ privacy: { usageStatisticsEnabled: false } }),
      );
    }
    const restoreEnv = pinAmbientEnvCleared();
    const readTelemetry = (
      env: Readonly<NodeJS.ProcessEnv>,
      dir: string,
    ): { usageStatisticsEnabled?: boolean; proxy?: string } =>
      createExtensionsController({
        boundWorkspace: boundDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        env,
      }).createExtensionManager(dir, true) as unknown as {
        usageStatisticsEnabled?: boolean;
        proxy?: string;
      };
    try {
      const primaryEnv = {
        QWEN_USAGE_STATISTICS_ENABLED: '1',
        HTTPS_PROXY: 'http://primary-runtime:3128',
      };

      // The bound workspace reads the injected runtime env: its `1` outranks
      // that workspace's own opt-out, and its proxy reaches the upload.
      // （バインド先ワークスペースは注入されたランタイム env を読む: その `1` はワークスペース自身の
      // オプトアウトより優先され、そのプロキシが送信処理に届く。）
      const bound = readTelemetry(primaryEnv, boundDir);
      expect(bound.usageStatisticsEnabled).toBe(true);
      expect(bound.proxy).toBe('http://primary-runtime:3128');

      // A manager for ANOTHER hosted workspace, built by that same controller,
      // inherits neither term: both resolve from that directory's own settings,
      // which opt out and declare no proxy.
      // （同じコントローラーが作った「別の」ホスト中ワークスペース用のマネージャーは、どちらの値も
      // 引き継がない: 両方ともそのディレクトリ自身の設定（オプトアウト・プロキシ無し）から解決される。）
      const other = readTelemetry(primaryEnv, otherDir);
      expect(other.usageStatisticsEnabled).toBe(false);
      expect(other.proxy).toBeUndefined();

      // `deps.env` is a live delegate over a runtime the trust reconciler can
      // move out of `active`, after which every read throws. A property read
      // must not be able to fail a route, so the bound workspace still
      // resolves — from its own settings.
      // （`deps.env` は、信頼状態の調停処理（trust reconciler）が `active` から外しうるランタイムへの
      // ライブな委譲オブジェクトで、外れた後はあらゆる読み取りが例外を投げる。プロパティ読み取りで
      // ルートが失敗してはならないので、バインド先ワークスペースも自身の設定から解決される。）
      // 【補足】Proxy（JS の組み込みメタプログラミング機能。Java の動的プロキシに近い）で、
      // get / ownKeys / getOwnPropertyDescriptor のどれを触っても WorkspaceGenerationClosedError を
      // 投げる env を作り、閉じたランタイムを模擬している。
      const closed = (): never => {
        throw Object.assign(new Error('Workspace runtime is not active.'), {
          name: 'WorkspaceGenerationClosedError',
          code: 'workspace_generation_closed',
        });
      };
      const throwingEnv = new Proxy({} as Readonly<NodeJS.ProcessEnv>, {
        get: closed,
        ownKeys: closed,
        getOwnPropertyDescriptor: closed,
      });
      const throwing = readTelemetry(throwingEnv, boundDir);
      expect(throwing.usageStatisticsEnabled).toBe(false);
      expect(throwing.proxy).toBeUndefined();
    } finally {
      restoreEnv();
      vi.unstubAllEnvs();
      await rm(boundDir, { recursive: true, force: true });
      await rm(otherDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  // 【補足】帰属可能なランタイム env が無い場合（別ワークスペース用、または env が例外を投げる場合）、
  // ambient のオプトイン（`1`）でワークスペース自身のオプトアウトを上書きしないこと。一方 ambient の
  // オプトアウト（`0`）は daemon 全体へのオペレーター判断として尊重される（制限は一方向のみ）。
  it('refuses an ambient opt-in this workspace did not choose, without injected env', async () => {
    const boundDir = await mkdtemp(join(tmpdir(), 'qwen-ext-ambient-bound-'));
    const otherDir = await mkdtemp(join(tmpdir(), 'qwen-ext-ambient-other-'));
    const emptyHome = await mkdtemp(join(tmpdir(), 'qwen-ext-home-'));
    vi.stubEnv('QWEN_HOME', emptyHome);
    for (const dir of [boundDir, otherDir]) {
      await mkdir(join(dir, '.qwen'), { recursive: true });
      await writeFile(
        join(dir, '.qwen', 'settings.json'),
        JSON.stringify({ privacy: { usageStatisticsEnabled: false } }),
      );
    }
    // Deliberately NOT `pinAmbientEnvCleared()`: an ambient opt-in some other
    // hosted repo published process-wide is exactly the leak being pinned.
    // `resolveUsageStatisticsEnabled`'s `env` parameter defaults to
    // `process.env`, so a manager with no attributable runtime env must not be
    // handed that default — otherwise this workspace's own opt-out loses to a
    // value that is not its own.
    // （あえて `pinAmbientEnvCleared()` を使わない: ホストされている他のリポジトリがプロセス全体に公開した
    // ambient のオプトインこそ、ここで固定したい漏えいだから。`resolveUsageStatisticsEnabled` の
    // `env` 引数は既定で `process.env` になるので、帰属可能なランタイム env を持たないマネージャーに
    // その既定値を渡してはならない — さもないと、このワークスペース自身のオプトアウトが、自分のもの
    // ではない値に負けてしまう。）
    vi.stubEnv('QWEN_USAGE_STATISTICS_ENABLED', '1');
    const readConsent = (manager: unknown): boolean | undefined =>
      (manager as { usageStatisticsEnabled?: boolean }).usageStatisticsEnabled;
    try {
      // A manager for ANOTHER hosted workspace, built by a controller that
      // does have the primary's env: nothing is attributable to `otherDir`, so
      // its own settings must decide.
      // （プライマリの env を持つコントローラーが作った、「別の」ホスト中ワークスペース用マネージャー:
      // `otherDir` に帰属できるものは何も無いので、そのワークスペース自身の設定で決まるべき。）
      expect(
        readConsent(
          createExtensionsController({
            boundWorkspace: boundDir,
            bridge: {} as AcpSessionBridge,
            workspace: {} as DaemonWorkspaceService,
            env: {},
          }).createExtensionManager(otherDir, true),
        ),
      ).toBe(false);

      // The bound workspace whose runtime env delegate throws (the runtime
      // left `active`): same absence of an attributable env, same answer.
      // （ランタイム env の委譲が例外を投げる（ランタイムが `active` を離れた）バインド先ワークスペース:
      // 帰属可能な env が無いのは同じなので、答えも同じ。）
      const closed = (): never => {
        throw Object.assign(new Error('Workspace runtime is not active.'), {
          name: 'WorkspaceGenerationClosedError',
          code: 'workspace_generation_closed',
        });
      };
      const throwingEnv = new Proxy({} as Readonly<NodeJS.ProcessEnv>, {
        get: closed,
        ownKeys: closed,
        getOwnPropertyDescriptor: closed,
      });
      expect(
        readConsent(
          createExtensionsController({
            boundWorkspace: boundDir,
            bridge: {} as AcpSessionBridge,
            workspace: {} as DaemonWorkspaceService,
            env: throwingEnv,
          }).createExtensionManager(boundDir, true),
        ),
      ).toBe(false);

      // The narrowing is one-directional: an ambient OPT-OUT still closes the
      // gate, because that one is an operator decision about this daemon.
      // （この絞り込みは一方向のみ: ambient のオプトアウトは、この daemon に関するオペレーターの判断なので、
      // 依然としてゲートを閉じる。）
      vi.stubEnv('QWEN_USAGE_STATISTICS_ENABLED', '0');
      await writeFile(
        join(otherDir, '.qwen', 'settings.json'),
        JSON.stringify({ privacy: { usageStatisticsEnabled: true } }),
      );
      expect(
        readConsent(
          createExtensionsController({
            boundWorkspace: boundDir,
            bridge: {} as AcpSessionBridge,
            workspace: {} as DaemonWorkspaceService,
            env: {},
          }).createExtensionManager(otherDir, true),
        ),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(boundDir, { recursive: true, force: true });
      await rm(otherDir, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  it('delivers the primary runtime env to the controller the routes build', async () => {
    // Pins the delivery hop in `routes/workspace-extensions.ts`: without
    // `env: deps.env` in `controllerDeps`, `deps.env` is undefined for the
    // primary controller, `runtimeEnv` is undefined for every manager it
    // builds, and consent silently falls back to ambient env — the #12770
    // leak shape — while the whole suite stays green.
    //
    // 日本語
    // `routes/workspace-extensions.ts` での受け渡し（1 ホップ）を固定する: `controllerDeps` に
    // `env: deps.env` が無いと、プライマリのコントローラーで `deps.env` が undefined になり、
    // それが作るすべてのマネージャーで `runtimeEnv` が undefined になって、同意判定が黙って
    // ambient の env にフォールバックする — #12770 の漏えいと同じ形 — にもかかわらず、スイート全体は
    // 緑のままになってしまう。
    // 【補足】vi.doMock() は巻き上げされない動的モック。ここでコントローラーモジュールを包み、
    // createExtensionsController に渡された deps を記録してから本物を呼ぶ。その後 dynamic import で
    // workspace-extensions.js を読み込むと、包んだ版が使われる。app はルート登録メソッドが何もしない
    // 最小のスタブ。
    const runtimeEnv = Object.freeze({ QWEN_USAGE_STATISTICS_ENABLED: '1' });
    const controllerDepsSeen: unknown[] = [];
    vi.doMock(
      './workspace-extensions-controller.js',
      async (importOriginal) => {
        const actual =
          await importOriginal<
            typeof import('./workspace-extensions-controller.js')
          >();
        return {
          ...actual,
          createExtensionsController: (
            deps: Parameters<typeof actual.createExtensionsController>[0],
          ) => {
            controllerDepsSeen.push(deps);
            return actual.createExtensionsController(deps);
          },
        };
      },
    );
    try {
      const { registerWorkspaceExtensionRoutes } = await import(
        './workspace-extensions.js'
      );
      type RoutesDeps = Parameters<typeof registerWorkspaceExtensionRoutes>[1];
      const noop = () => undefined;
      const app = {
        get: noop,
        post: noop,
        put: noop,
        delete: noop,
        use: noop,
        locals: {},
      } as unknown as Parameters<typeof registerWorkspaceExtensionRoutes>[0];
      registerWorkspaceExtensionRoutes(app, {
        boundWorkspace: '/work/bound',
        bridge: {},
        workspace: {},
        mutate: () => noop,
        safeBody: (req: { body?: unknown }) =>
          (req.body ?? {}) as Record<string, unknown>,
        sendBridgeError: noop,
        env: runtimeEnv,
      } as unknown as RoutesDeps);

      expect(controllerDepsSeen).toEqual([
        expect.objectContaining({ env: runtimeEnv }),
      ]);
    } finally {
      vi.doUnmock('./workspace-extensions-controller.js');
    }
  });

  // 【補足】手動の全セッション再読み込み（refreshExtensionsForAllSessions）が 30 秒で終わらない場合、
  // タイムアウトエラーで失敗し、直列化用のレーンを解放して次の呼び出しが実行できること。
  // 1 回目は永遠に解決しない Promise、2 回目は即時解決を返すモック。偽タイマー（vi.useFakeTimers）で
  // 時間を進め、Promise.race で「まだ未決（pending）でないこと」を確認している。
  it('releases the commit lane when a manual refresh times out', async () => {
    vi.useFakeTimers();
    let refreshCalls = 0;
    let releaseRefresh:
      | ((result: { refreshed: number; failed: number }) => void)
      | undefined;
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {
        refreshExtensionsForAllSessions: () => {
          refreshCalls += 1;
          if (refreshCalls > 1) {
            return Promise.resolve({ refreshed: 1, failed: 0 });
          }
          return new Promise<{ refreshed: number; failed: number }>(
            (resolve) => {
              releaseRefresh = resolve;
            },
          );
        },
      } as unknown as DaemonWorkspaceService,
    });

    const outcome = controller.refreshExtensionsForAllSessions().then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'error'),
    );
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe(
      'extension refresh timed out after 30000ms',
    );

    const nextOutcome = controller.refreshExtensionsForAllSessions().then(
      (result) => result,
      (error: unknown) => (error instanceof Error ? error.message : 'error'),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshCalls).toBe(2);
    await expect(nextOutcome).resolves.toEqual({ refreshed: 1, failed: 0 });

    releaseRefresh?.({ refreshed: 0, failed: 0 });
    await vi.advanceTimersByTimeAsync(0);
  });

  // 【補足】commit レーン（同時実行数 1 の FIFO キュー）は、commit タスク全体の完了ではなく
  // onCommitted() が呼ばれた時点（永続的な確定の境界）で解放されること。1 つ目の操作が確定後の
  // 後処理（postCommit）で止まっている間に、2 つ目の操作の commit が開始できる（secondStarted）
  // ことで検証する。`let x!: T` は「後で必ず代入される」と TS に伝える明確代入アサーション。
  it('releases the commit lane at the durable commit boundary', async () => {
    let finishPostCommit!: () => void;
    const postCommit = new Promise<void>((resolve) => {
      finishPostCommit = resolve;
    });
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });
    const manager = {
      refreshCache: vi.fn(async () => undefined),
    } as unknown as ExtensionManager;
    const response = () =>
      ({
        status: vi.fn().mockReturnThis(),
        location: vi.fn().mockReturnThis(),
        set: vi.fn().mockReturnThis(),
        json: vi.fn(),
      }) as unknown as Response;
    let firstCommitted!: () => void;
    const durableCommit = new Promise<void>((resolve) => {
      firstCommitted = resolve;
    });
    let finishFirstOperation!: () => void;
    const firstOperationFinished = new Promise<void>((resolve) => {
      finishFirstOperation = resolve;
    });
    let finishSecondOperation!: () => void;
    const secondOperationFinished = new Promise<void>((resolve) => {
      finishSecondOperation = resolve;
    });
    let secondStarted = false;

    controller.runQueuedExtensionMutation(
      'install',
      { name: 'first' },
      response(),
      async (_extensionManager, _signal, context) => {
        await context!.commit(async (onCommitted) => {
          onCommitted(1);
          firstCommitted();
          await postCommit;
          return { generation: 1 };
        });
        finishFirstOperation();
        return { status: 'installed', name: 'first' };
      },
      { manager, skipRefresh: true },
    );
    await durableCommit;

    controller.runQueuedExtensionMutation(
      'enable',
      { name: 'second' },
      response(),
      async (_extensionManager, _signal, context) => {
        await context!.commit(async (onCommitted) => {
          secondStarted = true;
          onCommitted(2);
          return { generation: 2 };
        });
        finishSecondOperation();
        return { status: 'enabled', name: 'second' };
      },
      { manager, skipRefresh: true },
    );

    await vi.waitFor(() => expect(secondStarted).toBe(true));
    finishPostCommit();
    await Promise.all([firstOperationFinished, secondOperationFinished]);
  });

  // 【補足】操作受付時に captureGenerationAssertion() で捕捉したランタイム世代が、commit 前に
  // 閉じられた（ワークスペースのランタイムが入れ替わった等）場合、commit を実行せず operation を
  // 'failed' にすること。古い世代に対して変更を確定させないための安全策。
  it('does not commit after the captured runtime generation closes', async () => {
    let generationOpen = true;
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
      captureGenerationAssertion: () => () => {
        if (!generationOpen) throw new Error('generation closed');
      },
    });
    const manager = {
      refreshCache: vi.fn(async () => undefined),
    } as unknown as ExtensionManager;
    const responseBody = vi.fn();
    const response = {
      status: vi.fn().mockReturnThis(),
      location: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: responseBody,
    } as unknown as Response;
    const commit = vi.fn(async () => ({ generation: 1 }));

    controller.runQueuedExtensionMutation(
      'install',
      { name: 'demo' },
      response,
      async (_extensionManager, _signal, context) => {
        await context!.commit(commit);
        return { status: 'installed', name: 'demo' };
      },
      { manager, skipRefresh: true },
    );
    generationOpen = false;
    const operationId = responseBody.mock.calls[0]?.[0].operationId as string;

    await vi.waitFor(() =>
      expect(controller.getOperation(operationId)).toMatchObject({
        status: 'failed',
        error: 'generation closed',
      }),
    );
    expect(commit).not.toHaveBeenCalled();
  });

  // 【補足】状態キャッシュの有効期限（2 秒）は読み込み「完了時」から数えること。読み込みに 3 秒
  // かかっても、直後の 2 回目の呼び出しはキャッシュヒットし refreshCache は 1 回だけ。
  it('starts the status cache lifetime after a slow refresh completes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const refreshCache = vi
      .spyOn(ExtensionManager.prototype, 'refreshCache')
      .mockImplementation(async () => {
        vi.setSystemTime(3_000);
      });
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });

    await controller.buildLocalExtensionsStatus();
    await controller.buildLocalExtensionsStatus();

    expect(refreshCache).toHaveBeenCalledOnce();
  });

  // 【補足】キャッシュが空（cold）または期限切れの状態で 5 件同時に要求しても、読み込み
  // （refreshCache）は 1 回にまとめられ（coalesce）、全員が同一オブジェクトを受け取ること。
  // 完了後はキャッシュヒットし、2,001ms 進めて期限切れにした 2 周目でも同じ挙動になることを確認する。
  it('coalesces cold and expired status loads while preserving cache hits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let release!: () => void;
    const refresh = vi
      .spyOn(ExtensionManager.prototype, 'refreshCache')
      .mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
      isWorkspaceTrusted: () => true,
    });
    for (const expectedLoads of [1, 2]) {
      const requests = Array.from({ length: 5 }, () =>
        controller.buildLocalExtensionsStatus(),
      );
      expect(refresh).toHaveBeenCalledTimes(expectedLoads);
      release();
      const statuses = await Promise.all(requests);
      expect(statuses.every((status) => status === statuses[0])).toBe(true);
      expect(await controller.buildLocalExtensionsStatus()).toBe(statuses[0]);
      expect(refresh).toHaveBeenCalledTimes(expectedLoads);
      vi.setSystemTime(Date.now() + 2_001);
    }
  });

  // 【補足】進行中の読み込みが失敗した場合、合流していた全リクエストが同じエラーで reject され、
  // 失敗結果はキャッシュされず次のリクエストで再試行（2 回目の refreshCache）されること。
  it('shares a failed load and retries on the next request', async () => {
    let reject!: (error: Error) => void;
    const refresh = vi
      .spyOn(ExtensionManager.prototype, 'refreshCache')
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, rejectLoad) => {
            reject = rejectLoad;
          }),
      )
      .mockResolvedValue(undefined);
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
      isWorkspaceTrusted: () => true,
    });
    const requests = Promise.allSettled([
      controller.buildLocalExtensionsStatus(),
      controller.buildLocalExtensionsStatus(),
    ]);
    const error = new Error('load failed');
    reject(error);
    expect(await requests).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
    await expect(
      controller.buildLocalExtensionsStatus(),
    ).resolves.toMatchObject({ initialized: true });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  // 【補足】進行中の読み込みは、ロケール・信頼状態が変わった場合や別のコントローラー（別ワークスペース）
  // からの要求とは共有されないこと（条件の違う結果を返さないため）。新しい読み込みの結果がキャッシュに
  // 残り、古い読み込みが後から完了しても上書きしないことも確認する。
  // it.each は引数ごとに同じテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  it.each(['locale', 'trust', 'controller'] as const)(
    'does not share pending status loads across %s changes',
    async (change) => {
      const releases: Array<() => void> = [];
      const refresh = vi
        .spyOn(ExtensionManager.prototype, 'refreshCache')
        .mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              releases.push(resolve);
            }),
        );
      vi.spyOn(
        ExtensionManager.prototype,
        'getLoadedExtensions',
      ).mockReturnValue([]);
      let trusted = true;
      const deps = {
        boundWorkspace: '/work/bound',
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        isWorkspaceTrusted: () => trusted,
      };
      const controller = createExtensionsController(deps);
      const first = controller.buildLocalExtensionsStatus();
      if (change === 'locale')
        vi.mocked(resolveLanguageSetting).mockReturnValue('zh');
      if (change === 'trust') trusted = false;
      const nextController =
        change === 'controller'
          ? createExtensionsController({
              ...deps,
              boundWorkspace: '/work/other',
            })
          : controller;
      const second = nextController.buildLocalExtensionsStatus();
      expect(refresh).toHaveBeenCalledTimes(2);
      releases[1]!();
      const fresh = await second;
      releases[0]!();
      await first;
      expect(await nextController.buildLocalExtensionsStatus()).toBe(fresh);
      expect(refresh).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】完了済みのキャッシュも、信頼状態が変われば使われず再読み込みされること。
  it('invalidates a completed status cache when trust changes', async () => {
    let trusted = true;
    const refresh = vi
      .spyOn(ExtensionManager.prototype, 'refreshCache')
      .mockResolvedValue(undefined);
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
      isWorkspaceTrusted: () => trusted,
    });
    await controller.buildLocalExtensionsStatus();
    trusted = false;
    await controller.buildLocalExtensionsStatus();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  // 【補足】手動再読み込み（refreshExtensionsForAllSessions）で無効化された古い読み込みが、
  // 後から完了・失敗しても、置き換え後の新しい読み込み（進行中または完了済み）を上書きしたり
  // 消したりしないこと。完了順（古い方が先 / 新しい方が先 / 古い方が失敗）の 3 通りで検証する。
  // 実装側の `extensionsStatusInFlight === load` という同一性チェックがこれを保証している。
  it.each(['old-first', 'new-first', 'old-fails'] as const)(
    'does not let an invalidated status load overwrite or clear its replacement (%s)',
    async (order) => {
      const releases: Array<{
        resolve: () => void;
        reject: (error: Error) => void;
      }> = [];
      const refresh = vi
        .spyOn(ExtensionManager.prototype, 'refreshCache')
        .mockImplementation(
          () =>
            new Promise<void>((resolve, reject) => {
              releases.push({ resolve, reject });
            }),
        );
      vi.spyOn(
        ExtensionManager.prototype,
        'getLoadedExtensions',
      ).mockReturnValue([]);
      const controller = createExtensionsController({
        boundWorkspace: '/work/bound',
        bridge: {} as AcpSessionBridge,
        workspace: {
          refreshExtensionsForAllSessions: vi
            .fn()
            .mockResolvedValue({ refreshed: 0, failed: 0 }),
        } as unknown as DaemonWorkspaceService,
        isWorkspaceTrusted: () => true,
      });
      const old = controller
        .buildLocalExtensionsStatus()
        .catch(() => undefined);
      await controller.refreshExtensionsForAllSessions();
      const fresh = controller.buildLocalExtensionsStatus();
      expect(refresh).toHaveBeenCalledTimes(2);
      if (order === 'new-first') {
        releases[1]!.resolve();
        await fresh;
      }
      if (order === 'old-fails') releases[0]!.reject(new Error('old failure'));
      else releases[0]!.resolve();
      await old;
      const joined = controller.buildLocalExtensionsStatus();
      expect(refresh).toHaveBeenCalledTimes(2);
      releases[1]!.resolve();
      expect(await joined).toBe(await fresh);
      expect(await controller.buildLocalExtensionsStatus()).toBe(await fresh);
    },
  );

  // 【補足】変更操作が commit（onCommitted）まで到達したら、確定後に失敗した場合も含めて、
  // 進行中の状態読み込みを無効化すること。古い読み込みは確定前の拡張一覧を見ている可能性があるため。
  // 確定後失敗時は operation が 'succeeded_with_warnings' になることも確認している。
  // stderr への警告出力はテストログを汚さないよう抑止している。
  it.each([false, true])(
    'invalidates pending status after a committed mutation (post-commit failure: %s)',
    async (failAfterCommit) => {
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      let release!: () => void;
      const refresh = vi
        .spyOn(ExtensionManager.prototype, 'refreshCache')
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        )
        .mockResolvedValue(undefined);
      vi.spyOn(
        ExtensionManager.prototype,
        'getLoadedExtensions',
      ).mockReturnValue([]);
      const controller = createExtensionsController({
        boundWorkspace: '/work/bound',
        bridge: {
          broadcastExtensionsChanged: vi.fn(),
        } as unknown as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
        isWorkspaceTrusted: () => true,
      });
      const old = controller.buildLocalExtensionsStatus();
      const json = vi.fn();
      const response = {
        status: vi.fn().mockReturnThis(),
        location: vi.fn().mockReturnThis(),
        set: vi.fn().mockReturnThis(),
        json,
      } as unknown as Response;
      controller.runQueuedExtensionMutation(
        'enable',
        { name: 'demo' },
        response,
        async (_manager, _signal, context) => {
          await context!.commit(async (onCommitted) => {
            onCommitted(1);
            if (failAfterCommit) throw new Error('post-commit failure');
            return { generation: 1 };
          });
          return { status: 'enabled', name: 'demo' };
        },
        {
          manager: {
            refreshCache: vi.fn().mockResolvedValue(undefined),
          } as unknown as ExtensionManager,
          skipRefresh: true,
        },
      );
      const operationId = json.mock.calls[0]![0].operationId as string;
      await vi.waitFor(() =>
        expect(controller.getOperation(operationId)?.status).toBe(
          failAfterCommit ? 'succeeded_with_warnings' : 'succeeded',
        ),
      );
      const fresh = await controller.buildLocalExtensionsStatus();
      expect(refresh).toHaveBeenCalledTimes(2);
      release();
      await old;
      expect(await controller.buildLocalExtensionsStatus()).toBe(fresh);
      expect(refresh).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】拡張マニフェスト（qwen-extension.json）の多言語 displayName を解決する際、設定の言語
  // `zh_TW` を正規化して `zh-TW` キーの値（繁體名稱）を選ぶこと。
  it('normalizes the current language when resolving extension metadata', async () => {
    vi.mocked(resolveLanguageSetting).mockImplementation((language) =>
      language === 'zh_TW' ? 'zh_TW' : 'en',
    );
    const extensionDir = await mkdtemp(
      join(tmpdir(), 'qwen-localized-extension-'),
    );

    try {
      await mkdir(join(extensionDir, '.qwen'));
      await writeFile(
        join(extensionDir, '.qwen', 'settings.json'),
        JSON.stringify({ general: { language: 'zh_TW' } }),
      );
      await writeFile(
        join(extensionDir, 'qwen-extension.json'),
        JSON.stringify({
          name: 'localized-extension',
          displayName: { en: 'English name', 'zh-TW': '繁體名稱' },
        }),
      );
      const controller = createExtensionsController({
        boundWorkspace: extensionDir,
        bridge: {} as AcpSessionBridge,
        workspace: {} as DaemonWorkspaceService,
      });

      const config = controller
        .createExtensionManager(extensionDir, true)
        .loadExtensionConfig({ extensionDir });

      expect(config.displayName).toBe('繁體名稱');
      expect(resolveLanguageSetting).toHaveBeenCalledWith('zh_TW');
    } finally {
      await rm(extensionDir, { recursive: true, force: true });
    }
  });

  // 【補足】キャッシュキーにロケールが含まれるため、言語が変わると再読み込みされること
  // （同じ言語の 2 回目はキャッシュヒットなので、refreshCache は合計 2 回）。
  it('invalidates the status cache when the current language changes', async () => {
    const refreshCache = vi
      .spyOn(ExtensionManager.prototype, 'refreshCache')
      .mockResolvedValue(undefined);
    vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue(
      [],
    );
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });

    await controller.buildLocalExtensionsStatus();
    await controller.buildLocalExtensionsStatus();
    vi.mocked(resolveLanguageSetting).mockReturnValue('zh');
    await controller.buildLocalExtensionsStatus();

    expect(refreshCache).toHaveBeenCalledTimes(2);
  });

  // 【補足】受け付けた（202 応答済みの）操作は、実行前のマネージャーのキャッシュ更新中も
  // status 'running' / phase 'preparing' として報告され、完了後 'succeeded' になること。
  // operationId は res.json() に渡された応答ボディ（モックの呼び出し記録）から取り出す。
  it('reports an accepted operation as running while its cache refreshes', async () => {
    let finishRefresh!: () => void;
    const refreshPending = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const manager = {
      refreshCache: vi.fn(async () => await refreshPending),
    } as unknown as ExtensionManager;
    const responseBody = vi.fn();
    const response = {
      status: vi.fn().mockReturnThis(),
      location: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: responseBody,
    } as unknown as Response;
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });

    controller.runQueuedExtensionMutation(
      'install',
      { name: 'demo' },
      response,
      async () => ({ status: 'installed', name: 'demo', updated: false }),
      { manager, skipRefresh: true },
    );
    const operationId = responseBody.mock.calls[0]?.[0].operationId as string;

    await vi.waitFor(() => expect(manager.refreshCache).toHaveBeenCalledOnce());
    expect(controller.getOperation(operationId)).toMatchObject({
      status: 'running',
      phase: 'preparing',
    });

    finishRefresh();
    await vi.waitFor(() =>
      expect(controller.getOperation(operationId)?.status).toBe('succeeded'),
    );
  });

  // 【補足】1 つの操作が context.prepare() を並列に 2 つ実行し、そのうち 1 つでも実行中なら phase は
  // 'preparing' のままであること。preparationQueue（同時実行数 2）の一方を blocker で塞ぎ、
  // 1 つ目の準備だけが動いている状態を作る。最終的に 'succeeded' かつ phase が消えることも確認する。
  it('reports an operation as preparing while any parallel preparation is active', async () => {
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstActive = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });
    const manager = {
      refreshCache: vi.fn(async () => undefined),
    } as unknown as ExtensionManager;
    const responseBody = vi.fn();
    const response = {
      status: vi.fn().mockReturnThis(),
      location: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: responseBody,
    } as unknown as Response;
    const held = controller.preparationQueue.run(async () => await blocker);

    controller.runQueuedExtensionMutation(
      'install',
      { name: 'demo' },
      response,
      async (_extensionManager, _signal, context) => {
        await Promise.all([
          context!.prepare(async () => {
            firstStarted();
            await first;
          }),
          context!.prepare(async () => undefined),
        ]);
        return { status: 'installed', name: 'demo', updated: false };
      },
      { manager, skipRefresh: true },
    );
    const operationId = responseBody.mock.calls[0]?.[0].operationId as string;

    await firstActive;
    expect(controller.getOperation(operationId)).toMatchObject({
      status: 'running',
      phase: 'preparing',
    });

    releaseFirst();
    releaseBlocker();
    await held;
    await vi.waitFor(() =>
      expect(controller.getOperation(operationId)).toMatchObject({
        status: 'succeeded',
        phase: undefined,
      }),
    );
  });

  // 【補足】終了状態（succeeded / succeeded_with_warnings / failed）のいずれでも phase が
  // undefined にクリアされること。run() は 1 件の操作を投入し終了状態になるまで待つヘルパー。
  it('clears phase from every terminal operation state', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {
        broadcastExtensionsChanged: vi.fn(),
      } as unknown as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });
    const manager = {
      refreshCache: vi.fn(async () => undefined),
    } as unknown as ExtensionManager;
    const response = () => {
      const responseBody = vi.fn();
      return {
        responseBody,
        value: {
          status: vi.fn().mockReturnThis(),
          location: vi.fn().mockReturnThis(),
          set: vi.fn().mockReturnThis(),
          json: responseBody,
        } as unknown as Response,
      };
    };
    const run = async (
      operation: Parameters<typeof controller.runQueuedExtensionMutation>[3],
    ) => {
      const res = response();
      controller.runQueuedExtensionMutation(
        'install',
        { name: 'demo' },
        res.value,
        operation,
        { manager, skipRefresh: true },
      );
      const operationId = res.responseBody.mock.calls[0]?.[0]
        .operationId as string;
      await vi.waitFor(() =>
        expect(controller.getOperation(operationId)?.status).toMatch(
          /^(succeeded|succeeded_with_warnings|failed)$/,
        ),
      );
      return controller.getOperation(operationId);
    };

    await expect(
      run(async () => ({
        status: 'installed',
        name: 'demo',
        updated: false,
      })),
    ).resolves.toMatchObject({ status: 'succeeded', phase: undefined });
    await expect(
      run(async (_extensionManager, _signal, context) => {
        await context!.commit(async () => ({
          generation: 1,
          warnings: [{ code: 'cleanup_failed', error: 'cleanup failed' }],
        }));
        return { status: 'installed', name: 'demo', updated: false };
      }),
    ).resolves.toMatchObject({
      status: 'succeeded_with_warnings',
      phase: undefined,
    });
    await expect(
      run(async () => {
        throw new Error('prepare failed');
      }),
    ).resolves.toMatchObject({ status: 'failed', phase: undefined });
  });

  // 【補足】準備（prepare）が期限（deadlineMs: 100）を超えたら、中断シグナル（AbortSignal）で準備を
  // 中断し、commit せずに 'extension_prepare_timeout' で失敗させ、準備キューの枠を解放すること。
  // 枠の解放は、後から投入した probe タスクが期限後に実行されることで確認する。
  it('aborts timed-out preparation without committing and releases its slot', async () => {
    vi.useFakeTimers();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {
        broadcastExtensionsChanged: vi.fn(),
      } as unknown as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });
    const manager = {
      refreshCache: vi.fn(async () => undefined),
    } as unknown as ExtensionManager;
    const responseBody = vi.fn();
    const response = {
      status: vi.fn().mockReturnThis(),
      location: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: responseBody,
    } as unknown as Response;
    const commit = vi.fn(async () => ({ generation: 1 }));
    const held = controller.preparationQueue.run(async () => await blocker);

    controller.runQueuedExtensionMutation(
      'install',
      { name: 'demo' },
      response,
      async (_extensionManager, _signal, context) => {
        await context!.prepare(
          async (signal) =>
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
            }),
        );
        await context!.commit(commit);
        return { status: 'installed', name: 'demo' };
      },
      { manager, deadlineMs: 100 },
    );
    await vi.advanceTimersByTimeAsync(0);
    const operationId = responseBody.mock.calls[0]?.[0].operationId as string;
    let probeStarted = false;
    const probe = controller.preparationQueue.run(async () => {
      probeStarted = true;
    });
    expect(probeStarted).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    await probe;

    expect(controller.getOperation(operationId)).toMatchObject({
      status: 'failed',
      code: 'extension_prepare_timeout',
    });
    expect(commit).not.toHaveBeenCalled();
    expect(probeStarted).toBe(true);

    releaseBlocker();
    await held;
  });

  // 【補足】中断シグナルを無視する準備処理が期限の「後」に正常完了しても、その結果を commit せず
  // タイムアウト失敗として扱うこと（期限切れの準備結果を確定させない）。
  it('does not commit preparation that settles after its deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    let finishPreparation!: () => void;
    const preparation = new Promise<void>((resolve) => {
      finishPreparation = resolve;
    });
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {
        broadcastExtensionsChanged: vi.fn(),
      } as unknown as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });
    const manager = {
      refreshCache: vi.fn(async () => undefined),
    } as unknown as ExtensionManager;
    const responseBody = vi.fn();
    const response = {
      status: vi.fn().mockReturnThis(),
      location: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: responseBody,
    } as unknown as Response;
    const commit = vi.fn(async () => ({ generation: 1 }));

    controller.runQueuedExtensionMutation(
      'install',
      { name: 'demo' },
      response,
      async (_extensionManager, _signal, context) => {
        await context!.prepare(async () => await preparation);
        await context!.commit(commit);
        return { status: 'installed', name: 'demo' };
      },
      { manager, deadlineMs: 100 },
    );
    await vi.advanceTimersByTimeAsync(0);
    const operationId = responseBody.mock.calls[0]?.[0].operationId as string;

    await vi.advanceTimersByTimeAsync(100);
    finishPreparation();
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() =>
      expect(controller.getOperation(operationId)).toMatchObject({
        status: 'failed',
        code: 'extension_prepare_timeout',
      }),
    );
    expect(commit).not.toHaveBeenCalled();
  });

  // 【補足】受付応答（res.json）の送信が例外（ソケット切断など）を投げても、runQueuedExtensionMutation は
  // 例外を外に漏らさず、operation を登録せず、同時実行枠を解放すること。上限
  // （MAX_UNFINISHED_EXTENSION_OPERATIONS = 10）まで再び枠を取得できることで、枠のリークが無いと確認する。
  it('releases the operation slot when the acceptance response throws', () => {
    let operationId: string | undefined;
    const throwingResponse = {
      status: vi.fn().mockReturnThis(),
      location: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: vi.fn((body: { operationId: string }) => {
        operationId = body.operationId;
        throw new Error('socket closed');
      }),
    } as unknown as Response;
    const controller = createExtensionsController({
      boundWorkspace: '/work/bound',
      bridge: {} as AcpSessionBridge,
      workspace: {} as DaemonWorkspaceService,
    });

    expect(() =>
      controller.runQueuedExtensionMutation(
        'install',
        {},
        throwingResponse,
        async () => ({ status: 'installed' }),
      ),
    ).not.toThrow();
    expect(operationId).toBeDefined();
    expect(controller.getOperation(operationId!)).toBeUndefined();

    const response = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const releases = Array.from({ length: 10 }, () =>
      controller.acquireOperationSlot(response),
    );
    expect(releases.every(Boolean)).toBe(true);
    releases.forEach((release) => release?.());
  });
});
