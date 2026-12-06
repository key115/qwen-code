/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割: メインのリリースから派生して走る「ファンアウト（fan-out）」リリース
// ワークフロー（VS Code IDE Companion 拡張と Chrome 拡張）の失敗報告の契約を固定するメタテスト。
// - report-failure ジョブ: build/publish が失敗したら GitHub Issue を作る（キャンセル時は作らない）。
// - reconcile-failure ジョブ: 再実行が成功したら、以前の試行が作った Issue を閉じる。
// Issue のタイトル接頭辞が「書く側（notifier）」と「閉じる側（run-release-step.sh reconcile-failure）」で
// ずれると、古い Issue が黙って開いたまま残るため、両者の一致を YAML から直接確認する。
// 後半では run-release-step.sh を `gh` スタブ付きで実際に実行し、タイトル照合の挙動を確かめる。

const releaseStepScriptAbsolutePath = join(
  process.cwd(),
  '.github/scripts/run-release-step.sh',
);

// 【補足】検証対象のワークフローと、それぞれの Issue タイトル接頭辞・公開条件の組。
// describe.each でこの配列の要素ごとに同じテスト群を実行する（パラメータ化テスト）。
const workflows = [
  {
    path: '.github/workflows/release-vscode-companion.yml',
    titlePrefix: 'VSCode IDE Companion Release Failed for ',
    publishCondition: "needs.prepare.outputs.is_dry_run == 'false'",
  },
  {
    path: '.github/workflows/release-chrome-extension.yml',
    titlePrefix: 'Chrome extension release failed for ',
    publishCondition: "needs.build.outputs.should_publish == 'true'",
  },
];

// 【補足】'$path' はテスト名に各要素の path プロパティを埋め込む vitest の書式。
// `{ path, ...meta }` は分割代入と残余（rest）構文で、path 以外のプロパティを meta にまとめる。
describe.each(workflows)('$path failure reporting', ({ path, ...meta }) => {
  const { titlePrefix, publishCondition } = meta;
  const yml = parse(readFileSync(path, 'utf8'));

  it('files an issue for a failure but not for a cancelled run', () => {
    const job = yml.jobs['report-failure'];
    expect(job.if).toContain('always()');
    expect(job.if).toContain("needs.build.result == 'failure'");
    expect(job.if).toContain("needs.publish.result == 'failure'");
    // A cancelled run ships nothing and must not file an issue (#15840).
    // キャンセルされたランは何も公開していないので、Issue を作ってはならない（#15840）。
    expect(job.if).not.toContain("'cancelled'");
  });

  it('closes the issue an earlier attempt filed once a re-run passes', () => {
    const job = yml.jobs['reconcile-failure'];
    // report-failure is skipped on a passing re-run, so the close path has to
    // be a sibling gated on success rather than a step inside it.
    //
    // 日本語
    // 再実行が成功すると report-failure はスキップされるので、Issue を閉じる処理はその中の
    // ステップではなく、成功を条件とする兄弟ジョブにしなければならない。
    // 【補足】`always()` は前段が失敗・スキップでも if 判定を評価させる GitHub Actions の関数。
    // publishCondition（実際に公開する場合だけ）を && 条件の 1 つとして含むことも確認する。
    expect(job.if).toContain('always()');
    expect(job.if).toContain("needs.build.result == 'success'");
    expect(job.if).toContain("needs.publish.result == 'success'");
    expect(job.if.split(/\s*&&\s*/)).toContain(publishCondition);
    expect(job.permissions).toEqual({ contents: 'read', issues: 'write' });

    const checkout = job.steps.find(
      (step) => step.name === 'Checkout release workflow scripts',
    );
    // The shared script is pinned to the workflow's own commit.
    // 共有スクリプトは、ワークフロー自身のコミット（github.workflow_sha）に固定して取得する。
    expect(checkout.with.ref).toBe('${{ github.workflow_sha }}');
    expect(checkout.with.path).toBe('.release-workflow');

    const step = job.steps.find(
      (entry) => entry.name === 'Close the issue an earlier attempt filed',
    );
    expect(step.run).toBe(
      '.release-workflow/.github/scripts/run-release-step.sh reconcile-failure',
    );
    expect(step.env.FAILURE_TITLE_PREFIX).toBe(titlePrefix);
    // A reconciliation failure must never turn a shipped release red.
    // Issue を閉じる処理が失敗しても、公開済みのリリースを失敗（赤）扱いにしてはならない。
    expect(step['continue-on-error']).toBe(true);

    // The reader's prefix has to be the one the notifier actually writes, or
    // the close silently matches nothing and the stale issue stays open. Take
    // it from the notifier's own `--title` rather than restating the literal a
    // third time.
    //
    // 日本語
    // 読む側（閉じる側）の接頭辞は、通知する側が実際に書く接頭辞と同じでなければならない。
    // さもないと閉じる処理が何にも一致せず、古い Issue が開いたまま残る。リテラルを 3 度目に
    // 書き直すのではなく、通知側自身の `--title` 引数から取り出して比較する。
    const notifier = yml.jobs['report-failure'].steps.find(
      (entry) => entry.name === 'Create failure issue',
    );
    const title = notifier.run.match(/--title "([^"]*)"/)?.[1];
    expect(title, notifier.run).toBeDefined();
    expect(title.startsWith(titlePrefix), title).toBe(true);

    // The prefix alone is not the contract: `run-release-step.sh` filters on
    // `startswith(prefix + version + " on ")`, so a title that stops before
    // the version, or separates it with something other than " on ", closes
    // nothing while both suites stay green. The notifier interpolates its
    // version variable with or without a `:-unknown` default, so accept both.
    //
    // 日本語
    // 接頭辞だけでは契約にならない: `run-release-step.sh` は `startswith(prefix + version + " on ")`
    // で絞り込むので、タイトルがバージョンの手前で終わっていたり、" on " 以外で区切られていたりすると、
    // 両方のテストスイートが通ったまま何も閉じられなくなる。通知側はバージョン変数を
    // `:-unknown` の既定値付き・無しのどちらでも埋め込みうるので、両方を許容する。
    expect(title.slice(titlePrefix.length)).toMatch(
      /^\$\{RELEASE_VERSION(?::-unknown)?\} on \$\(date \+'%Y-%m-%d'\)$/,
    );
    // Both sides must read the same version variable, or the reader looks for
    // a value the writer never wrote.
    // 両側が同じバージョン変数を読まなければ、読む側は書く側が一度も書いていない値を探すことになる。
    const reconcileStep = yml.jobs['reconcile-failure'].steps.find(
      (entry) => entry.name === 'Close the issue an earlier attempt filed',
    );
    expect(notifier.env.RELEASE_VERSION).toBe(
      reconcileStep.env.RELEASE_VERSION,
    );
  });
});

