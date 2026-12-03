/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * E2E integration tests for the QWEN_HOME environment variable.
 *
 * These tests verify that when QWEN_HOME is set, all global config files
 * (installation_id, settings.json, memory.md, etc.) are routed to the
 * custom directory instead of ~/.qwen/.
 *
 * Based on the test plan at:
 *   .claude/docs/PLAN-qwen-config-dir-e2e-tests.md
 *
 * NOTE: Most tests require a full prompt run (config.initialize() must run to
 * write installation_id). Only scenario 2b can use --help because settings
 * migration runs before arg parsing.
 *
 * 日本語
 * 環境変数 QWEN_HOME の E2E 統合テスト。
 *
 * QWEN_HOME が設定されているとき、すべてのグローバル設定ファイル
 * （installation_id、settings.json、memory.md など）が ~/.qwen/ ではなく
 * 指定したディレクトリに配置されることを検証する。
 *
 * テスト計画の元資料:
 *   .claude/docs/PLAN-qwen-config-dir-e2e-tests.md
 *
 * 注意: ほとんどのテストはプロンプトを 1 回フル実行する必要がある
 * （installation_id を書き出すには config.initialize() が走る必要があるため）。
 * シナリオ 2b だけは設定マイグレーションが引数解析より前に走るので --help を使える。
 *
 * 【注意: 実装との差異】上の NOTE はシナリオ 2b が --help を使えると書いているが、
 * 実際の 2b は `extensions list` を使っており、2b の JSDoc 自身も
 * 「--help は yargs が loadSettings() より前にプロセスを終了させるので使えない」と述べている。
 *
 * 【補足】このファイルの役割: QWEN_HOME の解決は packages/core/src/config/storage.ts の
 * Storage.getGlobalQwenDir() が担う（QWEN_HOME があれば絶対パス化して使い、無ければ ~/.qwen）。
 * 本テストは TestRig（integration-tests/test-helper.ts）で CLI を子プロセスとして起動し、
 * 子プロセスが親の process.env を引き継ぐことを利用して QWEN_HOME 等を渡している。
 * 検証は「どのディレクトリにどのファイルができたか」をファイルシステムで直接確認する方式。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

// Keep in sync with SETTINGS_VERSION in packages/cli/src/config/settings.ts.
// packages/cli/src/config/settings.ts の SETTINGS_VERSION と同期させること。
// 【補足】マイグレーション後の settings.json の $version がこの値になることを検証に使う。
const CURRENT_SETTINGS_VERSION = 4;

// The fake server is reached over loopback, so a runner-level proxy must not
// be allowed to intercept it.
//
// 日本語
// フェイクサーバーへはループバック経由で接続するため、ランナー側のプロキシに
// 横取りさせてはならない。
// 【補足】コンテナサンドボックス内ではホスト名が異なるため、専用の NO_PROXY 値を使う。
const NO_PROXY = IS_CONTAINER_SANDBOX
  ? CONTAINER_SANDBOX_NO_PROXY
  : '127.0.0.1,localhost';

// Helper: list files under a directory recursively, returning relative paths
// ヘルパー: ディレクトリ配下のファイルを再帰的に列挙し、相対パスで返す。
// 【補足】存在しないディレクトリなら空配列。4a でデバッグログの出力有無を確認するのに使う。
function listFilesRecursive(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, base));
    } else {
      results.push(full.slice(base.length + 1));
    }
  }
  return results;
}

