/**
 * @license
 * Copyright 2026 Alibaba Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: npm の設定ファイル（.npmrc）と npm_config_* 環境変数を自前で読み、
// 「グローバルインストールされた @qwen-code/qwen-code の更新確認に使うレジストリ URL と認証ヘッダー」を求める。
// 以前は `npm view --global` を子プロセスで実行していたが、その挙動（設定の読み込み順・優先度）を再現している。
// 主な呼び出し元: packages/cli/src/ui/utils/updateCheck.ts（新バージョンの有無を確認する処理）。
// 認証情報（トークン）を扱うため、不正な設定はエラーメッセージに値を含めずに例外にしている。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】.npmrc の値部分を npm（ini 形式）と同じ規則で解釈する。
// - `"..."` は JSON 文字列として解析（エスケープを解釈）
// - `'...'` はクォートを外すだけ
// - それ以外は `;` や `#` 以降を行末コメントとして削除（`\;` `\#` `\\` はエスケープとして文字に戻す）
function npmrcValue(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value;
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  return value
    .replace(
      /\\([\\;#])|[;#].*$/g,
      (_match, escaped: string | undefined) => escaped ?? '',
    )
    .trim();
}

// 【補足】値の中の `${VAR}` を環境変数で展開する（npm と同じ）。直前のバックスラッシュが奇数個なら
// エスケープとみなして展開せず、バックスラッシュを 1 つ取り除く。未定義の変数は `${VAR}` のまま残す。
function expandEnv(value: string): string {
  return value.replace(
    /(\\*)\$\{([^}]+)\}/g,
    (match, escapes: string, name: string) => {
      if (escapes.length % 2) return match.slice(1);
      return escapes + (process.env[name] ?? `\${${name}}`);
    },
  );
}

// 【補足】.npmrc を読み、key=value を Map にして返す。ファイルが無ければ空の Map。
// `;` `#` で始まるコメント行と、最初の `[section]` 以降の行は無視する（ここで必要なのはトップレベルのキーだけ【推測】）。
// 読み込み失敗時（ENOENT 以外）のエラーには
// パスや内容を含めない。
function readNpmrc(filename: string): Map<string, string> {
  let content: string;
  try {
    content = fs.readFileSync(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw new Error('Unable to read npm registry configuration');
  }
  const config = new Map<string, string>();
  let inSection = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inSection = true;
    if (inSection || /^\s*[;#]/.test(line)) continue;
    const match = line.match(/^\s*([^=]+?)\s*=(.*)$/);
    if (!match) continue;
    config.set(
      expandEnv(npmrcValue(match[1])),
      expandEnv(npmrcValue(match[2])),
    );
  }
  return config;
}

// 【補足】packageName 用のレジストリ URL と（あれば）Authorization ヘッダー値を返す。手順:
// 1. npm_config_* 環境変数を npm の命名規則（小文字化・`_`→`-`、`//host/:` で始まるキーはそのまま）で取り込む
// 2. 組み込み npmrc（node 実行ファイルと同梱の npm）→ ユーザー設定（~/.npmrc）→ グローバル設定（<prefix>/etc/npmrc）を読む
// 3. 優先度 env > user > global > builtin で 1 つの Map に統合する（Map の後勝ち）
// 4. スコープ付きパッケージ（@scope/name）なら `@scope:registry` を優先してレジストリを決め、http(s) 以外や
//    URL 埋め込みの認証情報は拒否する
// 5. `//host/path/:_authToken` などの認証キーを、パスを 1 階層ずつ短くしながら探す（npm と同じ最長一致）
export function getGlobalNpmRegistryConfig(packageName: string): {
  registry: URL;
  authorization?: string;
} {
  const env = new Map<string, string>();
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^npm_config_/i.test(key) || !value) continue;
    const suffix = key.slice('npm_config_'.length);
    const name = suffix.startsWith('//')
      ? suffix
      : suffix.toLowerCase().replace(/(?!^)_/g, '-');
    env.set(expandEnv(name), expandEnv(value.trim()));
  }
  const home = os.homedir();
  // 【補足】設定値中のパスを絶対パスに解決するヘルパー。先頭の `~` はホームディレクトリに置き換える。
  const configPath = (value: string) => {
    if (/^~(?=\/|$)/.test(value)) {
      if (!path.isAbsolute(home)) {
        throw new Error(
          'Cannot resolve npm configuration without an absolute home directory',
        );
      }
      value = value.replace(/^~/, home);
    }
    return path.resolve(value);
  };
  // Use only the npm shipped beside this interpreter, as the old npm view did.
  //
  // 日本語
  // 以前の npm view と同様に、このインタープリターと同梱されている npm だけを使う。
  const builtin = readNpmrc(
    path.join(
      path.dirname(process.execPath),
      ...(process.platform === 'win32'
        ? ['node_modules', 'npm', 'npmrc']
        : ['..', 'lib', 'node_modules', 'npm', 'npmrc']),
    ),
  );
  const userConfig =
    env.get('userconfig') ??
    builtin.get('userconfig') ??
    (path.isAbsolute(home) ? path.join(home, '.npmrc') : undefined);
  const user = userConfig
    ? readNpmrc(configPath(userConfig))
    : new Map<string, string>();
  // 【補足】npm の既定 prefix の再現: Windows は node.exe のあるディレクトリ、それ以外はその親
  // （例: /usr/local/bin/node → /usr/local）。DESTDIR/PREFIX 環境変数があれば npm と同様に反映する。
  let defaultPrefix = path.dirname(process.execPath);
  if (process.platform !== 'win32') {
    defaultPrefix = path.dirname(defaultPrefix);
    if (process.env['DESTDIR']) {
      defaultPrefix = path.join(process.env['DESTDIR'], defaultPrefix);
    }
  }
  if (process.env['PREFIX']) defaultPrefix = process.env['PREFIX'];
  const prefix =
    env.get('prefix') ??
    user.get('prefix') ??
    builtin.get('prefix') ??
    defaultPrefix;
  const global = readNpmrc(
    configPath(
      env.get('globalconfig') ??
        user.get('globalconfig') ??
        builtin.get('globalconfig') ??
        path.join(prefix, 'etc', 'npmrc'),
    ),
  );
  // Match the previous `npm view --global`: project .npmrc is not loaded.
  //
  // 日本語
  // 以前の `npm view --global` と同様に、プロジェクトの .npmrc は読み込まない。
  const config = new Map([...builtin, ...global, ...user, ...env]);
  const scope = packageName.startsWith('@')
    ? packageName.split('/')[0]
    : undefined;
  let registry: URL;
  try {
    registry = new URL(
      (scope && config.get(`${scope}:registry`)) ||
        config.get('registry') ||
        'https://registry.npmjs.org/',
    );
  } catch {
    throw new Error('Invalid npm registry configuration');
  }
  if (
    !['https:', 'http:'].includes(registry.protocol) ||
    registry.username ||
    registry.password
  ) {
    throw new Error('Invalid npm registry configuration');
  }
  if (!registry.pathname.endsWith('/')) registry.pathname += '/';
  registry.search = '';
  registry.hash = '';
  let authPath = registry.pathname;
  // 【補足】例: registry が https://reg.example.com/npm/ のとき、
  // `//reg.example.com/npm/:` → `//reg.example.com/npm:` → `//reg.example.com/:` → `//reg.example.com:`
  // の順に（末尾の 1 要素ずつ削りながら）認証キーを探す。
  // _authToken は Bearer、_auth はそのまま Basic、username + _password（base64）は Basic に組み立て直す。
  // new Headers(...) はヘッダー値として不正な文字が無いかを検証するためだけに呼んでいる。
  for (;;) {
    const key = `//${registry.host}${authPath}:`;
    const token = config.get(`${key}_authToken`);
    const auth = config.get(`${key}_auth`);
    const username = config.get(`${key}username`);
    const password = config.get(`${key}_password`);
    let authorization: string | undefined;
    if (token) authorization = `Bearer ${token}`;
    else if (auth) authorization = `Basic ${auth}`;
    else if (username && password) {
      const decodedPassword = Buffer.from(password, 'base64').toString('utf8');
      authorization = `Basic ${Buffer.from(`${username}:${decodedPassword}`).toString('base64')}`;
    }
    if (authorization) {
      try {
        new Headers({ Authorization: authorization });
      } catch {
        throw new Error('Invalid npm registry authentication configuration');
      }
      return { registry, authorization };
    }
    if (authPath === '') break;
    authPath = authPath.replace(/([^/]+|\/)$/, '');
  }
  return { registry };
}