// 【補足】動作検証: 3 件の Issue（別ワークフローの 101、nightly 版の 303、対象の 202）を返す
// `gh issue list` スタブで reconcile-failure を実行し、接頭辞とバージョンが完全に合う 202 だけを
// 閉じることを確認する。v1.2.3 は v1.2.3-nightly... の接頭辞でもあるので、" on " までを含めて
// 照合しないと 303 も誤って閉じてしまう。`gh issue edit`（ラベル削除）は失敗（exit 1）させて
// いるが、スクリプトは `|| true` で無視して close に進むので、全体は成功（status 0）する。
describe('reconcile-failure title matching', () => {
  it.skipIf(process.platform === 'win32')(
    'closes only the issue matching the given prefix and version',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'release-fanout-'));
      const bin = join(directory, 'bin');
      const ghLog = join(directory, 'gh-calls');
      const issues = join(directory, 'issues.json');
      mkdirSync(bin);
      writeFileSync(
        issues,
        JSON.stringify([
          {
            number: 303,
            url: 'https://github.example/QwenLM/qwen-code/issues/303',
            labels: [],
            author: { login: 'app/github-actions' },
            title:
              'Chrome extension release failed for v1.2.3-nightly.20261028 on 2026-10-28',
          },
          {
            number: 101,
            url: 'https://github.example/QwenLM/qwen-code/issues/101',
            labels: [],
            author: { login: 'app/github-actions' },
            title:
              'VSCode IDE Companion Release Failed for v1.2.3 on 2026-10-28',
          },
          {
            number: 202,
            url: 'https://github.example/QwenLM/qwen-code/issues/202',
            labels: [],
            author: { login: 'app/github-actions' },
            title: 'Chrome extension release failed for v1.2.3 on 2026-10-28',
          },
        ]),
      );
      writeFileSync(
        join(bin, 'gh'),
        '#!/bin/sh\n' +
          'printf "%s\\n" "$*" >> "$GH_CALL_LOG"\n' +
          'if [ "$1" = issue ] && [ "$2" = list ]; then\n' +
          '  cat "$GH_ISSUES"\n' +
          '  exit 0\n' +
          'fi\n' +
          'if [ "$1" = issue ] && [ "$2" = edit ]; then\n' +
          '  exit 1\n' +
          'fi\n' +
          'exit 0\n',
        { mode: 0o755 },
      );
      try {
        const result = spawnSync(
          'bash',
          [releaseStepScriptAbsolutePath, 'reconcile-failure'],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              GH_CALL_LOG: ghLog,
              GH_ISSUES: issues,
              GH_REPO: 'QwenLM/qwen-code',
              RELEASE_VERSION: 'v1.2.3',
              FAILURE_TITLE_PREFIX: 'Chrome extension release failed for ',
              DETAILS_URL: 'https://github.example/run/1',
              RUN_ATTEMPT: '2',
            },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        const calls = readFileSync(ghLog, 'utf8');
        expect(calls).toContain('issue close 202');
        expect(calls).not.toContain('issue close 101');
        expect(calls).not.toContain('issue close 303');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
