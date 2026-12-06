/**
 * @license
 * Copyright 2026 Alibaba Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getGlobalNpmRegistryConfig } from './npm-registry-config.js';

// 【補足】このファイルの役割: npm-registry-config.ts の getGlobalNpmRegistryConfig() の単体テスト。
// この関数は .npmrc（組み込み builtin / グローバル global / ユーザー user）と npm_config_* 環境変数を
// npm と同じ優先順位で読み、更新確認（packages/cli/src/ui/utils/updateCheck.ts）で使う
// 「レジストリ URL」と「Authorization ヘッダー値」を返す。
// 認証トークンを扱うので、テストは次の 3 つの観点に分かれる:
//   1. 設定の優先順位（builtin < global < user < 環境変数）とスコープ付きレジストリ（@scope:registry）の選択
//   2. .npmrc 構文（コメント・クォート・${VAR} 展開・パス単位の認証キー）の解釈
//   3. セキュリティ: 別ホストに資格情報を送らない、プロジェクトの .npmrc を読まない、
//      エラーメッセージに秘密値を含めない
// 実ファイルを一時ディレクトリに書き、ホームディレクトリ・execPath・platform・環境変数を差し替えて検証する。

// 【補足】元の値を退避しておき、afterEach で Object.defineProperty により復元する。
const actualExecPath = process.execPath;
const actualPlatform = process.platform;

// 【補足】node:os を部分モックし、homedir だけを vi.fn に置き換える（初期実装は本物）。
// これで各テストが os.homedir() の戻り値を一時ディレクトリに差し替えられる。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: vi.fn(actual.homedir) };
});

describe('global npm registry configuration', () => {
  let root: string;
  // 【補足】各テストの前準備:
  //   1. 一時ディレクトリ root を作り、ホームディレクトリとみなす
  //   2. 開発者の環境にある npm_config_* 環境変数を全部未設定にし、テスト結果に影響しないようにする
  //   3. execPath（node 実行ファイルの場所）を root 配下に偽装する（builtin npmrc の探索起点になる）
  //   4. グローバル設定ファイルの場所を root/global.npmrc に固定する
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-config-'));
    for (const key of Object.keys(process.env)) {
      if (/^npm_config_/i.test(key)) vi.stubEnv(key, undefined);
    }
    vi.mocked(os.homedir).mockReturnValue(root);
    Object.defineProperty(process, 'execPath', {
      value: path.join(root, 'runtime', 'bin', 'node'),
    });
    vi.stubEnv('npm_config_globalconfig', path.join(root, 'global.npmrc'));
  });
  // 【補足】モック・環境変数・process のプロパティを戻し、一時ディレクトリを削除する。
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'execPath', { value: actualExecPath });
    Object.defineProperty(process, 'platform', { value: actualPlatform });
    fs.rmSync(root, { recursive: true, force: true });
  });
  // 【補足】lookup は対象パッケージ名を固定した呼び出し、user / global は
  // それぞれユーザー / グローバルの .npmrc を書く小さなヘルパー。
  const lookup = () => getGlobalNpmRegistryConfig('@qwen-code/qwen-code');
  function user(contents: string) {
    fs.writeFileSync(path.join(root, '.npmrc'), contents);
  }
  function global(contents: string) {
    fs.writeFileSync(path.join(root, 'global.npmrc'), contents);
  }

  it.each(['linux', 'win32'])(
    // 【補足】Node.js に同梱された npm の builtin npmrc（node 実行ファイルの隣の
    // node_modules/npm/npmrc。Windows と Linux で配置が違う）を読むことを確認する。
    // さらに builtin に書かれた prefix / userconfig / globalconfig が別ファイルの場所として
    // 効くこと、そして global < user < 環境変数 の順で上書きされることを段階的に検証する。
    'reads the adjacent bundled npm builtin defaults on %s',
    (platform) => {
      const runtime = path.join(root, 'runtime');
      Object.defineProperty(process, 'platform', { value: platform });
      Object.defineProperty(process, 'execPath', {
        value:
          platform === 'win32'
            ? path.join(runtime, 'node.exe')
            : path.join(runtime, 'bin', 'node'),
      });
      const npm = path.join(
        runtime,
        ...(platform === 'win32' ? [] : ['lib']),
        'node_modules',
        'npm',
      );
      fs.mkdirSync(npm, { recursive: true });
      const builtin = path.join(npm, 'npmrc');
      fs.writeFileSync(
        builtin,
        'registry=https://builtin.test/\n//builtin.test/:_authToken=synthetic-token',
      );
      expect(lookup()).toEqual({
        registry: new URL('https://builtin.test/'),
        authorization: 'Bearer synthetic-token',
      });

      vi.stubEnv('npm_config_globalconfig', undefined);
      const prefix = path.join(root, 'distribution');
      fs.mkdirSync(path.join(prefix, 'etc'), { recursive: true });
      fs.writeFileSync(
        path.join(prefix, 'etc', 'npmrc'),
        'registry=https://prefix.test/',
      );
      fs.writeFileSync(builtin, `prefix=${prefix}`);
      expect(lookup().registry.href).toBe('https://prefix.test/');

      const userconfig = path.join(root, 'distribution-user.npmrc');
      fs.writeFileSync(userconfig, 'registry=https://builtin-user.test/');
      fs.writeFileSync(builtin, `userconfig=${userconfig}`);
      expect(lookup().registry.href).toBe('https://builtin-user.test/');
      const explicit = path.join(root, 'explicit-user.npmrc');
      fs.writeFileSync(explicit, 'registry=https://env-user.test/');
      vi.stubEnv('npm_config_userconfig', explicit);
      expect(lookup().registry.href).toBe('https://env-user.test/');
      vi.stubEnv('npm_config_userconfig', undefined);

      fs.writeFileSync(
        path.join(root, 'global.npmrc'),
        'registry=https://builtin-global.test/',
      );
      fs.writeFileSync(
        builtin,
        `globalconfig=${path.join(root, 'global.npmrc')}`,
      );
      expect(lookup().registry.href).toBe('https://builtin-global.test/');
      user('registry=https://user.test/');
      expect(lookup().registry.href).toBe('https://user.test/');
      vi.stubEnv('npm_config_registry', 'https://env.test/');
      expect(lookup().registry.href).toBe('https://env.test/');
    },
  );

  it.each(['linux', 'win32'])(
    // 【補足】builtin のスコープ付きレジストリと認証トークンは、同じキーを global / user / 環境変数が
    // 指定すればそちらが優先される（builtin が最も弱い）ことを確認する。
    'keeps builtin scoped registry and auth below matching global, user and env keys on %s',
    (platform) => {
      Object.defineProperty(process, 'platform', { value: platform });
      const npm = path.join(
        root,
        'runtime',
        platform === 'win32' ? 'bin' : 'lib',
        'node_modules',
        'npm',
      );
      fs.mkdirSync(npm, { recursive: true });
      fs.writeFileSync(
        path.join(npm, 'npmrc'),
        '@qwen-code:registry=https://scope.test/\n//scope.test/:_authToken=builtin',
      );
      global('registry=https://global.test/\n//scope.test/:_authToken=global');
      expect(lookup()).toEqual({
        registry: new URL('https://scope.test/'),
        authorization: 'Bearer global',
      });
      user('//scope.test/:_authToken=user');
      expect(lookup().authorization).toBe('Bearer user');
      vi.stubEnv('npm_config_//scope.test/:_authToken', 'env');
      expect(lookup().authorization).toBe('Bearer env');
    },
  );

  // 【補足】設定はファイル単位ではなくキー単位でマージされる。そのため、環境変数で registry を
  // 上書きしても、global にある @qwen-code:registry（スコープ指定）の方が選ばれる。
  it('merges global, user and env per key before selecting scoped registry', () => {
    global(
      'registry=https://global.test/\n@qwen-code:registry=https://scope-global.test/',
    );
    user('registry=https://user.test/');
    vi.stubEnv('npm_config_registry', 'https://env.test/');
    expect(lookup().registry.href).toBe('https://scope-global.test/');
    user('@qwen-code:registry=https://scope-user.test/');
    expect(lookup().registry.href).toBe('https://scope-user.test/');
    vi.stubEnv('npm_config_@qwen-code:registry', 'https://scope-env.test/');
    expect(lookup().registry.href).toBe('https://scope-env.test/');
  });
  // 【補足】NPM_CONFIG_USERCONFIG（大文字でも可）で指定したユーザー設定ファイルを読むこと。
  it('reads explicit config files and env registry override', () => {
    const filename = path.join(root, 'custom.npmrc');
    fs.writeFileSync(filename, 'registry=https://user.test/');
    vi.stubEnv('NPM_CONFIG_USERCONFIG', filename);
    expect(lookup().registry.href).toBe('https://user.test/');
    vi.stubEnv('npm_config_registry', 'https://env.test/');
    expect(lookup().registry.href).toBe('https://env.test/');
  });
  // 【補足】環境変数で指定したパスの前後の空白を取り除いてから読むこと。
  it.each(['userconfig', 'globalconfig'])(
    'trims the environment %s path before reading it',
    (key) => {
      const filename = path.join(root, 'custom.npmrc');
      fs.writeFileSync(filename, 'registry=https://custom.test/');
      vi.stubEnv(`npm_config_${key}`, ` ${filename} `);
      expect(lookup().registry.href).toBe('https://custom.test/');
    },
  );
  // 【補足】環境変数のトークンも前後の空白を除く。空白だけの値は「トークン無し」で上書きした扱いになり、
  // 下位（user .npmrc）のトークンを復活させないことを確認する。
  it('trims environment authentication without restoring an overridden token', () => {
    user('registry=https://registry.test/\n//registry.test/:_authToken=user');
    vi.stubEnv('npm_config_//registry.test/:_authToken', ' synthetic-env ');
    expect(lookup().authorization).toBe('Bearer synthetic-env');
    vi.stubEnv('npm_config_//registry.test/:_authToken', ' ');
    expect(lookup().authorization).toBeUndefined();
  });
  // 【補足】globalconfig が未指定なら、prefix 設定から <prefix>/etc/npmrc をグローバル設定として探す（npm と同じ）。
  it('uses prefix to locate global configuration', () => {
    vi.stubEnv('npm_config_globalconfig', undefined);
    const prefix = path.join(root, 'prefix');
    fs.mkdirSync(path.join(prefix, 'etc'), { recursive: true });
    fs.writeFileSync(
      path.join(prefix, 'etc/npmrc'),
      'registry=https://global.test/',
    );
    user(`prefix=${prefix}`);
    expect(lookup().registry.href).toBe('https://global.test/');
  });
  // 【補足】.npmrc の構文解釈: クォート付き値、`#` 以降の行末コメント、${VAR} 展開、
  // `\#` `\;` のエスケープ。トークンの中身が 1 バイトも変わらないことが重要。
  // また、レジストリのパス（/feed/）により近い認証キーが選ばれることも確認している。
  it('parses comments, quotes and env interpolation without changing token bytes', () => {
    vi.stubEnv('LOCAL_REGISTRY_TOKEN', 'dummy-token');
    user(
      'registry="https://registry.test/feed/"\n//registry.test/:_authToken=host-token\n//registry.test/feed/:_authToken=${LOCAL_REGISTRY_TOKEN} # comment',
    );
    expect(lookup().authorization).toBe('Bearer dummy-token');
    user(
      'registry=https://registry.test/\n//registry.test/:_authToken=token\\#with\\;characters',
    );
    expect(lookup().authorization).toBe('Bearer token#with;characters');
  });
  it.each(['npmrc', 'environment'])(
    // 【補足】${VAR} 展開は値だけでなくキー側（スコープ名・ホスト名）にも適用されることを、
    // .npmrc と環境変数の両方の経路で確認する。
    'expands the registry scope, authentication key and value in %s',
    (source) => {
      vi.stubEnv('REGISTRY_HOST', 'registry.test');
      vi.stubEnv('scope', 'qwen-code');
      vi.stubEnv('LOCAL_REGISTRY_TOKEN', 'synthetic-template');
      user('registry=https://default.test/');
      const values = [
        ['@${scope}:registry', 'https://${REGISTRY_HOST}/'],
        ['//${REGISTRY_HOST}/:_authToken', '${LOCAL_REGISTRY_TOKEN}'],
      ];
      if (source === 'npmrc') {
        user(values.map(([key, value]) => `${key}=${value}`).join('\n'));
      } else {
        for (const [key, value] of values) {
          vi.stubEnv(`npm_config_${key}`, value);
        }
      }
      expect(lookup()).toEqual({
        registry: new URL('https://registry.test/'),
        authorization: 'Bearer synthetic-template',
      });
    },
  );
  it.each([
    ['//registry.test', 'bare-host'],
    ['//registry.test/private', 'path'],
    ['//registry.test/private/', 'path-with-slash'],
    // 【補足】レジストリ URL が /private/child/ のとき、親パス・ホストのみ・末尾スラッシュ有無の
    // いずれの書き方の認証キーでも見つけられること。
  ])('finds authentication at %s for a child registry', (key, token) => {
    user(
      `registry=https://registry.test/private/child/\n${key}:_authToken=${token}`,
    );
    expect(lookup().authorization).toBe(`Bearer ${token}`);
  });
  // 【補足】複数の候補があるときは、最も長く一致するパスのトークンを優先すること。
  it('selects the longest auth path before parent and bare-host tokens', () => {
    user(
      'registry=https://registry.test/private/child/\n//registry.test:_authToken=host\n//registry.test/:_authToken=root\n//registry.test/private:_authToken=path\n//registry.test/private/:_authToken=path-slash',
    );
    expect(lookup().authorization).toBe('Bearer path-slash');
  });
  it.each([
    ['_auth=dXNlcjpwYXNz', 'Basic dXNlcjpwYXNz'],
    [
      'username=user\n//registry.test/:_password=cGFzcw==',
      'Basic dXNlcjpwYXNz',
    ],
  ])(
    // 【補足】トークンの代わりに _auth または username/_password による Basic 認証を使う設定にも対応すること。
    // 'cGFzcw==' は 'pass' の Base64 で、'user:pass' を Base64 化したものがヘッダーになる。
    'retains registry-scoped basic credentials (%s)',
    (config, authorization) => {
      user(`registry=https://registry.test/\n//registry.test/:${config}`);
      expect(lookup().authorization).toBe(authorization);
    },
  );
  // 【補足】セキュリティ上重要: 別ホストや、前方一致するだけの兄弟パス（/oth と /other）の
  // 資格情報を誤って送らないこと。
  it('never sends credentials for a different registry host or sibling path', () => {
    user(
      'registry=https://registry.test/other/\n//registry.test/private/:_authToken=dummy\n//registry.test/oth:_authToken=dummy\n//other.test:_authToken=dummy',
    );
    expect(lookup().authorization).toBeUndefined();
  });
  // 【補足】設定が何も無ければ公開レジストリを使い、たまたま環境にある NPM_TOKEN を勝手に送らないこと。
  it('uses the public registry without ambient NPM_TOKEN', () => {
    vi.stubEnv('NPM_TOKEN', 'unrelated-token');
    expect(lookup()).toEqual({
      registry: new URL('https://registry.npmjs.org/'),
    });
  });
  it.each(['', 'relative-home'])(
    // 【補足】ホームディレクトリが空や相対パスのとき、カレントディレクトリ（＝作業中のプロジェクト）の
    // .npmrc を誤ってユーザー設定として読まないこと。悪意あるリポジトリの .npmrc が
    // NPM_TOKEN を自分のサーバーへ送らせる攻撃を防ぐ。正しい絶対パスのホームなら読むことも確認している。
    'never loads project npmrc when the OS home is %j',
    (home) => {
      const projectHome = path.join(root, home);
      fs.mkdirSync(projectHome, { recursive: true });
      const projectConfig = path.join(projectHome, '.npmrc');
      fs.writeFileSync(
        projectConfig,
        'registry=https://untrusted.test/\n//untrusted.test/:_authToken=${NPM_TOKEN}',
      );
      vi.stubEnv('NPM_TOKEN', 'synthetic-secret');
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      vi.mocked(os.homedir).mockReturnValue(home);

      expect(lookup()).toEqual({
        registry: new URL('https://registry.npmjs.org/'),
      });

      vi.mocked(os.homedir).mockReturnValue(projectHome);
      expect(lookup()).toEqual({
        registry: new URL('https://untrusted.test/'),
        authorization: 'Bearer synthetic-secret',
      });
    },
  );
  // 【補足】ホームが無くても、環境変数で明示した絶対パスのユーザー設定は読めること。
  it('keeps explicit user configuration available without an OS home', () => {
    user('registry=https://explicit.test/');
    vi.mocked(os.homedir).mockReturnValue('');
    vi.stubEnv('npm_config_userconfig', path.join(root, '.npmrc'));
    expect(lookup().registry.href).toBe('https://explicit.test/');
  });
  // 【補足】ホームが無いのに `~/.npmrc` を指定された場合は、推測で解決せず例外にすること。
  it('rejects tilde configuration paths without a trusted home', () => {
    vi.mocked(os.homedir).mockReturnValue('');
    vi.stubEnv('npm_config_userconfig', '~/.npmrc');
    expect(lookup).toThrow('without an absolute home directory');
  });
  it.each(['', ' '])(
    // 【補足】globalconfig を空で指定するとディレクトリを指してしまう。そのとき黙って無視せず
    // 例外にする（fail closed: 不確かな状態では安全側に倒して失敗させる）ことを確認する。
    'fails closed when an explicitly empty config path resolves to a directory (%j)',
    (value) => {
      user(`globalconfig=${value}`);
      vi.stubEnv('npm_config_globalconfig', undefined);
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      expect(lookup).toThrow('Unable to read npm registry configuration');
    },
  );
  // 【補足】不正なトークン（改行入り）はエラーにするが、エラー文字列に秘密の値が含まれないこと。
  it('redacts malformed credential errors before constructing a request', () => {
    user(
      'registry=https://registry.test/\n//registry.test/:_authToken="dummy-secret\\ninvalid"',
    );
    expect(lookup).toThrow('Invalid npm registry authentication configuration');
    try {
      lookup();
    } catch (error) {
      expect(String(error)).not.toContain('dummy-secret');
    }
  });
  it.each([
    'https://user:secret@registry.test',
    'ftp://registry.test',
    'invalid-secret-value',
  ])(
    // 【補足】URL に資格情報を埋め込んだもの・https 以外のスキーム・URL でない値は拒否し、
    // そのエラーにも値（secret）を含めないこと。
    'rejects unsafe registry config without exposing its value (%s)',
    (registry) => {
      user(`registry=${registry}`);
      expect(lookup).toThrow('Invalid npm registry configuration');
      try {
        lookup();
      } catch (error) {
        expect(String(error)).not.toContain('secret');
      }
    },
  );
});
