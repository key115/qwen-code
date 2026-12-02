/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';

// Keep this literal in sync with core's QWEN_DIR. This lite module must not
// import @qwen-code/qwen-code-core because it runs before serve listener ready.
//
// 日本語
// このリテラルをコアの QWEN_DIR と揃える。この軽量モジュールは
// serve のリスナーが準備できる前に動くので、@qwen-code/qwen-code-core をインポートしない。
export const SETTINGS_DIRECTORY_NAME = '.qwen';

/**
 * Whether a `QWEN_HOME` value expands against the home directory: `~`, or a
 * path that starts with `~/` or `~\`. Core's `Storage` applies the same rule.
 *
 * 日本語
 * `QWEN_HOME` の値をホームディレクトリ基準で展開するかどうか。`~` 単体か、`~/` または `~\` で始まるパスが対象。コアの `Storage` も同じ規則を使う。
 */
export function expandsAgainstHome(dir: string): boolean {
  return dir === '~' || dir.startsWith('~/') || dir.startsWith('~\\');
}

export function resolveConfigPathLite(dir: string, cwd?: string): string {
  let resolved = dir;
  if (expandsAgainstHome(resolved)) {
    const relativeSegments =
      resolved === '~'
        ? []
        : resolved
            .slice(2)
            .split(/[/\\]+/)
            .filter(Boolean);
    resolved = path.join(os.homedir(), ...relativeSegments);
  }
  if (!path.isAbsolute(resolved)) {
    resolved = path.resolve(cwd || process.cwd(), resolved);
  }
  return resolved;
}

/**
 * The variables Node's spawn passes on from `env` to a process, under the
 * names the process receives them by: every enumerable key, inherited ones
 * included, whose value is not `undefined`, as a string. On Windows, names
 * are case-insensitive, and of several spellings of one name only the first
 * in sorted order is passed on, and only if it has a value. Spawn may add a
 * few variables of its own, such as `NODE_V8_COVERAGE`, and on Windows the
 * ones libuv requires. Throws for an environment the process would not
 * receive as it is: a missing one, for which spawn passes on its own; a
 * variable that cannot be read, a Symbol value, or a NUL byte in a string,
 * which spawn refuses; a NUL byte in another value, which cuts the variable
 * short; and a name that contains `=`, which the process receives as another
 * name, except at the start of a Windows name such as `=C:`. An error about a
 * variable names it and leaves its value out.
 *
 * 日本語
 * Node の spawn が `env` からプロセスに渡す変数を、プロセス側で受け取る名前で表す。継承したものを含め、列挙可能で値が `undefined` でないキーをすべて文字列として渡す。Windows では名前の大文字と小文字を区別しない。同じ名前の表記が複数ある場合はソート順で最初のものだけを、値があれば渡す。spawn は `NODE_V8_COVERAGE` や、Windows では libuv が必要とする変数を追加することがある。環境が指定されず spawn が自身の環境を渡す場合や、変数を読み取れない、値が Symbol、文字列に NUL バイトがあって spawn が拒否する、文字列以外の値に NUL バイトがあって途中で切り詰められる、変数名に `=` があって別の名前として渡る場合には例外を投げる。Windows の `=C:` のような名前先頭の `=` は例外。変数に関するエラーには、変数名だけを含めて値は出さない。
 */
