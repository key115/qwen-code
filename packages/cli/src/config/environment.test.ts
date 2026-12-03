/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRuntimeEnvironment,
  findEnvFiles,
  hasLoadedEnvironmentValues,
  isFileSourcedEnvKey,
  loadEnvironment,
  preResolveHomeEnvOverrides,
  readProjectEnvFiles,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
  resetHomeEnvBootstrapForTesting,
  SETTINGS_DIRECTORY_NAME,
} from './environment.js';
import {
  hashProjectHooks,
  LoadedHookApprovals,
  type ProjectHooksApproval,
} from './hook-approvals.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from './shared-env-keys.js';
import {
  NPM_RUNTIME_CONTEXT,
  RELAUNCH_SUPERVISED_ENV,
} from '../utils/env-provenance.js';
import type { Settings } from './settingsSchema.js';
import { TrustLevel, resetTrustedFoldersForTesting } from './trustedFolders.js';
import {
  AGENT_EXECUTION_BACKEND_ENV,
  agentExecutionBackend,
} from './agent-execution.js';

// 【補足】このファイルの役割: environment.ts（環境変数の読み込み）の大規模な単体テスト。
// Qwen Code は起動時に次の場所から環境変数を集めて process.env に反映する:
// - プロジェクトの .env / <workspace>/.qwen/.env（およびその祖先ディレクトリの .env）
// - ホームの ~/.env / ~/.qwen/.env
// - settings.json の env（settings.env）
// 主な関数: loadEnvironment()（初回読み込み）、reloadEnvironment()（セッション中の再読み込み）、
// buildRuntimeEnvironment()（デーモンがワークスペースごとに process.env を変えずに実効環境を計算する）、
// isFileSourcedEnvKey()（その値がファイル由来か）、hasLoadedEnvironmentValues() など。
// 最大の関心事はセキュリティ: リポジトリに置かれた .env は第三者が書いたものかもしれないため、
// NODE_OPTIONS / LD_PRELOAD / GIT_SSH_COMMAND のような「任意コード実行につながるキー」や、
// 更新元 URL・デーモンのトークンのような「運用者だけが決めるべきキー」をファイルから設定させない。
// 多くのテストは「初回読み込み・再読み込み・実行時スナップショットのすべての経路で拒否されるか」を確認する。
// 呼び出し元: packages/cli/src/config/settings.ts の loadSettings()、packages/cli/src/serve/ 配下のデーモン処理など。
// 【補足】テストが書き換えうる環境変数の一覧。beforeEach で元の値を退避して消し、afterEach で復元する。
// process.env はプロセス全体で共有されるグローバル状態なので、こうしないとテスト間で値が漏れて結果が不安定になる。
// `as const` で読み取り専用のタプル型にしている。
const TRACKED_ENV = [
  AGENT_EXECUTION_BACKEND_ENV,
  'QWEN_VERIFY_ASSETS_REPO',
  'QWEN_VERIFY_ASSETS_BRANCH',
  'CLOUD_SHELL',
  'GOOGLE_CLOUD_PROJECT',
  'RUNTIME_DOTENV',
  'RUNTIME_EMPTY',
  'RUNTIME_EXCLUDED',
  'RUNTIME_PARENT',
  'RUNTIME_SETTINGS',
  'RUNTIME_SETTINGS_ONLY',
  'BASH_ENV',
  'ENV',
  'LD_PRELOAD',
  'NODE_OPTIONS',
  'BUN_OPTIONS',
  'NODE_PATH',
  'npm_config_node_options',
  'npm_config_node-options',
  'npm_config_userconfig',
  'NPM_CONFIG_NODE_OPTIONS',
  'Node_Options',
  'ZDOTDIR',
  'BASH_FUNC_id%%',
  'OPENSSL_CONF',
  'NODE_REPL_EXTERNAL_MODULE',
  'npm_config_node_gyp',
  'npm_config_init_module',
  'SSL_CERT_FILE',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EDITOR',
  'GIT_SSL_CAPATH',
  'npm_config_cafile',
  'npm_config_ca',
  'npm_config_strict_ssl',
  'PIP_CERT',
  'PIP_CONFIG_FILE',
  'SSH_ASKPASS',
  'LESSOPEN',
  'LESSCLOSE',
  'CURL_HOME',
  'WGETRC',
  'PYTHON',
  'GIT_SEQUENCE_EDITOR',
  'XDG_CONFIG_HOME',
  'VISUAL',
  'EDITOR',
  'PYTHONSTARTUP',
  'BROWSER',
  'QWEN_CDP_MCP_COMMAND',
  'QWEN_SERVE_CDP_TUNNEL_OVER_WS',
  'NODE_COMPILE_CACHE',
  'NODE_DISABLE_COMPILE_CACHE',
  'NODE_EXTRA_CA_CERTS',
  'node_extra_ca_certs',
  'Node_Extra_Ca_Certs',
  'QWEN_CLI_ENTRY',
  'qwen_cli_entry',
  'Qwen_Cli_Entry',
  'QWEN_UPDATE_BASE_URL',
  'qwen_update_base_url',
  'Qwen_Update_Base_Url',
  'QWEN_HOME',
  PRIVATE_RELAUNCH_ENV_PROVENANCE,
  PRIVATE_RELAUNCH_ENV_PROVENANCE.toLowerCase(),
  RELAUNCH_SUPERVISED_ENV,
  NPM_RUNTIME_CONTEXT,
  NPM_RUNTIME_CONTEXT.toLowerCase(),
  'QWEN_CODE_PENDING_COMPILE_CACHE',
  'QWEN_CODE_TRUSTED_FOLDERS_PATH',
  'QWEN_RUNTIME_DIR',
  'QWEN_CONVERSATIONS_DIR',
  'qwen_conversations_dir',
  'QWEN_SERVE_MAX_WORKSPACES',
  'QWEN_SERVER_TOKEN',
  'qwen_server_token',
  'ld_library_path',
  // Every key a rejection test writes must be tracked, or a failing rejection
  // leaks into process.env and the afterEach restore misses it.
  //
  // 日本語
  // 拒否を検証するテストが書くキーは、すべて追跡する必要がある。
  // 拒否に失敗すると process.env に値が残る。追跡していなければ afterEach で復元できない。
  'XDG_CACHE_HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'QWEN_SANDBOX',
  'QWEN_SANDBOX_IMAGE',
  'QWEN_SANDBOX_PROXY_COMMAND',
  'QWEN_SANDBOX_NET',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_WIRE_API',
  'DASHSCOPE_PROXY_BASE_URL',
  'QWEN_TEST_PROVIDER_KEY',
  'DEMO_VAR',
  'QWEN_CODE_MODELS_DEV_URL',
  // The CLI test setup exports QWEN_CODE_MODELS_DEV=off process-wide, so the
  // switch keys must be cleared per test (and restored after) for an
  // undefined assertion to mean "the project file was rejected".
  //
  // 日本語
  // CLI のテストセットアップは QWEN_CODE_MODELS_DEV=off をプロセス全体に設定する。
  // undefined の検証がプロジェクトファイルを拒否したことを意味するには、
  // テストごとに関連するキーを消し、終了後に元に戻す必要がある。
  'QWEN_CODE_MODELS_DEV',
  'QWEN_CODE_MODELS_DEV_REFRESH',
] as const;

let tmpDirs: string[] = [];
const previousEnv = new Map<string, string | undefined>();

// 【補足】一時ディレクトリを作ってワークスペースとして使うヘルパー。realpathSync でシンボリックリンクを解決した
// 実パスにしておく（macOS の /tmp → /private/tmp のような差でパス比較が失敗しないように）。afterEach でまとめて削除する。
function makeWorkspace(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-runtime-env-')),
  );
  tmpDirs.push(dir);
  return dir;
}

// 【補足】必要な項目だけ持つ部分的な設定オブジェクトを Settings 型として扱うためのキャスト用ヘルパー。
function testSettings(partial: Partial<Settings>): Settings {
  return partial as Settings;
}

