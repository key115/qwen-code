#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getLintScope } from './lint-scope.js';

// 【補足】このファイルの役割: リポジトリ全体の lint を 1 つのスクリプトで実行する。
// 対象は ESLint、actionlint（GitHub Actions ワークフロー検査）、ShellCheck（シェル
// スクリプト検査）、yamllint、Prettier（書式チェック）の 5 つ（コード上は "lane" と呼ぶ）。
// - `npm run lint:all`（= `node scripts/lint.js`）で全 lane を実行。
// - CI（.github/workflows/ci.yml）は `--setup` / `--eslint` / `--actionlint` 等の
//   フラグで lane を個別に実行し、PR では scripts/lint-scope.js の判定で変更ファイル
//   だけに絞る（インクリメンタル lint）。
// - ci.yml と qwen-code-pr-review.yml はこのファイルを import して getLinters() /
//   getLinterTempDir() でリンターの事前インストールだけを行う。
// actionlint と ShellCheck は GitHub Releases からバイナリを取得し、下の
// SHA-256 ピン留め値で改ざんがないことを検証してから使う。

// 【補足】使用するリンターのバージョンと、プラットフォーム別アーカイブの SHA-256。
// バージョンを上げるときは対応するハッシュもすべて更新すること。
const ACTIONLINT_VERSION = '1.7.12';
const SHELLCHECK_VERSION = '0.11.0';
const YAMLLINT_VERSION = '1.35.1';
const ACTIONLINT_SHA256 = {
  linux_amd64:
    '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8',
  linux_arm64:
    '325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6',
  darwin_amd64:
    '5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644',
  darwin_arm64:
    'aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f',
};
const SHELLCHECK_SHA256 = {
  'linux.x86_64':
    '8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198',
  'linux.aarch64':
    '12b331c1d2db6b9eb13cfca64306b1b157a86eb69db83023e261eaa7e7c14588',
  'darwin.x86_64':
    '3c89db4edcab7cf1c27bff178882e0f6f27f7afdf54e859fa041fca10febe4c6',
  'darwin.aarch64':
    '56affdd8de5527894dca6dc3d7e0a99a873b0f004d7aabc30ae407d3f48b0a79',
};

// 【補足】環境変数由来の文字列をパスの一部として安全に使えるよう、英数字と . _ - 以外を
// `_` に置き換える（`../` によるディレクトリ脱出などを防ぐ）。
function sanitizePathPart(value) {
  return value.replace(/[^A-Za-z0-9._-]/g, '_');
}

