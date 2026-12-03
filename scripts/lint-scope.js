/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

// 【補足】このファイルの役割: CI の lint を「PR で変更されたファイルだけ」に絞る
// インクリメンタル lint の対象範囲を決める。scripts/lint.js の main 処理から
// getLintScope() として呼ばれ、ベースコミットは .github/workflows/ci.yml が
// 環境変数 LINT_BASE_SHA（PR のベース SHA）で渡す。
// 安全側に倒す設計で、少しでも判定に自信が持てない場合（設定ファイルの変更、
// 履歴が浅すぎる等）は { full: true } を返してリポジトリ全体を lint させる。

// 【補足】変更されるとリポジトリ全体の lint 結果が変わりうるファイルかを判定する。
// ESLint/Prettier/tsconfig/yamllint/shellcheck/actionlint の設定、依存関係の
// マニフェストやロックファイル、独自 ESLint ルール（eslint-rules/）、
// lint スクリプト自体（scripts/lint*.js）が該当する。
function affectsAllFiles(file) {
  const name = basename(file);
  return (
    /^(?:eslint[.-]|\.eslintrc|\.eslintignore|prettier\.config\.|\.prettierrc|\.prettierignore|tsconfig.*\.json$|\.yamllint|\.shellcheckrc$|actionlint\.)/.test(
      name,
    ) ||
    /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.gitignore|\.gitattributes|\.editorconfig)$/.test(
      name,
    ) ||
    file.startsWith('eslint-rules/') ||
    /^scripts\/lint(?:[.-]|$)/.test(file)
  );
}

// 【補足】変更ファイルのうちシェルスクリプトだけを返す。拡張子が .sh/.zsh/.bash か、
// 拡張子なし（`#!/bin/bash` で始まるスクリプトの可能性がある）のものを候補とし、
// `file --mime-type` コマンドで実際に text/x-shellscript か確認する。
// コマンドライン長の上限を超えないよう 50 件ずつまとめて `file` を呼んでいる。
function shellScripts(files, cwd) {
  const candidates = files.filter(
    (file) =>
      !file.startsWith('integration-tests/terminal-bench/') &&
      /^([^.]+|.*\.(sh|zsh|bash))/.test(file),
  );
  const scripts = [];
  for (let index = 0; index < candidates.length; index += 50) {
    const batch = candidates.slice(index, index + 50);
    const types = execFileSync(
      'file',
      ['--brief', '--mime-type', '--', ...batch.map((file) => `./${file}`)],
      {
        cwd,
        encoding: 'utf8',
      },
    )
      .trim()
      .split('\n');
    scripts.push(
      ...batch.filter((_, offset) => types[offset] === 'text/x-shellscript'),
    );
  }
  return scripts;
}

