/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: リリース用シェルスクリプト `.github/scripts/run-release-step.sh` の
// `push-release-branch` サブコマンドが、「前回の試行で既にリリースブランチが push されている」
// 場合に、安全な時だけ再開（resume）し、危険な時は拒否することを検証する。
// 一時ディレクトリに本物の git リポジトリと bare リモート（remote.git）を作り、`gh` と
// バージョン確認スクリプト assert-release-version.mjs をスタブに差し替えて実行する。
// 再開できないと、npm への一部公開だけ済んだ中途半端なリリースを再実行で直せなくなる。
// 逆に緩すぎると、同じバージョン番号で中身の違うリリースを出してしまう。

const script = resolve('.github/scripts/run-release-step.sh');
// 【補足】各テストが作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// splice(0) は配列を空にしつつ中身を返すイディオム（JS の配列は可変）。
const directories = [];
afterEach(() =>
  directories
    .splice(0)
    .forEach((path) => rmSync(path, { recursive: true, force: true })),
);

// 【補足】createFixture: テスト用のリリース状況を組み立てる。引数はオブジェクトの分割代入
// （destructuring）で受け取り、`= {}` と各既定値により省略可能（Java のビルダーに近い使い方）。
// - branchVersion: リモートのリリースブランチに push 済みのバージョン
// - localVersion: 今回の再実行で生成し直したバージョン（違えば「中身が異なる」ケース）
// - finalize: リリース完了後に CHANGELOG コミットがブランチに積まれた状態にする
// - releasePublished: `gh release view` が「公開済み（isDraft=false）」を返すようにする
// - channelStatus: assert-release-version.mjs スタブの終了コード
//   （0=再開可、1=npm の latest が先に進んでいるので拒否、2=確認自体に失敗）
// - tipKind: リモートブランチ先端の形。'bump'=ソース上のバージョン更新コミット、
//   'source'=ソースコミットそのもの、'merge'=同じツリーのマージコミット
// 戻り値の run() はスクリプトを実行し spawnSync の結果を返す。
function createFixture({
  branchVersion = '1.2.3',
  localVersion = branchVersion,
  finalize = false,
  releasePublished = false,
  channelStatus = 0,
  tipKind = 'bump',
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'release-branch-retry-'));
  directories.push(directory);
  const checkout = join(directory, 'checkout');
  const remote = join(directory, 'remote.git');
  const bin = join(directory, 'bin');
  const output = join(directory, 'output');
  const workflowScripts = join(checkout, '.release-workflow/scripts');
  mkdirSync(checkout);
  mkdirSync(bin);
  const git = (...args) => {
    const result = spawnSync('git', args, {
      cwd: checkout,
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0', GIT_CONFIG_NOSYSTEM: '1' },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const commit = (message) => {
    git('add', '.');
    git(
      'commit',
      '-m',
      `${message}\n\nCo-authored-by: Qwen-Coder <qwen-coder@alibabacloud.com>`,
    );
  };

  git('init');
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'release@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', '/dev/null');
  for (const file of [
    'package.json',
    'pnpm-lock.yaml',
    'packages/example/package.json',
    'packages/channels/example/package.json',
    'integrations/example/package.json',
    'integrations/example/qwen-extension.json',
  ]) {
    mkdirSync(dirname(join(checkout, file)), { recursive: true });
    writeFileSync(join(checkout, file), '{}\n');
  }
  commit('Release');
  const source = git('rev-parse', 'HEAD');
  let original = source;
  if (tipKind !== 'source') {
    writeFileSync(
      join(checkout, 'package.json'),
      `{"version":"${branchVersion}"}\n`,
    );
    commit('Bump');
    original = git('rev-parse', 'HEAD');
  }
  git('init', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('push', 'origin', `${original}:refs/heads/release/v1.2.3`);
  if (tipKind === 'merge') {
    // A same-tree merge whose first parent is the release source must not
    // pass the parentage check just because rev-parse HEAD^ matches it.
    //
    // 日本語
    // 第 1 親がリリースのソースである同一ツリーのマージコミットは、rev-parse HEAD^ が
    // ソースと一致するというだけで親子関係チェックを通過してはならない。
    // 【補足】スクリプト側は `git rev-list --parents -n 1` で「親がソース 1 つだけ」であることを
    // 確認している（マージは親が 2 つなので弾かれる）。
    git('checkout', '--detach', source);
    git('merge', '--no-ff', '-m', 'Merge same tree', original);
    git('push', 'origin', 'HEAD:refs/heads/release/v1.2.3');
  }
  if (finalize) {
    // Finalize pushes a CHANGELOG commit after the release completes.
    // Finalize（最終処理）はリリース完了後に CHANGELOG のコミットを push する。
    git('checkout', '--detach', original);
    writeFileSync(join(checkout, 'CHANGELOG.md'), `v${branchVersion}\n`);
    commit('Finalize');
    git('push', 'origin', 'HEAD:refs/heads/release/v1.2.3');
  }
  git('checkout', '--detach', source);
  if (tipKind !== 'source') {
    writeFileSync(
      join(checkout, 'package.json'),
      `{"version":"${localVersion}"}\n`,
    );
    commit('Bump retry');
  }
  // The resume guard runs from the workflow-pinned checkout beside the
  // release tree, so the stub must stay untracked: a committed copy would
  // change HEAD's tree and diverge from the pushed branch.
  //
  // 日本語
  // 再開ガードは、リリース対象ツリーの隣にある、ワークフローが固定した checkout から実行される。
  // そのためスタブは git 管理外（untracked）のままにしておく必要がある: コミットしてしまうと
  // HEAD のツリーが変わり、push 済みブランチと食い違ってしまう。
  // 【補足】スクリプトは `node .release-workflow/scripts/assert-release-version.mjs ...` を
  // 呼ぶので、その位置に「指定の終了コードで即終了するだけ」のスタブを置いている。
  mkdirSync(workflowScripts, { recursive: true });
  writeFileSync(
    join(workflowScripts, 'assert-release-version.mjs'),
    `process.exit(${channelStatus});\n`,
  );
  writeFileSync(
    join(bin, 'gh'),
    '#!/bin/sh\n' +
      'case "$1 $2" in\n' +
      '  "auth setup-git") exit 0 ;;\n' +
      `  "release view") ${
        releasePublished
          ? 'echo "false"; exit 0'
          : 'echo "release not found" >&2; exit 1'
      } ;;\n` +
      'esac\n' +
      'exit 0\n',
    { mode: 0o755 },
  );

  return {
    git,
    original,
    source,
    output,
    run: () =>
      spawnSync('bash', [script, 'push-release-branch'], {
        cwd: checkout,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HUSKY: '0',
          BRANCH_NAME: 'release/v1.2.3',
          RELEASE_TAG: 'v1.2.3',
          RELEASE_VERSION: branchVersion,
          RELEASE_SHA: source,
          NPM_TAG: 'latest',
          IS_DRY_RUN: 'false',
          CI_BOT_PAT: '',
          GITHUB_OUTPUT: output,
        },
      }),
  };
}