// 【補足】展開したリンターのバイナリを置く一時ディレクトリを返す。
// - GitHub Actions 上（GITHUB_RUN_ID あり）: 実行 ID・試行回数・ジョブ名ごとに分ける。
//   同じランナーで複数ジョブが並行しても互いに上書きしないため。
// - ローカル: 作業ディレクトリのパスのハッシュで分ける（複数の worktree 対策）。
// `{ cwd = ..., env = ... } = {}` は分割代入＋デフォルト値で、テストから
// 環境を差し替えられるようにしている（Java の DI に近い発想）。
export function getLinterTempDir({
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const baseDir = env.RUNNER_TEMP || tmpdir();
  const runId = env.GITHUB_RUN_ID;

  if (runId) {
    return join(
      baseDir,
      'qwen-code-linters',
      [
        sanitizePathPart(runId),
        sanitizePathPart(env.GITHUB_RUN_ATTEMPT || '1'),
        sanitizePathPart(env.GITHUB_JOB || 'job'),
      ].join('-'),
    );
  }

  const workspaceHash = createHash('sha256')
    .update(cwd)
    .digest('hex')
    .slice(0, 16);
  return join(baseDir, 'qwen-code-linters', `local-${workspaceHash}`);
}

// 【補足】ダウンロードしたアーカイブ（.tar.gz 等）を実行をまたいで再利用する
// キャッシュディレクトリ。XDG_CACHE_HOME があればそれ、なければ ~/.cache 配下。
export function getLinterCacheDir({
  env = process.env,
  homeDir = homedir(),
} = {}) {
  return join(
    env.XDG_CACHE_HOME || join(homeDir, '.cache'),
    'qwen-code',
    'linters',
  );
}

// 【補足】リンターのアーカイブを「キャッシュ → 検証 → 必要ならダウンロード → 検証 →
// キャッシュへ保存 → 展開」する bash スクリプトを文字列として組み立てて返す。
// 生成されたスクリプトの流れ:
// 1. キャッシュからローカルにコピーし、SHA-256 を node で検証（verify_sha256）。
// 2. 失敗したら curl で最大 3 回ダウンロード（途中から再開する --continue-at -）。
// 3. 再度 SHA-256 を検証し、archiveCheck（tar -t で中身が読めるか）を実行。
// 4. mktemp の一時ファイル経由で rename し、キャッシュへアトミックに保存（失敗しても警告のみ）。
// 5. extract で展開し、executable が実行可能か確認する。
// 【補足】テンプレートリテラル内の `#` 行は bash のコメント（文字列の一部）であり、
// JavaScript のコメントではない。`${'${delay}'}` のような書き方は、JS の置換ではなく
// bash の変数展開 `${delay}` を文字列として出力するためのエスケープ。
export function getCachedArchiveInstaller({
  cacheArchive,
  localArchive,
  expectedSha256,
  downloadUrl,
  archiveCheck,
  extract,
  executable,
}) {
  if (!expectedSha256) {
    throw new Error(`Missing SHA-256 pin for ${downloadUrl}`);
  }
  return `
      set -e
      verify_sha256() {
        "${process.execPath}" -e 'const {createHash}=require("node:crypto");const {readFileSync}=require("node:fs");const actual=createHash("sha256").update(readFileSync(process.argv[1])).digest("hex");if(actual!==process.argv[2]){console.error("SHA-256 mismatch for "+process.argv[1]+": expected "+process.argv[2]+", got "+actual);process.exit(1)}' "$1" "$2"
      }
      mkdir -p "${dirname(cacheArchive)}" || true
      if ! cp "${cacheArchive}" "${localArchive}" 2>/dev/null \
        || ! verify_sha256 "${localArchive}" "${expectedSha256}"; then
        rm -f "${localArchive}"
        download_attempt=1
        download_max_attempts=3
        # curl --retry discards partial output before retrying, so keep our own
        # loop and resume at the bytes already received. The rm -f above leaves
        # no file, so attempt 1 starts at offset 0; the 33/36 branch drops the
        # partial so a mirror answering a ranged request with 200 resets to
        # offset 0 instead of re-sending the same offset until the budget is
        # spent. The budget is per archive (3 x --max-time 90 + 15s backoff), so
        # a step provisioning both archives inside one 5-minute step can still
        # cut the second one off, as curl --retry 2 could before this loop.
        while :; do
          set -- -fsSL --connect-timeout 10 --max-time 90 --continue-at -
          if curl "$@" -o "${localArchive}" "${downloadUrl}"; then
            break
          else
            curl_status=$?
          fi
          if [ "$curl_status" -eq 33 ] || [ "$curl_status" -eq 36 ]; then
            rm -f "${localArchive}"
          fi
          if [ "$download_attempt" -ge "$download_max_attempts" ]; then
            echo "Linter download failed after ${'${download_max_attempts}'} attempts (curl exit $curl_status): ${downloadUrl}" >&2
            exit "$curl_status"
          fi
          delay=$((download_attempt * 5))
          echo "Linter download failed (curl exit $curl_status); retrying in ${'${delay}'}s..." >&2
          sleep "$delay"
          download_attempt=$((download_attempt + 1))
        done
        verify_sha256 "${localArchive}" "${expectedSha256}"
        ${archiveCheck}
        cache_tmp=''
        if cache_tmp="$(mktemp "${cacheArchive}.XXXXXX")" \
          && cp "${localArchive}" "$cache_tmp" \
          && "${process.execPath}" -e 'require("node:fs").renameSync(process.argv[1],process.argv[2])' "$cache_tmp" "${cacheArchive}"; then
          :
        else
          [ -z "$cache_tmp" ] || rm -f "$cache_tmp"
          echo "Warning: could not persist linter archive to ${cacheArchive}" >&2
        fi
      fi
      ${extract}
      test -x "${executable}"
  `;
}

const TEMP_DIR = getLinterTempDir();
// Share versioned archives; extracted binaries stay job-scoped in TEMP_DIR.
// バージョン付きのアーカイブはジョブ間で共有し、展開したバイナリは TEMP_DIR 内で
// ジョブごとに分ける。
const CACHE_DIR = getLinterCacheDir();

// 【補足】Node の process.platform / process.arch を、各リンターの配布ファイル名で
// 使われるプラットフォーム表記に変換する（actionlint は linux_amd64、
// ShellCheck は linux.x86_64 のように命名規則が異なる）。Windows は非対応で例外。
function getPlatformArch() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'linux' && arch === 'x64') {
    return {
      actionlint: 'linux_amd64',
      shellcheck: 'linux.x86_64',
    };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return {
      actionlint: 'linux_arm64',
      shellcheck: 'linux.aarch64',
    };
  }
  if (platform === 'darwin' && arch === 'x64') {
    return {
      actionlint: 'darwin_amd64',
      shellcheck: 'darwin.x86_64',
    };
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return {
      actionlint: 'darwin_arm64',
      shellcheck: 'darwin.aarch64',
    };
  }
  throw new Error(`Unsupported platform/architecture: ${platform}/${arch}`);
}