// 【補足】lint の範囲を決めて返す。戻り値は 2 通り:
// - { full: true, reason }: 全体 lint が必要（reason はログ用の理由）
// - { full: false, eslint: [...], prettier: [...], shellcheck: bool,
//     yamllint: [...], actionlint: bool }: 各リンターの対象ファイルまたは実行要否
// 処理の流れ:
// 1. LINT_BASE_SHA が無い（push 時など）なら全体 lint。
// 2. SHA の形式（SHA-1 の 40 桁 / SHA-256 の 64 桁）を検証し、HEAD との
//    merge-base（分岐点）が一意に決まるか確認する。
// 3. shallow clone（浅い履歴）で、分岐点より上に履歴の切れ目があると差分が
//    正しく取れないので全体 lint にする。
// 4. 分岐点から HEAD までの変更ファイル一覧を取り、上記 affectsAllFiles に
//    該当するものがあれば全体 lint。
// 5. それ以外はリンターごとに対象を絞り込む。
// どこかで例外が起きても catch で全体 lint にフォールバックする。
export async function getLintScope({
  cwd = process.cwd(),
  baseSha = process.env.LINT_BASE_SHA,
} = {}) {
  if (!baseSha) return { full: true, reason: 'LINT_BASE_SHA is not set' };
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  try {
    if (!/^[a-f\d]{40}(?:[a-f\d]{24})?$/i.test(baseSha)) {
      throw new Error('LINT_BASE_SHA must be a full commit SHA');
    }
    const mergeBase = git('merge-base', '--all', baseSha, 'HEAD').trim();
    if (!/^[a-f\d]{40}(?:[a-f\d]{24})?$/i.test(mergeBase)) {
      throw new Error('No unique merge base');
    }
    if (git('rev-parse', '--is-shallow-repository').trim() === 'true') {
      const shallow = readFileSync(
        resolve(cwd, git('rev-parse', '--git-path', 'shallow').trim()),
        'utf8',
      )
        .trim()
        .split('\n');
      const aboveBase = new Set(
        git('rev-list', `${mergeBase}..HEAD`, `${mergeBase}..${baseSha}`)
          .trim()
          .split('\n'),
      );
      if (shallow.some((sha) => aboveBase.has(sha))) {
        throw new Error('Shallow history above the merge base');
      }
    }
    // Disabling rename detection includes both paths, so moving a config away
    // still invalidates every file; only the existing destination is linted.
    // リネーム検出を無効にすると移動元と移動先の両方のパスが一覧に入るため、
    // 設定ファイルを別の場所に移動した場合も全ファイルの再 lint になる。
    // lint 対象になるのは実在する移動先だけ。
    // 【補足】`-z` で NUL 区切りにして、空白や改行を含むファイル名も安全に扱う。
    const changed = git(
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      mergeBase,
      'HEAD',
      '--',
    )
      .split('\0')
      .filter(Boolean);
    if (changed.some(affectsAllFiles)) {
      return {
        full: true,
        reason: 'Lint configuration or dependencies changed',
      };
    }
    const files = changed.filter((file) => {
      try {
        return lstatSync(resolve(cwd, file)).isFile();
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      }
    });
    // Mirror the lane's own terminal-bench exclusion (getLinters().shellcheck
    // in lint.js): those paths are grep-ed out of the full lane too, so a
    // change there must not pay for a whole-repository ShellCheck.
    // 全体 lint 側の terminal-bench 除外（lint.js の getLinters().shellcheck）と揃える。
    // それらのパスは全体 lint でも grep で除外されているので、そこを変更しただけで
    // リポジトリ全体の ShellCheck を走らせるべきではない。
    const shellCandidates = changed.filter(
      (file) => !file.startsWith('integration-tests/terminal-bench/'),
    );
    const existing = new Set(files);
    const changedScripts = shellScripts(
      shellCandidates.filter((file) => existing.has(file)),
      cwd,
    );
    // Sourced helpers affect unchanged entry scripts, including deleted
    // helpers. The extensionless arm stays deliberately conservative — it
    // cannot tell a sourced helper from a Dockerfile or LICENSE — because the
    // full lane's own `file`-based selection cannot see an extensionless
    // helper either, so narrowing it here would drop coverage.
    // source される補助スクリプトは、変更されていないエントリースクリプトの結果にも
    // 影響する（削除された補助スクリプトも同様）。拡張子なしのファイルに対する判定は
    // あえて保守的にしている。source される補助スクリプトと Dockerfile や LICENSE を
    // 区別できないが、全体 lint 側の `file` コマンドによる選別も拡張子なしの補助スクリプトを
    // 拾えないため、ここで絞り込むとカバレッジが落ちてしまう。
    // 【補足】そのため shellcheck は「ファイル一覧」ではなく「全体を実行するか」の真偽値になっている。
    const shellChanged =
      changedScripts.length > 0 ||
      shellCandidates.some(
        (file) =>
          /\.(?:sh|bash|zsh)$/.test(file) || !basename(file).includes('.'),
      );
    return {
      full: false,
      // Must stay a superset of what `lint:ci` lints. Flat-config `--ext` is
      // additive to the config's own `files` scope, so the full lane also
      // lints `.mts`/`.cts` (tracked today: scripts/review-audit-layers.mts);
      // dropping them here would report green without opening the file.
      // `lint:ci` が lint する範囲の上位集合（superset）でなければならない。
      // Flat Config では `--ext` が設定ファイル自身の `files` スコープに追加される形なので、
      // 全体 lint は `.mts`/`.cts` も対象にしている（現在追跡中: scripts/review-audit-layers.mts）。
      // ここで除外すると、ファイルを開きもせずに成功（green）と報告してしまう。
      eslint: files.filter((file) => /\.[cm]?[jt]sx?$/.test(file)),
      prettier: files,
      shellcheck: shellChanged,
      yamllint: files.filter((file) => /\.ya?ml$/.test(file)),
      actionlint: changed.some(
        (file) =>
          file.startsWith('.github/workflows/') ||
          file.startsWith('.github/actions/') ||
          /(?:^|\/)action\.ya?ml$/.test(file),
      ),
    };
  } catch (error) {
    return {
      full: true,
      reason: `Incremental selection unavailable: ${error.message}`,
    };
  }
}