describe('QWEN_HOME environment variable', () => {
  let rig: TestRig;
  let customConfigDir: string;

  beforeEach(() => {
    rig = new TestRig();
  });

  afterEach(async () => {
    // Always clean up env vars regardless of test outcome
    // テスト結果にかかわらず、環境変数を必ず元に戻す。
    // 【補足】vi.stubEnv で差し替えた値は unstubAllEnvs で戻るが、process.env へ直接
    // 代入した QWEN_HOME 等は自動では戻らないため個別に delete している。
    // 戻さないと後続テストの子プロセスにも漏れてしまう。
    vi.unstubAllEnvs();
    delete process.env['QWEN_HOME'];
    delete process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_DEBUG_LOG_FILE'];
    await rig.cleanup();
  });

  // -------------------------------------------------------------------------
  // Group 1: Basic environment variable behaviour
  // -------------------------------------------------------------------------
  // グループ 1: 環境変数の基本的な挙動

  describe('Group 1: Basic env var behaviour', () => {
    /**
     * 1a. CLI uses custom config dir for settings and initialization.
     *
     * A full prompt run is required because installation_id is only written
     * during config.initialize() → logStartSession() → getInstallationId().
     * --help exits before that point.
     *
     * 日本語
     * 1a. CLI が設定と初期化にカスタム設定ディレクトリを使うこと。
     *
     * installation_id は config.initialize() → logStartSession() → getInstallationId()
     * の流れでのみ書き出されるため、プロンプトのフル実行が必要。
     * --help はその手前で終了してしまう。
     */
    it('1a: installation_id is written inside QWEN_HOME, not ~/.qwen', async () => {
      await rig.setup('qwen-home-1a-installation-id');

      customConfigDir = join(rig.testDir!, 'custom-config');
      mkdirSync(customConfigDir, { recursive: true });
      process.env['QWEN_HOME'] = customConfigDir;

      // A full prompt run is needed to trigger config.initialize()
      // config.initialize() を走らせるにはプロンプトのフル実行が必要。
      try {
        await rig.run('say hello');
      } catch {
        // May fail without a valid API key; that is acceptable — we only
        // need config.initialize() to run far enough to create installation_id
        // 有効な API キーが無いと失敗し得るが問題ない。installation_id が作られる
        // ところまで config.initialize() が進めばよい。
      }

      const installationIdPath = join(customConfigDir, 'installation_id');
      expect(
        existsSync(installationIdPath),
        `Expected installation_id at ${installationIdPath}`,
      ).toBe(true);
    });

    /**
     * 1b. CLI creates the config dir structure when the path does not yet exist.
     *
     * 日本語
     * 1b. 指定パスがまだ存在しない場合、CLI が設定ディレクトリ構造を作成すること。
     */
    it('1b: config dir is created when it does not exist', async () => {
      await rig.setup('qwen-home-1b-dir-creation');

      // Point to a path that does NOT exist yet
      // まだ存在しないパスを指定する。
      customConfigDir = join(rig.testDir!, 'nonexistent-config');
      expect(existsSync(customConfigDir)).toBe(false);

      process.env['QWEN_HOME'] = customConfigDir;

      try {
        await rig.run('say hello');
      } catch {
        // May fail without a valid API key — tolerate the error
        // 有効な API キーが無いと失敗し得るので、エラーは許容する。
      }

      // The directory must have been created
      // ディレクトリが作成されていなければならない。
      expect(
        existsSync(customConfigDir),
        `Expected ${customConfigDir} to be created`,
      ).toBe(true);

      // installation_id signals that config.initialize() ran inside it
      // installation_id があれば、config.initialize() がそのディレクトリ内で実行された証拠になる。
      const installationIdPath = join(customConfigDir, 'installation_id');
      expect(
        existsSync(installationIdPath),
        `Expected installation_id inside newly created dir`,
      ).toBe(true);
    });

    /**
     * 1c. Relative path is resolved correctly.
     *
     * TestRig sets cwd to testDir when spawning the child process, so a
     * relative path like "./custom-qwen" resolves to
     * <testDir>/custom-qwen inside the subprocess.
     *
     * 日本語
     * 1c. 相対パスが正しく解決されること。
     *
     * TestRig は子プロセス起動時に cwd を testDir に設定するので、
     * "./custom-qwen" のような相対パスは子プロセス内で <testDir>/custom-qwen に解決される。
     */
    it('1c: relative QWEN_HOME path is resolved against subprocess cwd', async () => {
      await rig.setup('qwen-home-1c-relative-path');

      const relativePath = './custom-qwen';
      process.env['QWEN_HOME'] = relativePath;

      try {
        await rig.run('say hello');
      } catch {
        // May fail without a valid API key — tolerate the error
        // 有効な API キーが無いと失敗し得るので、エラーは許容する。
      }

      // Resolve the expected absolute path the same way the subprocess does
      // 子プロセスと同じ方法で、期待される絶対パスを解決する。
      const expectedAbsPath = resolve(rig.testDir!, 'custom-qwen');
      const installationIdPath = join(expectedAbsPath, 'installation_id');
      expect(
        existsSync(installationIdPath),
        `Expected installation_id at resolved path ${installationIdPath}`,
      ).toBe(true);
    });

    /**
     * 1d. Default behaviour is preserved when QWEN_HOME is unset.
     *
     * HOME is redirected to a writable temp dir so the unset-QWEN_HOME default
     * (~/.qwen, resolved via os.homedir()) lands hermetically. This is the one
     * case in the file that otherwise undoes globalSetup's isolation and needs
     * the real $HOME to be writable — the exposure #10085 and #10325 isolated
     * QWEN_HOME against. It is fatal before any routing happens: with an
     * unwritable $HOME the CLI dies during startup with `EACCES: permission
     * denied, mkdir '<home>/.qwen'`.
     *
     * The redirected home carries no credentials, so the run drives the fake
     * OpenAI server through explicit CLI flags, and it must complete the
     * round-trip rather than tolerate failure like its siblings — tolerating
     * one would report green on a regression that kills the run after
     * config.initialize(). This is the only case that runs the unset path; in a
     * container sandbox that coverage stops at the host-side launcher, because
     * the launcher re-pins QWEN_HOME for the containerized CLI.
     *
     * 日本語
     * 1d. QWEN_HOME が未設定のときは従来の既定動作が保たれること。
     *
     * QWEN_HOME 未設定時の既定値（os.homedir() から解決される ~/.qwen）が外部に影響しない
     * （hermetic な）場所に作られるよう、HOME を書き込み可能な一時ディレクトリへ差し替える。
     * このファイルの中でこのケースだけは、そうしなければ globalSetup による隔離を打ち消し、
     * 実際の $HOME が書き込み可能であることを必要としてしまう。これは #10085 と #10325 で
     * QWEN_HOME を隔離して防いだ問題そのもの。しかもルーティング以前に致命的で、
     * $HOME が書き込み不可だと CLI は起動中に
     * `EACCES: permission denied, mkdir '<home>/.qwen'` で落ちる。
     *
     * 差し替えたホームには認証情報が無いので、この実行は明示的な CLI フラグで
     * フェイク OpenAI サーバーを使う。また兄弟テストのように失敗を許容せず、
     * 往復（リクエスト→応答）を最後まで完了させなければならない。失敗を許容すると、
     * config.initialize() の後で実行が落ちるリグレッションでも緑（成功）と報告してしまうからだ。
     * 未設定時の経路を実行するのはこのケースだけ。コンテナサンドボックスでは、
     * ランチャーがコンテナ内 CLI 用に QWEN_HOME を固定し直すため、カバー範囲はホスト側の
     * ランチャーまでとなる。
     */
    it('1d: CLI functions normally when QWEN_HOME is not set', async () => {
      await rig.setup('qwen-home-1d-default-behaviour');

      // Explicitly ensure QWEN_HOME is absent for this test
      // このテストでは QWEN_HOME が存在しないことを明示的に保証する。
      delete process.env['QWEN_HOME'];

      // Resolve the default ~/.qwen into a writable dir so the run never
      // depends on the real $HOME being writable (see the note above).
      //
      // 日本語
      // 既定の ~/.qwen を書き込み可能なディレクトリに解決させ、実際の $HOME が
      // 書き込み可能かどうかに実行が左右されないようにする（上の説明を参照）。
      // 【補足】USERPROFILE は Windows で os.homedir() が参照する変数。
      // vi.stubEnv で設定した値は afterEach の vi.unstubAllEnvs() で元に戻る。
      const homeDir = join(rig.testDir!, 'home');
      mkdirSync(homeDir, { recursive: true });
      vi.stubEnv('HOME', homeDir);
      vi.stubEnv('USERPROFILE', homeDir);
      vi.stubEnv('NO_PROXY', NO_PROXY);
      vi.stubEnv('no_proxy', NO_PROXY);

      // 【補足】常に 'Hello!' を返す OpenAI 互換のフェイクサーバーをローカルに起動する
      // （integration-tests/fake-openai-server.ts）。実モデルへ通信せずに往復を完了させるため。
      const fakeServer = await startFakeOpenAIServer(
        () => ({ content: 'Hello!' }),
        fakeServerHostOptions(),
      );

      try {
        // Explicit CLI flags outrank ambient auth and any settings.json, so
        // the run cannot be routed to a real model endpoint.
        // 明示的な CLI フラグは環境由来の認証や settings.json より優先されるため、
        // 実際のモデルエンドポイントへ送られることはない。
        const result = await rig.run(
          'say hello',
          '--auth-type',
          'openai',
          '--model',
          'fake-model',
          '--openai-base-url',
          fakeServer.baseUrl,
          '--openai-api-key',
          'fake-key',
        );
        expect(result).toContain('Hello!');
      } finally {
        await fakeServer.close();
      }

      // The default global dir must have materialized under the redirected
      // HOME rather than the real one.
      // 既定のグローバルディレクトリは、実際の HOME ではなく差し替えた HOME の下に
      // 作られていなければならない。
      const installationIdPath = join(homeDir, '.qwen', 'installation_id');
      expect(
        existsSync(installationIdPath),
        `Expected the default global dir at ${installationIdPath}`,
      ).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Group 2: Feature-specific config dir routing
  // -------------------------------------------------------------------------
  // グループ 2: 機能ごとの設定ディレクトリへの振り分け

  describe('Group 2: Feature-specific routing', () => {
    /**
     * 2b. Settings migration runs against the custom config dir.
     *
     * `extensions list` is sufficient here because it is a yargs subcommand
     * that runs through `main()` and reaches `loadSettings()` (which triggers
     * migration), without needing an API key or interactive session.
     * (Note: `--help` cannot be used — yargs intercepts it and exits the
     * process before `loadSettings()` runs.)
     *
     * 日本語
     * 2b. 設定マイグレーションがカスタム設定ディレクトリに対して実行されること。
     *
     * ここでは `extensions list` で十分。これは `main()` を経由して `loadSettings()`
     * （マイグレーションを起動する）に到達する yargs サブコマンドで、API キーも
     * 対話セッションも不要なため。
     * （注: `--help` は使えない。yargs がそれを横取りし、`loadSettings()` の実行前に
     * プロセスを終了してしまう。）
     */
    it('2b: settings migration runs in QWEN_HOME dir', async () => {
      await rig.setup('qwen-home-2b-settings-migration');

      customConfigDir = join(rig.testDir!, 'migration-config');
      mkdirSync(customConfigDir, { recursive: true });
      process.env['QWEN_HOME'] = customConfigDir;

      // Write a V1-format settings file into the custom config dir
      // カスタム設定ディレクトリに V1 形式の settings.json を書き込む。
      // 【補足】古い形式を置いておけば、マイグレーションが走ったかを $version で観測できる。
      const v1Settings = {
        $version: 1,
        theme: 'dark',
        autoAccept: true,
      };
      writeFileSync(
        join(customConfigDir, 'settings.json'),
        JSON.stringify(v1Settings, null, 2),
      );

      // `extensions list` triggers loadSettings() (migration) without needing
      // an API key.
      // `extensions list` は API キー無しで loadSettings()（マイグレーション）を起動する。
      try {
        await rig.runCommand(['extensions', 'list']);
      } catch {
        // Tolerate non-zero exit; migration runs regardless.
        // 非ゼロ終了は許容する。マイグレーションはそれとは関係なく実行される。
      }

      // Read migrated settings
      // マイグレーション後の設定を読み込む。
      const migratedRaw = readFileSync(
        join(customConfigDir, 'settings.json'),
        'utf-8',
      );
      const migrated = JSON.parse(migratedRaw) as Record<string, unknown>;

      expect(migrated['$version']).toBe(CURRENT_SETTINGS_VERSION);
    });
  });

  // -------------------------------------------------------------------------
  // Group 3: Isolation — project-level .qwen/ is NOT affected
  // -------------------------------------------------------------------------
  // グループ 3: 隔離 — プロジェクト単位の .qwen/ は影響を受けない

  describe('Group 3: Project-level isolation', () => {
    /**
     * 3a. Project-level workspace settings work independently of QWEN_HOME.
     *
     * We put already-current settings in QWEN_HOME and V1 settings in the
     * workspace .qwen/settings.json. Running `extensions list` triggers
     * loadSettings() (migration). If the CLI is correctly reading workspace
     * settings from <testDir>/.qwen/, the workspace settings.json will be
     * migrated. If it mistakenly read from QWEN_HOME, the workspace file
     * would be untouched.
     *
     * `extensions list` runs through `main()` and reaches `loadSettings()`
     * (which triggers migration) without needing an API key.
     *
     * 日本語
     * 3a. プロジェクト単位のワークスペース設定は QWEN_HOME とは独立して機能すること。
     *
     * QWEN_HOME には最新バージョンの設定を、ワークスペースの .qwen/settings.json には
     * V1 形式の設定を置く。`extensions list` を実行すると loadSettings()（マイグレーション）
     * が走る。CLI がワークスペース設定を <testDir>/.qwen/ から正しく読んでいれば、
     * ワークスペースの settings.json がマイグレーションされる。誤って QWEN_HOME から
     * 読んでいたら、ワークスペースのファイルは変更されないままになる。
     *
     * `extensions list` は `main()` を経由し、API キー無しで `loadSettings()`
     * （マイグレーションを起動する）に到達する。
     */
    it('3a: workspace settings are read from project .qwen/, not from QWEN_HOME', async () => {
      await rig.setup('qwen-home-3a-isolation');

      customConfigDir = join(rig.testDir!, 'global-config');
      mkdirSync(customConfigDir, { recursive: true });
      process.env['QWEN_HOME'] = customConfigDir;

      // Seed QWEN_HOME with the current schema version so it shouldn't migrate.
      // QWEN_HOME には最新スキーマバージョンの設定を置き、マイグレーションされないようにする。
      writeFileSync(
        join(customConfigDir, 'settings.json'),
        JSON.stringify(
          {
            $version: CURRENT_SETTINGS_VERSION,
            customKey: 'in-global-dir',
          },
          null,
          2,
        ),
      );

      // Overwrite the workspace settings.json with V1 format so migration is observable
      // マイグレーションを観測できるよう、ワークスペースの settings.json を V1 形式で上書きする。
      // 【補足】<testDir>/.qwen/settings.json は rig.setup() が事前に作成している。
      const workspaceSettingsPath = join(
        rig.testDir!,
        '.qwen',
        'settings.json',
      );
      writeFileSync(
        workspaceSettingsPath,
        JSON.stringify(
          {
            $version: 1,
            theme: 'dark',
            autoAccept: false,
            customWorkspaceKey: 'workspace-value',
          },
          null,
          2,
        ),
      );

      // `extensions list` triggers loadSettings() (including migration)
      // without needing an API key.
      // `extensions list` は API キー無しで loadSettings()（マイグレーションを含む）を起動する。
      try {
        await rig.runCommand(['extensions', 'list']);
      } catch {
        // Tolerate non-zero exit; migration runs regardless.
        // 非ゼロ終了は許容する。マイグレーションはそれとは関係なく実行される。
      }

      // The workspace settings.json must have been migrated to the current
      // settings version, proving the CLI read it from the workspace dir, not
      // from QWEN_HOME.
      //
      // 日本語
      // ワークスペースの settings.json は最新の設定バージョンへマイグレーションされて
      // いなければならない。これで CLI が QWEN_HOME ではなくワークスペースから読んだことが
      // 証明される。独自キー customWorkspaceKey が保持されていることも合わせて確認する。
      const workspaceRaw = readFileSync(workspaceSettingsPath, 'utf-8');
      const workspaceSettings = JSON.parse(workspaceRaw) as Record<
        string,
        unknown
      >;
      expect(workspaceSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      expect(workspaceSettings['customWorkspaceKey']).toBe('workspace-value');

      // The QWEN_HOME settings.json must be unchanged (still at the version we wrote)
      // QWEN_HOME 側の settings.json は変更されていない（書き込んだ時のバージョンのまま）こと。
      const globalRaw = readFileSync(
        join(customConfigDir, 'settings.json'),
        'utf-8',
      );
      const globalSettings = JSON.parse(globalRaw) as Record<string, unknown>;
      expect(globalSettings['customKey']).toBe('in-global-dir');
    });
  });

  // -------------------------------------------------------------------------
  // Group 4: Interaction with QWEN_RUNTIME_DIR
  // -------------------------------------------------------------------------
  // グループ 4: QWEN_RUNTIME_DIR との相互作用

  describe('Group 4: Interaction with QWEN_RUNTIME_DIR', () => {
    /**
     * 4a. QWEN_HOME and QWEN_RUNTIME_DIR can be set independently.
     *
     * Config files (installation_id) go to QWEN_HOME.
     * Runtime files (debug logs) go to QWEN_RUNTIME_DIR.
     *
     * 日本語
     * 4a. QWEN_HOME と QWEN_RUNTIME_DIR はそれぞれ独立して設定できること。
     *
     * 設定ファイル（installation_id）は QWEN_HOME に置かれる。
     * 実行時ファイル（デバッグログ）は QWEN_RUNTIME_DIR に置かれる。
     *
     * 【補足】QWEN_DEBUG_LOG_FILE=1 でデバッグログのファイル出力を有効にし、
     * 実行時ファイルが確実に生成されるようにしている。
     */
    it('4a: config files land in QWEN_HOME and runtime files land in QWEN_RUNTIME_DIR', async () => {
      await rig.setup('qwen-home-4a-independence');

      customConfigDir = join(rig.testDir!, 'config-dir');
      const runtimeDir = join(rig.testDir!, 'runtime-dir');
      mkdirSync(customConfigDir, { recursive: true });
      mkdirSync(runtimeDir, { recursive: true });

      process.env['QWEN_HOME'] = customConfigDir;
      process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
      process.env['QWEN_DEBUG_LOG_FILE'] = '1';

      try {
        await rig.run('say hello');
      } catch {
        // May fail without a valid API key — tolerate the error
        // 有効な API キーが無いと失敗し得るので、エラーは許容する。
      }

      // Config file must be inside QWEN_HOME
      // 設定ファイルは QWEN_HOME 内になければならない。
      const installationIdPath = join(customConfigDir, 'installation_id');
      expect(
        existsSync(installationIdPath),
        `Expected installation_id in QWEN_HOME at ${installationIdPath}`,
      ).toBe(true);

      // Debug logs must be inside QWEN_RUNTIME_DIR (under debug/)
      // デバッグログは QWEN_RUNTIME_DIR 内（debug/ 配下）になければならない。
      const debugDir = join(runtimeDir, 'debug');
      const debugFiles = listFilesRecursive(debugDir);
      expect(
        debugFiles.length,
        `Expected debug log files in ${debugDir}`,
      ).toBeGreaterThan(0);

      // installation_id must NOT appear in the runtime dir
      // installation_id が実行時ディレクトリに現れてはならない。
      const runtimeInstallationId = join(runtimeDir, 'installation_id');
      expect(
        existsSync(runtimeInstallationId),
        `Did NOT expect installation_id inside QWEN_RUNTIME_DIR`,
      ).toBe(false);
    });
  });
});