/**
 * 【補足】各リンターの定義の型（JSDoc による型注釈。TypeScript の型チェックや
 * エディタ補完に使われる）。check=インストール済みか確認するコマンド、
 * installer=インストール用シェルスクリプト、run=実行用シェルスクリプト。
 * @typedef {{
 *   check: string;
 *   installer: string;
 *   run: string;
 * }}
 */

// Both git-sourced lanes stage the git file list and refuse to hand an empty
// one to the linter; build the two guard fragments once per stage (the same
// parameterized-shell pattern as getCachedArchiveInstaller) so the five
// copies cannot drift apart again.
// git のファイル一覧を元にする 2 つの lane は、どちらも一覧をいったん変数に入れ、
// 空の一覧をリンターに渡すことを拒否する。そのガード用のシェル断片を
// （getCachedArchiveInstaller と同じ「引数付きシェル断片」の方式で）1 か所で組み立て、
// 5 か所のコピーが再び食い違わないようにしている。
// 【補足】`$${variable}` は、bash の `$` に続けて JS の `${variable}` を展開したもの
// （例: variable='files' → `$files`）。
const stageGitFileList = (label) => `
      files="$(git ls-files)" || { echo "${label}: git ls-files failed; refusing to lint an empty file list" >&2; exit 1; }`;

const refuseEmptyList = (label, variable, reason) => `
      if [ -z "$${variable}" ]; then
        echo "${label}: ${reason}; refusing to pass on an empty file list" >&2
        exit 1
      fi`;

// 【補足】getLinters() の結果を 1 回だけ組み立てて使い回すためのキャッシュ（遅延初期化）。
let lintersCache;