// 【補足】bash と POSIX の sh スタブに依存するので Windows ではスキップする。
describe.skipIf(process.platform === 'win32')('release branch retry', () => {
  // 【補足】it.each で changed=false/true の 2 通りを実行する。中身が同じなら既存コミットを
  // 再利用して成功（公開済み npm バージョンはスキップされる旨を出力）、中身が違えば拒否。
  // どちらの場合もリモートブランチは書き換えられない（force-push しない）ことを確認する。
  it.each([false, true])(
    'resumes a partial release only with matching contents (changed=%s)',
    (changed) => {
      const fixture = createFixture({
        localVersion: changed ? '1.2.4' : '1.2.3',
      });
      const result = fixture.run();
      expect(result.status, result.stderr).toBe(changed ? 1 : 0);
      expect(
        fixture.git('ls-remote', 'origin', 'refs/heads/release/v1.2.3'),
      ).toBe(`${fixture.original}\trefs/heads/release/v1.2.3`);
      if (changed) {
        expect(result.stdout).toContain('different contents');
      } else {
        expect(fixture.git('rev-parse', 'HEAD')).toBe(fixture.original);
        expect(result.stdout).toContain(
          'published npm versions will be skipped',
        );
      }
    },
  );

  // 【補足】npm の latest タグが既にこのバージョンより新しい場合は再開しない。
  // version_refusal=true を GITHUB_OUTPUT に書くと、ワークフロー側は「失敗」ではなく
  // 「バージョンによる拒否」として扱える【推測】。
  it('refuses to resume when npm latest has moved past the release version', () => {
    const fixture = createFixture({ channelStatus: 1 });
    const result = fixture.run();
    expect(result.status, result.stderr).toBe(1);
    expect(readFileSync(fixture.output, 'utf8')).toContain(
      'version_refusal=true',
    );
    expect(
      fixture.git('ls-remote', 'origin', 'refs/heads/release/v1.2.3'),
    ).toBe(`${fixture.original}\trefs/heads/release/v1.2.3`);
  });

  // 【補足】GitHub Release が既に公開済みなら、CHANGELOG コミットでブランチが進んでいても、
  // チャネル確認より先に「再開するものは無い」と判定することを確認する（他の拒否より優先）。
  it('treats a re-run of an already-published release as a benign no-op even when the channel moved on', () => {
    const fixture = createFixture({
      finalize: true,
      releasePublished: true,
      channelStatus: 1,
    });
    const result = fixture.run();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('already published; nothing to resume');
    expect(readFileSync(fixture.output, 'utf8')).toContain(
      'version_refusal=true',
    );
  });

  // 【補足】バージョン更新コミットが不要だった（ソースコミット自体がブランチ先端）場合も再開できる。
  it('resumes when the source commit itself is the release tip (no version bump)', () => {
    const fixture = createFixture({ tipKind: 'source' });
    const result = fixture.run();
    expect(result.status, result.stderr).toBe(0);
    expect(fixture.git('rev-parse', 'HEAD')).toBe(fixture.source);
    expect(readFileSync(fixture.output, 'utf8')).toContain(
      'reused_commit=true',
    );
  });

  it('refuses a same-tree merge whose first parent is the release source', () => {
    const fixture = createFixture({ tipKind: 'merge' });
    const result = fixture.run();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('not the release source');
    expect(result.stdout).toContain('Refusing to resume');
  });

  // 【補足】リモートのタグ v1.2.3 が別コミットを指していたら拒否する。`gh release create` は
  // 既存タグに対して --target を無視するので、npm と GitHub Release が別コミットに分かれてしまうため。
  it('refuses to resume when the remote tag points at a different commit', () => {
    const fixture = createFixture();
    fixture.git('push', 'origin', `${fixture.source}:refs/tags/v1.2.3`);
    const result = fixture.run();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('Remote tag v1.2.3 points at');
    expect(result.stdout).toContain('Refusing to resume');
  });

  it('resumes when the remote tag already points at the release commit', () => {
    const fixture = createFixture();
    fixture.git('push', 'origin', `${fixture.original}:refs/tags/v1.2.3`);
    const result = fixture.run();
    expect(result.status, result.stderr).toBe(0);
    expect(fixture.git('rev-parse', 'HEAD')).toBe(fixture.original);
  });

  // 【補足】チャネル確認スクリプトが終了コード 2（確認不能）を返し続けた場合、リトライ
  // （15 秒・30 秒の sleep）を尽くしたうえでコード 2 のまま失敗する。待ち時間が合計 45 秒
  // かかるため、テストのタイムアウトを 70 秒に延ばしている。
  it('fails closed without version_refusal when the channel probe cannot be confirmed', () => {
    const fixture = createFixture({ channelStatus: 2 });
    const result = fixture.run();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stdout).toContain('Resume channel probe failed');
    // A probe failure must not mark version_refusal: the workflow then
    // reports a real failure instead of silently swallowing the run.
    //
    // 日本語
    // 確認（probe）の失敗で version_refusal を立ててはならない: そうすればワークフローは
    // ランを黙って握りつぶすのではなく、本当の失敗として報告する。
    expect(existsSync(fixture.output)).toBe(false);
    expect(fixture.git('rev-parse', 'HEAD')).not.toBe(fixture.original);
  }, 70000);
});
