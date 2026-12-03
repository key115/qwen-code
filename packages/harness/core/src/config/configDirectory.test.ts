/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ディレクトリ名の検証・解決処理のテスト。
//   1. resolveConfigDirectoryNames()（config/configDirectory.ts）: 環境変数で指定された
//      ディレクトリ名（例: EXAMPLE_CONFIG_DIR_NAME）を検証し、ユーザー用/プロジェクト用の名前を決める。
//   2. utils/paths.ts / config/storage.ts の各パス関数が、その名前と
//      *_CONFIG_DIR（設定ルートの完全指定）・*_CLI_HOME（ホームの差し替え）環境変数をどう組み合わせるか。
// 設定ディレクトリ名は .git や node_modules と衝突するとリポジトリを壊しかねないため、検証が厳しい。

import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveConfigDirectoryNames } from './configDirectory.js';

describe('resolveConfigDirectoryNames', () => {
  // 【補足】有効な名前（ドット有無、非 ASCII、空白入り、64 文字ちょうど）はそのまま採用され、
  // ユーザー用・プロジェクト用の両方に同じ名前が使われることを確認する。
  it.each([
    'abc',
    '.abc',
    'agents',
    '.agents',
    'abc.def',
    '目录',
    'name with spaces',
    '_',
    '-',
    '目'.repeat(64),
  ])('uses the valid configured value %j verbatim', (rawValue) => {
    expect(
      resolveConfigDirectoryNames({
        rawValue,
        envName: 'EXAMPLE_CONFIG_DIR_NAME',
        userDefault: '.qwen',
        projectDefault: '.qwen',
      }),
    ).toEqual({
      userConfigDirName: rawValue,
      projectConfigDirName: rawValue,
    });
  });

  // 【補足】Unicode 正規化（NFC）の検証。'e' + 結合アクセント（U+0301）の 2 文字を、合成済みの 'é' 1 文字に
  // まとめる。macOS のファイル名は分解形（NFD）になりやすく、正規化しないと同じ見た目でも別名扱いになる。
  it('normalizes the configured name to NFC for every directory scope', () => {
    expect(
      resolveConfigDirectoryNames({
        rawValue: 'e\u0301quipe',
        envName: 'EXAMPLE_CONFIG_DIR_NAME',
        userDefault: '.qwen',
        projectDefault: '.qwen',
      }),
    ).toEqual({
      userConfigDirName: 'équipe',
      projectConfigDirName: 'équipe',
    });
  });

  // 【補足】長さ上限（64 文字）は正規化後の文字数で判定する。正規化前は 65 文字だが正規化後は 64 文字なので通る。
  it('applies the length limit after NFC normalization', () => {
    const rawValue = `e\u0301${'a'.repeat(63)}`;

    expect(
      resolveConfigDirectoryNames({
        rawValue,
        envName: 'EXAMPLE_CONFIG_DIR_NAME',
        userDefault: '.qwen',
        projectDefault: '.qwen',
      }),
    ).toEqual({
      userConfigDirName: `é${'a'.repeat(63)}`,
      projectConfigDirName: `é${'a'.repeat(63)}`,
    });
  });

  // 【補足】VCS・IDE・パッケージ管理などが使う保護ディレクトリ名は、大文字小文字を問わず拒否する。
  // 設定ディレクトリとして使うと、そのツールの管理領域に設定ファイルを書き込んで壊す恐れがあるため。
  it.each([
    '.git',
    '.GIT',
    '.svn',
    '.hg',
    '.vscode',
    '.IDEA',
    '.husky',
    '.github',
    'node_modules',
    'Node_Modules',
    'bower_components',
  ])('rejects the protected directory name %j', (rawValue) => {
    expect(() =>
      resolveConfigDirectoryNames({
        rawValue,
        envName: 'EXAMPLE_CONFIG_DIR_NAME',
        userDefault: '.qwen',
        projectDefault: '.qwen',
      }),
    ).toThrow(/EXAMPLE_CONFIG_DIR_NAME must not use protected directory name/);
  });

  // 【補足】保護名との判定は完全一致のみで、部分一致（'.github-backup' や 'my.git'）は誤って拒否しないことを確認。
  it.each(['.agents', '.github-backup', 'my.git', 'config-service'])(
    'does not overmatch the valid directory name %j',
    (rawValue) => {
      expect(
        resolveConfigDirectoryNames({
          rawValue,
          envName: 'EXAMPLE_CONFIG_DIR_NAME',
          userDefault: '.qwen',
          projectDefault: '.qwen',
        }),
      ).toEqual({
        userConfigDirName: rawValue,
        projectConfigDirName: rawValue,
      });
    },
  );

  // 【補足】未指定や空文字ならブランドの既定値を使う。ユーザー用とプロジェクト用で既定値が異なりうる点に注意
  // （この例ではユーザー用 '.qwen-cn'、プロジェクト用 '.qwen'）。
  it.each([undefined, ''])(
    'keeps the brand defaults when the configured value is %s',
    (rawValue) => {
      expect(
        resolveConfigDirectoryNames({
          rawValue,
          envName: 'EXAMPLE_CN_CONFIG_DIR_NAME',
          userDefault: '.qwen-cn',
          projectDefault: '.qwen',
        }),
      ).toEqual({
        userConfigDirName: '.qwen-cn',
        projectConfigDirName: '.qwen',
      });
    },
  );

  // 【補足】不正な名前の網羅: 相対パス表記（. / ..）、前後空白、末尾ドット、パス区切り文字、
  // 許可外の記号・絵文字、NUL 文字・改行、Windows の予約デバイス名（CON, NUL, COM1 など。拡張子付きも不可）、
  // 65 文字以上。いずれも OS によってはディレクトリとして作れない、または別の意味に解釈されるもの。
  it.each([
    '.',
    '..',
    ' leading',
    'trailing ',
    ' ',
    'abc.',
    'a/b',
    'a\\b',
    'a:b',
    'a@b',
    'emoji-😀',
    `a\0b`,
    'line\nbreak',
    'CON',
    'con.txt',
    'PRN',
    'AUX.log',
    'NUL',
    'COM1',
    'com9.json',
    'LPT1',
    'lpt9.md',
    'a'.repeat(65),
  ])(
    'rejects the invalid configured value %j',
    (rawValue) => {
      expect(() =>
        resolveConfigDirectoryNames({
          rawValue,
          envName: 'EXAMPLE_CONFIG_DIR_NAME',
          userDefault: '.qwen',
          projectDefault: '.qwen',
        }),
      ).toThrow(/EXAMPLE_CONFIG_DIR_NAME must be a valid directory name/);
    },
  );
});