// Built lazily: getPlatformArch() throws on platforms where the POSIX-only
// linters cannot run (e.g. Windows test hosts importing getLinterTempDir).
// 遅延して組み立てる: POSIX 専用のリンターが動かないプラットフォーム
// （例: getLinterTempDir を import する Windows のテスト環境）では getPlatformArch() が
// 例外を投げるため、モジュール読み込み時には評価しない。
/** @returns {{[linterName: string]: Linter}} */
export function getLinters() {
  if (!lintersCache) {
    const platformArch = getPlatformArch();
    const actionlintArchive = join(
      CACHE_DIR,
      `actionlint_${ACTIONLINT_VERSION}_${platformArch.actionlint}.tar.gz`,
    );
    const shellcheckArchive = join(
      CACHE_DIR,
      `shellcheck_${SHELLCHECK_VERSION}_${platformArch.shellcheck}.tar.xz`,
    );
    const actionlintLocalArchive = join(TEMP_DIR, '.actionlint.tgz');
    const shellcheckLocalArchive = join(TEMP_DIR, '.shellcheck.txz');
    lintersCache = {
      actionlint: {
        check: 'command -v actionlint',
        installer: `
      mkdir -p "${TEMP_DIR}/actionlint"
      ${getCachedArchiveInstaller({
        cacheArchive: actionlintArchive,
        localArchive: actionlintLocalArchive,
        expectedSha256: ACTIONLINT_SHA256[platformArch.actionlint],
        downloadUrl: `https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_${platformArch.actionlint}.tar.gz`,
        archiveCheck: `tar -tzf "${actionlintLocalArchive}" >/dev/null`,
        extract: `tar -xzf "${actionlintLocalArchive}" -C "${TEMP_DIR}/actionlint"`,
        executable: join(TEMP_DIR, 'actionlint', 'actionlint'),
      })}
    `,
        run: `
      actionlint \
        -color \
        -pyflakes= \
        -shellcheck= \
        -ignore 'SC2002:' \
        -ignore 'SC2016:' \
        -ignore 'SC2129:' \
        -ignore 'unexpected key "deployment" for "environment" section' \
        -ignore 'unexpected key "queue" for "concurrency" section' \
        -ignore 'label ".+" is unknown'
    `,
      },
      shellcheck: {
        check: 'command -v shellcheck',
        installer: `
      mkdir -p "${TEMP_DIR}/shellcheck"
      ${getCachedArchiveInstaller({
        cacheArchive: shellcheckArchive,
        localArchive: shellcheckLocalArchive,
        expectedSha256: SHELLCHECK_SHA256[platformArch.shellcheck],
        downloadUrl: `https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.${platformArch.shellcheck}.tar.xz`,
        archiveCheck: `tar -tf "${shellcheckLocalArchive}" >/dev/null`,
        extract: `tar -xf "${shellcheckLocalArchive}" -C "${TEMP_DIR}/shellcheck" --strip-components=1`,
        executable: join(TEMP_DIR, 'shellcheck', 'shellcheck'),
      })}
    `,
        // Stage the list and refuse to pass on an empty one: the final sed
        // swallows every upstream status, so an empty git ls-files (the
        // 2026-09-24 dubious-ownership failure, #12647) otherwise passed
        // the lane having linted nothing.
        // 一覧を変数に入れ、空なら先へ渡さず失敗させる。末尾の sed がパイプ上流の
        // 終了ステータスをすべて飲み込んでしまうため、git ls-files が空を返した場合
        // （2026-09-24 の dubious-ownership 障害、#12647）に、何も lint せずに
        // lane が成功扱いになっていた。
        // 【補足】処理: git ls-files → terminal-bench を除外 → 拡張子なし or .sh 系に絞る →
        // `file --mime-type` で本当にシェルスクリプトか判定 → shellcheck を全ルール有効で実行。
        // sed で note/style を warning に置き換えて、CI の注釈として目立たせている【推測】。
        run: `${stageGitFileList('shellcheck')}
      candidates="$(printf '%s\\n' "$files" | grep -v '^integration-tests/terminal-bench/' | grep -E '^([^.]+|.*\\.(sh|zsh|bash))')"${refuseEmptyList(
        'shellcheck',
        'candidates',
        'git ls-files matched no shell-script candidates',
      )}
      scripts="$(printf '%s\\n' "$candidates" | xargs file --mime-type | grep 'text/x-shellscript' | awk '{ print substr($1, 1, length($1)-1) }')"${refuseEmptyList(
        'shellcheck',
        'scripts',
        'file --mime-type detected no shell scripts',
      )}
      printf '%s\\n' "$scripts" | xargs shellcheck \\
        --check-sourced \\
        --enable=all \\
        --exclude=SC2002,SC2129,SC2310 \\
        --severity=style \\
        --format=gcc \\
        --color=never | sed -e 's/note:/warning:/g' -e 's/style:/warning:/g'
    `,
      },
      yamllint: {
        check: 'command -v yamllint',
        installer: `pip3 install --user "yamllint==${YAMLLINT_VERSION}"`,
        // Stage the list and refuse to run on an empty one: when git
        // ls-files dies (the 2026-09-24 dubious-ownership failure, #12647)
        // the lane must fail on git's error, not on yamllint's usage screen
        // from a zero-file invocation — and `xargs -r` would turn that
        // failure into a false green.
        // 一覧を変数に入れ、空なら実行を拒否する。git ls-files が失敗した場合
        // （2026-09-24 の dubious-ownership 障害、#12647）、lane は git のエラーで
        // 失敗すべきであり、ファイル 0 件で起動した yamllint の使い方表示で
        // 失敗すべきではない。また `xargs -r` を使うと、その失敗が誤った成功（false green）になってしまう。
        run: `${stageGitFileList('yamllint')}
      files="$(printf '%s\\n' "$files" | grep -E '\\.(yaml|yml)')"${refuseEmptyList(
        'yamllint',
        'files',
        'git ls-files matched no yaml files',
      )}
      printf '%s\\n' "$files" | xargs yamllint --format github
    `,
      },
    };
  }
  return lintersCache;
}

