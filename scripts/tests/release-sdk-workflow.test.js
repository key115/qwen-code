/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: TypeScript SDK（packages/sdk-typescript）のリリースワークフロー
// `.github/workflows/release-sdk.yml` の契約を固定するメタテスト。
// 前半はワークフローの文字列・YAML 構造の静的検証（バージョンが変わった時だけ PR を作る、
// Release 作成に CI_BOT_PAT を使う、SDK のタグが CLI 向けワークフローを起動しない、など）。
// 後半はリリースブランチを push するステップ（id: persist_source）の bash を、`git` と `sleep` を
// スタブにして実際に実行し、リトライ・突き合わせ（reconcile）の挙動を検証する。
describe('TypeScript SDK release workflow', () => {
  const workflow = readFileSync('.github/workflows/release-sdk.yml', 'utf8');

  // 【補足】persist_source ステップがバージョン変更の有無を HAS_PERSISTED_SOURCE として出力し、
  // Release 作成・PR 作成・auto-merge の各ステップがその値が 'true' の時だけ動くことを確認する。
  // 各ステップの範囲は「name: '<ステップ名>'」から次の「- name:」までの文字列で切り出している。
  it('only creates a release PR when the package version changed', () => {
    expect(workflow).toContain("id: 'persist_source'");
    expect(workflow).toContain(
      'echo "HAS_PERSISTED_SOURCE=false" >> "${GITHUB_OUTPUT}"',
    );
    expect(workflow).toContain(
      'echo "HAS_PERSISTED_SOURCE=true" >> "${GITHUB_OUTPUT}"',
    );
    expect(workflow).toContain(
      'echo "::notice::No version changes in sdk-typescript; skipping release branch push and PR creation."',
    );
    expect(workflow).toContain(
      "HAS_PERSISTED_SOURCE: '${{ steps.persist_source.outputs.HAS_PERSISTED_SOURCE }}'",
    );
    expect(workflow).toContain(
      'elif [[ "${HAS_PERSISTED_SOURCE}" == "true" ]]',
    );
    expect(workflow).toContain('TARGET="${RELEASE_BRANCH}"');
    expect(workflow).toContain('TARGET="${REF}"');
    for (const stepName of [
      'Create GitHub Release and Tag',
      'Create PR to merge release branch into main',
      'Enable auto-merge for release PR',
    ]) {
      const stepStart = workflow.indexOf(`name: '${stepName}'`);
      const step = workflow.slice(
        stepStart,
        workflow.indexOf('\n      - name:', stepStart + 1),
      );
      expect(step).toContain(
        "steps.persist_source.outputs.HAS_PERSISTED_SOURCE == 'true'",
      );
    }
  });

  it('creates the GitHub release with the CI bot PAT', () => {
    // `gh release create` for this workflow requires the `workflow` scope, so
    // the default GITHUB_TOKEN fails with "Failed to create release" after
    // npm publish already succeeded (issue #18493).
    //
    // 日本語
    // このワークフローの `gh release create` には `workflow` スコープが必要なので、既定の
    // GITHUB_TOKEN では、npm への公開が既に成功した後で「Failed to create release」となって
    // 失敗する（issue #18493）。
    const parsed = parse(workflow);
    const step = parsed.jobs['release-sdk'].steps.find(
      (s) => s.name === 'Create GitHub Release and Tag',
    );
    expect(step.env.GITHUB_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
  });

  it('keeps sdk-typescript tags out of the release-published consumers', () => {
    // A GITHUB_TOKEN-created release emits no workflow-triggering event, so
    // the SDK release never reached `on: release: published`. With CI_BOT_PAT
    // it does, and `sdk-typescript-*` tags must stay invisible to the CLI
    // consumers: finalize exits 1 on them, and sync-release-to-oss holds its
    // single concurrency lock to download assets they do not ship. Keep the
    // workflow_dispatch arm each one needs, and key on the tag prefix like the
    // sibling workflows.
    // The DSW gate excludes the SDK family instead of allowing `v*`: it also
    // owns its own `dsw-eas-*` release-event smokes, and the `Check release
    // version` step maps those tags to `should_run=true`. Enumerating allowed
    // families there would silently delete whatever family is added next.
    // Pin each whole expression, not disjoint substrings: an operator flip
    // (`||` -> `&&`) or a negated startsWith must fail here, the mechanism
    // desktop-oss-workflow.test.js already uses.
    //
    // 日本語
    // GITHUB_TOKEN で作成した Release はワークフローを起動するイベントを発生させないため、これまで
    // SDK のリリースは `on: release: published` に届かなかった。CI_BOT_PAT を使うと届くようになるので、
    // `sdk-typescript-*` タグは CLI 向けのコンシューマー（購読側ワークフロー）から見えないように
    // しなければならない: finalize はそれらのタグで exit 1 になり、sync-release-to-oss は単一の
    // 並行実行ロックを握ったまま、そのタグには含まれないアセットをダウンロードしようとする。
    // それぞれに必要な workflow_dispatch 経路は残し、兄弟ワークフローと同様にタグの接頭辞で判定する。
    // DSW のゲートは `v*` を許可するのではなく SDK 系統を除外する方式: DSW は自前の
    // `dsw-eas-*` の release イベント用スモークテストも持っており、`Check release version`
    // ステップがそれらのタグを `should_run=true` に対応付けているため。許可する系統を列挙すると、
    // 次に追加される系統が黙って除外されてしまう。
    // 互いに独立した部分文字列ではなく、式全体を固定する: 演算子の反転（`||` -> `&&`）や
    // startsWith の否定はここで失敗しなければならない。desktop-oss-workflow.test.js で既に
    // 使っている仕組みと同じ。
    // 【補足】norm() は空白・改行を 1 つの空白に正規化し、YAML の折り返し方の違いを無視する。
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    const guards = [
      [
        '.github/workflows/finalize-release.yml',
        'finalize',
        "${{ github.repository == 'QwenLM/qwen-code' && (github.event_name == 'workflow_dispatch' || (github.event.release.prerelease == false && startsWith(github.event.release.tag_name, 'v'))) }}",
      ],
      [
        '.github/workflows/sync-release-to-oss.yml',
        'sync',
        "${{ github.repository == 'QwenLM/qwen-code' && (github.event_name == 'workflow_dispatch' || startsWith(github.event.release.tag_name, 'v')) }}",
      ],
      [
        '.github/workflows/dsw-swe-verified-release.yml',
        'release_gate',
        "${{ github.repository == 'QwenLM/qwen-code' && (github.event_name == 'workflow_dispatch' || !startsWith(github.event.release.tag_name, 'sdk-typescript-')) }}",
      ],
    ];
    for (const [path, job, expected] of guards) {
      const ifClause = parse(readFileSync(path, 'utf8')).jobs[job].if;
      expect(norm(ifClause), path).toBe(expected);
    }
  });

  it('spaces PR creation out from the release to avoid secondary rate limits', () => {
    // `gh pr create` runs right after the branch push and release creation,
    // which can trip GitHub's "was submitted too quickly" GraphQL secondary
    // rate limit (issue #11402). Pin the gap in every release workflow so a
    // future removal lets the burst through again.
    //
    // 日本語
    // `gh pr create` はブランチの push と Release 作成の直後に走るため、GitHub の GraphQL の
    // 二次レート制限（secondary rate limit、「was submitted too quickly」）に引っかかることがある
    // （issue #11402）。すべてのリリースワークフローでこの間隔（sleep 30）を固定し、将来削除されて
    // 連続リクエストが再び通ってしまうのを防ぐ。
    for (const path of [
      '.github/workflows/release-sdk.yml',
      '.github/workflows/release-sdk-python.yml',
      '.github/workflows/finalize-release.yml',
    ]) {
      const text = readFileSync(path, 'utf8');
      const createIndex = text.indexOf('pr_url="$(gh pr create');
      // -1 when the create is gone or no `sleep 30` precedes it.
      // PR 作成が無くなったか、その手前に `sleep 30` が無い場合は -1 になる。
      // 【補足】lastIndexOf の第 2 引数は「この位置以前から逆向きに探す」。createIndex が -1 だと
      // 先頭のみが探索対象になり、結果は（ほぼ確実に）-1 となって失敗する。
      const sleepIndex = text.lastIndexOf('sleep 30', createIndex);
      expect(sleepIndex, path).toBeGreaterThanOrEqual(0);
    }
  });
});

// Behavioral pins for the release-branch push retry/reconcile loop: the
// step body runs verbatim under bash with a stubbed git and sleep, so a
// collapse back to a single push, a flipped reconcile comparison, or a
// removed divergence abort turns a case red here instead of during a
// real stable SDK release.
//
// 日本語
// リリースブランチ push のリトライ／突き合わせループに対する動作の固定: ステップ本文を、
// git と sleep をスタブにした bash でそのまま実行する。したがって、単一 push への退行、
// 突き合わせ比較の反転、分岐（divergence）時の中止処理の削除があれば、本物の安定版 SDK リリース
// の最中ではなく、ここでテストが失敗する。
describe.skipIf(process.platform === 'win32')(
  'SDK release branch push retry',
  () => {
    const dirs = [];
    afterEach(() =>
      dirs
        .splice(0)
        .forEach((dir) => rmSync(dir, { recursive: true, force: true })),
    );

    const HEAD_SHA = 'a'.repeat(40);
    const OTHER_SHA = 'b'.repeat(40);

    // 【補足】runPushStep: persist_source ステップを実行するヘルパー。
    // - failPushes: 最初の N 回の `git push` を失敗させる
    // - remoteSha: 失敗後の `git ls-remote` が返すリモートブランチ先端の SHA（未指定ならブランチ無し）
    // git スタブ（Node.js 製）は呼び出し引数を 1 行 1 JSON で GIT_LOG に記録し、`git diff` は
    // 常に exit 1（＝変更あり）、`ls-remote --exit-code` は exit 2（＝リモートに未作成）、
    // `rev-parse` は HEAD_SHA を返す。sleep スタブは即終了させ、テストを待たせない。
    function runPushStep({ failPushes, remoteSha }) {
      const root = mkdtempSync(join(tmpdir(), 'sdk-push-retry-'));
      dirs.push(root);
      const bin = join(root, 'bin');
      mkdirSync(bin);
      const log = join(root, 'calls');
      writeFileSync(log, '');
      writeFileSync(
        join(bin, 'git'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GIT_LOG, JSON.stringify(args) + '\\n');
const pushes = () => fs.readFileSync(process.env.GIT_LOG, 'utf8')
  .trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((a) => a[0] === 'push').length;
if (args[0] === 'push') {
  if (pushes() <= Number(process.env.FAIL_PUSHES)) {
    console.error('fatal: simulated push failure');
    process.exit(1);
  }
} else if (args[0] === 'diff') {
  process.exit(1);
} else if (args[0] === 'ls-remote') {
  if (args.includes('--exit-code')) process.exit(2);
  if (process.env.REMOTE_SHA) console.log(process.env.REMOTE_SHA + '\\trefs/heads/' + process.env.BRANCH_NAME);
} else if (args[0] === 'rev-parse') {
  console.log(process.env.HEAD_SHA);
}
`,
      );
      chmodSync(join(bin, 'git'), 0o755);
      writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, 'sleep'), 0o755);
      const workflow = parse(
        readFileSync('.github/workflows/release-sdk.yml', 'utf8'),
      );
      const step = workflow.jobs['release-sdk'].steps.find(
        (s) => s.id === 'persist_source',
      );
      const result = spawnSync('bash', ['-c', step.run], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: join(root, 'output'),
          GIT_LOG: log,
          BRANCH_NAME: 'release/sdk-typescript/v9.9.9',
          RELEASE_TAG: 'v9.9.9',
          FAIL_PUSHES: String(failPushes),
          REMOTE_SHA: remoteSha ?? '',
          HEAD_SHA,
        },
      });
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return {
        result,
        pushes: calls.filter((args) => args[0] === 'push'),
        output: result.stdout + result.stderr,
      };
    }

    // 【補足】`set -e` 下では失敗したコマンドで即終了するため、スクリプト中の `|| true` が
    // 「失敗を許容してリトライ処理に進む」ための必須要素になっていることを前提として固定する。
    it('runs the step under set -euo pipefail so the || true guard is load-bearing', () => {
      const workflow = parse(
        readFileSync('.github/workflows/release-sdk.yml', 'utf8'),
      );
      const step = workflow.jobs['release-sdk'].steps.find(
        (s) => s.id === 'persist_source',
      );
      expect(step.run.startsWith('set -euo pipefail')).toBe(true);
    });

    it('pushes once with no delay when the first push succeeds', () => {
      const { result, pushes, output } = runPushStep({ failPushes: 0 });
      expect(result.status, result.stderr).toBe(0);
      expect(pushes).toHaveLength(1);
      expect(output).not.toContain('Push attempt');
      expect(output).not.toContain('landed remotely');
    });

    // 【補足】push がエラーを報告しても、リモート先端が自分の HEAD と一致すれば「実は届いていた」と
    // みなして成功にする（再 push しない）。
    it('accepts a push that landed remotely despite the reported failure', () => {
      const { result, pushes, output } = runPushStep({
        failPushes: 3,
        remoteSha: HEAD_SHA,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(pushes).toHaveLength(1);
      expect(output).toContain('landed remotely');
    });

    // 【補足】リモート先端が別コミットなら、誰かが別の内容を push したとみなし、上書きせず失敗する。
    // --force 系オプションが一度も使われないことも確認する。
    it('fails closed when the remote branch diverged and never force-pushes', () => {
      const { result, pushes, output } = runPushStep({
        failPushes: 3,
        remoteSha: OTHER_SHA,
      });
      expect(result.status).not.toBe(0);
      expect(pushes).toHaveLength(1);
      expect(output).toContain('diverged');
      for (const args of pushes) {
        expect(args).not.toContain('--force');
        expect(args).not.toContain('--force-with-lease');
      }
    });

    it('retries a push that never landed and gives up after three attempts', () => {
      const { result, pushes, output } = runPushStep({ failPushes: 3 });
      expect(result.status).not.toBe(0);
      expect(pushes).toHaveLength(3);
      expect(output).toContain('after 3 attempts');
      expect(output).toContain('Push attempt 1/3');
      expect(output).toContain('Push attempt 2/3');
    });

    it('annotates an absorbed failure and recovers on the next attempt', () => {
      const { result, pushes, output } = runPushStep({ failPushes: 1 });
      expect(result.status, result.stderr).toBe(0);
      expect(pushes).toHaveLength(2);
      expect(output).toContain('Push attempt 1/3');
    });
  },
);
