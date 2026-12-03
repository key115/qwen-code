/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sessions モジュールの設定ルート解決（config/sessions-config.ts）のテスト。
// sessions-config.ts は自前の実装を持たず、Core の utils/paths.ts の getConfigHomeDir 等を
// 再エクスポート（re-export）しているだけなので、ここでは「sessions 経由でも Core と同じ
// ディレクトリ（既定は ~/.qwen）が返ること」「環境変数・プロセス内オーバーライドの優先順位」
// 「キャッシュ（memoize）とリセット」「表示用パス（~/... か絶対パスか）」を確認する。
// セッションの transcript（会話記録）の保存先がこのルートに依存するため、Core 側とずれると
// 記録が別ディレクトリに書かれて見つからなくなる。それを防ぐための整合性テストである。
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  ENV_CONFIG_DIR,
  ENV_CLI_HOME,
  ENV_CONFIG_DIR_NAME,
} from '../../config/brand.js';
import * as nodePath from 'node:path';
import * as os from 'node:os';
import {
  getConfigHomeDir as getCoreConfigHomeDir,
  setConfigHomeDirOverride,
} from '../../utils/paths.js';
import {
  getConfigHomeDir,
  setConfigHomeDir,
  resetConfigHomeDirCache,
  getUserConfigDisplayPath,
} from './sessions-config.js';