// tempDir defaults to the module TEMP_DIR on purpose: getLinters() builds
// every installer and extract path from that same constant, so a tempDir
// that differs from it would put a directory nothing was installed into on
// PATH.
// tempDir の既定値が意図的にモジュールの TEMP_DIR になっているのは、getLinters() が
// すべてのインストール先と展開先のパスを同じ定数から組み立てるため。TEMP_DIR と
// 異なる tempDir を使うと、何もインストールされていないディレクトリを PATH に
// 入れることになる。
// 【補足】lint コマンド実行時の PATH を作る。node_modules/.bin（eslint, prettier）、
// 展開した actionlint/shellcheck、pip --user でのインストール先（yamllint）を追加する。
export function getLinterPath({
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  tempDir = TEMP_DIR,
} = {}) {
  const nodeBin = join(cwd, 'node_modules', '.bin');
  let path = `${nodeBin}:${tempDir}/actionlint:${tempDir}/shellcheck:${env.PATH}`;
  if (platform === 'darwin') {
    path = `${path}:${env.HOME}/Library/Python/3.12/bin`;
  } else if (platform === 'linux') {
    path = `${path}:${env.HOME}/.local/bin`;
  }
  return path;
}

// 【補足】シェルコマンドを lint 用 PATH で同期実行し、成功なら true、
// 非ゼロ終了なら false を返す（例外は呼び出し側に投げない）。
function runCommand(command, stdio = 'inherit') {
  try {
    const env = { ...process.env };
    env.PATH = getLinterPath();
    execSync(command, { stdio, env });
    return true;
  } catch (_e) {
    return false;
  }
}

// 【補足】必要なリンターがなければインストールする（`--setup` または引数なしで実行）。
// インクリメンタル lint で対象ファイルがない lane のリンターはインストールを省く。
// scope[linter] は配列（対象ファイル）か真偽値なので、`?.length`（配列が空でないか）と
// `=== true` の両方で判定している。
export function setupLinters(scope = { full: true }) {
  console.log('Setting up linters...');
  rmSync(TEMP_DIR, { recursive: true, force: true });
  mkdirSync(TEMP_DIR, { recursive: true });

  const linters = getLinters();
  for (const linter in linters) {
    if (!scope.full && !scope[linter]?.length && scope[linter] !== true)
      continue;
    const { check, installer } = linters[linter];
    if (!runCommand(check, 'ignore')) {
      console.log(`Installing ${linter}...`);
      if (!runCommand(installer)) {
        console.error(
          `Failed to install ${linter}. Please install it manually.`,
        );
        process.exit(1);
      }
    }
  }
  console.log('All required linters are available.');
}

export function runESLint() {
  console.log('\nRunning ESLint...');
  if (!runCommand('npm run lint:ci')) {
    process.exit(1);
  }
}

export function runActionlint() {
  console.log('\nRunning actionlint...');
  if (!runCommand(getLinters().actionlint.run)) {
    process.exit(1);
  }
}

export function runShellcheck() {
  console.log('\nRunning shellcheck...');
  if (!runCommand(getLinters().shellcheck.run)) {
    process.exit(1);
  }
}

export function runYamllint() {
  console.log('\nRunning yamllint...');
  if (!runCommand(getLinters().yamllint.run)) {
    process.exit(1);
  }
}

