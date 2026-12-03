#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リリース用 GitHub Actions ワークフローから CLI として呼ばれる
// 「リリースして安全か」を判定するガードスクリプト。モードは 2 つ:
//   - `--assert-unreleased=<version>`: そのバージョンが npm / git タグ / GitHub Release の
//     どこにもまだ出ていないことを確認する（出荷済みバージョンへの force push を防ぐ）。
//   - `--assert-channel-resumable --version=<v> --tag=<dist-tag>`: 途中で失敗したリリースを
//     再開（resume）しても npm の dist-tag（latest / preview / nightly など）を巻き戻さないか確認する。
// 結果は終了コードで返し（0=OK、1/3/4=決定的な拒否、2=一時的な調査失敗でリトライ対象）、
// ワークフロー側（run-release-step.sh など）がこれを見て分岐する。
// scripts/tests/release-workflow.test.js などのテストが関数を直接 import して検証している。
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RELEASE_WORKSPACES } from './release-packages.mjs';

export const PUBLISHED_PACKAGES = [
  '@qwen-code/qwen-code',
  ...RELEASE_WORKSPACES,
];

// Deliberately a copy of `scripts/lib/release-helpers.js`, not an import:
// the workflow's sparse checkout excludes `scripts/lib/`, so importing it
// resolves in every test lane and throws ERR_MODULE_NOT_FOUND only in the
// publish job. `scripts/tests/release-workflow.test.js` pins the two bodies
// identical — widen or harden them together, and never widen this copy alone:
// treating a rate-limited probe as "release absent" would let the force push
// proceed over a shipped version.
//
// 日本語
// `scripts/lib/release-helpers.js` を import せず、意図的にコピーしている。
// ワークフローのスパースチェックアウト（sparse checkout）では `scripts/lib/` が除外されるため、
// import するとテスト環境ではすべて解決できるのに、publish ジョブでだけ ERR_MODULE_NOT_FOUND で落ちる。
// `scripts/tests/release-workflow.test.js` が 2 つの関数本体の一致を固定しているので、
// 判定条件を広げる・厳しくするときは両方同時に行い、このコピーだけを広げてはならない。
// レート制限で失敗した問い合わせを「リリースが存在しない」と扱うと、出荷済みバージョンの上に
// force push が進んでしまうため。
// 【補足】`gh release view` が失敗したとき、それが「本当にリリースが無い（Not Found）」なのか
// 「通信エラー等」なのかをエラーメッセージで判別する。true のときだけ「未リリース」とみなせる。
function isExpectedMissingGitHubRelease(error) {
  const stderr = error.stderr?.toString() ?? '';
  const stdout = error.stdout?.toString() ?? '';
  const message = `${error.message}\n${stderr}\n${stdout}`;
  return message.includes('release not found') || message.includes('Not Found');
}

// 【補足】リリースとして許可するバージョン形式: `1.2.3`、`1.2.3-preview.4`、
// `1.2.3-nightly.20260101.abcdef0`（日付 8 桁 + 短縮コミット SHA）のいずれか。
const RELEASE_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:-preview\.\d+|-nightly\.\d{8}\.[0-9a-f]+)?$/;

// 【補足】指定バージョンがどこにも出荷されていないことを確認し、出荷済みなら例外を投げる。
// 調べる順序と考え方:
// 1. npm: 公開対象の全パッケージについて `npm view <pkg>@<version>` を実行。
//    E404（未公開）は正常。1 つも見つかっていない段階での E404 以外のエラーは「調査失敗」として投げる
//    （すでに 1 件見つかっていれば出荷済みと確定しているので、以降のエラーは無視してよい）。
// 2. npm に無ければ git の origin に `v<version>` タグがあるか確認。
//    `git ls-remote --exit-code` は一致なしのとき終了コード 2 を返すので、2 以外は調査失敗。
// 3. それも無ければ GitHub Release の有無を `gh release view` で確認。
// 4. どこかで見つかれば error.code = 'VERSION_SHIPPED' の例外を投げる。
// error.code は runAssertVersionCli() が終了コードに変換するために使う。
export function assertVersionUnreleased(version) {
  if (typeof version !== 'string' || !RELEASE_VERSION_PATTERN.test(version)) {
    const error = new Error(
      'assert-unreleased requires a version in release format, e.g. --assert-unreleased=1.2.3',
    );
    // Not a probe failure: a malformed version is refused identically on
    // every attempt, so it must not land in the exit-2 bucket that
    // run-release-step.sh retries three times while logging it as one
    // transient probe error.
    // 日本語
    // これは調査（probe）の失敗ではない。形式不正なバージョンは何度試しても同じく拒否されるので、
    // run-release-step.sh が 3 回リトライし「一時的な調査エラー」として記録する終了コード 2 の
    // 区分に入れてはならない。
    error.code = 'VERSION_FORMAT';
    throw error;
  }

  const shippedTo = [];
  for (const pkg of PUBLISHED_PACKAGES) {
    try {
      const output = execSync(`npm view ${pkg}@${version} version`)
        .toString()
        .trim();
      if (output === version) shippedTo.push(pkg);
    } catch (error) {
      if (shippedTo.length === 0 && !error.message?.includes('E404')) {
        throw new Error(
          `Failed to verify ${pkg}@${version} on npm: ${error.message}`,
        );
      }
    }
  }

  if (shippedTo.length === 0) {
    try {
      execSync(`git ls-remote --exit-code origin "refs/tags/v${version}"`);
      shippedTo.push(`origin tag v${version}`);
    } catch (error) {
      if (error.status !== 2) {
        throw new Error(
          `Failed to verify tag v${version} on origin: ${error.message}`,
        );
      }
    }
  }

  if (shippedTo.length === 0) {
    try {
      const output = execSync(
        `gh release view "v${version}" --json tagName --jq .tagName`,
      )
        .toString()
        .trim();
      if (output === `v${version}`)
        shippedTo.push(`GitHub release v${version}`);
    } catch (error) {
      if (!isExpectedMissingGitHubRelease(error)) {
        throw new Error(
          `Failed to verify release v${version} on GitHub: ${error.message}`,
        );
      }
    }
  }

  if (shippedTo.length > 0) {
    const error = new Error(
      `Version ${version} has already shipped; refusing to push the release branch over it. Found on: ${shippedTo.join(', ')}. If a previous attempt published only part of the release and its release branch still exists, re-run the failed job — the push step reuses the branch when its contents match and the publish step skips already-published packages. If the branch was deleted, restore it from the original release commit or recover the remaining packages manually.`,
    );
    error.code = 'VERSION_SHIPPED';
    throw error;
  }
}

