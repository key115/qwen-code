/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割: .github/workflows/codeql.yml（CodeQL = GitHub の静的セキュリティ解析）
// と、その失敗時に Issue を起票する .github/scripts/codeql-failure-issue.sh を検証するメタテスト。
// 前半は YAML をパースして構造（ジョブ設定・条件式）を確認し、後半は偽の gh コマンドを用意して
// シェルスクリプトを実際に動かし、Issue 作成/コメントの振る舞いを確認する。

// 【補足】YAML を JS オブジェクトに変換。以降 yml.jobs.<ジョブ名> で各ジョブ設定を参照する。
const yml = parse(readFileSync('.github/workflows/codeql.yml', 'utf8'));

describe('CodeQL workflow failure reporting', () => {
  const report = yml.jobs.report_failure;

  // 【補足】Java の解析対象が 2 つの Maven プロジェクトに限定され、モバイル（Gradle）配下まで
  // 広がっていないこと、また 2 つ目には別カテゴリを付けて結果が上書きし合わないことを確認する。
  it('scans both Maven source trees without widening into the mobile Gradle tree', () => {
    const java = yml.jobs.codeql.strategy.matrix.include.filter(
      (entry) => entry.language === 'java',
    );
    expect(java.map((entry) => entry.sourceroot)).toEqual([
      'packages/sdk-java',
      'packages/managed-agent-server',
    ]);
    const analysis = yml.jobs.codeql.steps.find((step) =>
      String(step.uses ?? '').startsWith('github/codeql-action/analyze@'),
    );
    expect(java[0].category).toBeUndefined();
    expect(java[1].category).toBe('managed-agent-server');
    expect(analysis.with.category).toBe('${{ matrix.category }}');
  });

  it('reports a scheduled scan that was cancelled, not only one that failed', () => {
    // A `timeout-minutes` overrun reports `cancelled`: `failure()` alone
    // missed 57 of 59 dead nightlies (#13249).
    // `timeout-minutes` を超過すると結果は `cancelled` になる。`failure()` だけでは
    // 59 回の夜間スキャン停止のうち 57 回を見逃していた（#13249）。
    expect(report.needs).toEqual(['codeql']);
    expect(report.if).toContain('always()');
    expect(report.if).toContain("needs.codeql.result != 'success'");
    // Scheduled runs are the ones on main; a dispatch must not file issues.
    // 定期実行（schedule）は main 上の実行。手動実行（dispatch）では Issue を起票してはならない。
    expect(report.if).toContain("github.event_name == 'schedule'");
    expect(report.if).toContain("github.repository == 'QwenLM/qwen-code'");
  });

  it('files a plain issue with the workflow token, never the autofix route', () => {
    // A timeout has no failing test to hand the autofix agent.
    // タイムアウトには autofix エージェントに渡す失敗テストが無い。
    // 【補足】そのため強い権限の PAT（CI_DEV_BOT_PAT）や autofix 経路を使わず、
    // 最小権限（issues: write のみ）のワークフロートークンで普通の Issue を作ることを確認する。
    const rendered = JSON.stringify(report);
    expect(rendered).not.toContain('CI_DEV_BOT_PAT');
    expect(rendered).not.toContain('autofix');
    expect(report.permissions).toEqual({
      contents: 'read',
      actions: 'read',
      issues: 'write',
    });
    expect(report['runs-on']).toBe('ubuntu-latest');
  });

  it('names legs by the prefix the scan job name renders to', () => {
    // The script selects legs with startswith("CodeQL ("); renaming the job
    // template on one side only would silently name no legs.
    // スクリプトは startswith("CodeQL (") でマトリクスの各実行（leg）を選ぶ。ジョブ名の
    // テンプレートを片側だけ変更すると、エラーも出ずに 1 つも leg を拾えなくなる。
    expect(yml.jobs.codeql.name).toMatch(/^CodeQL \(/);
    expect(
      readFileSync('.github/scripts/codeql-failure-issue.sh', 'utf8'),
    ).toContain('startswith("CodeQL (")');
  });
});

// POSIX paths and an extensionless gh stub; skipped on Windows like the
// sibling replay in build-and-publish-image-workflow.test.js.
// POSIX パスと拡張子なしの gh スタブを使うため、build-and-publish-image-workflow.test.js の
// 同種の再現テストと同様に Windows ではスキップする。
// 【補足】jq（JSON 処理コマンド）が無い環境でもスキップする。describe.skipIf は条件付きスキップ。
const replayable =
  process.platform !== 'win32' && spawnSync('jq', ['--version']).status === 0;

describe.skipIf(!replayable)('codeql-failure-issue script behavior', () => {
  const jobs = {
    jobs: [
      { name: 'CodeQL (javascript)', conclusion: 'cancelled' },
      { name: 'CodeQL (java)', conclusion: 'success' },
    ],
  };

  // 【補足】スクリプト実行ヘルパー。手順:
  //   1. 一時ディレクトリに偽の `gh`（GitHub CLI）を書き出し、PATH の先頭に置く
  //   2. 偽 gh は呼ばれた引数を calls.log に記録し、--body-file の内容を captured-body.md に保存する
  //   3. `gh issue list` には引数 issues（既存 Issue の想定）を返し、`gh api` には jobs.json を
  //      本物の jq フィルタで処理して返す（ジョブの結論一覧の模擬）
  //   4. 実行後、終了コード・gh の呼び出し履歴・Issue 本文を返す
  const runScript = ({ issues }) => {
    const dir = mkdtempSync(join(tmpdir(), 'codeql-failure-issue-'));
    try {
      const calls = join(dir, 'calls.log');
      const body = join(dir, 'captured-body.md');
      writeFileSync(join(dir, 'jobs.json'), JSON.stringify(jobs));
      // Not open-issues.json: the lookup redirects into that name.
      // open-issues.json という名前にしない: スクリプト側の検索がその名前へリダイレクト出力するため。
      writeFileSync(join(dir, 'fixture-issues.json'), JSON.stringify(issues));
      writeFileSync(
        join(dir, 'gh'),
        [
          '#!/usr/bin/env bash',
          `echo "gh $*" >> ${calls}`,
          'prev=""',
          'for arg in "$@"; do',
          `  if [[ "$prev" == "--body-file" ]]; then cp "$arg" ${body}; fi`,
          '  if [[ "$prev" == "--jq" ]]; then filter="$arg"; fi',
          '  prev="$arg"',
          'done',
          'case "$1 $2" in',
          `  "issue list") cat ${join(dir, 'fixture-issues.json')} ;;`,
          `  api*) jq -r "$filter" ${join(dir, 'jobs.json')} ;;`,
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(join(dir, 'gh'), 0o755);
      const result = spawnSync(
        'bash',
        ['.github/scripts/codeql-failure-issue.sh'],
        {
          encoding: 'utf8',
          env: {
            PATH: dir + ':' + (process.env.PATH ?? ''),
            RUNNER_TEMP: dir,
            REPO: 'QwenLM/qwen-code',
            RUN_ID: '1',
            RUN_URL: 'https://github.com/QwenLM/qwen-code/actions/runs/1',
            DEDUP_LABEL: 'scope/ci-cd',
          },
        },
      );
      return {
        status: result.status,
        stderr: result.stderr,
        calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
        body: existsSync(body) ? readFileSync(body, 'utf8') : '',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // 【補足】既存 Issue が無い場合: ラベル付きで新規 Issue を作り、本文には重複検出用の
  // マーカー（HTML コメント）と、完了しなかった leg（javascript: cancelled）だけを載せる。
  it('opens a labelled issue naming the leg that did not finish', () => {
    const r = runScript({ issues: [] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain('gh issue create');
    expect(r.calls).toContain('--label type/bug --label scope/ci-cd');
    expect(r.body).toContain('<!-- codeql-nightly-failure -->');
    expect(r.body).toContain('CodeQL (javascript): cancelled');
    expect(r.body).not.toContain('CodeQL (java)');
  });

  // 【補足】マーカー付きの未解決 Issue が既にある場合: 新規作成せずその Issue にコメントする（重複防止）。
  it('comments on the open issue instead of filing a duplicate', () => {
    const r = runScript({
      issues: [{ number: 42, body: '<!-- codeql-nightly-failure -->\nold' }],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContain('gh issue comment 42');
    expect(r.calls).not.toContain('gh issue create');
  });
});