// `--check`, not `--write`. `--write` reformats in place and exits 0
// whether or not anything changed, and no caller inspects the tree
// afterwards, so for the life of this script the Prettier lane reported a
// pass on unformatted code and CI discarded the rewrites when the job
// ended. ESLint does not cover the gap either: eslint.config.js loads
// eslint-config-prettier, which turns formatting rules off rather than
// enforcing them. `npm run format` remains the way to fix what this
// reports.
// `--write` ではなく `--check` を使う。`--write` はその場で整形し、変更の有無に
// かかわらず終了コード 0 で終わる。しかも後でファイルツリーを確認する呼び出し元も
// ないため、このスクリプトができてからずっと、Prettier の lane は未整形のコードに
// 対して成功を報告し、CI はジョブ終了時に書き換えを捨てていた。ESLint もこの穴を
// 埋めない: eslint.config.js は eslint-config-prettier を読み込んでおり、これは
// 書式ルールを強制するのではなく無効化するものだからである。ここで報告された
// 問題は、従来どおり `npm run format` で直す。
export function runPrettier() {
  console.log('\nRunning Prettier...');
  if (!runCommand('prettier --experimental-cli --check .')) {
    process.exit(1);
  }
}

// Prettier's experimental CLI only discovers a config or ignore file in the
// directory it starts from, so the lane has to chdir. One spawn per touched
// directory pays a cold start each (0.24 s measured, against a 37 s whole-repo
// run), which inverts on a wide diff: this repository holds 655 directories
// with prettier-eligible files. Group by the nearest ancestor that actually
// carries one instead, so a diff without nested configuration costs a single
// spawn.
// Prettier の実験的 CLI（experimental CLI）は、起動したディレクトリにある設定ファイルや
// ignore ファイルしか見つけないため、lane 側でディレクトリを移動する必要がある。
// 変更のあったディレクトリごとに 1 回起動すると毎回コールドスタートの時間がかかり
// （実測 0.24 秒。リポジトリ全体の実行は 37 秒）、差分が広いと逆に遅くなる:
// このリポジトリには Prettier 対象ファイルを含むディレクトリが 655 個ある。
// そこで、実際に設定ファイルを持つ最も近い祖先ディレクトリごとにまとめる。
// これにより、ネストした設定がない差分なら起動は 1 回で済む。
const PRETTIER_CONFIG_FILE =
  /^(?:\.prettierrc(?:\.[^/]+)?|prettier\.config\.(?:js|cjs|mjs|ts)|\.prettierignore|\.gitignore)$/;

// 【補足】ファイルが属する「Prettier グループ」= 設定/ignore ファイルを持つ最も近い
// 祖先ディレクトリを返す（見つからなければリポジトリルート '.'）。
// 各ディレクトリの判定結果は cache（Map）に保存し、readdir の繰り返しを避ける。
function prettierGroupFor(cwd, file, cache) {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    if (!cache.has(directory)) {
      let carriesConfig = false;
      try {
        carriesConfig = readdirSync(join(cwd, directory)).some((name) =>
          PRETTIER_CONFIG_FILE.test(name),
        );
      } catch {
        // An unreadable directory carries nothing this lane could load.
        // 読めないディレクトリには、この lane が読み込める設定もない。
      }
      cache.set(directory, carriesConfig);
    }
    if (cache.get(directory)) return directory;
    if (directory === '.' || directory === '') return '.';
  }
}