export function passedEnvironment(
  env: Readonly<NodeJS.ProcessEnv>,
): Record<string, string> {
  if (!env) throw new TypeError('There is no environment to pass on.');
  const keys: string[] = [];
  for (const key in env) keys.push(key);
  const windows = os.platform() === 'win32';
  const spellings = new Set<string>();
  const passed: Record<string, string> = Object.create(null);
  for (const key of windows ? keys.sort() : keys) {
    if (windows) {
      const upperKey = key.toUpperCase();
      if (spellings.has(upperKey)) continue;
      spellings.add(upperKey);
    }
    let text: string;
    try {
      const value = env[key];
      if (value === undefined) continue;
      // A template literal throws for a Symbol, as spawn does.
      //
      // 日本語
      // テンプレートリテラルは、spawn と同じく Symbol に対して例外を投げる。
      text = `${value}`;
    } catch (error) {
      throw new TypeError(
        `The environment variable ${JSON.stringify(key)} cannot be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
    // Windows names such as `=C:` start with `=`.
    //
    // 日本語
    // Windows には `=C:` のように `=` で始まる名前がある。
    if (
      key.indexOf('=', windows ? 1 : 0) !== -1 ||
      key.includes('\0') ||
      text.includes('\0')
    ) {
      throw new TypeError(
        `The environment variable ${JSON.stringify(key)} cannot be passed on as it is.`,
      );
    }
    passed[key] = text;
  }
  return passed;
}

/**
 * Reads a variable from `env` as a process spawned with it sees the variable
 * in its own `process.env`, which on Windows looks names up
 * case-insensitively. For `process.env` itself, it reads the current
 * process's own value, which differs from what a spawned process sees only for
 * a name like an array index, such as `0`. Given another environment, it
 * throws where `passedEnvironment` does, even for another variable, and so do
 * the path helpers below.
 *
 * 日本語
 * `env` から、起動したプロセスが自身の `process.env` で読む形の変数を取得する。Windows では名前の大文字小文字を区別しない。`process.env` 自体を渡した場合は現在のプロセスの値を読む。新しく起動したプロセスが見る値との差は、`0` のような配列インデックス形式の名前に限る。別の環境を指定した場合、`passedEnvironment` が例外になる条件では、別の変数の問題でも例外になる。下のパス用関数も同様。
 */
export function readEnvironmentVariable(
  env: Readonly<NodeJS.ProcessEnv>,
  name: string,
): string | undefined {
  if (env === process.env) return env[name];
  return spawnedEnvironmentView(env)[name];
}

/**
 * The environment a process spawned with `env` sees in its own
 * `process.env`, as a record to look names up in. Its keys are the names that
 * are passed on, except names like an array index, such as `0`, for which
 * `process.env` returns nothing. On Windows, a lookup or an `in` test by any
 * spelling finds the variable. Throws where `passedEnvironment` does.
 *
 * 日本語
 * `env` で起動したプロセスが自身の `process.env` で見る環境を、名前で引けるレコードにする。キーは渡される名前だが、`0` のような配列インデックス形式の名前は `process.env` が値を返さないため除く。Windows では、値の取得や `in` のテストで大文字小文字のどの表記でも変数が見つかる。`passedEnvironment` と同じ条件で例外を投げる。
 */
export function spawnedEnvironmentView(
  env: Readonly<NodeJS.ProcessEnv>,
): Readonly<Record<string, string>> {
  const passed = passedEnvironment(env);
  for (const name in passed) {
    if (/^(?:0|[1-9]\d*)$/.test(name) && Number(name) < 2 ** 32 - 1) {
      delete passed[name];
    }
  }
  if (os.platform() !== 'win32') return passed;
  const byUpperName = new Map(
    Object.entries(passed).map(([name, value]) => [name.toUpperCase(), value]),
  );
  return new Proxy(passed, {
    has: (_target, name) =>
      typeof name === 'string' && byUpperName.has(name.toUpperCase()),
    get: (_target, name) =>
      typeof name === 'string'
        ? byUpperName.get(name.toUpperCase())
        : undefined,
  });
}

/**
 * Whether a path names one place for every process. On Windows, `\x` and
 * `/x` take the drive of the working directory and `C:x` its directory on
 * that drive; only a drive root or a UNC path with a server and a share does.
 *
 * 日本語
 * パスがどのプロセスでも同じ場所を指すかどうか。Windows の `\x` と `/x` は作業ディレクトリのドライブを使い、`C:x` はそのドライブ上の作業ディレクトリを基準にする。ドライブのルートから指定するパスか、サーバーと共有を含む UNC パスだけが同じ場所を確定できる。
 */
export function isFullyQualifiedPath(location: string): boolean {
  return os.platform() === 'win32'
    ? /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/.test(location)
    : path.isAbsolute(location);
}

export function getGlobalQwenDirLite(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  const envDir = readEnvironmentVariable(env, 'QWEN_HOME');
  if (envDir) {
    return resolveConfigPathLite(envDir);
  }
  const homeDir = os.homedir();
  if (!homeDir) {
    return path.join(os.tmpdir(), SETTINGS_DIRECTORY_NAME);
  }
  return path.join(homeDir, SETTINGS_DIRECTORY_NAME);
}

export function getSystemSettingsPath(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  const configured = readEnvironmentVariable(
    env,
    'QWEN_CODE_SYSTEM_SETTINGS_PATH',
  );
  if (configured) {
    return configured;
  }
  if (os.platform() === 'darwin') {
    return '/Library/Application Support/QwenCode/settings.json';
  }
  if (os.platform() === 'win32') {
    return 'C:\\ProgramData\\qwen-code\\settings.json';
  }
  return '/etc/qwen-code/settings.json';
}

export function getSystemDefaultsPath(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  const configured = readEnvironmentVariable(
    env,
    'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
  );
  if (configured) {
    return configured;
  }
  return path.join(
    path.dirname(getSystemSettingsPath(env)),
    'system-defaults.json',
  );
}