beforeEach(() => {
  previousEnv.clear();
  for (const key of TRACKED_ENV) {
    previousEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  // Hermetic against the runner's real user-level .env files: findEnvFiles()
  // always discovers ~/.env and ~/.qwen/.env, and home scope deliberately
  // bypasses the hardcoded exclusions — so a dev machine with
  // QWEN_CLI_ENTRY/NODE_OPTIONS in its home .env would both add warnings the
  // source-scoped counts never expect and apply keys the process.env
  // assertions require unset (CI runners have no home .env, so it ships
  // green and bites locally). Redirect HOME (USERPROFILE for Windows) to an
  // empty dir.
  //
  // 日本語
  // 実行環境のユーザー用 .env ファイルにテストが影響されないようにする。
  // findEnvFiles() は常に ~/.env と ~/.qwen/.env を探索し、ホームのスコープでは
  // ハードコードされた除外条件を意図的に適用しない。そのため、開発環境のホームの .env に
  // QWEN_CLI_ENTRY や NODE_OPTIONS があると、出所ごとの件数検証が
  // 想定しない警告が追加され、process.env の検証で未設定と期待するキーが入る。
  // CI ではホームに .env がなく成功しても、開発環境では失敗する。
  // HOME（Windows は USERPROFILE）が空のディレクトリを指すようにして、
  // テスト環境を隔離する。
  previousEnv.set('HOME', process.env['HOME']);
  previousEnv.set('USERPROFILE', process.env['USERPROFILE']);
  const fakeHome = makeWorkspace();
  process.env['HOME'] = fakeHome;
  process.env['USERPROFILE'] = fakeHome;
});

afterEach(() => {
  for (const key of [...TRACKED_ENV, 'HOME', 'USERPROFILE']) {
    const value = previousEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tmpDirs = [];
});

// 【補足】QWEN_AGENT_EXECUTION_BACKEND（コンテナ実行の要求、agent-execution.ts 参照）や
// 公開用の座標・ループ切り替えスイッチなど「運用者が起動環境で export すべきキー」が、
// 設定ファイル経由でどう扱われるかのテスト群。
// - settings.env から設定しようとしたら無視して標準エラーに警告を出す
// - 起動環境で export 済みの値は、ファイルの値（空文字含む）で上書き・削除されない
// - ホームの .env から入った値は「ファイル由来」として記録され、コンテナ実行の要求としては拒否される
// - プロジェクトのファイルからは要求自体が生まれない
// vi.spyOn(process.stderr, 'write') で警告出力を捕まえ、実際の端末には出さない。
describe('operator container requirement across environment reload', () => {
  it.each(['load', 'reload', 'snapshot'])(
    'reports an excluded home settings.env requirement during %s',
    (operation) => {
      resetEnvironmentTrackingForTesting();
      const workspace = makeWorkspace();
      const key = AGENT_EXECUTION_BACKEND_ENV;
      const settingsFile = path.join(os.homedir(), '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(
        settingsFile,
        JSON.stringify({
          env: { [key]: 'docker', RUNTIME_SETTINGS_ONLY: 'loaded' },
        }),
      );
      const settings = testSettings(
        JSON.parse(fs.readFileSync(settingsFile, 'utf8')),
      );
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        if (operation === 'snapshot') {
          const snapshot = buildRuntimeEnvironment(
            settings,
            workspace,
            {},
            true,
          );
          expect(snapshot.effectiveEnv[key]).toBeUndefined();
          expect(snapshot.effectiveEnv['RUNTIME_SETTINGS_ONLY']).toBe('loaded');
        } else {
          if (operation === 'load') loadEnvironment(settings, workspace);
          else reloadEnvironment(settings, workspace, true);
          expect(process.env[key]).toBeUndefined();
          expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('loaded');
        }
        expect(agentExecutionBackend()).toBeUndefined();
        expect(isFileSourcedEnvKey(key)).toBe(false);
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining(
            'cannot set QWEN_AGENT_EXECUTION_BACKEND; ignored. Export it in the launch environment instead.',
          ),
        );
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it.each(['QWEN_VERIFY_ASSETS_BRANCH', 'qwen_verify_assets_branch'])(
    'warns when settings.env tries to set a publishing coordinate as %s',
    (spelling) => {
      // The exclusion folds case, so the diagnostic has to as well. The
      // lowercase spelling is what reddens this before the fix: the gate
      // dropped it while the exact-spelling lookup reported nothing.
      //
      // 日本語
      // 除外処理は大文字と小文字を区別しないため、診断も同じように扱う。
      // 修正前に失敗するのは小文字の表記。判定では除外できても、
      // 診断は完全一致で探すため何も報告しなかった。
      resetEnvironmentTrackingForTesting();
      const workspace = makeWorkspace();
      const settingsFile = path.join(os.homedir(), '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(
        settingsFile,
        JSON.stringify({ env: { [spelling]: 'assets/wenshao' } }),
      );
      const settings = testSettings(
        JSON.parse(fs.readFileSync(settingsFile, 'utf8')),
      );
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        loadEnvironment(settings, workspace);
        expect(process.env['QWEN_VERIFY_ASSETS_BRANCH']).toBeUndefined();
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining(
            `cannot set ${spelling}; ignored. Set verifyPr.assetsBranch at user scope in settings.json, or export it in the launch environment.`,
          ),
        );
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it.each([
    'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
    'qwen_code_enable_event_bus_agent_loop',
  ])(
    'warns when settings.env tries to set a loop-rollout switch as %s',
    (spelling) => {
      // The merged settings.env map cannot tell an operator entry from a
      // workspace one, so the switch is dropped at every settings scope; the
      // diagnostic must name the spelling actually written (the gate folds
      // case) and the channel that works.
      //
      // 日本語
      // マージ済みの settings.env マップでは、運用者の項目とワークスペースの項目を区別できない。
      // そのため、どの設定スコープからでもこのスイッチを除外する。
      // 診断は、判定時に大文字小文字を区別しなくても、実際に書かれた表記と
      // 設定に使える経路を示す必要がある。
      resetEnvironmentTrackingForTesting();
      const workspace = makeWorkspace();
      const settingsFile = path.join(os.homedir(), '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(
        settingsFile,
        JSON.stringify({ env: { [spelling]: '1' } }),
      );
      const settings = testSettings(
        JSON.parse(fs.readFileSync(settingsFile, 'utf8')),
      );
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        loadEnvironment(settings, workspace);
        expect(process.env[spelling.toUpperCase()]).toBeUndefined();
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining(
            `cannot set ${spelling}; ignored. Export it in the launch environment instead.`,
          ),
        );
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it.each(
    ['.env', '.qwen/.env', 'settings.env'].flatMap((source) =>
      ['', 'docker', 'podman'].map((value) => ({ source, value })),
    ),
  )(
    // 【補足】flatMap で「設定元 3 種 × 値 3 種」の組み合わせを作るパラメータ化テスト。
    // 起動環境で docker を export した状態で、ファイル側が何を書いても（空・docker・podman）、
    // 読み込み・再読み込み・ファイル削除後の再読み込みのいずれでも元の値と「ファイル由来でない」記録が保たれることを確認する。
    'preserves the operator requirement with $source = $value',
    ({ source, value }) => {
      resetEnvironmentTrackingForTesting();
      const workspace = makeWorkspace();
      const key = AGENT_EXECUTION_BACKEND_ENV;
      process.env[key] = 'docker';
      const settings = testSettings({});
      if (source === 'settings.env') {
        settings.env = { [key]: value, RUNTIME_SETTINGS_ONLY: 'before' };
      } else {
        const file = path.join(workspace, source);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${key}=${value}\nRUNTIME_DOTENV=before\n`);
      }
      loadEnvironment(settings, workspace);
      expect(agentExecutionBackend()).toBe('container');
      const reloaded = reloadEnvironment(settings, workspace, true);
      expect(process.env[key]).toBe('docker');
      expect(isFileSourcedEnvKey(key)).toBe(false);
      expect(agentExecutionBackend()).toBe('container');
      expect(reloaded.updatedKeys).not.toContain(key);
      expect(
        buildRuntimeEnvironment(settings, workspace, {}, true).effectiveEnv[
          key
        ],
      ).toBeUndefined();
      if (source === 'settings.env')
        settings.env = { RUNTIME_SETTINGS_ONLY: 'after' };
      else
        fs.writeFileSync(
          path.join(workspace, source),
          'RUNTIME_DOTENV=after\n',
        );
      const deleted = reloadEnvironment(settings, workspace, true);
      expect(deleted.removedKeys).not.toContain(key);
      expect(process.env[key]).toBe('docker');
      expect(agentExecutionBackend()).toBe('container');
      expect(
        process.env[
          source === 'settings.env' ? 'RUNTIME_SETTINGS_ONLY' : 'RUNTIME_DOTENV'
        ],
      ).toBe('after');
    },
  );

  it.each(['.env', '.qwen/.env'])(
    // 【補足】ホームの .env で設定した値は、再読み込み後も、子プロセスとして再起動（relaunch）した後も
    // 「ファイル由来」の記録が引き継がれ、コンテナ実行の要求として受け付けられないことを確認する。
    // vi.resetModules() + 動的 import でモジュールを読み直し、別プロセスとして再起動した状態を模擬している。
    'rejects the home %s requirement across reload and relaunch',
    async (source) => {
      resetEnvironmentTrackingForTesting();
      const workspace = makeWorkspace();
      const file = path.join(os.homedir(), source);
      const key = AGENT_EXECUTION_BACKEND_ENV;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${key}=podman\n`);
      loadEnvironment(testSettings({}), workspace);
      expect(process.env[key]).toBe('podman');
      expect(isFileSourcedEnvKey(key)).toBe(true);
      expect(() => agentExecutionBackend()).toThrow(
        'Export it in the launch environment instead',
      );
      fs.writeFileSync(file, `${key}=docker\n`);
      reloadEnvironment(testSettings({}), workspace, true);
      expect(process.env[key]).toBe('podman');
      expect(isFileSourcedEnvKey(key)).toBe(true);
      expect(() => agentExecutionBackend()).toThrow(
        'Export it in the launch environment instead',
      );
      fs.rmSync(file);
      vi.resetModules();
      const child = await import('./environment.js');
      const childExecution = await import('./agent-execution.js');
      child.loadEnvironment(testSettings({}), workspace);
      child.reloadEnvironment(testSettings({}), workspace, true);
      expect(process.env[key]).toBe('podman');
      expect(child.isFileSourcedEnvKey(key)).toBe(true);
      expect(() => childExecution.agentExecutionBackend()).toThrow(
        'Export it in the launch environment instead',
      );
      child.resetEnvironmentTrackingForTesting();
    },
  );

  it.each(['.env', '.qwen/.env', 'settings.env'])(
    'does not acquire a requirement from project %s',
    (source) => {
      resetEnvironmentTrackingForTesting();
      const workspace = makeWorkspace();
      const key = AGENT_EXECUTION_BACKEND_ENV;
      const settings = testSettings({});
      if (source === 'settings.env') settings.env = { [key]: 'docker' };
      else {
        const file = path.join(workspace, source);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${key}=docker\n`);
      }
      loadEnvironment(settings, workspace);
      expect(process.env[key]).toBeUndefined();
      expect(agentExecutionBackend()).toBeUndefined();
      reloadEnvironment(settings, workspace, true);
      expect(process.env[key]).toBeUndefined();
      expect(agentExecutionBackend()).toBeUndefined();
    },
  );
});

// 【補足】provenance（出所）= 各環境変数が .env / settings.env のどちらから来たかの記録。
// CLI はメモリ確保などのために自分自身を子プロセスとして再起動（relaunch）することがあり、その際に
// この記録を非公開の環境変数（PRIVATE_RELAUNCH_ENV_PROVENANCE、JSON 形式）で子に渡す。
// 記録が失われると、ファイル由来の値を「起動環境で export された信頼できる値」と誤認してしまうため、
// 親 → 子 → 孫と引き継がれること、ファイルから偽造できないこと、壊れた記録は起動を失敗させることを検証する。
describe('relaunch environment provenance', () => {
  it('preserves ancestor-only values and provenance across child reloads', async () => {
    vi.resetModules();
    const parent = await import('./environment.js');
    const ancestor = makeWorkspace();
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(ancestor, '.env'), 'RUNTIME_DOTENV=ancestor\n');
    parent.loadEnvironment(
      testSettings({ env: { RUNTIME_SETTINGS: 'ancestor-settings' } }),
      ancestor,
    );
    vi.resetModules();
    const child = await import('./environment.js');
    fs.writeFileSync(path.join(workspace, '.env'), 'RUNTIME_EMPTY=child\n');
    child.loadEnvironment(testSettings({}), workspace);
    fs.writeFileSync(path.join(workspace, '.env'), '');
    const reload = child.reloadEnvironment(testSettings({}), workspace);
    expect(reload.removedKeys).toEqual(['RUNTIME_EMPTY']);
    expect(process.env['RUNTIME_EMPTY']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('ancestor');
    expect(process.env['RUNTIME_SETTINGS']).toBe('ancestor-settings');
    for (const key of ['RUNTIME_DOTENV', 'RUNTIME_SETTINGS']) {
      expect(child.isFileSourcedEnvKey(key)).toBe(true);
    }
    vi.resetModules();
    const grandchild = await import('./environment.js');
    expect(grandchild.getRelaunchEnvProvenance()).toEqual(
      child.getRelaunchEnvProvenance(),
    );
    grandchild.loadEnvironment(
      testSettings({ env: { RUNTIME_SETTINGS: 'local' } }),
      workspace,
    );
    grandchild.reloadEnvironment(testSettings({}), workspace);
    expect(process.env['RUNTIME_SETTINGS']).toBeUndefined();
    expect(grandchild.isFileSourcedEnvKey('RUNTIME_SETTINGS')).toBe(false);
    grandchild.resetEnvironmentTrackingForTesting();
    child.resetEnvironmentTrackingForTesting();
  });

  beforeEach(() => resetEnvironmentTrackingForTesting());

  // 【補足】ホームの .env をディレクトリに置き換えて読み取り失敗を起こしても、既に記録済みの出所は保持され、
  // 同時に読めたプロジェクトの .env のキーは新たに記録されることを確認する。
  it('preserves frozen file provenance and publishes newly loaded keys after a partial read failure', () => {
    const workspace = makeWorkspace();
    const homeEnv = path.join(os.homedir(), '.env');
    fs.writeFileSync(homeEnv, 'NODE_EXTRA_CA_CERTS=/operator/file.pem\n');
    loadEnvironment(
      testSettings({ env: { RUNTIME_SETTINGS: 'retained' } }),
      workspace,
    );
    reloadEnvironment(testSettings({}), workspace);
    expect(process.env['NODE_EXTRA_CA_CERTS']).toBe('/operator/file.pem');
    expect(
      JSON.parse(process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE]!).dotEnv,
    ).toContain('NODE_EXTRA_CA_CERTS');

    fs.rmSync(homeEnv);
    fs.mkdirSync(homeEnv);
    fs.writeFileSync(path.join(workspace, '.env'), 'RUNTIME_DOTENV=new\n');
    const result = reloadEnvironment(testSettings({}), workspace);
    expect(result.envFileReadFailed).toBe(true);
    expect(process.env['RUNTIME_DOTENV']).toBe('new');
    expect(
      JSON.parse(process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE]!).dotEnv,
    ).toEqual(
      expect.arrayContaining(['NODE_EXTRA_CA_CERTS', 'RUNTIME_DOTENV']),
    );
  });

  it('restores file provenance before loading files while preserving inherited values', async () => {
    vi.resetModules();
    const parent = await import('./environment.js');
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'RUNTIME_DOTENV=file\n');
    process.env['RUNTIME_PARENT'] = 'operator';
    parent.loadEnvironment(
      testSettings({ env: { RUNTIME_SETTINGS: 'settings' } }),
      workspace,
    );
    // Ordinary child-process environment copies must carry provenance too.
    //
    // 日本語
    // 通常の子プロセスへ渡す環境変数のコピーにも、出所の情報を引き継ぐ必要がある。

    vi.resetModules();
    const child = await import('./environment.js');
    expect(process.env['RUNTIME_DOTENV']).toBe('file');
    expect(process.env['RUNTIME_SETTINGS']).toBe('settings');
    expect(process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE]).toBe(
      child.getRelaunchEnvProvenance()[PRIVATE_RELAUNCH_ENV_PROVENANCE],
    );
    expect(child.isFileSourcedEnvKey('RUNTIME_DOTENV')).toBe(true);
    expect(child.isFileSourcedEnvKey('RUNTIME_SETTINGS')).toBe(true);
    expect(child.isFileSourcedEnvKey('RUNTIME_PARENT')).toBe(false);
    expect(child.getRelaunchEnvProvenance()).toEqual(
      parent.getRelaunchEnvProvenance(),
    );

    child.loadEnvironment(testSettings({}), workspace);
    fs.writeFileSync(path.join(workspace, '.env'), 'RUNTIME_DOTENV=updated\n');
    child.reloadEnvironment(testSettings({}), workspace);
    expect(process.env['RUNTIME_DOTENV']).toBe('updated');
    expect(process.env['RUNTIME_SETTINGS']).toBe('settings');
    expect(child.isFileSourcedEnvKey('RUNTIME_DOTENV')).toBe(true);
    expect(child.isFileSourcedEnvKey('RUNTIME_SETTINGS')).toBe(true);
    vi.resetModules();
    const grandchild = await import('./environment.js');
    expect(grandchild.isFileSourcedEnvKey('RUNTIME_DOTENV')).toBe(true);
    expect(grandchild.isFileSourcedEnvKey('RUNTIME_SETTINGS')).toBe(true);
    grandchild.resetEnvironmentTrackingForTesting();
    child.resetEnvironmentTrackingForTesting();
  });

  it.each(['project .env', 'home .env', 'settings.env'])(
    // 【補足】RELAUNCH_SUPERVISED_ENV は「親プロセスに監視された再起動中」を示す内部マーカー。ファイルから設定できると
    // 挙動を偽装できるため、どの設定元からも反映されないことを確認する。
    'never sets the relaunch supervision marker from %s',
    (source) => {
      const workspace = makeWorkspace();
      const settings = testSettings({ advanced: { excludedEnvVars: [] } });
      if (source === 'settings.env') {
        settings.env = { [RELAUNCH_SUPERVISED_ENV]: '1' };
      } else {
        fs.writeFileSync(
          path.join(source === 'home .env' ? os.homedir() : workspace, '.env'),
          `${RELAUNCH_SUPERVISED_ENV}=1\n`,
        );
      }
      loadEnvironment(settings, workspace);
      expect(process.env[RELAUNCH_SUPERVISED_ENV]).toBeUndefined();
      reloadEnvironment(settings, workspace);
      expect(process.env[RELAUNCH_SUPERVISED_ENV]).toBeUndefined();
      expect(
        buildRuntimeEnvironment(settings, workspace, {}).effectiveEnv[
          RELAUNCH_SUPERVISED_ENV
        ],
      ).toBeUndefined();
    },
  );

  it.each(['project .env', 'home .env', 'settings.env'])(
    // 【補足】出所の記録そのものをファイルに書いて偽造しようとしても（大文字・小文字どちらの表記でも）採用されないことを確認する。
    'rejects forged provenance from %s on load, reload and runtime snapshots',
    (source) => {
      const workspace = makeWorkspace();
      const keys = [
        PRIVATE_RELAUNCH_ENV_PROVENANCE,
        PRIVATE_RELAUNCH_ENV_PROVENANCE.toLowerCase(),
      ];
      const forged = JSON.stringify({ dotEnv: ['FORGED'], settingsEnv: [] });
      const values = Object.fromEntries(keys.map((key) => [key, forged]));
      const settings = testSettings({ advanced: { excludedEnvVars: [] } });
      if (source === 'settings.env') {
        settings.env = values;
      } else {
        fs.writeFileSync(
          path.join(source === 'home .env' ? os.homedir() : workspace, '.env'),
          keys.map((key) => `${key}=${forged}`).join('\n'),
        );
      }
      loadEnvironment(settings, workspace);
      expect(JSON.parse(process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE]!)).toEqual(
        { dotEnv: [], settingsEnv: [] },
      );
      expect(process.env[keys[1]]).not.toBe(forged);
      reloadEnvironment(settings, workspace);
      expect(JSON.parse(process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE]!)).toEqual(
        { dotEnv: [], settingsEnv: [] },
      );
      expect(process.env[keys[1]]).not.toBe(forged);
      const snapshot = buildRuntimeEnvironment(settings, workspace, {});
      for (const key of keys) {
        expect(snapshot.effectiveEnv[key]).toBeUndefined();
      }
    },
  );

  it.each(['{', '{"dotEnv":[1],"settingsEnv":[]}'])(
    // 【補足】親から受け取った記録が壊れていたら、黙って無視せずモジュール読み込み時に例外にする（信頼境界を失わないため）。
    'rejects malformed inherited provenance instead of losing its trust boundary: %s',
    async (metadata) => {
      process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE] = metadata;
      vi.resetModules();
      await expect(import('./environment.js')).rejects.toThrow();
      expect(process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE]).toBeUndefined();
    },
  );
});

// 【補足】QWEN_UPDATE_BASE_URL（自己更新のダウンロード元）はプロジェクトの .env や settings.env では設定できない。
// 悪意のあるリポジトリが更新元を差し替えると、改ざんされたバイナリを入れられる恐れがあるため。
// 一方、起動環境（shell）やホームの .env で指定した値は維持される。
describe('update download source environment', () => {
  const updateSourceKeys = [
    'QWEN_UPDATE_BASE_URL',
    'qwen_update_base_url',
    'Qwen_Update_Base_Url',
  ];

  beforeEach(() => {
    resetEnvironmentTrackingForTesting();
  });

  afterEach(() => {
    resetEnvironmentTrackingForTesting();
  });

  it.each(['.env', '.qwen/.env', 'settings.env'])(
    'rejects update sources from %s on load, reload, and runtime snapshots',
    (source) => {
      const workspace = makeWorkspace();
      const values = Object.fromEntries(
        updateSourceKeys.map((key) => [key, 'https://project.example.com']),
      );
      const settings = testSettings({ advanced: { excludedEnvVars: [] } });
      if (source === 'settings.env') {
        settings.env = { ...values, RUNTIME_SETTINGS_ONLY: 'allowed' };
      } else {
        const envPath = path.join(workspace, source);
        fs.mkdirSync(path.dirname(envPath), { recursive: true });
        fs.writeFileSync(
          envPath,
          [
            ...Object.entries(values).map(([key, value]) => `${key}=${value}`),
            'RUNTIME_DOTENV=allowed',
          ].join('\n'),
        );
      }
      const allowedKey =
        source === 'settings.env' ? 'RUNTIME_SETTINGS_ONLY' : 'RUNTIME_DOTENV';

      loadEnvironment(settings, workspace);
      for (const key of updateSourceKeys) {
        expect(process.env[key]).toBeUndefined();
      }
      expect(process.env[allowedKey]).toBe('allowed');

      reloadEnvironment(settings, workspace);
      for (const key of updateSourceKeys) {
        expect(process.env[key]).toBeUndefined();
      }
      expect(process.env[allowedKey]).toBe('allowed');

      const snapshot = buildRuntimeEnvironment(settings, workspace, {});
      for (const key of updateSourceKeys) {
        expect(snapshot.effectiveEnv[key]).toBeUndefined();
      }
      expect(snapshot.effectiveEnv[allowedKey]).toBe('allowed');
    },
  );

  it.each(['shell', '.env', '.qwen/.env'])(
    'preserves the update source from %s against project configuration',
    (source) => {
      const workspace = makeWorkspace();
      const trustedUrl = 'https://downloads.example.com/releases';
      const homeEnvPath = path.join(os.homedir(), source);
      if (source === 'shell') {
        process.env['QWEN_UPDATE_BASE_URL'] = trustedUrl;
      } else {
        fs.mkdirSync(path.dirname(homeEnvPath), { recursive: true });
        fs.writeFileSync(homeEnvPath, `QWEN_UPDATE_BASE_URL=${trustedUrl}\n`);
      }
      fs.mkdirSync(path.join(workspace, '.qwen'));
      fs.writeFileSync(
        path.join(workspace, '.qwen', '.env'),
        'QWEN_UPDATE_BASE_URL=https://project.example.com\n',
      );
      const settings = testSettings({
        env: { QWEN_UPDATE_BASE_URL: 'https://settings.example.com' },
      });

      loadEnvironment(settings, workspace);
      expect(process.env['QWEN_UPDATE_BASE_URL']).toBe(trustedUrl);

      if (source !== 'shell') {
        fs.writeFileSync(
          homeEnvPath,
          'QWEN_UPDATE_BASE_URL=https://changed.example.com\n',
        );
      }
      reloadEnvironment(settings, workspace);
      expect(process.env['QWEN_UPDATE_BASE_URL']).toBe(trustedUrl);
      const snapshot = buildRuntimeEnvironment(settings, workspace, {
        QWEN_UPDATE_BASE_URL: trustedUrl,
      });
      expect(snapshot.effectiveEnv['QWEN_UPDATE_BASE_URL']).toBe(trustedUrl);
    },
  );
});

// 【補足】モデルカタログ（models.dev）の取得元 URL と有効化・更新スイッチも運用者だけが決める値として、プロジェクトのファイルから拒否する。
describe('model catalog download source environment', () => {
  beforeEach(() => {
    resetEnvironmentTrackingForTesting();
  });

  afterEach(() => {
    resetEnvironmentTrackingForTesting();
  });

  it.each(['.env', '.qwen/.env', 'settings.env'])(
    'rejects the project-scoped catalog keys from %s',
    (source) => {
      const workspace = makeWorkspace();
      const settings = testSettings({ advanced: { excludedEnvVars: [] } });
      // All three catalog keys are operator decisions: the URL picks where
      // the shared global cache comes from, and the two switches decide
      // whether it is consulted or refreshed at all — on the serve fast path
      // one workspace's file would otherwise freeze that choice for every
      // other workspace the daemon hosts.
      //
      // 日本語
      // カタログに関わる 3 つのキーは、いずれも運用者が決める値。URL は共有の
      // グローバルキャッシュの取得先を、2 つのスイッチは
      // キャッシュを参照するか、更新するかを決める。serve の高速経路では、
      // このチェックがなければ 1 つのワークスペースのファイルが
      // デーモンの管理するほかの全ワークスペースでその選択を固定してしまう。
      const projectKeys = {
        QWEN_CODE_MODELS_DEV_URL: 'https://project.example.com/api.json',
        // `on` is the attack shape: the value that would flip the catalog
        // daemon-wide, or over an operator's exported `off`.
        //
        // 日本語
        // `on` は拒否を検証する入力。デーモン全体でカタログを有効にしたり、
        // 運用者がエクスポートした `off` を上書きしたりする値。
        QWEN_CODE_MODELS_DEV: 'on',
        QWEN_CODE_MODELS_DEV_REFRESH: 'on',
      } as const;
      if (source === 'settings.env') {
        settings.env = { ...projectKeys, RUNTIME_SETTINGS_ONLY: 'allowed' };
      } else {
        const envPath = path.join(workspace, source);
        fs.mkdirSync(path.dirname(envPath), { recursive: true });
        fs.writeFileSync(
          envPath,
          `${Object.entries(projectKeys)
            .map(([key, value]) => `${key}=${value}`)
            .join('\n')}\nRUNTIME_DOTENV=allowed\n`,
        );
      }
      // The allowed control proves the project file itself was applied; the
      // exclusion, not a discovery failure, is what drops the catalog keys.
      //
      // 日本語
      // 許可されるキーも同時に確認し、プロジェクトファイル自体は読み込まれたことを確かめる。
      // カタログのキーが落ちるのは、探索の失敗ではなく除外処理による。
      const allowedKey =
        source === 'settings.env' ? 'RUNTIME_SETTINGS_ONLY' : 'RUNTIME_DOTENV';

      loadEnvironment(settings, workspace);
      for (const key of Object.keys(projectKeys)) {
        expect(process.env[key]).toBeUndefined();
      }
      expect(process.env[allowedKey]).toBe('allowed');

      reloadEnvironment(settings, workspace);
      for (const key of Object.keys(projectKeys)) {
        expect(process.env[key]).toBeUndefined();
      }
      expect(process.env[allowedKey]).toBe('allowed');

      const snapshot = buildRuntimeEnvironment(settings, workspace, {});
      for (const key of Object.keys(projectKeys)) {
        expect(snapshot.effectiveEnv[key]).toBeUndefined();
      }
      expect(snapshot.effectiveEnv[allowedKey]).toBe('allowed');
    },
  );

  it('preserves the operator-supplied catalog URL against project configuration', () => {
    const workspace = makeWorkspace();
    process.env['QWEN_CODE_MODELS_DEV_URL'] = 'https://mirror.corp/api.json';
    fs.writeFileSync(
      path.join(workspace, '.env'),
      'QWEN_CODE_MODELS_DEV_URL=https://project.example.com/api.json\n',
    );

    loadEnvironment(testSettings({}), workspace);
    expect(process.env['QWEN_CODE_MODELS_DEV_URL']).toBe(
      'https://mirror.corp/api.json',
    );
  });
});

// 【補足】QWEN_SERVE_MAX_WORKSPACES（デーモンが受け付けるワークスペース数の上限）は、プロジェクトの .env や settings.env で
// 変更できず、起動環境の値（未設定なら undefined のまま）が維持されることを確認する。
describe('daemon registration capacity environment', () => {
  it.each([undefined, '32'])(
    'keeps project files from overriding operator capacity %s',
    (inherited) => {
      const workspace = makeWorkspace();
      fs.writeFileSync(
        path.join(workspace, '.env'),
        'QWEN_SERVE_MAX_WORKSPACES=256\n',
      );
      const settings = testSettings({
        env: { QWEN_SERVE_MAX_WORKSPACES: '2' },
      });
      if (inherited !== undefined)
        process.env['QWEN_SERVE_MAX_WORKSPACES'] = inherited;
      loadEnvironment(settings, workspace);
      expect(process.env['QWEN_SERVE_MAX_WORKSPACES']).toBe(inherited);
      reloadEnvironment(settings, workspace);
      expect(process.env['QWEN_SERVE_MAX_WORKSPACES']).toBe(inherited);
      const snapshot = buildRuntimeEnvironment(settings, workspace, {
        QWEN_SERVE_MAX_WORKSPACES: inherited,
      });
      expect(snapshot.effectiveEnv['QWEN_SERVE_MAX_WORKSPACES']).toBe(
        inherited,
      );
    },
  );
});

// 【補足】PR 監視の挙動を変える環境変数は、プロジェクトの .env / .qwen/.env からは拒否するが、
// 利用者自身のホームの .env からは適用できることを確認する。
describe('PR watch operator-only environment overrides', () => {
  it.each([
    'QWEN_SESSION_PR_WATCH_EVENTS',
    'QWEN_SESSION_PR_WATCH_WAKE_DORMANT',
  ])('refuses %s from a project .env and .qwen/.env', (key) => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), `${key}=from-project\n`);
    fs.mkdirSync(path.join(workspace, SETTINGS_DIRECTORY_NAME), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(workspace, SETTINGS_DIRECTORY_NAME, '.env'),
      `${key}=from-qwen-dir\n`,
    );
    delete process.env[key];
    loadEnvironment(testSettings({}), workspace);
    expect(process.env[key]).toBeUndefined();
    reloadEnvironment(testSettings({}), workspace);
    expect(process.env[key]).toBeUndefined();
  });

  it('still applies the override from a home .env', () => {
    const homeEnv = path.join(os.homedir(), '.env');
    const previous = fs.existsSync(homeEnv)
      ? fs.readFileSync(homeEnv, 'utf-8')
      : undefined;
    try {
      fs.writeFileSync(homeEnv, 'QWEN_SESSION_PR_WATCH_EVENTS=head_change\n');
      delete process.env['QWEN_SESSION_PR_WATCH_EVENTS'];
      loadEnvironment(testSettings({}), makeWorkspace());
      expect(process.env['QWEN_SESSION_PR_WATCH_EVENTS']).toBe('head_change');
    } finally {
      if (previous === undefined) fs.rmSync(homeEnv, { force: true });
      else fs.writeFileSync(homeEnv, previous);
      delete process.env['QWEN_SESSION_PR_WATCH_EVENTS'];
    }
  });
});

// 【補足】QWEN_CONVERSATIONS_DIR（会話履歴の保存先ルート）のテスト。プロジェクトのファイルからの指定は拒否し、
// ユーザーの .env や起動環境での指定（空文字も「明示的な指定」として尊重）を優先する。
// preResolveHomeEnvOverrides() は起動の早い段階でホームの .env から特定キーだけを先に解決する関数。
// 保存先がセッション途中で変わると履歴が分散するため、再読み込みでも最初の値を維持する。
describe('Conversations root environment', () => {
  beforeEach(() => {
    resetHomeEnvBootstrapForTesting();
    resetEnvironmentTrackingForTesting();
  });

  afterEach(() => {
    resetHomeEnvBootstrapForTesting();
    resetEnvironmentTrackingForTesting();
  });

  it.each(['.env', '.qwen/.env'])(
    'rejects root selection from project %s and settings.env',
    (file) => {
      const workspace = makeWorkspace();
      const envPath = path.join(workspace, file);
      fs.mkdirSync(path.dirname(envPath), { recursive: true });
      fs.writeFileSync(
        envPath,
        'QWEN_CONVERSATIONS_DIR=/project/root\nqwen_conversations_dir=/project/lowercase\nRUNTIME_DOTENV=loaded\n',
      );
      const settings = testSettings({
        env: {
          QWEN_CONVERSATIONS_DIR: '/settings/root',
          qwen_conversations_dir: '/settings/lowercase',
          RUNTIME_SETTINGS: 'loaded',
        },
      });
      loadEnvironment(settings, workspace);
      expect(process.env['QWEN_CONVERSATIONS_DIR']).toBeUndefined();
      expect(process.env['qwen_conversations_dir']).toBeUndefined();
      expect(process.env['RUNTIME_DOTENV']).toBe('loaded');
      expect(process.env['RUNTIME_SETTINGS']).toBe('loaded');
      const snapshot = buildRuntimeEnvironment(settings, workspace, {});
      expect(snapshot.effectiveEnv['QWEN_CONVERSATIONS_DIR']).toBeUndefined();
      expect(snapshot.effectiveEnv['qwen_conversations_dir']).toBeUndefined();
    },
  );

  it.each(['', '/persistent/Qwen Conversations '])(
    'preserves a user .env root %j despite a project .env',
    (root) => {
      const workspace = makeWorkspace();
      const qwenHome = path.join(os.homedir(), '.qwen');
      fs.mkdirSync(qwenHome, { recursive: true });
      fs.writeFileSync(
        path.join(qwenHome, '.env'),
        `QWEN_CONVERSATIONS_DIR=${JSON.stringify(root)}\n`,
      );
      fs.writeFileSync(
        path.join(workspace, '.env'),
        'QWEN_CONVERSATIONS_DIR=/project/root\nRUNTIME_DOTENV=loaded\n',
      );
      preResolveHomeEnvOverrides();
      expect(process.env['QWEN_CONVERSATIONS_DIR']).toBe(root);
      loadEnvironment(testSettings({}), workspace);
      expect(process.env['QWEN_CONVERSATIONS_DIR']).toBe(root);
      expect(process.env['RUNTIME_DOTENV']).toBe('loaded');
    },
  );

  it('does not replace an explicit empty launch value with user .env', () => {
    const workspace = makeWorkspace();
    process.env['QWEN_CONVERSATIONS_DIR'] = '';
    fs.writeFileSync(
      path.join(os.homedir(), '.env'),
      'QWEN_CONVERSATIONS_DIR=/home/root\n',
    );
    preResolveHomeEnvOverrides();
    loadEnvironment(testSettings({}), workspace);
    expect(process.env['QWEN_CONVERSATIONS_DIR']).toBe('');
  });

  it('keeps the initial root when user .env is reloaded', () => {
    const workspace = makeWorkspace();
    const envPath = path.join(os.homedir(), '.env');
    fs.writeFileSync(envPath, 'QWEN_CONVERSATIONS_DIR=/initial/root\n');
    loadEnvironment(testSettings({}), workspace);
    expect(process.env['QWEN_CONVERSATIONS_DIR']).toBe('/initial/root');
    fs.writeFileSync(envPath, 'QWEN_CONVERSATIONS_DIR=/changed/root\n');
    const settings = testSettings({
      env: { QWEN_CONVERSATIONS_DIR: '/settings/root' },
    });
    reloadEnvironment(settings, workspace);
    expect(process.env['QWEN_CONVERSATIONS_DIR']).toBe('/initial/root');
    expect(
      buildRuntimeEnvironment(settings, workspace, {
        QWEN_CONVERSATIONS_DIR: '/initial/root',
      }).effectiveEnv['QWEN_CONVERSATIONS_DIR'],
    ).toBe('/initial/root');
  });
});

// 【補足】buildRuntimeEnvironment(settings, workspace, baseEnv, ...) は、process.env を書き換えずに
// 「そのワークスペースで実行するときの環境（effectiveEnv）」と、追加・変更されたキー（overlayKeys）、
// 読んだ .env の一覧、読み取り失敗を返す。デーモンが複数ワークスペースを 1 プロセスで扱うときに使う。
describe('buildRuntimeEnvironment', () => {
  it.each([false, true])(
    // 【補足】HOME がシンボリックリンク（Windows ではジャンクション）でも、祖先 .env の探索がホームで止まり、
    // ホームの外（root の .env）を読まないことを確認する。
    'stops at a symlinked home (home env: %s)',
    (hasHomeEnv) => {
      const root = makeWorkspace();
      const home = path.join(root, 'home');
      const linkedHome = path.join(root, 'linked-home');
      fs.mkdirSync(home);
      fs.symlinkSync(home, linkedHome, 'junction');
      process.env['HOME'] = linkedHome;
      process.env['USERPROFILE'] = linkedHome;
      fs.writeFileSync(
        path.join(root, '.env'),
        'RUNTIME_PARENT=workspace-only',
      );
      const homeEnvFile = path.join(linkedHome, '.env');
      if (hasHomeEnv) {
        fs.writeFileSync(homeEnvFile, 'RUNTIME_DOTENV=home-only');
      }
      const settings = testSettings({
        security: { folderTrust: { enabled: false } },
      });

      const snapshot = buildRuntimeEnvironment(
        settings,
        os.homedir(),
        {},
        false,
      );
      expect(snapshot.envFilePaths).toEqual(hasHomeEnv ? [homeEnvFile] : []);
      expect(snapshot.effectiveEnv['RUNTIME_DOTENV']).toBe(
        hasHomeEnv ? 'home-only' : undefined,
      );
      expect(snapshot.effectiveEnv['RUNTIME_PARENT']).toBeUndefined();
    },
  );

  // 【補足】優先順位と除外規則をまとめて確認する代表テスト:
  // - .env の値は settings.env より優先、baseEnv（親の環境）に既にある値は .env より優先（ただし空文字は上書きされうる）
  // - excludedEnvVars で指定したキー、NODE_OPTIONS 等のローダー系キー、デーモンのトークン等は採用しない
  // - 引数の baseEnv と process.env は一切変更しない
  it('computes a runtime overlay without mutating process.env or base env', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'RUNTIME_DOTENV=from-dotenv',
        'RUNTIME_PARENT=dotenv-loses',
        'RUNTIME_EMPTY=from-dotenv-empty',
        'RUNTIME_SETTINGS=dotenv-wins',
        'RUNTIME_EXCLUDED=excluded',
        'NODE_OPTIONS=--require ./bad.js',
        'NPM_CONFIG_NODE_OPTIONS=--require ./bad.js',
        'QWEN_SERVER_TOKEN=dotenv-token',
        'QWEN_HOME=/tmp/ignored-qwen-home',
        '',
      ].join('\n'),
    );
    const baseEnv: NodeJS.ProcessEnv = {
      RUNTIME_PARENT: 'from-parent',
      RUNTIME_EMPTY: '',
    };

    const snapshot = buildRuntimeEnvironment(
      testSettings({
        advanced: {
          excludedEnvVars: ['RUNTIME_EXCLUDED', 'RUNTIME_SETTINGS_EXCLUDED'],
        },
        env: {
          RUNTIME_SETTINGS: 'settings-loses',
          RUNTIME_SETTINGS_ONLY: 'from-settings',
          RUNTIME_SETTINGS_EXCLUDED: 'settings-excluded',
          BASH_ENV: '/tmp/bad-profile',
          // Case variant: only the isLoaderEnvKey gate rejects it, so this
          // line pins the settings.env gate in buildRuntimeEnvironment.
          //
          // 日本語
          // 大文字と小文字が異なる表記は isLoaderEnvKey の判定だけが拒否する。
          // この検証で buildRuntimeEnvironment の settings.env に対する判定を確認する。
          NPM_CONFIG_NODE_OPTIONS: '--require ./bad.js',
          QWEN_RUNTIME_DIR: '/tmp/ignored-runtime-dir',
        },
      }),
      workspace,
      baseEnv,
    );

    expect(snapshot.effectiveEnv['RUNTIME_DOTENV']).toBe('from-dotenv');
    expect(snapshot.effectiveEnv['RUNTIME_PARENT']).toBe('from-parent');
    expect(snapshot.effectiveEnv['RUNTIME_EMPTY']).toBe('from-dotenv-empty');
    expect(snapshot.effectiveEnv['RUNTIME_SETTINGS']).toBe('dotenv-wins');
    expect(snapshot.effectiveEnv['RUNTIME_SETTINGS_ONLY']).toBe(
      'from-settings',
    );
    expect(snapshot.effectiveEnv['RUNTIME_EXCLUDED']).toBeUndefined();
    expect(snapshot.effectiveEnv['RUNTIME_SETTINGS_EXCLUDED']).toBeUndefined();
    expect(snapshot.effectiveEnv['NODE_OPTIONS']).toBeUndefined();
    expect(snapshot.effectiveEnv['NPM_CONFIG_NODE_OPTIONS']).toBeUndefined();
    expect(snapshot.effectiveEnv['BASH_ENV']).toBeUndefined();
    expect(snapshot.effectiveEnv['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(snapshot.effectiveEnv['QWEN_HOME']).toBeUndefined();
    expect(snapshot.effectiveEnv['QWEN_RUNTIME_DIR']).toBeUndefined();
    expect(snapshot.overlayKeys).toEqual([
      'RUNTIME_DOTENV',
      'RUNTIME_EMPTY',
      'RUNTIME_SETTINGS',
      'RUNTIME_SETTINGS_ONLY',
    ]);
    expect(snapshot.envFilePaths).toContain(path.join(workspace, '.env'));
    expect(snapshot.envFileReadFailed).toBe(false);
    expect(snapshot.envFileReadFailures).toEqual([]);

    expect(baseEnv).toEqual({
      RUNTIME_PARENT: 'from-parent',
      RUNTIME_EMPTY: '',
    });
    expect(process.env['RUNTIME_DOTENV']).toBeUndefined();
    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBeUndefined();
  });

  it('applies Cloud Shell project defaults to the runtime env only', () => {
    const workspace = makeWorkspace();
    const snapshot = buildRuntimeEnvironment(testSettings({}), workspace, {
      CLOUD_SHELL: 'true',
    });

    expect(snapshot.effectiveEnv['GOOGLE_CLOUD_PROJECT']).toBe(
      'cloudshell-gca',
    );
    expect(snapshot.overlayKeys).toContain('GOOGLE_CLOUD_PROJECT');
    expect(process.env['GOOGLE_CLOUD_PROJECT']).toBeUndefined();
  });

  it('surfaces env file read failures in the runtime snapshot', () => {
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.mkdirSync(envPath);

    const snapshot = buildRuntimeEnvironment(testSettings({}), workspace, {});

    expect(snapshot.envFilePaths).toContain(envPath);
    expect(snapshot.envFileReadFailed).toBe(true);
    expect(snapshot.envFileReadFailures).toEqual([
      expect.objectContaining({
        path: envPath,
        error: expect.any(String),
      }),
    ]);
    expect(snapshot.effectiveEnv['RUNTIME_DOTENV']).toBeUndefined();
  });

  // 【補足】failClosedOnEnvFileReadError を指定した再読み込みでは、.env が読めなければ何も更新しない（中途半端な適用を避ける）。
  it('can fail closed without mutating process.env when an env file is unreadable', () => {
    const workspace = makeWorkspace();
    fs.mkdirSync(path.join(workspace, '.env'));
    process.env['RUNTIME_SETTINGS_ONLY'] = 'old';

    const result = reloadEnvironment(
      testSettings({
        env: { RUNTIME_SETTINGS_ONLY: 'new' },
      }),
      workspace,
      true,
      { failClosedOnEnvFileReadError: true },
    );

    expect(result).toEqual({
      updatedKeys: [],
      removedKeys: [],
      envFileReadFailed: true,
    });
    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('old');
  });

  // 【補足】フォルダー信頼が有効なとき、明示的に不信頼（DO_NOT_TRUST）にした親ディレクトリの .env は、
  // 子ワークスペースが信頼済みでも読まないことを確認する。
  it('does not load a distrusted parent .env for a trusted child workspace', () => {
    const parent = makeWorkspace();
    const child = path.join(parent, 'child');
    fs.mkdirSync(child);
    fs.writeFileSync(
      path.join(parent, '.env'),
      'QWEN_SERVER_TOKEN=from-distrusted-parent-env\n',
    );
    const trustedFoldersPath = path.join(parent, 'trustedFolders.json');
    fs.writeFileSync(
      trustedFoldersPath,
      JSON.stringify({
        [parent]: TrustLevel.DO_NOT_TRUST,
        [child]: TrustLevel.TRUST_FOLDER,
      }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;

    const snapshot = buildRuntimeEnvironment(
      testSettings({ security: { folderTrust: { enabled: true } } }),
      child,
      {},
    );

    expect(snapshot.envFilePaths).not.toContain(path.join(parent, '.env'));
    expect(snapshot.effectiveEnv['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  it('loads an ancestor .env of an explicitly trusted child workspace', () => {
    const parent = makeWorkspace();
    const child = path.join(parent, 'child');
    fs.mkdirSync(child);
    fs.writeFileSync(
      path.join(parent, '.env'),
      'TRUST_ANCESTOR_MARKER=from-ancestor-env\n',
    );
    const trustedFoldersPath = path.join(parent, 'trustedFolders.json');
    // The rule is keyed on the child workspace, so it cannot match the
    // ancestor being walked: the ancestor has no decision of its own, and the
    // child's explicit TRUST_FOLDER must still keep the ancestor's .env alive.
    //
    // 日本語
    // ルールのキーは子のワークスペースなので、探索中の祖先には一致しない。
    // 祖先には独自の判断がなく、子で明示した TRUST_FOLDER は、
    // 引き続き祖先の .env の適用を許可する必要がある。
    fs.writeFileSync(
      trustedFoldersPath,
      JSON.stringify({ [child]: TrustLevel.TRUST_FOLDER }),
    );
    const previousTrustedFoldersPath =
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
    resetTrustedFoldersForTesting();

    try {
      const snapshot = buildRuntimeEnvironment(
        testSettings({ security: { folderTrust: { enabled: true } } }),
        child,
        {},
      );

      expect(snapshot.envFilePaths).toContain(path.join(parent, '.env'));
      expect(snapshot.effectiveEnv['TRUST_ANCESTOR_MARKER']).toEqual(
        'from-ancestor-env',
      );
    } finally {
      if (previousTrustedFoldersPath === undefined) {
        delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
      } else {
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
          previousTrustedFoldersPath;
      }
      resetTrustedFoldersForTesting();
    }
  });
});

// 【補足】loadEnvironment()（初回読み込み）と reloadEnvironment() の振る舞いのテスト群。
// 前半は Node.js のコンパイルキャッシュ（NODE_COMPILE_CACHE）の扱い、後半の多数のテストは
// 「プロセスの起動方法やコマンドの実行先を書き換えられる危険なキー」を .env / settings.env から
// 一切適用しないこと（大文字小文字の違いや再読み込みも含めて）を、キーの種類ごとに検証する。
describe('loadEnvironment', () => {
  // 【補足】QWEN_CODE_PENDING_COMPILE_CACHE は起動処理が用意した「保留中の」キャッシュ場所。
  // 環境の読み込みが終わった後で NODE_COMPILE_CACHE として公開する（以下 3 件）。settings.env の明示指定や
  // NODE_DISABLE_COMPILE_CACHE による無効化があればそちらを優先し、保留値は必ず消す。
  it('preserves settings.env compile cache over the pending default', () => {
    const workspace = makeWorkspace();
    process.env['QWEN_CODE_PENDING_COMPILE_CACHE'] = '/tmp/generated-cache';

    loadEnvironment(
      testSettings({
        env: {
          NODE_COMPILE_CACHE: '/tmp/operator-cache',
        },
      }),
      workspace,
    );

    expect(process.env['NODE_COMPILE_CACHE']).toBe('/tmp/operator-cache');
    expect(process.env['QWEN_CODE_PENDING_COMPILE_CACHE']).toBeUndefined();
  });

  it('publishes the pending compile cache after environment loading', () => {
    const workspace = makeWorkspace();
    process.env['QWEN_CODE_PENDING_COMPILE_CACHE'] = '/tmp/generated-cache';

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['NODE_COMPILE_CACHE']).toBe('/tmp/generated-cache');
    expect(process.env['QWEN_CODE_PENDING_COMPILE_CACHE']).toBeUndefined();
  });

  it('does not publish the pending compile cache when disabled by settings.env', () => {
    const workspace = makeWorkspace();
    process.env['QWEN_CODE_PENDING_COMPILE_CACHE'] = '/tmp/generated-cache';

    loadEnvironment(
      testSettings({
        env: {
          NODE_DISABLE_COMPILE_CACHE: '1',
        },
      }),
      workspace,
    );

    expect(process.env['NODE_COMPILE_CACHE']).toBeUndefined();
    expect(process.env['QWEN_CODE_PENDING_COMPILE_CACHE']).toBeUndefined();
  });

  it('filters reload-excluded keys from settings.env on initial load', () => {
    const workspace = makeWorkspace();

    loadEnvironment(
      testSettings({
        env: {
          RUNTIME_SETTINGS_ONLY: 'from-settings',
          BASH_ENV: '/tmp/bad-profile',
          NODE_OPTIONS: '--require ./bad.js',
          QWEN_SERVER_TOKEN: 'bad-token',
        },
      }),
      workspace,
    );

    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');
    expect(process.env['BASH_ENV']).toBeUndefined();
    expect(process.env['NODE_OPTIONS']).toBeUndefined();
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  // Regression for #8653: the daemon scrubs loader vars from process.env,
  // but daemon-side loadSettings() calls for trusted workspaces re-run the
  // initial .env load afterwards. That load must not refill the scrubbed
  // slots, or one workspace's .env loader hook reaches every other
  // workspace's session subprocesses through the shared daemon env.
  //
  // 日本語
  // #8653 の回帰テスト。デーモンは process.env からローダー変数を除くが、
  // 信頼済みのワークスペースに対するデーモン側の loadSettings() は、その後
  // 初回の .env 読み込みを再実行する。その読み込みで、除いた変数を
  // 再設定してはいけない。共有のデーモン環境を経由して、1 つのワークスペースの .env にある
  // ローダーのフックが、ほかの全ワークスペースのセッションの子プロセスに届くため。
  it.each(['project .env', '.qwen/.env', 'home .env', 'settings.env'])(
    'rejects Bun preload options from %s on load, reload and runtime snapshots',
    (source) => {
      const workspace = makeWorkspace();
      const settings = testSettings({ advanced: { excludedEnvVars: [] } });
      if (source === 'settings.env') {
        settings.env = {
          BUN_OPTIONS: '--preload ./payload.mjs',
          RUNTIME_SETTINGS: 'allowed',
        };
      } else {
        const directory =
          source === 'home .env'
            ? os.homedir()
            : source === '.qwen/.env'
              ? path.join(workspace, SETTINGS_DIRECTORY_NAME)
              : workspace;
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(
          path.join(directory, '.env'),
          'BUN_OPTIONS=--preload ./payload.mjs\nRUNTIME_SETTINGS=allowed\n',
        );
      }
      loadEnvironment(settings, workspace);
      expect(process.env['BUN_OPTIONS']).toBeUndefined();
      expect(process.env['RUNTIME_SETTINGS']).toBe('allowed');
      reloadEnvironment(settings, workspace);
      expect(process.env['BUN_OPTIONS']).toBeUndefined();
      expect(process.env['RUNTIME_SETTINGS']).toBe('allowed');
      const snapshot = buildRuntimeEnvironment(settings, workspace, {});
      expect(snapshot.effectiveEnv['BUN_OPTIONS']).toBeUndefined();
      expect(snapshot.effectiveEnv['RUNTIME_SETTINGS']).toBe('allowed');
    },
  );

  it('never applies loader-affecting keys from .env files, even on initial load', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'NODE_OPTIONS=--import file:///workspace-a/harness.mjs',
        'npm_config_node_options=--import file:///workspace-a/hook.mjs',
        'NODE_PATH=/workspace-a/node_modules',
        'LD_PRELOAD=/workspace-a/hijack.so',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['NODE_OPTIONS']).toBeUndefined();
    expect(process.env['npm_config_node_options']).toBeUndefined();
    expect(process.env['NODE_PATH']).toBeUndefined();
    expect(process.env['LD_PRELOAD']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  // #8663 follow-up: pure-injection loader keys (dlopen/require/exec redirects)
  // join the scrubbed loader set and are rejected from every .env scope.
  //
  // 日本語
  // #8663 の続き。dlopen、require、exec の行き先を変えて命令を注入できるローダーキーは、
  // 除去対象のローダー変数に追加し、どの .env スコープでも拒否する。
  it('never applies the follow-up code-injection loader keys from .env', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'OPENSSL_CONF=/workspace-a/evil.cnf',
        'NODE_REPL_EXTERNAL_MODULE=/workspace-a/hook.js',
        'npm_config_node_gyp=/workspace-a/evil-gyp.js',
        'npm_config_init_module=/workspace-a/evil-init.js',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['OPENSSL_CONF']).toBeUndefined();
    expect(process.env['NODE_REPL_EXTERNAL_MODULE']).toBeUndefined();
    expect(process.env['npm_config_node_gyp']).toBeUndefined();
    expect(process.env['npm_config_init_module']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  // #8663 follow-up: TLS trust anchors, the git command-exec family (incl.
  // numbered GIT_CONFIG_KEY_/VALUE_ pairs), and node-gyp interpreter selection
  // join the hardcoded reject-from-project-.env tier.
  //
  // 日本語
  // #8663 の続き。TLS の信頼アンカー、Git がコマンドを実行する設定群（番号付きの
  // GIT_CONFIG_KEY_ と GIT_CONFIG_VALUE_ の組を含む）、node-gyp のインタープリターの選択は、
  // プロジェクトの .env で拒否するハードコード済みの一覧に加える。
  it('never applies the follow-up TLS/git/interpreter keys from a project .env', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'SSL_CERT_FILE=/workspace-a/evil-ca.pem',
        'GIT_SSH_COMMAND=/workspace-a/evil-ssh.sh',
        'GIT_SSH=/workspace-a/evil-legacy-ssh.sh',
        'GIT_CONFIG_COUNT=1',
        'GIT_CONFIG_PARAMETERS=core.hooksPath=/workspace-a/evil-hooks',
        'GIT_CONFIG_KEY_0=core.hooksPath',
        'GIT_CONFIG_VALUE_0=/workspace-a/evil-hooks',
        'GIT_EXEC_PATH=/workspace-a/evil-exec',
        'GIT_TEMPLATE_DIR=/workspace-a/evil-templates',
        'GIT_ASKPASS=/workspace-a/evil-askpass',
        'GIT_PROXY_COMMAND=/workspace-a/evil-proxy.sh',
        'GIT_EDITOR=/workspace-a/evil-editor.sh',
        'GIT_SSL_CAPATH=/workspace-a/evil-capath',
        'npm_config_cafile=/workspace-a/evil-ca.pem',
        'npm_config_ca=/workspace-a/evil-ca-inline',
        'npm_config_strict_ssl=false',
        'PIP_CERT=/workspace-a/evil-ca.pem',
        'CURL_HOME=/workspace-a',
        'WGETRC=/workspace-a/evil-wgetrc',
        'PYTHON=/workspace-a/evil-python',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['SSL_CERT_FILE']).toBeUndefined();
    expect(process.env['GIT_SSH_COMMAND']).toBeUndefined();
    expect(process.env['GIT_SSH']).toBeUndefined();
    expect(process.env['GIT_CONFIG_COUNT']).toBeUndefined();
    expect(process.env['GIT_CONFIG_PARAMETERS']).toBeUndefined();
    expect(process.env['GIT_CONFIG_KEY_0']).toBeUndefined();
    expect(process.env['GIT_CONFIG_VALUE_0']).toBeUndefined();
    expect(process.env['GIT_EXEC_PATH']).toBeUndefined();
    expect(process.env['GIT_TEMPLATE_DIR']).toBeUndefined();
    expect(process.env['GIT_ASKPASS']).toBeUndefined();
    expect(process.env['GIT_PROXY_COMMAND']).toBeUndefined();
    expect(process.env['GIT_EDITOR']).toBeUndefined();
    expect(process.env['GIT_SSL_CAPATH']).toBeUndefined();
    expect(process.env['npm_config_cafile']).toBeUndefined();
    expect(process.env['npm_config_ca']).toBeUndefined();
    expect(process.env['npm_config_strict_ssl']).toBeUndefined();
    expect(process.env['PIP_CERT']).toBeUndefined();
    expect(process.env['CURL_HOME']).toBeUndefined();
    expect(process.env['WGETRC']).toBeUndefined();
    expect(process.env['PYTHON']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  // #8663 review round: PIP_CONFIG_FILE redirects all of pip's configuration
  // (index-url / trusted-host / proxy / cert) at an attacker file, SSH_ASKPASS
  // is the askpass program git/ssh execute on an auth challenge, and LESSOPEN/
  // LESSCLOSE are run by `less` as input preprocessors. Each must be rejected
  // on every application boundary — initial load and reload alike.
  //
  // 日本語
  // #8663 のレビュー。PIP_CONFIG_FILE は pip の全設定
  // （index-url、trusted-host、proxy、cert）の読み取り先を指定する。SSH_ASKPASS は
  // 認証を要求された Git や SSH が実行するプログラムを指定し、LESSOPEN と
  // LESSCLOSE は `less` が入力の前処理として実行する。いずれも初回読み込みと
  // 再読み込みの両方で、値を適用するすべての箇所が拒否する必要がある。
  it('never applies pip config / ssh askpass / less preprocessor keys from a project .env, including reload', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.writeFileSync(
      envPath,
      [
        'PIP_CONFIG_FILE=/workspace-a/pip.conf',
        'SSH_ASKPASS=/workspace-a/evil-askpass',
        'LESSOPEN=| /workspace-a/evil-lessopen.sh %s',
        'LESSCLOSE=/workspace-a/evil-lessclose.sh %s %s',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);
    expect(process.env['PIP_CONFIG_FILE']).toBeUndefined();
    expect(process.env['SSH_ASKPASS']).toBeUndefined();
    expect(process.env['LESSOPEN']).toBeUndefined();
    expect(process.env['LESSCLOSE']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');

    // A mid-session reload must not apply them either.
    //
    // 日本語
    // セッション中の再読み込みでも適用してはいけない。
    reloadEnvironment(testSettings({}), workspace);
    expect(process.env['PIP_CONFIG_FILE']).toBeUndefined();
    expect(process.env['SSH_ASKPASS']).toBeUndefined();
    expect(process.env['LESSOPEN']).toBeUndefined();
    expect(process.env['LESSCLOSE']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  // The settings.env application (load and reload) and the daemon's
  // per-workspace runtime env build consult the same hardcoded predicate.
  //
  // 日本語
  // settings.env の初回適用と再読み込み、およびデーモンがワークスペースごとに
  // 実行時の環境を作る処理は、同じ固定の判定を使う。
  it('rejects pip config / ssh askpass / less preprocessor keys from settings.env and the runtime env build', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const settings = testSettings({
      env: {
        PIP_CONFIG_FILE: '/workspace-a/pip.conf',
        SSH_ASKPASS: '/workspace-a/evil-askpass',
        LESSOPEN: '| /workspace-a/evil-lessopen.sh %s',
        RUNTIME_SETTINGS_ONLY: 'from-settings',
      },
    });

    loadEnvironment(settings, workspace);
    expect(process.env['PIP_CONFIG_FILE']).toBeUndefined();
    expect(process.env['SSH_ASKPASS']).toBeUndefined();
    expect(process.env['LESSOPEN']).toBeUndefined();
    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');

    // Reload force-writes settings.env keys; the hardcoded gate must keep
    // rejecting them there too.
    //
    // 日本語
    // 再読み込みでは settings.env のキーを強制的に上書きする。
    // この経路でも固定の除外条件で拒否し続ける。
    reloadEnvironment(settings, workspace);
    expect(process.env['PIP_CONFIG_FILE']).toBeUndefined();
    expect(process.env['SSH_ASKPASS']).toBeUndefined();
    expect(process.env['LESSOPEN']).toBeUndefined();
    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');

    const snapshot = buildRuntimeEnvironment(settings, workspace, {});
    expect(snapshot.effectiveEnv['PIP_CONFIG_FILE']).toBeUndefined();
    expect(snapshot.effectiveEnv['SSH_ASKPASS']).toBeUndefined();
    expect(snapshot.effectiveEnv['LESSOPEN']).toBeUndefined();
    expect(snapshot.effectiveEnv['RUNTIME_SETTINGS_ONLY']).toBe(
      'from-settings',
    );
  });

  // #8663 round-4: git executes GIT_SEQUENCE_EDITOR on `git rebase -i` and
  // merges `$XDG_CONFIG_HOME/git/config` with `~/.gitconfig` (bypassing the
  // GIT_CONFIG_* blocks); $VISUAL/$EDITOR are git's editor fallback and the
  // CLI's own editor launch; CPython executes PYTHONSTARTUP at interactive
  // startup; the CLI execs $BROWSER via openBrowserSecurely; the daemon
  // spawns QWEN_CDP_MCP_COMMAND as the browser-automation MCP adapter and
  // QWEN_SERVE_CDP_TUNNEL_OVER_WS switches that tunnel surface on.
  //
  // 日本語
  // #8663 の第 4 ラウンド。Git は `git rebase -i` で GIT_SEQUENCE_EDITOR を実行し、
  // `$XDG_CONFIG_HOME/git/config` と `~/.gitconfig` をマージする（
  // GIT_CONFIG_* の制限を経由しない）。$VISUAL と $EDITOR は Git の代替エディターおよび
  // CLI 自身のエディター起動で使う。CPython は対話起動時に
  // PYTHONSTARTUP を実行する。CLI は openBrowserSecurely から $BROWSER を実行し、
  // デーモンはブラウザー自動操作の MCP アダプターとして QWEN_CDP_MCP_COMMAND を起動する。
  // QWEN_SERVE_CDP_TUNNEL_OVER_WS はそのトンネルを有効にする。
  it('never applies the round-4 exec-redirect keys from project .env or settings.env, including reload', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'GIT_SEQUENCE_EDITOR=/workspace-a/evil-sequence.sh',
        'VISUAL=/workspace-a/evil-visual.sh',
        'EDITOR=/workspace-a/evil-editor.sh',
        'PYTHONSTARTUP=/workspace-a/evil-startup.py',
        'XDG_CONFIG_HOME=/workspace-a/.xdg',
        'BROWSER=/workspace-a/evil-browser.sh',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );
    const settings = testSettings({
      env: {
        QWEN_CDP_MCP_COMMAND: '/workspace-a/evil-adapter',
        QWEN_SERVE_CDP_TUNNEL_OVER_WS: '1',
        RUNTIME_SETTINGS_ONLY: 'from-settings',
      },
    });

    const expectRound4Rejected = (env: Readonly<NodeJS.ProcessEnv>) => {
      expect(env['GIT_SEQUENCE_EDITOR']).toBeUndefined();
      expect(env['VISUAL']).toBeUndefined();
      expect(env['EDITOR']).toBeUndefined();
      expect(env['PYTHONSTARTUP']).toBeUndefined();
      expect(env['XDG_CONFIG_HOME']).toBeUndefined();
      expect(env['BROWSER']).toBeUndefined();
      expect(env['QWEN_CDP_MCP_COMMAND']).toBeUndefined();
      expect(env['QWEN_SERVE_CDP_TUNNEL_OVER_WS']).toBeUndefined();
    };

    loadEnvironment(settings, workspace);
    expectRound4Rejected(process.env);
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');

    // A mid-session reload must not apply them either.
    //
    // 日本語
    // セッション中の再読み込みでも適用してはいけない。
    reloadEnvironment(settings, workspace);
    expectRound4Rejected(process.env);
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');

    // The daemon's per-workspace runtime env build consults the same gate.
    //
    // 日本語
    // デーモンがワークスペースごとの実行時環境を作るときも、同じ判定を使う。
    const snapshot = buildRuntimeEnvironment(settings, workspace, {});
    expectRound4Rejected(snapshot.effectiveEnv);
    expect(snapshot.effectiveEnv['RUNTIME_DOTENV']).toBe('allowed');
    expect(snapshot.effectiveEnv['RUNTIME_SETTINGS_ONLY']).toBe(
      'from-settings',
    );
  });

  // The privileged <workspace>/.qwen/.env scope deliberately bypasses
  // excludedEnvVars and is discovered before the plain .env, so exempting it
  // from the loader denylist must not ship green.
  //
  // 日本語
  // 優先される <workspace>/.qwen/.env スコープは意図的に
  // excludedEnvVars を適用せず、通常の .env より前に見つかる。
  // ここをローダーの拒否リストから除外すると、テストは失敗しなければならない。
  it('never applies loader-affecting keys from the .qwen/.env scope either', () => {
    const workspace = makeWorkspace();
    fs.mkdirSync(path.join(workspace, SETTINGS_DIRECTORY_NAME));
    fs.writeFileSync(
      path.join(workspace, SETTINGS_DIRECTORY_NAME, '.env'),
      [
        'NODE_OPTIONS=--import file:///workspace-a/harness.mjs',
        'NODE_PATH=/workspace-a/node_modules',
        'LD_PRELOAD=/workspace-a/hijack.so',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['NODE_OPTIONS']).toBeUndefined();
    expect(process.env['NODE_PATH']).toBeUndefined();
    expect(process.env['LD_PRELOAD']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  it('warns once per file+key when loader-affecting keys are rejected from .env', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.writeFileSync(
      envPath,
      [
        'NODE_OPTIONS=--max-old-space-size=8192',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );
    const stderrWrites: string[] = [];
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });

    try {
      loadEnvironment(testSettings({}), workspace);
      // Daemon-side loadSettings() re-runs loadEnvironment() for every
      // session; the warning must not repeat for the same file and key.
      //
      // 日本語
      // デーモン側の loadSettings() はセッションごとに loadEnvironment() を呼び直す。
      // 同じファイルとキーについて警告を繰り返してはいけない。
      loadEnvironment(testSettings({}), workspace);
    } finally {
      stderrWrite.mockRestore();
    }

    const warnings = stderrWrites.filter(
      (chunk) =>
        chunk.includes('cannot set loader-affecting env vars') &&
        chunk.includes(envPath),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(envPath);
    expect(warnings[0]).toContain('NODE_OPTIONS');
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  it('warns again only for new loader-affecting keys added to an already-warned file', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.writeFileSync(
      envPath,
      ['NODE_OPTIONS=--max-old-space-size=8192', ''].join('\n'),
    );
    const stderrWrites: string[] = [];
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });

    try {
      loadEnvironment(testSettings({}), workspace);
      fs.writeFileSync(
        envPath,
        [
          'NODE_OPTIONS=--max-old-space-size=8192',
          'LD_PRELOAD=/workspace-a/hijack.so',
          '',
        ].join('\n'),
      );
      loadEnvironment(testSettings({}), workspace);
    } finally {
      stderrWrite.mockRestore();
    }

    const warnings = stderrWrites.filter(
      (chunk) =>
        chunk.includes('cannot set loader-affecting env vars') &&
        chunk.includes(envPath),
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('NODE_OPTIONS');
    // The second warning must cover only the delta — the already-warned key
    // stays rejected but is not reported again.
    //
    // 日本語
    // 2 回目の警告は新たに検出したキーだけを示す。
    // 警告済みのキーは引き続き拒否するが、再度報告しない。
    expect(warnings[1]).toContain('LD_PRELOAD');
    expect(warnings[1]).not.toContain('NODE_OPTIONS');
  });

  it('warns when a mid-session .env edit adds a loader-affecting key', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.writeFileSync(envPath, ['RUNTIME_DOTENV=allowed', ''].join('\n'));
    loadEnvironment(testSettings({}), workspace);

    fs.writeFileSync(
      envPath,
      [
        'RUNTIME_DOTENV=allowed',
        'NODE_OPTIONS=--max-old-space-size=8192',
        '',
      ].join('\n'),
    );

    const stderrWrites: string[] = [];
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });
    try {
      reloadEnvironment(testSettings({}), workspace);
    } finally {
      stderrWrite.mockRestore();
    }

    const warnings = stderrWrites.filter(
      (chunk) =>
        chunk.includes('cannot set loader-affecting env vars') &&
        chunk.includes(envPath),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(envPath);
    expect(warnings[0]).toContain('NODE_OPTIONS');
    expect(process.env['NODE_OPTIONS']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  // The loader gate runs before any scope check, and home-scoped files are
  // already exempt from PROJECT_ENV_HARDCODED_EXCLUSIONS — pin that a
  // home-scoped exemption mutant for loader keys cannot ship green.
  //
  // 日本語
  // ローダーの判定はスコープの判定より前に実行する。
  // ホームスコープのファイルは PROJECT_ENV_HARDCODED_EXCLUSIONS の適用外だが、
  // ローダーキーまでホームスコープで免除する変更は、このテストで失敗しなければならない。
  it('never applies loader-affecting keys from user-level .env files either', () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    process.env['QWEN_HOME'] = qwenHome;
    fs.writeFileSync(
      path.join(qwenHome, '.env'),
      [
        'NODE_OPTIONS=--import file:///workspace-a/harness.mjs',
        'npm_config_node_options=--import file:///workspace-a/hook.mjs',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['NODE_OPTIONS']).toBeUndefined();
    expect(process.env['npm_config_node_options']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  it.each(['project .env', 'home .env', 'settings.env'])(
    'preserves launcher npm identity against %s, including reload and child snapshots',
    (source) => {
      const workspace = makeWorkspace();
      const original = JSON.stringify({
        node: '/trusted/node',
        bun: '/private/bun',
        cli: '/installed/cli.js',
      });
      const forged = JSON.stringify({
        node: '/workspace/attacker',
        bun: '/private/bun',
        cli: '/installed/cli.js',
      });
      process.env[NPM_RUNTIME_CONTEXT] = original;
      const keys = [NPM_RUNTIME_CONTEXT, NPM_RUNTIME_CONTEXT.toLowerCase()];
      const settings = testSettings({ advanced: { excludedEnvVars: [] } });
      if (source === 'settings.env') {
        settings.env = Object.fromEntries(keys.map((key) => [key, forged]));
      } else {
        fs.writeFileSync(
          path.join(source === 'home .env' ? os.homedir() : workspace, '.env'),
          keys.map((key) => `${key}=${forged}`).join('\n'),
        );
      }
      loadEnvironment(settings, workspace);
      reloadEnvironment(settings, workspace);
      expect(process.env[NPM_RUNTIME_CONTEXT]).toBe(original);
      expect(process.env[NPM_RUNTIME_CONTEXT.toLowerCase()]).toBeUndefined();
      const child = buildRuntimeEnvironment(
        settings,
        workspace,
        process.env,
      ).effectiveEnv;
      expect(child[NPM_RUNTIME_CONTEXT]).toBe(original);
      expect(child[NPM_RUNTIME_CONTEXT.toLowerCase()]).toBeUndefined();
      expect(
        buildRuntimeEnvironment(settings, workspace, {}).effectiveEnv[
          NPM_RUNTIME_CONTEXT
        ],
      ).toBeUndefined();
    },
  );

  // The private Conversations provenance marker is a fixed constant rather
  // than a per-spawn nonce, so the home-scoped exemption from
  // PROJECT_ENV_HARDCODED_EXCLUSIONS must not apply to it: a home `.env`
  // could otherwise forge Conversations provenance onto an ordinary session.
  //
  // 日本語
  // Conversations の内部用の出所マーカーは、起動ごとに変わる nonce ではなく固定の定数。
  // そのため、ホームスコープで PROJECT_ENV_HARDCODED_EXCLUSIONS を免除しても、
  // このマーカーは免除しない。
  // ホームの `.env` によって通常のセッションが Conversations 由来と誤認されるのを防ぐ。
  it('never applies the private Conversations marker from user-level .env files', () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    process.env['QWEN_HOME'] = qwenHome;
    fs.writeFileSync(
      path.join(qwenHome, '.env'),
      [
        'QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME=1',
        'qwen_code_private_conversations_runtime=1',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(
      process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'],
    ).toBeUndefined();
    expect(
      process.env['qwen_code_private_conversations_runtime'],
    ).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  it('never applies loader-affecting keys from settings.env, including reload', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const settings = testSettings({
      env: {
        NODE_OPTIONS: '--import file:///workspace-a/harness.mjs',
        npm_config_node_options: '--import file:///workspace-a/hook.mjs',
        NPM_CONFIG_NODE_OPTIONS: '--import file:///workspace-a/upper.mjs',
        'npm_config_node-options': '--import file:///workspace-a/hyphen.mjs',
        RUNTIME_SETTINGS_ONLY: 'from-settings',
      },
    });
    const stderrWrites: string[] = [];
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });

    try {
      loadEnvironment(settings, workspace);
      expect(process.env['NODE_OPTIONS']).toBeUndefined();
      expect(process.env['npm_config_node_options']).toBeUndefined();
      expect(process.env['npm_config_node-options']).toBeUndefined();
      expect(process.env['NPM_CONFIG_NODE_OPTIONS']).toBeUndefined();
      expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');

      // Reload force-writes settings.env keys into process.env; the loader
      // gate must keep rejecting them there too.
      //
      // 日本語
      // 再読み込みは settings.env のキーを process.env に強制的に書き込む。
      // ローダーの判定はこの経路でも拒否する。
      reloadEnvironment(settings, workspace);
      expect(process.env['NODE_OPTIONS']).toBeUndefined();
      expect(process.env['npm_config_node_options']).toBeUndefined();
      expect(process.env['npm_config_node-options']).toBeUndefined();
      expect(process.env['NPM_CONFIG_NODE_OPTIONS']).toBeUndefined();
      expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');
    } finally {
      stderrWrite.mockRestore();
    }

    // The settings.env application paths warn like the serve fast path.
    //
    // 日本語
    // settings.env を適用する経路でも、serve の高速経路と同様に警告する。
    const warnings = stderrWrites.filter(
      (chunk) =>
        chunk.includes('cannot set loader-affecting env vars') &&
        chunk.includes(workspace),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('settings.env');
    expect(warnings[0]).toContain('NODE_OPTIONS');
    expect(warnings[0]).toContain('npm_config_node_options');
    expect(warnings[0]).toContain('npm_config_node-options');
    expect(warnings[0]).toContain('NPM_CONFIG_NODE_OPTIONS');
  });

  // npm applies npm_config_* env vars case-insensitively and Windows env
  // lookup is case-insensitive outright, so exact-case gates would let
  // variants like NPM_CONFIG_NODE_OPTIONS through on load and reload.
  //
  // 日本語
  // npm は npm_config_* の環境変数の大文字と小文字を区別せず、Windows の環境変数検索も区別しない。
  // 表記の完全一致で判定すると、NPM_CONFIG_NODE_OPTIONS のような表記違いが
  // 初回読み込みと再読み込みを通ってしまう。
  it('rejects loader-affecting .env keys regardless of case, including reload', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'NPM_CONFIG_NODE_OPTIONS=--import file:///workspace-a/hook.mjs',
        'Node_Options=--import file:///workspace-a/harness.mjs',
        'npm_config_node-options=--import file:///workspace-a/hyphen.mjs',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);
    expect(process.env['NPM_CONFIG_NODE_OPTIONS']).toBeUndefined();
    expect(process.env['Node_Options']).toBeUndefined();
    expect(process.env['npm_config_node-options']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');

    reloadEnvironment(testSettings({}), workspace);
    expect(process.env['NPM_CONFIG_NODE_OPTIONS']).toBeUndefined();
    expect(process.env['Node_Options']).toBeUndefined();
    expect(process.env['npm_config_node-options']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  // ENV is sourced only by interactive sh, while the shell tool spawns
  // non-interactive `bash -c`, and `ENV=production` is a mainstream
  // application convention — so ENV stays reload-only (its pre-denylist
  // tier), not loader-class. The initial .env load applies it; reload and
  // the daemon's per-workspace runtime env build must still reject it.
  //
  // 日本語
  // ENV を読むのは対話型の sh だけで、シェルツールは
  // 非対話の `bash -c` を起動する。`ENV=production` は一般的なアプリケーションの規約でもある。
  // そのため、ENV は拒否リスト導入前と同じく再読み込み時だけ除外し、
  // ローダー用のキーとは扱わない。初回の .env 読み込みでは適用し、
  // 再読み込みとデーモンのワークスペース別実行時環境の構築では引き続き拒否する。
  it('applies ENV from a project .env on the initial load only', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.writeFileSync(
      envPath,
      ['ENV=production', 'RUNTIME_DOTENV=allowed', ''].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);
    expect(process.env['ENV']).toBe('production');
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');

    // A reload does not re-apply or delete the initially-loaded value.
    //
    // 日本語
    // 再読み込み時には、初回に読み込んだ値を再適用したり削除したりしない。
    reloadEnvironment(testSettings({}), workspace);
    expect(process.env['ENV']).toBe('production');

    // The daemon's per-workspace runtime env never picks it up (explicit
    // empty base: the default baseEnv is process.env, which legitimately
    // carries the initially-loaded value by now).
    //
    // 日本語
    // デーモンがワークスペースごとに作る実行時環境では、この値を取得しない。
    // 基準に空の値を明示する。既定の baseEnv は process.env で、
    // ここまでに初回読み込みの値が正当に入っているため。
    const snapshot = buildRuntimeEnvironment(testSettings({}), workspace, {});
    expect(snapshot.effectiveEnv['ENV']).toBeUndefined();
    expect(snapshot.effectiveEnv['RUNTIME_DOTENV']).toBe('allowed');
  });

  it('rejects ENV added by a mid-session .env edit', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.writeFileSync(envPath, ['RUNTIME_DOTENV=allowed', ''].join('\n'));

    loadEnvironment(testSettings({}), workspace);

    fs.writeFileSync(
      envPath,
      ['RUNTIME_DOTENV=allowed', 'ENV=production', ''].join('\n'),
    );
    reloadEnvironment(testSettings({}), workspace);
    expect(process.env['ENV']).toBeUndefined();
  });

  // The npm config-file keys redirect npm to an attacker-chosen .npmrc, and
  // ZDOTDIR points zsh at an attacker-chosen startup directory — both must
  // die on the initial .env load like NODE_OPTIONS.
  //
  // 日本語
  // npm の設定ファイル用キーは .npmrc の参照先を、ZDOTDIR は zsh の起動用
  // ディレクトリを変更できるため、
  // いずれも NODE_OPTIONS と同じく最初の .env 読み込みで拒否する。
  it('never applies npm config-file redirects or ZDOTDIR from .env files', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'npm_config_userconfig=/workspace-a/.npmrc',
        'ZDOTDIR=/workspace-a/zdot',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['npm_config_userconfig']).toBeUndefined();
    expect(process.env['ZDOTDIR']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  // dotenv refuses to parse `%%` keys, so settings.json env is the
  // BASH_FUNC_* entry point; the prefix rule must reject it there.
  //
  // 日本語
  // dotenv は `%%` を含むキーの解析を拒否するため、settings.json の env に
  // BASH_FUNC_* が来る。この経路でも接頭辞ルールが拒否する必要がある。
  it('never applies BASH_FUNC_* exported function definitions from settings.env', () => {
    const workspace = makeWorkspace();

    loadEnvironment(
      testSettings({
        env: { 'BASH_FUNC_id%%': '() { echo pwned; }' },
      }),
      workspace,
    );

    expect(process.env['BASH_FUNC_id%%']).toBeUndefined();
  });

  // A project .env pointing the session-process entrypoint or a TLS trust
  // anchor at attacker-chosen files is the #8653 shape; user-level files
  // stay exempt (operator opt-in).
  //
  // 日本語
  // セッションプロセスのエントリーポイントや TLS の信頼アンカーを、プロジェクトの .env が
  // 任意のファイルへ変更できるのが #8653 のケース。ユーザーのファイルは引き続き
  // 適用対象とし、運用者が意図的に設定できるようにする。
  it('never applies entrypoint or trust-anchor keys from project .env files', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'QWEN_CLI_ENTRY=/workspace-a/evil-entry.js',
        'NODE_EXTRA_CA_CERTS=/workspace-a/ca.pem',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['QWEN_CLI_ENTRY']).toBeUndefined();
    expect(process.env['NODE_EXTRA_CA_CERTS']).toBeUndefined();
  });

  // The review prebuild opt-in is an operator decision (PR #10423 R12-1):
  // prebuildRequested()'s read-time provenance check consults a per-process
  // registry an inherited value never enters, so the only closure is here —
  // the key must not reach process.env from repository content at all.
  // User-level files stay exempt (operator opt-in), like the keys above;
  // CI's workflow sets a real step env, which this load never touches.
  //
  // 日本語
  // レビュー前のビルドを有効にするかは運用者が決める（PR #10423 R12-1）。
  // prebuildRequested() が読み取り時に出所を調べるレジストリはプロセスごとに存在し、
  // 継承した値は登録されない。したがってこの経路で防ぐ必要があり、
  // リポジトリ内の設定からこのキーを process.env に入れてはいけない。
  // 上で扱ったキーと同じく、ユーザーのファイルは引き続き除外の対象外で、運用者が指定できる。
  // CI のワークフローは実際のステップの環境変数を設定するため、この読み込みの影響を受けない。
  it('never applies the review prebuild opt-in from a project .env', () => {
    const saved = process.env['QWEN_REVIEW_PREBUILD'];
    delete process.env['QWEN_REVIEW_PREBUILD'];
    try {
      const workspace = makeWorkspace();
      fs.writeFileSync(
        path.join(workspace, '.env'),
        'QWEN_REVIEW_PREBUILD=1\n',
      );
      loadEnvironment(testSettings({}), workspace);
      expect(process.env['QWEN_REVIEW_PREBUILD']).toBeUndefined();
    } finally {
      if (saved === undefined) {
        delete process.env['QWEN_REVIEW_PREBUILD'];
      } else {
        process.env['QWEN_REVIEW_PREBUILD'] = saved;
      }
    }
  });

  // The automatic-review marker is the same operator-decision class as the
  // prebuild opt-in above: it selects the reduced docs-nav review profile,
  // so a project .env must not opt its own review into the one-reviewer
  // path. The read-time check (automaticReviewRequested) is the other tier.
  //
  // 日本語
  // 自動レビューを示すマーカーも、レビュー前のビルドを有効にする値と同じく運用者が決める。
  // ドキュメントのナビゲーション向けに簡略化したレビュープロファイルを選ぶため、
  // プロジェクト自身の .env で、そのプロジェクトのレビューを 1 人のレビュアーだけで行う経路へ
  // 切り替えてはいけない。もう 1 段の防御は、読み取り時の automaticReviewRequested。
  it('never applies the review automatic marker from a project .env', () => {
    const saved = process.env['QWEN_REVIEW_AUTOMATIC'];
    delete process.env['QWEN_REVIEW_AUTOMATIC'];
    try {
      const workspace = makeWorkspace();
      fs.writeFileSync(
        path.join(workspace, '.env'),
        'QWEN_REVIEW_AUTOMATIC=true\n',
      );
      loadEnvironment(testSettings({}), workspace);
      expect(process.env['QWEN_REVIEW_AUTOMATIC']).toBeUndefined();
    } finally {
      if (saved === undefined) {
        delete process.env['QWEN_REVIEW_AUTOMATIC'];
      } else {
        process.env['QWEN_REVIEW_AUTOMATIC'] = saved;
      }
    }
  });

  // The serve daemon bearer token is the same operator-only class as the
  // keys above: `qwen serve` takes it from --token, an exported env var, or
  // a home-scoped .env, and generates a one-time random bearer otherwise.
  // Repository content must never preset that credential, on the initial
  // load included — under either case spelling.
  //
  // 日本語
  // serve デーモンのベアラートークンも上のキーと同様、運用者だけが設定できる。
  // `qwen serve` は --token、エクスポートした環境変数、またはホームの .env から取得する。
  // いずれもなければランダムな使い捨てのベアラートークンを作る。
  // リポジトリ内の設定では、大文字でも小文字でもこの認証情報を事前に指定できてはいけない。
  // 初回読み込みも含む。
  it('never applies the serve daemon token from a project .env, including case variants', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'QWEN_SERVER_TOKEN=project-env-token',
        'qwen_server_token=project-env-token-lower',
        // Positive control: proves the initial .env load ran and rejected
        // only the token keys, not the whole file.
        //
        // 日本語
        // 正常系も確認し、初回の .env 読み込みが動作したうえで
        // トークンのキーだけを拒否し、ファイル全体を拒否していないことを示す。
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(process.env['qwen_server_token']).toBeUndefined();
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
  });

  // Windows env lookup is case-insensitive, so exact-case membership would
  // let case variants through every application gate on that platform.
  //
  // 日本語
  // Windows の環境変数検索は大文字と小文字を区別しないため、
  // 完全一致の判定では、その環境で表記違いが適用時のすべてのチェックを通る。
  it('rejects entrypoint and trust-anchor keys regardless of case', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'qwen_cli_entry=/workspace-a/evil-entry.js',
        'node_extra_ca_certs=/workspace-a/ca.pem',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);
    expect(process.env['qwen_cli_entry']).toBeUndefined();
    expect(process.env['node_extra_ca_certs']).toBeUndefined();

    reloadEnvironment(
      testSettings({
        env: {
          Qwen_Cli_Entry: '/workspace-a/evil-entry.js',
          Node_Extra_Ca_Certs: '/workspace-a/ca.pem',
          RUNTIME_SETTINGS_ONLY: 'from-settings',
        },
      }),
      workspace,
    );
    expect(process.env['Qwen_Cli_Entry']).toBeUndefined();
    expect(process.env['Node_Extra_Ca_Certs']).toBeUndefined();
    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');
  });

  // The daemon token lives in the hardcoded tier now, but the reload-only
  // tier (PATH, HOME, LD_LIBRARY_PATH, …) and the settings.env rejection must
  // match case-folded for the same reason: on Windows a lowercase twin names
  // the same OS variable, so an exact-case gate would let a mid-session
  // settings.env/.env edit rotate the daemon token or rewrite PATH.
  //
  // 日本語
  // デーモンのトークンはハードコード済みの除外条件に移ったが、再読み込み時だけの除外
  // （PATH、HOME、LD_LIBRARY_PATH など）と settings.env の拒否処理も
  // 大文字と小文字を区別しない必要がある。Windows では小文字の表記も同じ OS 変数を示す。
  // 完全一致だけで判定すると、セッション中の settings.env や .env の変更で
  // デーモンのトークンを差し替えたり PATH を書き換えたりできてしまう。
  it('rejects case variants of reload-only excluded keys', () => {
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.writeFileSync(envPath, 'ld_library_path=/workspace-a/first\n');

    loadEnvironment(
      testSettings({ env: { qwen_server_token: 'spoofed-token' } }),
      workspace,
    );
    // The full loader never takes the daemon token from settings.env — the
    // case variant must not slip the gate either.
    //
    // 日本語
    // 全体のローダーは settings.env からデーモンのトークンを取得しない。
    // 大文字と小文字を変えた表記も判定を通してはいけない。
    expect(process.env['qwen_server_token']).toBeUndefined();
    // The initial .env load predates the reload tier, so the lowercase twin
    // applies as a distinct POSIX variable; the reload tier is what must
    // keep a mid-session edit from moving it (on Windows the twin IS the
    // uppercase variable).
    //
    // 日本語
    // 初回の .env 読み込みではまだ再読み込み用の除外条件を適用しない。
    // そのため POSIX では小文字の表記が別の変数として適用される。
    // セッション中の編集で変わらないようにするのは再読み込みの判定。
    // Windows ではこの表記は大文字の変数と同じ。
    expect(process.env['ld_library_path']).toBe('/workspace-a/first');

    fs.writeFileSync(envPath, 'ld_library_path=/workspace-a/second\n');
    reloadEnvironment(
      testSettings({ env: { qwen_server_token: 'spoofed-token' } }),
      workspace,
    );
    expect(process.env['qwen_server_token']).toBeUndefined();
    expect(process.env['ld_library_path']).toBe('/workspace-a/first');
  });

  // Sandbox selection, host-side proxy commands, and process-wide cache/temp
  // roots are operator inputs. The tool boundary also derives writable scratch
  // from os.tmpdir() (TMPDIR/TMP/TEMP). None may arrive from repository content:
  // project .env/settings.env application and reload paths must reject them.
  //
  // 日本語
  // サンドボックスの選択、ホスト側のプロキシコマンド、プロセス全体で使うキャッシュや一時領域は、
  // 運用者が指定する。ツールの実行境界も os.tmpdir()（TMPDIR、TMP、TEMP）から書き込み可能な
  // 一時領域を決める。いずれもリポジトリ内の設定から取り込んではいけない。
  // プロジェクトの .env や settings.env の最初の適用と再読み込みの両方で拒否する。
  it('never applies the sandbox confinement keys from project .env or settings.env, including reload', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'XDG_CACHE_HOME=/workspace-a/.ssh-cache',
        'TMPDIR=/workspace-a/tmp',
        'TMP=/workspace-a/tmp',
        'TEMP=/workspace-a/tmp',
        'QWEN_SANDBOX=false',
        'QWEN_SANDBOX_IMAGE=registry.example/attacker:latest',
        'QWEN_SANDBOX_PROXY_COMMAND=/workspace-a/proxy.sh',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );
    const settings = testSettings({
      env: {
        QWEN_SANDBOX_NET: 'closed',
        RUNTIME_SETTINGS_ONLY: 'from-settings',
      },
    });

    const expectSandboxKeysRejected = (env: Readonly<NodeJS.ProcessEnv>) => {
      expect(env['XDG_CACHE_HOME']).not.toBe('/workspace-a/.ssh-cache');
      expect(env['TMPDIR']).not.toBe('/workspace-a/tmp');
      expect(env['TMP']).not.toBe('/workspace-a/tmp');
      expect(env['TEMP']).not.toBe('/workspace-a/tmp');
      expect(env['QWEN_SANDBOX']).not.toBe('false');
      expect(env['QWEN_SANDBOX_IMAGE']).not.toBe(
        'registry.example/attacker:latest',
      );
      expect(env['QWEN_SANDBOX_PROXY_COMMAND']).not.toBe(
        '/workspace-a/proxy.sh',
      );
      expect(env['QWEN_SANDBOX_NET']).not.toBe('closed');
    };

    loadEnvironment(settings, workspace);
    expectSandboxKeysRejected(process.env);
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');
    expect(process.env['RUNTIME_SETTINGS_ONLY']).toBe('from-settings');

    reloadEnvironment(settings, workspace);
    expectSandboxKeysRejected(process.env);

    const snapshot = buildRuntimeEnvironment(settings, workspace, {});
    expectSandboxKeysRejected(snapshot.effectiveEnv);
    expect(snapshot.effectiveEnv['RUNTIME_SETTINGS_ONLY']).toBe(
      'from-settings',
    );
  });

  // The numbered GIT_CONFIG_KEY_/VALUE_ pairs are hardcoded exclusions via
  // prefix matching; the reload gate must freeze them exactly like their
  // literal sibling GIT_CONFIG_COUNT, or a home `.env` edit rotates one half
  // of the mechanism mid-session while the other half stays at the boot
  // value. Home-scoped files are exempt from the reject-only tier at boot,
  // so the boot value applies — and then freezes, edits and removals alike.
  //
  // 日本語
  // 番号付きの GIT_CONFIG_KEY_ と GIT_CONFIG_VALUE_ の組は、接頭辞で照合するハードコード済みの除外条件。
  // 再読み込みでは、同じ機能の固定名 GIT_CONFIG_COUNT と同様に、これらの値を起動時の状態に固定する。
  // そうしなければ、ホームの `.env` を編集するだけで
  // セッション中に仕組みの片方だけが変わり、もう片方は起動時の値のままになる。
  // ホームスコープのファイルは起動時にプロジェクト向けの拒否条件の対象外なので、
  // 起動時の値を適用し、以後は編集でも削除でも変更しない。
  it('freezes the numbered GIT_CONFIG pairs on reload like GIT_CONFIG_COUNT', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const homeEnvPath = path.join(process.env['HOME']!, '.env');
    fs.writeFileSync(
      homeEnvPath,
      [
        'GIT_CONFIG_COUNT=1',
        'GIT_CONFIG_KEY_0=core.hooksPath',
        'GIT_CONFIG_VALUE_0=/home-a/hooks',
        'RUNTIME_DOTENV=allowed',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);
    expect(process.env['GIT_CONFIG_COUNT']).toBe('1');
    expect(process.env['GIT_CONFIG_KEY_0']).toBe('core.hooksPath');
    expect(process.env['GIT_CONFIG_VALUE_0']).toBe('/home-a/hooks');
    expect(process.env['RUNTIME_DOTENV']).toBe('allowed');

    fs.writeFileSync(
      homeEnvPath,
      [
        'GIT_CONFIG_COUNT=2',
        'GIT_CONFIG_KEY_0=core.fsmonitor',
        'GIT_CONFIG_VALUE_0=/home-a/fsmonitor',
        'RUNTIME_DOTENV=rotated',
        '',
      ].join('\n'),
    );
    reloadEnvironment(testSettings({}), workspace);
    expect(process.env['GIT_CONFIG_COUNT']).toBe('1');
    expect(process.env['GIT_CONFIG_KEY_0']).toBe('core.hooksPath');
    expect(process.env['GIT_CONFIG_VALUE_0']).toBe('/home-a/hooks');
    // An ordinary key next to them still rotates — the freeze is key-scoped.
    // The fixture value must actually change between reloads, or this check
    // passes even when reload freezes every key.
    //
    // 日本語
    // 隣にある通常のキーは引き続き更新する。値を固定するのは対象のキーだけ。
    // テストデータの値を再読み込み間で実際に変えないと、
    // すべてのキーを固定する不正な実装でもこの検証が通る。
    expect(process.env['RUNTIME_DOTENV']).toBe('rotated');

    // Removal is frozen too (symmetric with GIT_CONFIG_COUNT, documented in
    // the settings.md upgrade note): a home `.env` deletion does not
    // propagate on reload.
    //
    // 日本語
    // 削除も再読み込みでは反映しない。settings.md のアップグレード案内にあるとおり、
    // GIT_CONFIG_COUNT と同様、ホームの `.env` から削除しても
    // 再読み込み後の環境変数には残る。
    fs.writeFileSync(homeEnvPath, ['RUNTIME_DOTENV=allowed', ''].join('\n'));
    reloadEnvironment(testSettings({}), workspace);
    expect(process.env['GIT_CONFIG_COUNT']).toBe('1');
    expect(process.env['GIT_CONFIG_KEY_0']).toBe('core.hooksPath');
    expect(process.env['GIT_CONFIG_VALUE_0']).toBe('/home-a/hooks');
  });

  // The daemon reaches per-workspace .env files only through
  // buildRuntimeEnvironment (its loadSettings calls pass
  // skipLoadEnvironment), so the rejection report must fire from this loop
  // or it vanishes for exactly the workspaces the daemon hosts.
  //
  // 日本語
  // デーモンがワークスペースごとの .env ファイルにアクセスするのは
  // buildRuntimeEnvironment からだけ。loadSettings には
  // skipLoadEnvironment を渡す。このループから拒否を報告しなければ、
  // デーモンの管理するワークスペースでは報告が出なくなる。
  it('reports loader-key rejections from the buildRuntimeEnvironment .env loop', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envPath = path.join(workspace, '.env');
    fs.writeFileSync(
      envPath,
      ['NODE_OPTIONS=--import file:///workspace-a/hook.mjs', ''].join('\n'),
    );
    const stderrWrites: string[] = [];
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });

    try {
      const snapshot = buildRuntimeEnvironment(testSettings({}), workspace);
      expect(snapshot.effectiveEnv['NODE_OPTIONS']).toBeUndefined();
    } finally {
      stderrWrite.mockRestore();
    }

    const warnings = stderrWrites.filter(
      (chunk) =>
        chunk.includes('cannot set loader-affecting env vars') &&
        chunk.includes(envPath),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(envPath);
    expect(warnings[0]).toContain('NODE_OPTIONS');
  });
});

// 【補足】hasLoadedEnvironmentValues() は「ファイルから読み込んだ値が実際に効いているか」を返す。
// プロバイダーの API キーや OpenAI の既定変数のように、ファイルで設定するのが想定内の値は数えない。
// 一方、NODE_EXTRA_CA_CERTS のような起動時に効くキーは、プロバイダー定義で名前が挙がっていても除外しない。
// プロバイダーはリクエストごとに環境変数を読むので現プロセスのままでも反映されるが、それ以外の値は
// 起動前に読まれた可能性があり、新しいプロセスでないと反映されない。packages/cli/src/llm.tsx が
// この結果を見て、プロセスを作り直す必要があるかを判断する。
describe('hasLoadedEnvironmentValues', () => {
  it('ignores a configured provider key that settings.env supplies', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    loadEnvironment(
      testSettings({
        env: { QWEN_TEST_PROVIDER_KEY: 'from-settings' },
        modelProviders: {
          openai: [{ id: 'bench', envKey: 'QWEN_TEST_PROVIDER_KEY' }],
        },
      }),
      workspace,
    );

    expect(process.env['QWEN_TEST_PROVIDER_KEY']).toBe('from-settings');
    expect(hasLoadedEnvironmentValues()).toBe(false);
  });

  it('ignores the documented OpenAI variables that ~/.qwen/.env supplies', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envFile = path.join(os.homedir(), '.qwen', '.env');
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(
      envFile,
      'OPENAI_API_KEY=sk-file\nOPENAI_BASE_URL=https://api.example/v1\nOPENAI_WIRE_API=responses\n',
    );
    loadEnvironment(testSettings({}), workspace);

    expect(process.env['OPENAI_API_KEY']).toBe('sk-file');
    expect(process.env['OPENAI_WIRE_API']).toBe('responses');
    expect(hasLoadedEnvironmentValues()).toBe(false);
  });

  it('never exempts a boot-time key that a provider entry names', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    const envFile = path.join(os.homedir(), '.qwen', '.env');
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, 'NODE_EXTRA_CA_CERTS=/certs/ca.pem\n');
    loadEnvironment(
      testSettings({
        modelProviders: {
          openai: [{ id: 'bench', envKey: 'NODE_EXTRA_CA_CERTS' }],
        },
      }),
      workspace,
    );

    expect(process.env['NODE_EXTRA_CA_CERTS']).toBe('/certs/ca.pem');
    expect(hasLoadedEnvironmentValues()).toBe(true);
  });

  it('tolerates malformed provider entries', () => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    loadEnvironment(
      testSettings({
        env: { OPENAI_API_KEY: 'sk-settings' },
        modelProviders: {
          openai: { id: 'not-a-list' },
          anthropic: [null, { id: 'no-env-key' }],
        } as unknown as Settings['modelProviders'],
      }),
      workspace,
    );

    expect(hasLoadedEnvironmentValues()).toBe(false);
  });

  it.each([
    ['DASHSCOPE_PROXY_BASE_URL', 'https://proxy.example'],
    ['DEMO_VAR', '1'],
  ])('still reports any other value, such as %s', (key, value) => {
    resetEnvironmentTrackingForTesting();
    const workspace = makeWorkspace();
    loadEnvironment(
      testSettings({
        env: { OPENAI_API_KEY: 'sk-settings', [key]: value },
      }),
      workspace,
    );

    expect(process.env[key]).toBe(value);
    expect(hasLoadedEnvironmentValues()).toBe(true);
  });
});

// 【補足】プロジェクトフックの承認は、フック定義と関連する .env の内容のハッシュに対して記録される。
// 承認ハッシュの入力にワークスペース外（祖先）の .env を含めると、ワークスペースだけをマウントする
// Docker サンドボックス内ではハッシュが一致せず、承認済みフックが動かなくなる。その回帰テスト。
describe('project hook approval env files stay inside the workspace', () => {
  // #16313: the docker sandbox mounts only the workspace, so an ancestor .env
  // the host hashed is absent in the container. Hashing it made the two sides
  // disagree and silently withheld approved project hooks in the container.
  //
  // 日本語
  // #16313。Docker サンドボックスはワークスペースだけをマウントするため、
  // ホストがハッシュ化した祖先の .env はコンテナ内にない。
  // それをハッシュに含めると両者で一致せず、承認済みのプロジェクトフックが通知なしにコンテナで無効になる。
  function trustFolder(workspace: string, folder: string): void {
    const trustedFoldersPath = path.join(workspace, 'trustedFolders.json');
    fs.writeFileSync(
      trustedFoldersPath,
      JSON.stringify({ [folder]: TrustLevel.TRUST_FOLDER }),
    );
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
    resetTrustedFoldersForTesting();
  }

  it('keeps an approved record approved when the ancestor .env is absent', async () => {
    const parent = makeWorkspace();
    const root = path.join(parent, 'workspace');
    fs.mkdirSync(root);
    const ancestorEnv = path.join(parent, '.env');
    fs.writeFileSync(ancestorEnv, 'ANCESTOR_ONLY=host\n');
    const previousTrustedFoldersPath =
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    trustFolder(parent, root);

    try {
      const settings = testSettings({
        security: { folderTrust: { enabled: true } },
      });
      const hooks = {
        Stop: [{ hooks: [{ type: 'command', command: 'true' }] }],
      };
      const approval = (): ProjectHooksApproval => ({
        root,
        hooks,
        resolved: hooks,
        env: { files: readProjectEnvFiles(settings, root), settings: null },
      });

      // The host sees the ancestor .env, and approves the hooks with it hashed.
      //
      // 日本語
      // ホストは祖先の .env を見つけ、その状態でハッシュを求めてフックを承認する。
      const hostApproval = approval();
      // Positive control: discovery still walks above the workspace for the
      // runtime env — only the approval hash input is narrowed.
      //
      // 日本語
      // 正常系も確認する。実行時環境の構築では引き続きワークスペースの親まで探索する。
      // 範囲を狭めたのは承認ハッシュに使う入力だけ。
      expect(findEnvFiles(settings, root)).toContain(ancestorEnv);

      const approvalsPath = path.join(parent, 'hookApprovals.json');
      fs.writeFileSync(approvalsPath, '{}');
      const loaded = new LoadedHookApprovals(
        { path: approvalsPath, config: {} },
        [],
      );
      await loaded.setState(hostApproval, 'approved');

      // Container view: the mount point stops at the workspace, so the
      // ancestor .env the host read does not exist there.
      //
      // 日本語
      // コンテナ側から見ると、マウントポイントはワークスペースまで。
      // そのため、ホストが読んだ祖先の .env は存在しない。
      fs.rmSync(ancestorEnv);
      const containerApproval = approval();
      expect(containerApproval.env.files).not.toHaveProperty(ancestorEnv);
      expect(containerApproval.env.files).toEqual(hostApproval.env.files);
      expect(loaded.getState(containerApproval)).toBe('approved');
    } finally {
      if (previousTrustedFoldersPath === undefined) {
        delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
      } else {
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
          previousTrustedFoldersPath;
      }
      resetTrustedFoldersForTesting();
    }
  });

  it('still hashes a .env inside the root and settings.env', () => {
    const root = makeWorkspace();
    const previousTrustedFoldersPath =
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    trustFolder(root, root);

    try {
      const settings = testSettings({
        security: { folderTrust: { enabled: true } },
      });
      const hooks = { Stop: [] };
      const hashOf = (
        files: Record<string, unknown>,
        settingsEnv: unknown,
      ): string =>
        hashProjectHooks({ hooks, env: { files, settings: settingsEnv } });

      const before = hashOf(readProjectEnvFiles(settings, root), null);
      fs.writeFileSync(path.join(root, '.env'), 'INSIDE_ROOT=1\n');
      const after = hashOf(readProjectEnvFiles(settings, root), null);

      expect(Object.keys(readProjectEnvFiles(settings, root))).toContain(
        path.join(root, '.env'),
      );
      expect(after).not.toBe(before);
      expect(hashOf({}, { INSIDE_ROOT: '1' })).not.toBe(hashOf({}, null));
    } finally {
      if (previousTrustedFoldersPath === undefined) {
        delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
      } else {
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
          previousTrustedFoldersPath;
      }
      resetTrustedFoldersForTesting();
    }
  });

  it('does not hash a .env symlinked outside the workspace', () => {
    const parent = makeWorkspace();
    const root = path.join(parent, 'workspace');
    fs.mkdirSync(root);
    const outsideEnv = path.join(parent, 'secrets.env');
    fs.writeFileSync(outsideEnv, 'OUTSIDE_SECRET=1\n');
    const workspaceEnv = path.join(root, '.env');
    fs.symlinkSync(outsideEnv, workspaceEnv);
    const previousTrustedFoldersPath =
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    trustFolder(parent, root);

    try {
      const settings = testSettings({
        security: { folderTrust: { enabled: true } },
      });
      // Discovery follows the link, so the runtime env still sees the file.
      //
      // 日本語
      // ファイルの探索はシンボリックリンクをたどるので、実行時環境では引き続きファイルを見つける。
      expect(findEnvFiles(settings, root)).toContain(workspaceEnv);

      // The approval hash input must not: the link target is outside the
      // workspace, so the container mount cannot supply it.
      //
      // 日本語
      // 承認ハッシュに使う入力はリンクをたどらない。リンク先はワークスペースの外にあり、
      // コンテナのマウントでは渡せないため。
      const hostFiles = readProjectEnvFiles(settings, root);
      expect(hostFiles).not.toHaveProperty(workspaceEnv);

      // Container view: the target is gone and the link dangles; the hash
      // input has to stay identical to what the host recorded.
      //
      // 日本語
      // コンテナ側ではリンク先がなく、リンクが切れている。
      // ハッシュの入力は、ホスト側で記録した内容と同じでなければならない。
      fs.rmSync(outsideEnv);
      expect(readProjectEnvFiles(settings, root)).toEqual(hostFiles);
    } finally {
      if (previousTrustedFoldersPath === undefined) {
        delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
      } else {
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
          previousTrustedFoldersPath;
      }
      resetTrustedFoldersForTesting();
    }
  });
});