// 【補足】インクリメンタル lint 用: 指定ファイルだけに対してリンター（eslint /
// yamllint / prettier）を実行する。1 つでも失敗したら最後に終了コード 1 で終わる。
function runChangedFiles(command, options, files) {
  if (files.length === 0) {
    console.log(`Skipping ${command}: no relevant changed files.`);
    return;
  }
  console.log(`\nRunning ${command} on ${files.length} selected files...`);
  // Explicit targets do not make the experimental Prettier CLI discover
  // nested config/ignore files. Start in the nearest directory that carries
  // one (see prettierGroupFor) and name each target relative to that
  // directory, so the file Prettier resolves is the file that was selected —
  // a bare basename would miss every file that sits below its group directory.
  // ターゲットを明示しても、実験的 Prettier CLI はネストした config/ignore ファイルを
  // 見つけない。そこで、それらを持つ最も近いディレクトリ（prettierGroupFor 参照）から
  // 起動し、各ターゲットをそのディレクトリからの相対パスで指定する。こうすると Prettier が
  // 解決するファイルが選択したファイルと一致する。ファイル名だけ（basename）を渡すと、
  // グループディレクトリより深い階層のファイルをすべて取りこぼす。
  // 【補足】Object.groupBy は Node 21+ の組み込み関数で、キー関数の結果ごとに配列へ振り分ける。
  const root = process.cwd();
  const configCache = new Map();
  const groups =
    command === 'prettier'
      ? Object.groupBy(files, (file) =>
          prettierGroupFor(root, file, configCache),
        )
      : { '.': files };
  // Accumulate failures instead of exiting on the first non-zero status:
  // Prettier runs per directory with directory-relative targets, so its own
  // output never names the directory, and aborting would leave the remaining
  // directories unchecked and unreported in the same run.
  // 最初の非ゼロ終了で即座に終了せず、失敗を記録して続行する。Prettier は
  // ディレクトリごとに相対パスで実行されるので、その出力にはディレクトリ名が出ない。
  // 途中で中断すると、残りのディレクトリが同じ実行内で未チェック・未報告のままになる。
  let failed = false;
  for (const [directory, selected] of Object.entries(groups)) {
    const targets =
      command === 'prettier'
        ? selected.map((file) => posix.relative(directory, file))
        : selected;
    if (command === 'prettier') console.log(`\nChecking ${directory}`);
    // 50 keeps argv far below the OS limit while leaving room for long paths.
    // 50 件ずつにすれば、長いパスがあっても引数リストが OS の上限を大きく下回る。
    for (let index = 0; index < targets.length; index += 50) {
      const result = spawnSync(
        command,
        [
          ...options,
          // Prettier's experimental CLI escapes paths after `--` as globs.
          // The ./ prefix already prevents filenames being parsed as options.
          // Prettier の実験的 CLI は `--` 以降のパスをグロブとしてエスケープしてしまう。
          // ファイル名がオプションとして解釈されるのは ./ 接頭辞で既に防いでいる。
          ...(command === 'prettier' ? [] : ['--']),
          ...targets.slice(index, index + 50).map((file) => `./${file}`),
        ],
        {
          cwd: join(root, directory),
          env: { ...process.env, PATH: getLinterPath() },
          stdio: 'inherit',
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      if (result.error) console.error(result.error.message);
      if (result.status !== 0) failed = true;
    }
  }
  if (failed) process.exit(1);
}

// A history fallback is the one full scan nobody expects: the lane stays
// green while every file is checked, so without a signal the optimization can
// silently stop working — after #15381 a failing history fetch made 3 of 8
// sampled PR runs fall back to full lint with nothing in the UI showing it.
// Falling back because a lint config or dependency changed is routine and
// stays quiet. The summary is deduplicated because every lane invokes this
// script separately.
// 履歴不足によるフォールバックは、誰も予期しない唯一の全体スキャンである。全ファイルを
// 検査しても lane は成功のままなので、何か合図を出さないと最適化が知らないうちに
// 効かなくなる。実際 #15381 の後、履歴取得の失敗で PR 実行 8 件中 3 件が全体 lint に
// フォールバックしていたが、UI 上には何も表示されなかった。lint 設定や依存関係の変更による
// フォールバックは日常的なものなので通知しない。各 lane がこのスクリプトを別々に
// 呼び出すため、サマリーへの出力は重複を除いている。
// 【補足】`::warning::` は GitHub Actions のワークフローコマンドで、実行画面に警告注釈を出す。
// GITHUB_STEP_SUMMARY はジョブのサマリー（Markdown）ファイルのパス。
function announceHistoryFallback(scope) {
  const reason = scope.full ? (scope.reason ?? '') : '';
  if (!reason.startsWith('Incremental selection unavailable:')) return;
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  console.log(`::warning::${reason}; running the full lint`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const line = `- Incremental lint unavailable: ${reason}\n`;
  try {
    if (readFileSync(summary, 'utf8').includes(reason)) return;
  } catch {
    // Missing summary file is the normal first-write case.
    // サマリーファイルがないのは、最初の書き込み時の通常のケース。
  }
  appendFileSync(summary, line);
}

// 【補足】エントリーポイント。引数なしなら全 lane（＋セットアップ）を実行し、
// `--eslint` 等のフラグがあればその lane だけを実行する。
// 1. getLintScope() で全体 lint かインクリメンタルかを決める。
// 2. インクリメンタルなら Prettier の対象を、Prettier がパーサーを推定できる
//    （= 対応している）ファイルだけに絞る。
// 3. 必要ならリンターをセットアップし、lane を順に実行する。
async function main() {
  const args = process.argv.slice(2);

  const scope = await getLintScope();
  if (
    !scope.full &&
    scope.prettier.length &&
    (args.length === 0 || args.includes('--prettier'))
  ) {
    const { getFileInfo } = await import('prettier');
    const supported = await Promise.all(
      scope.prettier.map(async (file) =>
        (await getFileInfo(file)).inferredParser ? file : null,
      ),
    );
    scope.prettier = supported.filter(Boolean);
  }
  console.log(
    scope.full ? `Full lint: ${scope.reason}` : 'Incremental PR lint.',
  );
  announceHistoryFallback(scope);
  if (args.length === 0 || args.includes('--setup')) setupLinters(scope);
  const lanes = {
    eslint: () =>
      scope.full
        ? runESLint()
        : runChangedFiles(
            'eslint',
            // `lint:ci` in package.json stays the source of truth for the
            // policy: flat-config `--ext` is additive to the config's own
            // `files` scope, and `lint-scope.js` selects the same file types.
            // Keep the three in step — a flag added only there is not applied
            // to this path, and `--no-warn-ignored` is required because
            // eslint.config.js globally ignores tracked vendored trees.
            // ポリシーの正（source of truth）は package.json の `lint:ci` のままとする。
            // Flat Config の `--ext` は設定自身の `files` スコープへの追加であり、
            // `lint-scope.js` も同じ種類のファイルを選ぶ。この 3 つを揃えておくこと。
            // `lint:ci` だけに追加したフラグはこの経路には適用されない。
            // `--no-warn-ignored` は、eslint.config.js が追跡対象のベンダー
            // （vendored）ディレクトリをグローバルに無視しているため必須
            // （無視対象を明示指定すると警告になり、--max-warnings 0 で失敗するため）。
            ['--ext', '.ts,.tsx', '--max-warnings', '0', '--no-warn-ignored'],
            scope.eslint,
          ),
    actionlint: () => {
      if (scope.full || scope.actionlint) runActionlint();
      else console.log('Skipping actionlint: no workflow or action changes.');
    },
    shellcheck: () => {
      if (scope.full || scope.shellcheck) runShellcheck();
      else console.log('Skipping shellcheck: no shell or helper changes.');
    },
    yamllint: () =>
      scope.full
        ? runYamllint()
        : runChangedFiles('yamllint', ['--format', 'github'], scope.yamllint),
    prettier: () =>
      scope.full
        ? runPrettier()
        : runChangedFiles(
            'prettier',
            ['--experimental-cli', '--check', '--ignore-unknown'],
            scope.prettier,
          ),
  };
  for (const [name, run] of Object.entries(lanes)) {
    if (args.length === 0 || args.includes(`--${name}`)) run();
  }
  if (args.length === 0) console.log('\nAll linting checks passed!');
}

// Run the CLI only when this file IS the entry point. The CI provisioning
// steps import the installer helpers (`getLinters`, `getLinterTempDir`); an
// unconditional main() made every such import execute a full lint pass
// instead of installing anything, silently, under continue-on-error
// (PR #16001 review, round 4). The argv[1] guard keeps `node -e` imports
// (no argv[1]) inert too.
// このファイルがエントリーポイントそのものである場合にだけ CLI を実行する。CI の
// プロビジョニング手順はインストール用ヘルパー（`getLinters`, `getLinterTempDir`）を
// import している。以前は main() を無条件に呼んでいたため、そうした import のたびに
// 何もインストールせず全体 lint が走り、しかも continue-on-error のせいで気づかれなかった
// （PR #16001 のレビュー、第 4 ラウンド）。argv[1] のチェックにより、`node -e` からの
// import（argv[1] がない）でも何も実行されない。
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