describe('session config root', () => {
  // 【補足】テスト間で環境変数が漏れないよう、開始時の process.env を退避して afterEach で戻す。
  // Java の System.getenv() と違い Node.js の process.env は書き換え可能なグローバルオブジェクト。
  const originalEnv = { ...process.env };

  // 【補足】各テスト前にオーバーライドと関連環境変数を消し、「何も設定されていない」状態から始める。
  beforeEach(() => {
    setConfigHomeDirOverride(undefined);
    setConfigHomeDir(undefined);
    delete process.env[ENV_CONFIG_DIR];
    delete process.env[ENV_CLI_HOME];
    delete process.env[ENV_CONFIG_DIR_NAME];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    setConfigHomeDirOverride(undefined);
    setConfigHomeDir(undefined);
  });

  // 【補足】何も設定しなければホームディレクトリ直下の .qwen を使うこと。
  // normalize('NFC') は Unicode 正規化（macOS のファイル名は NFD になりやすい）で、比較を安定させる。
  it('defaults to the entry config directory', () => {
    const dir = getConfigHomeDir();
    expect(dir).toBe(nodePath.join(os.homedir(), '.qwen').normalize('NFC'));
  });

  // 【補足】ENV_CONFIG_DIR（設定ディレクトリそのものを指す環境変数）はそのままルートとして使われ、
  // sessions 側と Core 側の両方で同じ値になることを確認する。
  it('respects the configured root as a complete path', () => {
    const root = nodePath.resolve(os.tmpdir(), 'qwen-config');
    process.env[ENV_CONFIG_DIR] = root;
    resetConfigHomeDirCache();
    expect(getConfigHomeDir()).toBe(root);
    expect(getCoreConfigHomeDir()).toBe(root);
  });

  // 【補足】ENV_CLI_HOME は「ホームディレクトリ」の代わりで、その下に .qwen が付け足されること。
  it('respects the configured home and appends the directory name', () => {
    const home = nodePath.resolve(os.tmpdir(), 'qwen-home');
    process.env[ENV_CLI_HOME] = home;
    resetConfigHomeDirCache();
    expect(getConfigHomeDir()).toBe(nodePath.join(home, '.qwen'));
    expect(getCoreConfigHomeDir()).toBe(nodePath.join(home, '.qwen'));
  });

  // 【補足】ENV_CONFIG_DIR_NAME（.qwen の代わりのディレクトリ名）はモジュール読み込み時に評価される。
  // そのため vi.resetModules() でモジュールキャッシュを捨て、動的 import で読み直してから検証する。
  it('uses the directory name configured before loading the entry', async () => {
    process.env[ENV_CONFIG_DIR_NAME] = '.qwen-custom';
    vi.resetModules();
    const sessions = await import('./sessions-config.js');
    expect(sessions.getConfigHomeDir()).toBe(
      nodePath.join(os.homedir(), '.qwen-custom').normalize('NFC'),
    );
  });

  // 【補足】setConfigHomeDir()（プロセス内オーバーライド）は環境変数より優先されること。
  it('prefers the in-process override over environment variables', () => {
    const root = nodePath.resolve(os.tmpdir(), 'override');
    process.env[ENV_CONFIG_DIR] = nodePath.resolve(os.tmpdir(), 'env');
    setConfigHomeDir(root);
    expect(getConfigHomeDir()).toBe(root);
  });

  // 【補足】一度解決したルートはキャッシュされ、環境変数を変えても resetConfigHomeDirCache() を
  // 呼ぶまで古い値が返ることを確認する（毎回ファイルシステムや環境を見に行かないための設計）。
  it('memoizes the resolved root', () => {
    const first = nodePath.resolve(os.tmpdir(), 'first');
    const second = nodePath.resolve(os.tmpdir(), 'second');
    process.env[ENV_CONFIG_DIR] = first;
    resetConfigHomeDirCache();
    expect(getConfigHomeDir()).toBe(first);

    process.env[ENV_CONFIG_DIR] = second;
    expect(getConfigHomeDir()).toBe(first);

    resetConfigHomeDirCache();
    expect(getConfigHomeDir()).toBe(second);
  });

  // 【補足】相対パスのオーバーライドはカレントディレクトリ基準で絶対パスに変換されること。
  it('resolves relative override paths to absolute', () => {
    setConfigHomeDir('relative/dir');
    expect(getConfigHomeDir()).toBe(nodePath.resolve('relative/dir'));
  });

  // 【補足】Symbol.for('cli.configHomeDirOverride') は globalThis 上の共有キー。
  // Symbol.for はプロセス内で同じ名前なら同じシンボルを返すため、別バンドル・別モジュールの
  // インスタンス（CLI 側など）が書き込んだオーバーライドもここで読めることを検証している。
  it('reads an override published under the shared CLI key', () => {
    const global = globalThis as Record<symbol, string | undefined>;
    const root = nodePath.resolve(os.tmpdir(), 'new-config-root');
    global[Symbol.for('cli.configHomeDirOverride')] = root;

    expect(getConfigHomeDir()).toBe(root);
  });

  // 【補足】ブランド（製品名）ごとに環境変数のプレフィックス（QWEN_ / EXAMPLE_ など）が
  // BRAND_ENV_PREFIX で差し替えられる仕組みの検証。各プレフィックスで:
  //   1. ${prefix}CONFIG_DIR が設定されていれば Core と sessions の両方がそれを返す。
  //   2. それを消してキャッシュをリセットすると ${prefix}CLI_HOME + ${prefix}CONFIG_DIR_NAME が使われる。
  // 選ばれていない別プレフィックスの環境変数（otherPrefix）は無視されることも同時に確かめる。
  // パスに日本語と結合文字（e + U+0301）を含め、NFC 正規化が効いているかも見ている。
  it.each(['QWEN_', 'EXAMPLE_', 'EXAMPLE_CN_'])(
    'matches Core roots with the injected %s namespace',
    async (prefix) => {
      const root = nodePath.resolve(os.tmpdir(), '配置 e\u0301', 'root');
      const home = nodePath.resolve(os.tmpdir(), '配置 e\u0301', 'home');
      vi.stubEnv('BRAND_ENV_PREFIX', prefix);
      vi.stubEnv(`${prefix}CONFIG_DIR`, root);
      vi.stubEnv(`${prefix}CLI_HOME`, home);
      vi.stubEnv(`${prefix}CONFIG_DIR_NAME`, 'team-config');
      const otherPrefix = prefix === 'EXAMPLE_' ? 'EXAMPLE_CN_' : 'EXAMPLE_';
      vi.stubEnv(`${otherPrefix}CONFIG_DIR`, nodePath.resolve(os.tmpdir(), 'unselected'));
      vi.resetModules();
      try {
        const [core, sessions] = await Promise.all([
          import('../../utils/paths.js'),
          import('./sessions-config.js'),
        ]);

        expect(core.getConfigHomeDir()).toBe(root.normalize('NFC'));
        expect(sessions.getConfigHomeDir()).toBe(root.normalize('NFC'));

        vi.stubEnv(`${prefix}CONFIG_DIR`, undefined);
        core._resetConfigHomeDirCache();
        sessions.resetConfigHomeDirCache();
        const expected = nodePath.join(home, 'team-config').normalize('NFC');
        expect(core.getConfigHomeDir()).toBe(expected);
        expect(sessions.getConfigHomeDir()).toBe(expected);
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    },
  );

  // 【補足】Core 側の setter（setConfigHomeDirOverride）と sessions 側の setter（setConfigHomeDir）を
  // どちらの順で呼んでも、両方のゲッターと globalThis の共有キーが常に同じ値に揃い、
  // undefined を渡せば既定値に戻ってキーも消えることを確認する（$name は it.each のテスト名置換）。
  it.each([
    {
      name: 'core then sessions',
      first: setConfigHomeDirOverride,
      second: setConfigHomeDir,
    },
    {
      name: 'sessions then core',
      first: setConfigHomeDir,
      second: setConfigHomeDirOverride,
    },
  ])('keeps roots and the shared key in sync across $name setters and clearing', ({ first, second }) => {
    const coreDefault = getCoreConfigHomeDir();
    const sessionDefault = getConfigHomeDir();
    const firstRoot = nodePath.resolve(os.tmpdir(), '配置 e\u0301', 'first');
    const secondRoot = nodePath.resolve(os.tmpdir(), '配置 e\u0301', 'second');
    const global = globalThis as Record<symbol, string | undefined>;
    const key = Symbol.for('cli.configHomeDirOverride');

    first(firstRoot);
    expect(getCoreConfigHomeDir()).toBe(firstRoot.normalize('NFC'));
    expect(getConfigHomeDir()).toBe(firstRoot.normalize('NFC'));
    expect(global[key]).toBe(firstRoot.normalize('NFC'));

    second(secondRoot);
    expect(getCoreConfigHomeDir()).toBe(secondRoot.normalize('NFC'));
    expect(getConfigHomeDir()).toBe(secondRoot.normalize('NFC'));
    expect(global[key]).toBe(secondRoot.normalize('NFC'));

    second(undefined);
    expect(getCoreConfigHomeDir()).toBe(coreDefault);
    expect(getConfigHomeDir()).toBe(sessionDefault);
    expect(global[key]).toBeUndefined();
  });

  // 【補足】既定ルートでは、ユーザー向け表示パスがホームを「~」に置き換えた短い形になること。
  it('renders display paths as ~/... for the default root', () => {
    expect(getUserConfigDisplayPath('projects', 'foo')).toBe(
      '~/.qwen/projects/foo',
    );
  });

  // 【補足】明示的にルートを指定した場合は「~」表記にせず絶対パスで表示すること。
  it('renders display paths as absolute for explicit roots', () => {
    const root = nodePath.resolve(os.tmpdir(), 'explicit');
    process.env[ENV_CONFIG_DIR] = root;
    resetConfigHomeDirCache();
    expect(getUserConfigDisplayPath('projects', 'foo')).toBe(
      nodePath.join(root, 'projects', 'foo'),
    );
  });

  it('renders display paths as absolute when the home is overridden', () => {
    const home = nodePath.resolve(os.tmpdir(), 'qwen-home');
    process.env[ENV_CLI_HOME] = home;
    resetConfigHomeDirCache();
    expect(getUserConfigDisplayPath('projects', 'foo')).toBe(
      nodePath.join(home, '.qwen', 'projects', 'foo'),
    );
  });

  it('renders display paths as ~/... for the configured directory name', async () => {
    process.env[ENV_CONFIG_DIR_NAME] = '.qwen-custom';
    vi.resetModules();
    const sessions = await import('./sessions-config.js');
    expect(sessions.getUserConfigDisplayPath('projects', 'foo')).toBe(
      '~/.qwen-custom/projects/foo',
    );
  });

  // 【補足】.git や node_modules、スラッシュを含む名前など危険なディレクトリ名は、
  // モジュール読み込み時点で例外になる（import が reject される）ことを確認する。
  it.each(['.git', 'node_modules', 'a/b'])(
    'rejects the unsafe directory name %s through the sessions entry',
    async (name) => {
      vi.stubEnv(ENV_CONFIG_DIR_NAME, name);
      vi.resetModules();
      await expect(import('./sessions-config.js')).rejects.toThrow(
        ENV_CONFIG_DIR_NAME,
      );
    },
  );
});