// 【補足】ここからは utils/paths.ts の定数・関数が環境変数をどう反映するかの統合的なテスト。
// BRAND_ENV_PREFIX を 'EXAMPLE_' にすることで、環境変数名が EXAMPLE_CONFIG_DIR_NAME などになる。
// paths.ts の定数はモジュール読み込み時に確定するので、各テストで vi.resetModules() の後に動的 import し直す。
describe('configured path contracts', () => {
  beforeEach(() => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_');
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', undefined);
    vi.stubEnv('QWEN_CONFIG_DIR', undefined);
    vi.stubEnv('QWEN_CLI_HOME', undefined);
  });

  // 【補足】setConfigHomeDirOverride() はグローバルな Symbol キーに上書き値を保存するため、
  // テスト後にそれを削除して他のテストへ漏れないようにする。
  afterEach(() => {
    const global = globalThis as Record<symbol, string | undefined>;
    delete global[Symbol.for('cli.configHomeDirOverride')];
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】グローバル版ビルド（接頭辞 EXAMPLE_）では EXAMPLE_CONFIG_DIR_NAME が使われ、CN 版の変数は無視される。
  // 既定ルート配下なら表示用パスは '~/abc/...' のようにホームを ~ で省略した形になる。
  it('uses the global configured name for user and project paths', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CN_CONFIG_DIR_NAME', 'ignored');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', undefined);
    vi.stubEnv('EXAMPLE_CLI_HOME', undefined);
    vi.resetModules();

    const paths = await import('../utils/paths.js');

    expect(paths.CONFIG_DIR).toBe('abc');
    expect(paths.GLOBAL_CONFIG_DIR).toBe('abc');
    expect(paths.getConfigHomeDir()).toBe(path.join(os.homedir(), 'abc'));
    expect(paths.getUserConfigDisplayPath('settings.json')).toBe(
      '~/abc/settings.json',
    );
  });

  it('uses one NFC-normalized name for user and project paths', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'e\u0301quipe');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', undefined);
    vi.stubEnv('EXAMPLE_CLI_HOME', undefined);
    vi.resetModules();

    const paths = await import('../utils/paths.js');

    expect(paths.CONFIG_DIR).toBe('équipe');
    expect(paths.GLOBAL_CONFIG_DIR).toBe('équipe');
    expect(paths.getConfigHomeDir()).toBe(path.join(os.homedir(), 'équipe'));
    expect(paths.getUserConfigDisplayPath('settings.json')).toBe(
      '~/équipe/settings.json',
    );
  });

  it('preserves an explicitly dotted directory name', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', '.abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', undefined);
    vi.stubEnv('EXAMPLE_CLI_HOME', undefined);
    vi.resetModules();

    const paths = await import('../utils/paths.js');

    expect(paths.CONFIG_DIR).toBe('.abc');
    expect(paths.GLOBAL_CONFIG_DIR).toBe('.abc');
    expect(paths.getConfigHomeDir()).toBe(path.join(os.homedir(), '.abc'));
  });

  // 【補足】CN 版ビルド（接頭辞 EXAMPLE_CN_）では CN 用の変数だけを読む。*_CONFIG_DIR で設定ルートを
  // 完全指定した場合、ホーム直下ではなくそのパスがルートになり、表示用パスも絶対パスになる。
  it('uses only the CN configured name in CN builds', async () => {

    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_CN_');
    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'ignored');
    vi.stubEnv('EXAMPLE_CN_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CN_CONFIG_DIR', '/tmp/full-root');
    vi.resetModules();

    const paths = await import('../utils/paths.js');

    expect(paths.CONFIG_DIR).toBe('abc');
    expect(paths.GLOBAL_CONFIG_DIR).toBe('abc');
    expect(paths.getConfigHomeDir()).toBe(path.resolve('/tmp/full-root'));
    expect(paths.getUserConfigDisplayPath('settings.json')).toBe(
      path.resolve('/tmp/full-root', 'settings.json'),
    );
  });

  it.each([undefined, ''])(
    // 【補足】製品接頭辞が無い（未設定・空）場合は、どの変数も読まずに '.qwen' を使う。
    'defaults to .qwen without a product prefix (%j)',
    async (prefix) => {

      vi.stubEnv('BRAND_ENV_PREFIX', prefix);
      vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'ignored-global');
      vi.stubEnv('EXAMPLE_CN_CONFIG_DIR_NAME', 'ignored-cn');
      vi.stubEnv('EXAMPLE_CN_CONFIG_DIR', undefined);
      vi.stubEnv('EXAMPLE_CN_CLI_HOME', undefined);
      vi.resetModules();

      const paths = await import('../utils/paths.js');

      expect(paths.CONFIG_DIR).toBe('.qwen');
      expect(paths.GLOBAL_CONFIG_DIR).toBe('.qwen');
      expect(paths.getConfigHomeDir()).toBe(
        path.join(os.homedir(), '.qwen'),
      );
    },
  );

  // 【補足】ここから 4 つは getUserConfigDisplayPath()（ユーザー向けメッセージに出すパス）の検証。
  // ルートが明示的に指定された（*_CLI_HOME / *_CONFIG_DIR / プロセス内オーバーライド）場合は、
  // たとえ結果が既定ルートと同じでも '~/...' に省略せず絶対パスで表示する。
  // 利用者が「どこを指定したか」を正確に確認できるようにするため。
  it('shows a CLI-home-derived user root as an absolute path', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', undefined);
    vi.stubEnv('EXAMPLE_CLI_HOME', path.resolve('/tmp/test-cli-home'));
    vi.resetModules();

    const paths = await import('../utils/paths.js');

    expect(paths.getConfigHomeDir()).toBe(path.resolve('/tmp/test-cli-home', 'abc'));
    expect(paths.getUserConfigDisplayPath('settings.json')).toBe(
      path.resolve('/tmp/test-cli-home', 'abc', 'settings.json'),
    );
  });

  it('shows an explicit config root as absolute even when it equals the default root', async () => {
    const defaultRoot = path.join(os.homedir(), 'abc');

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', defaultRoot);
    vi.resetModules();

    const paths = await import('../utils/paths.js');

    expect(paths.getUserConfigDisplayPath('settings.json')).toBe(
      path.join(defaultRoot, 'settings.json'),
    );
  });

  it('shows an explicit CLI home as absolute even when it equals OS home', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', undefined);
    vi.stubEnv('EXAMPLE_CLI_HOME', os.homedir());
    vi.resetModules();

    const paths = await import('../utils/paths.js');

    expect(paths.getUserConfigDisplayPath('settings.json')).toBe(
      path.join(os.homedir(), 'abc', 'settings.json'),
    );
  });

  it('shows an in-process root as absolute even when it equals the default root', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', undefined);
    vi.stubEnv('EXAMPLE_CLI_HOME', undefined);
    vi.resetModules();

    const paths = await import('../utils/paths.js');
    const defaultRoot = path.join(os.homedir(), 'abc');
    paths.setConfigHomeDirOverride(defaultRoot);

    expect(paths.getUserConfigDisplayPath('settings.json')).toBe(
      path.join(defaultRoot, 'settings.json'),
    );
  });

  // 【補足】*_CONFIG_DIR でユーザー設定ルートを差し替えても、影響するのはユーザー側のパス
  // （OAuth トークン、グローバル設定、ユーザーコマンド等）だけで、プロジェクト側のパス
  // （<ワークスペース>/abc/settings.json 等）はディレクトリ名 'abc' だけを使い続けることを確認する。
  it('keeps a complete user-root override separate from project paths', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', '/tmp/full-root');
    vi.resetModules();

    const { Storage } = await import('./storage.js');
    const workspace = '/tmp/example-workspace';
    const storage = new Storage(workspace);

    const userPaths = [
      Storage.getMcpOAuthTokensPath(),
      Storage.getGlobalSettingsPath(),
      Storage.getUserCommandsDir(),
      Storage.getUserSkillsDir(),
      Storage.getGlobalMemoryFilePath(),
      Storage.getUserPoliciesDir(),
      Storage.getUserKeybindingsPath(),
      Storage.getUserAgentsDir(),
      Storage.getGlobalTempDir(),
      Storage.getGlobalBinDir(),
      Storage.getOAuthCredsPath(),
    ];
    expect(userPaths.every((value) => value.startsWith(path.resolve('/tmp/full-root')))).toBe(
      true,
    );

    const projectRoot = path.join(workspace, 'abc');
    const projectPaths = [
      storage.getConfigDir(),
      storage.getWorkspaceSettingsPath(),
      storage.getWorkspaceLocalSettingsPath(),
      storage.getProjectCommandsDir(),
      storage.getProjectSkillsDir(),
      storage.getProjectAgentsDir(),
      storage.getExtensionsDir(),
      storage.getExtensionsConfigPath(),
    ];
    expect(projectPaths.every((value) => value.startsWith(projectRoot))).toBe(
      true,
    );
  });
});
