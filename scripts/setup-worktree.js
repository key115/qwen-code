/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 追加の Git ワークツリー（git worktree）向けに依存関係を
// インストールするセットアップスクリプト（`node scripts/setup-worktree.js`）。
// 1. package.json の packageManager で固定された pnpm を Corepack 経由で使う。
// 2. まず --offline（共有ストアのキャッシュのみ）で `pnpm install --frozen-lockfile` を試し、
//    ダメならレジストリ接続を許す --prefer-offline で再試行する。
// 3. 成功後、条件が揃えば Husky（Git フック管理ツール）でフックを設置する。
// QWEN_SKIP_PREPARE=1 で prepare スクリプトのビルドを省くため、パッケージのテスト前には
// `npm run build` が別途必要（AGENTS.md 参照）。CI では .github/workflows/pnpm-worktree-smoke.yml で使われる。

import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { constants as osConstants } from 'node:os';
import { delimiter, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getPinnedPnpmPackage } from './pnpm-package.js';

const corepack = process.platform === 'win32' ? 'corepack.cmd' : 'corepack';
// The script lives in <repo>/scripts, so it bootstraps the checkout it
// belongs to no matter which directory the caller runs it from.
// （このスクリプトは <repo>/scripts にあるので、呼び出し元がどのディレクトリで実行しても、
// 自分が属するチェックアウトをセットアップ対象にする）
const rootDir = fileURLToPath(new URL('..', import.meta.url));
// 【補足】戻り値は使わず、packageManager に pnpm のバージョン固定が正しく書かれているかの
// 検証として呼んでいる【推測】（不正なら scripts/pnpm-package.js 側で例外になる）。
getPinnedPnpmPackage(
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')),
);
const env = {
  ...process.env,
  QWEN_SKIP_PREPARE: '1',
  QWEN_SKIP_NOTICE_GENERATION: '1',
};