// 【補足】`--assert-unreleased` モードの CLI 入口。例外を GitHub Actions の
// `::error::` アノテーション（ログ上でエラーとして強調表示される書式）で出力し、終了コードに変換する。
export function runAssertVersionCli(version) {
  try {
    assertVersionUnreleased(version);
  } catch (error) {
    console.log(`::error::${error.message}`);
    // 3 = already shipped (decisive, marked so the workflow skips the
    // release-failed notification); 4 = malformed version (decisive, not
    // retryable, and not a benign refusal); 2 = probe failure, retried.
    // 3 = 出荷済み（決定的。ワークフローがリリース失敗通知を出さないよう区別される）、
    // 4 = バージョン形式不正（決定的でリトライ不可、かつ「問題のない拒否」でもない）、
    // 2 = 調査失敗（リトライされる）。
    if (error.code === 'VERSION_SHIPPED') return 3;
    if (error.code === 'VERSION_FORMAT') return 4;
    return 2;
  }
  return 0;
}

// Deliberately not `semver`: this guard rides the workflow-pinned checkout,
// but a bare `require('semver')` resolves up into the release checkout's
// `node_modules`, which the selected ref's lockfile installs — the ref would
// then own the code that decides the resume verdict, in the first step that
// carries a write-scoped token. Only release-format versions are compared,
// so numeric core and prerelease fields are the whole precedence rule.
// Returns null for anything outside that format, which the caller refuses.
//
// 日本語
// 意図的に `semver` パッケージを使っていない。このガードはワークフローが固定したチェックアウト上で
// 動くが、素の `require('semver')` は上位ディレクトリへ遡ってリリース対象チェックアウトの
// `node_modules`（指定された ref のロックファイルでインストールされたもの）を解決してしまう。
// そうなると、書き込み権限のトークンを持つ最初のステップで「再開してよいか」を決めるコードを
// その ref 側が握ることになる（サプライチェーン上の危険）。比較するのはリリース形式のバージョンだけなので、
// 数値のコア部分とプレリリース部分の比較だけで優先順位は決まる。
// 形式外のものには null を返し、呼び出し側はそれを拒否する。
// 【補足】戻り値は Java の Comparator と同じく -1 / 0 / 1（left が小さい / 等しい / 大きい）。
// 手順:
// 1. `-` で「コア（1.2.3）」と「プレリリース（preview.4 など）」に分ける。
// 2. コアを数値として先頭から比較し、違いがあればそこで決まる。
// 3. 片方だけプレリリース付きなら、付いている方が小さい（1.2.3-preview.1 < 1.2.3）。
// 4. 両方付きなら `.` 区切りのフィールドごとに比較（両方数字なら数値比較、それ以外は文字列比較）。
//    フィールドが尽きた方が小さい。
function compareReleaseVersions(left, right) {
  if (
    !RELEASE_VERSION_PATTERN.test(left) ||
    !RELEASE_VERSION_PATTERN.test(right)
  )
    return null;
  const [leftCore, leftPre] = left.split('-');
  const [rightCore, rightPre] = right.split('-');
  const leftNumbers = leftCore.split('.').map(Number);
  const rightNumbers = rightCore.split('.').map(Number);
  for (const [index, value] of leftNumbers.entries()) {
    if (value !== rightNumbers[index])
      return value < rightNumbers[index] ? -1 : 1;
  }
  if (!leftPre || !rightPre) {
    if (leftPre === rightPre) return 0;
    return leftPre ? -1 : 1;
  }
  const leftFields = leftPre.split('.');
  const rightFields = rightPre.split('.');
  for (const [index, field] of leftFields.entries()) {
    const other = rightFields[index];
    if (other === undefined) return 1;
    if (field === other) continue;
    const numeric = /^\d+$/.test(field) && /^\d+$/.test(other);
    const ahead = numeric ? Number(field) > Number(other) : field > other;
    return ahead ? 1 : -1;
  }
  return leftFields.length === rightFields.length ? 0 : -1;
}

/**
 * Resume-time guard: pnpm re-points the dist-tag of every package it
 * publishes, so any published package's channel tag ahead of the resuming
 * version means a regression — the CLI's tag alone cannot speak for the
 * workspace packages. Same-date nightlies carry unordered short SHAs and
 * refuse conservatively.
 * Exit codes: 0 safe to resume, 1 decisive channel refusal (the workflow
 * marks version_refusal), 2 probe failure (retried), 4 malformed input.
 *
 * 日本語
 * 再開時のガード: pnpm は公開するすべてのパッケージの dist-tag を付け替えるので、
 * 公開済みパッケージのどれか 1 つでもチャネルタグが再開対象バージョンより先に進んでいれば
 * 再開は後退（regression）を意味する。CLI 本体のタグだけではワークスペース内の
 * 他パッケージの状態を代表できない。同じ日付の nightly 同士は短縮 SHA に順序が無いので、
 * 安全側に倒して拒否する。
 * 終了コード: 0 = 再開してよい、1 = チャネル状態による決定的な拒否（ワークフローは
 * version_refusal として記録）、2 = 調査失敗（リトライ）、4 = 入力形式不正。
 *
 * 【補足】処理の流れ:
 * 1. version と tag の形式を検証（tag は英小文字始まりの単純な名前のみ。シェルに渡すので安全のため）。
 * 2. 各パッケージで `npm view <pkg> dist-tags.<tag>` を取得。未公開（E404）や空ならスキップ。
 * 3. 現在のタグ値が再開バージョンより新しい、または比較不能なら 1 を返して拒否。
 * 4. 同日の別 nightly（日付部分は同じで SHA が違う）が載っている場合も、どちらが新しいか
 *    判断できないので拒否。
 */
export function runAssertChannelResumableCli(version, tag) {
  if (
    typeof version !== 'string' ||
    typeof tag !== 'string' ||
    !RELEASE_VERSION_PATTERN.test(version) ||
    !/^[a-z][a-z0-9-]*$/.test(tag)
  ) {
    console.log(
      '::error::assert-channel-resumable requires a release version and a plain dist-tag, e.g. --version=1.2.3 --tag=latest',
    );
    return 4;
  }
  const nightly = /^(\d+\.\d+\.\d+-nightly\.\d{8})\.([0-9a-f]+)$/;
  const targetNightly = nightly.exec(version);
  for (const pkg of PUBLISHED_PACKAGES) {
    let current;
    try {
      current = execSync(`npm view ${pkg} dist-tags.${tag}`).toString().trim();
    } catch (error) {
      if (!error.message?.includes('E404')) {
        console.log(
          `::error::Failed to verify ${pkg} dist-tags.${tag} on npm: ${error.message}`,
        );
        return 2;
      }
      // Never published: publishing it can only move the channel forward.
      // 一度も公開されていない: 公開してもチャネルは前に進むだけなので問題ない。
      continue;
    }
    if (current === '') continue;
    const order = compareReleaseVersions(current, version);
    if (order === null) {
      console.log(
        `::error::Cannot compare npm ${tag} for ${pkg} (${current}) with ${version}; refusing to resume.`,
      );
      return 1;
    }
    if (order > 0) {
      console.log(
        `::error::npm ${tag} for ${pkg} is ${current}, past ${version}. Resuming would regress the dist-tag.`,
      );
      return 1;
    }
    const currentNightly = nightly.exec(current);
    if (
      targetNightly &&
      currentNightly &&
      currentNightly[1] === targetNightly[1] &&
      currentNightly[2] !== targetNightly[2]
    ) {
      console.log(
        `::error::npm ${tag} for ${pkg} is ${current}, a different same-day nightly than ${version}; short SHAs cannot prove publish order. Refusing to resume.`,
      );
      return 1;
    }
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2] ?? '';
  let exitCode;
  if (arg === '--assert-channel-resumable') {
    const value = (prefix) =>
      process.argv
        .find((entry) => entry.startsWith(prefix))
        ?.slice(prefix.length);
    exitCode = runAssertChannelResumableCli(
      value('--version='),
      value('--tag='),
    );
  } else {
    const prefix = '--assert-unreleased=';
    exitCode = runAssertVersionCli(
      arg.startsWith(prefix) ? arg.slice(prefix.length) : '',
    );
  }
  if (exitCode !== 0) process.exit(exitCode);
}