// A spread of process.env is an ordinary object: on Windows the path
// variable canonically arrives as `Path`, so a case-sensitive `env.PATH`
// read misses it and corepack is never found.
// （process.env をスプレッドした結果はただの普通のオブジェクト。Windows では PATH 変数が
// 正式には `Path` という名前で来るため、大文字小文字を区別する `env.PATH` の読み取りでは
// 見つからず、corepack を発見できない。そのため Windows では名前を大文字比較で探す）
function envValue(name) {
  if (process.platform !== 'win32') return env[name];
  const key = Object.keys(env).find((key) => key.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function pathValue() {
  return envValue('PATH') ?? '';
}

// A PATH entry only counts when it can actually be executed. `existsSync`
// alone also accepts a directory named `corepack`, or the file a partially
// removed Node toolchain leaves without its exec bit: the spawn below then
// fails with EACCES and the caller loses the actionable message this script
// prints for a missing Corepack. Windows decides executability by extension
// rather than a mode bit, so there the file check is the whole test.
//
// 日本語
// PATH のエントリは、実際に実行できる場合だけ有効とみなす。`existsSync` だけでは
// `corepack` という名前のディレクトリや、中途半端に削除された Node ツールチェーンが残した
// 実行ビットのないファイルも受け入れてしまう。すると後続の spawn が EACCES で失敗し、
// このスクリプトが Corepack 不在時に出す分かりやすいメッセージが利用者に届かない。
// Windows は実行可否をモードビットではなく拡張子で決めるので、そこではファイルかどうかの確認だけで済ませる。
function isExecutableFile(candidate) {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 【補足】PATH を区切り文字（POSIX は ':'、Windows は ';'）で分割し、各ディレクトリに command が
// 実行可能ファイルとして存在するか順に調べる（`which` 相当）。Windows の PATH エントリは
// "..." で囲まれることがあるので引用符を外し、空エントリはカレント（'.'）扱いにする。
function findOnPath(command) {
  for (const entry of pathValue().split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    const candidate = resolve(directory || '.', command);
    if (isExecutableFile(candidate)) return candidate;
  }

  return undefined;
}

const corepackPath = findOnPath(corepack);
if (!corepackPath) {
  console.error(
    'worktree setup failed: Corepack is required to verify the pinned pnpm package',
  );
  process.exit(1);
}

// 【補足】`corepack pnpm <args>` をリポジトリルートで実行する。stdio: 'inherit' で出力を
// そのまま端末に流す。Windows では .cmd を起動するため shell: true が必要。
function runPnpm(args) {
  return spawnSync(corepack, ['pnpm', ...args], {
    cwd: rootDir,
    env,
    shell: process.platform === 'win32',
    stdio: 'inherit',
  });
}

// 【補足】現在の git 設定 core.hooksPath を読む。値があれば文字列、未設定なら undefined。
function getHooksPath() {
  const result = spawnSync('git', ['config', '--get', 'core.hooksPath'], {
    cwd: rootDir,
    env,
    encoding: 'utf8',
  });
  if (result.status === 0) return result.stdout.trim();
  // git exits 1 when the key is absent, and a spawn failure means git itself
  // is unavailable — the ownership probe below reports that shape as having
  // no repository. Any other status is a read failure (a refused config on a
  // shared host, a config error) the hooks decision must not be made from.
  // （キーが存在しないと git は終了コード 1 を返す。spawn 自体の失敗は git がない状態で、
  // 下の所有判定はその場合を「リポジトリなし」として報告する。それ以外の終了コードは
  // 読み取り失敗（共有ホストで設定読み取りが拒否された、設定エラーなど）であり、
  // そこからフック設置の判断をしてはいけないので、エラー終了する）
  if (result.status === 1 || result.error) return undefined;
  console.error(
    `worktree setup failed: could not read core.hooksPath (${result.stderr.trim()})`,
  );
  process.exit(1);
}

// Husky runs `git config core.hooksPath .husky/_` with no --worktree, so the
// value always lands in the config of the root that owns the repository while
// the `.husky/_` wrappers are created in the working directory it was invoked
// from. Git names that root: `--git-dir` differs from `--git-common-dir` only
// in a linked worktree, whose config every sibling worktree shares. The shape
// of `.git` is no proxy for it — a file also means a `--separate-git-dir` clone
// or a submodule, which own their config, and no `.git` means no repository.
//
// 日本語
// Husky は --worktree なしで `git config core.hooksPath .husky/_` を実行する。そのため値は常に
// リポジトリを所有するルートの設定に書き込まれる一方、`.husky/_` のラッパー群は Husky を
// 起動した作業ディレクトリに作られる。どれが所有ルートかは Git が教えてくれる:
// `--git-dir` と `--git-common-dir` が異なるのはリンクされたワークツリーの場合だけで、その設定は
// 兄弟ワークツリー全体で共有される。`.git` の形（ファイルかディレクトリか）は判断材料にならない —
// ファイルの `.git` は `--separate-git-dir` で作ったクローンやサブモジュールでもあり得て、
// それらは自分の設定を所有している。`.git` がなければリポジトリではない。
// 【補足】戻り値: 'owns'（自分が設定を所有）/ 'linked'（リンクされたワークツリー）/ 'none'（リポジトリなし）。
function repositoryConfigOwnership() {
  const probe = spawnSync(
    'git',
    ['rev-parse', '--git-dir', '--git-common-dir'],
    { cwd: rootDir, env, encoding: 'utf8' },
  );
  if (probe.status !== 0) return 'none';
  const [gitDir, commonDir] = probe.stdout.trim().split(/\r?\n/);
  return gitDir === commonDir ? 'owns' : 'linked';
}

// 【補足】指定のキャッシュモード（--offline / --prefer-offline）で pnpm install を行う。
// インストール成功時は Husky の扱いまで決めて必ず process.exit する（この関数から戻らない）。
// 失敗時だけ result を返し、呼び出し側が再試行するかを判断する。
// Husky を実行しない条件: HUSKY=0、core.hooksPath が別の値（他のフック管理を使用中）、
// リポジトリなし、またはリンクされたワークツリーで hooksPath 未設定。
function install(cacheMode) {
  const result = runPnpm(['install', '--frozen-lockfile', cacheMode]);
  if (result.status === 0) {
    const hooksPath = getHooksPath();
    if (
      envValue('HUSKY') === '0' ||
      (hooksPath !== undefined && hooksPath !== '.husky/_')
    ) {
      exitWithResult(result);
    }
    // Without a repository there is no config for husky to write. With the key
    // unset in a linked worktree, husky's write would add it to the config
    // every worktree of this repository shares while only this checkout
    // receives `.husky/_`, silently repointing hook resolution for roots that
    // never got the wrappers. Leave both alone and say so instead.
    //
    // 日本語
    // リポジトリがなければ、Husky が書き込む設定がそもそもない。リンクされたワークツリーで
    // キーが未設定のまま Husky に書かせると、このリポジトリの全ワークツリーが共有する設定に
    // 値が追加される一方、`.husky/_` を受け取るのはこのチェックアウトだけになり、ラッパーを
    // 持たない他のルートのフック解決先を黙って書き換えてしまう。どちらも触らず、その旨を表示する。
    const ownership = repositoryConfigOwnership();
    if (
      ownership === 'none' ||
      (hooksPath === undefined && ownership === 'linked')
    ) {
      console.log(
        ownership === 'none'
          ? 'worktree setup: git could not resolve a repository for this ' +
              'checkout; skipping Husky because there is no repository config ' +
              'for it to write.'
          : 'worktree setup: core.hooksPath is unset and this checkout does not ' +
              'own the repository config; skipping Husky so the hooks path is ' +
              'not rewritten for every other worktree. Re-run this script here ' +
              'once hooks are installed in the primary checkout.',
      );
      exitWithResult(result);
    }
    // Husky exits 0 on every soft failure (`.git can't be found`, a refused
    // `git config` write), so success takes both proofs: the config value says
    // git will use the hooks, and a wrapper on disk says husky wrote them here.
    //
    // 日本語
    // Husky はあらゆる軽微な失敗（`.git can't be found`、`git config` 書き込みの拒否）でも
    // 終了コード 0 を返す。そのため成功とみなすには 2 つの証拠が必要: 設定値が「git がこの
    // フックを使う」ことを示し、かつディスク上のラッパー（pre-commit）が「Husky がここに書いた」ことを示すこと。
    const husky = runPnpm(['exec', 'husky']);
    if (
      husky.status === 0 &&
      (getHooksPath() !== '.husky/_' ||
        !existsSync(resolve(rootDir, '.husky', '_', 'pre-commit')))
    ) {
      console.error('worktree setup failed: Husky did not install hooks');
      process.exit(1);
    }
    exitWithResult(husky);
  }
  return result;
}

// 【補足】spawnSync の結果をこのプロセスの終了コードに写す。spawn 失敗は 1、シグナルで
// 殺された場合は Unix の慣習どおり 128 + シグナル番号（例: SIGINT=2 → 130）で終了する。
function exitWithResult(result) {
  if (result.error) {
    console.error(`worktree setup failed: ${result.error.message}`);
    process.exit(1);
  }

  if (result.signal) {
    console.error(`worktree setup killed by signal ${result.signal}`);
    const signalNumber = osConstants.signals[result.signal];
    process.exit(signalNumber ? 128 + signalNumber : 1);
  }

  process.exit(result.status ?? 1);
}

// install() exits the process on every path where the install succeeded, so it
// returns only a failed result and the registry retry below is the only
// decision left for this driver to make.
//
// 日本語
// install() はインストールが成功したすべての経路でプロセスを終了させるので、戻ってくるのは
// 失敗した結果だけ。このドライバーに残された判断は、下のレジストリ再試行をするかどうかだけ。
// 【補足】spawn エラー・シグナル・128 以上の終了コード（シグナル由来とみなせる）なら
// 再試行せずそのまま終了する。通常の失敗（キャッシュ不足など）のときだけ再試行する。
const cachedInstall = install('--offline');

if (
  cachedInstall.error ||
  cachedInstall.signal ||
  (cachedInstall.status !== null && cachedInstall.status >= 128)
) {
  exitWithResult(cachedInstall);
}

console.warn('Cached install unavailable; retrying with registry access.');
exitWithResult(install('--prefer-offline'));
