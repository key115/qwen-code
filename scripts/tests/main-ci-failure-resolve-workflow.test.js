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
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割:
// GitHub Actions ワークフロー .github/workflows/main-ci-failure-resolve.yml（以下「リゾルバー」）の
// 契約（contract）を固定するメタテスト。リゾルバーは、main ブランチの CI が緑（成功）に戻ったときに
// .github/workflows/main-ci-failure-issue.yml（以下「レポーター」）が過去に起票した
// 「Main CI failed: …」Issue を自動クローズする。
// テストは 2 段構成:
//   1. 静的チェック: YAML をパースし、トリガー・if 条件・権限・スクリプト文字列を検証する。
//   2. リプレイ（replay）: ワークフローの run スクリプトを一時ディレクトリで bash 実行し、
//      `gh` コマンドを偽物（スタブ）に差し替えて、どの Issue を close したかを記録・検証する。
// AGENTS.md の規約により、ワークフロー YAML を変更したらこのテストも合わせて更新する必要がある。
// 【補足】Java でいう JUnit の代わりに vitest を使っている。describe = テストクラス、it = テストメソッドに相当。

const root = resolve(import.meta.dirname, '../..');
const workflow = readFileSync(
  join(root, '.github/workflows/main-ci-failure-resolve.yml'),
  'utf8',
);
const yml = parse(workflow);
const reporter = parse(
  readFileSync(
    join(root, '.github/workflows/main-ci-failure-issue.yml'),
    'utf8',
  ),
);
const job = yml.jobs.resolve;
const script = job.steps.find(
  (step) => step.name === 'Close the issues this green run covers',
).run;
// Replay uses bash plus jq; the static workflow checks above still run where
// those documented test prerequisites are absent.
// リプレイ（実際にスクリプトを再生するテスト）には bash と jq が必要。これらの前提ツールが
// 無い環境でも、上の静的なワークフロー検査は実行される。
// 【補足】replayable が false のとき、下の it.skipIf(!replayable) のテストはスキップされる
// （Windows や jq 未インストール環境で CI を落とさないため）。
const replayable =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version']).status === 0 &&
  spawnSync('jq', ['--version']).status === 0;

describe('main CI failure resolver', () => {
  it('watches the same workflows as the reporter', () => {
    // The reporter files by workflow; a resolver that misses one leaves that
    // family open forever, and a resolver that watches an unfiled workflow
    // would close issues nobody created.
    // レポーターはワークフロー単位で Issue を起票する。リゾルバーがそのうち 1 つでも監視し漏らすと
    // そのワークフロー系列の Issue は永遠に開いたままになり、逆にレポーターが起票しない
    // ワークフローを監視すると、誰も作っていない Issue を閉じようとしてしまう。
    // 【補足】そのため両 YAML の on.workflow_run.workflows をソートして完全一致させている。
    expect([...yml.on.workflow_run.workflows].sort()).toEqual(
      [...reporter.on.workflow_run.workflows].sort(),
    );
    expect(Object.keys(yml.on.workflow_run).sort()).toEqual([
      'types',
      'workflows',
    ]);
    expect(yml.on.workflow_run.types).toEqual(['completed']);
  });

  it('runs for a green main run or a green pre-merged PR gate', () => {
    // Pin the whole expression so a later arm cannot admit another PR
    // workflow, whose job closure would not prove a main regression resolved.
    // The dispatch arm mirrors the
    // reporter's: SDK Java runs on dispatch and schedule only, so without it
    // that whole family never retires.
    // if 式全体を文字列として固定（pin）することで、後から条件の枝が追加されて別の PR 用
    // ワークフローが通ってしまうのを防ぐ。PR ワークフローのジョブ成功は「main の退行（regression）が
    // 解消した」証明にはならないため。workflow_dispatch の枝はレポーター側と対になっている:
    // SDK Java は手動実行（dispatch）とスケジュールでしか走らないので、この枝が無いと
    // SDK Java 系列の Issue は永遠にクローズされない。
    // 【補足】GitHub Actions の `${{ ... }}` 式は YAML 上ではただの文字列なので、toBe で完全一致比較できる。
    // 条件の要約: (リポジトリが本家) かつ (実行結果が success) かつ
    //   [ main への push / 一部ワークフローの schedule ] または [ main での SDK Java の手動実行 ]
    //   または [ Managed Agent gate の PR / PR レビュー実行 ]。
    expect(job.if).toBe(
      "${{ github.repository == 'QwenLM/qwen-code' && " +
        "github.event.workflow_run.conclusion == 'success' && " +
        "((github.event.workflow_run.head_branch == 'main' && " +
        "(github.event.workflow_run.event == 'push' || " +
        "(github.event.workflow_run.event == 'schedule' && " +
        'contains(fromJSON(\'["E2E Tests","Qwen Code CI","SDK Java","Desktop Checks","tui-parity","Managed Agent loop verification"]\'), github.event.workflow.name)))) || ' +
        "(github.event.workflow_run.event == 'workflow_dispatch' && " +
        "github.event.workflow_run.head_branch == 'main' && " +
        "github.event.workflow.name == 'SDK Java') || " +
        "((github.event.workflow_run.event == 'pull_request' || " +
        "github.event.workflow_run.event == 'pull_request_review') && " +
        "github.event.workflow.name == 'Managed Agent gate')) }}",
    );
    expect(yml.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      issues: 'write',
      'pull-requests': 'read',
    });
    // 【補足】concurrency をレポーターの起票ジョブと同じにすることで、起票とクローズが同時に走って
    // 競合（起票直後にクローズされる等）するのを防ぐ。トークンは GITHUB_TOKEN（github.token）を使う。
    expect(job.concurrency).toEqual(reporter.jobs.file_issue.concurrency);
    expect(job.steps[0].env.GH_TOKEN).toBe('${{ github.token }}');
  });

  it('closes only issues this run proves are resolved', () => {
    // Age guard: an issue a newer failing run just touched is not covered by
    // this green run.
    // 経過時間ガード（age guard）: この緑の実行が始まった後に、より新しい失敗実行が更新した
    // Issue は、この緑の実行ではカバーされない（閉じてはいけない）。
    expect(script).toContain('.updatedAt < $run_started');
    // Per-signature issues are not closed by a green run that skipped the leg
    // they name, so every failing job in the body must be a successful job of
    // this run.
    // シグネチャ単位の Issue は、それが名指しするジョブ（leg）をスキップした緑の実行では
    // 閉じない。つまり本文に書かれた失敗ジョブはすべて、この実行で成功したジョブでなければならない。
    // 【補足】grep -Fxq は「固定文字列・行全体一致・出力なし」で、成功ジョブ一覧ファイルに
    // そのジョブ名の行があるかを判定する。
    expect(script).toContain('grep -Fxq -- "${job_name}" "${green_jobs}"');
    expect(script).toContain('--reason completed');
    // Closing the whole family on a run with no successful jobs would retire
    // issues a skipped lane never disproved.
    // 成功ジョブが 1 つも無い実行で系列全体を閉じると、スキップされたレーンが
    // 実際には「直った」と証明していない Issue まで閉じてしまう。
    expect(script).toContain('recorded no successful jobs; closing nothing');
    // The reporter owns the PAT fallback; the resolver only needs to read its
    // own run and write issues, so it must not add a second copy of that
    // secret path.
    // PAT（Personal Access Token）へのフォールバックはレポーター側の責務。リゾルバーは自分の実行を
    // 読み Issue を書くだけなので、そのシークレット経路の 2 つ目のコピーを持ち込んではならない。
    // 【補足】最後の toContain は、PR ゲート実行時に「その commit が属する PR」を API で調べる経路の存在確認。
    expect(script).not.toContain('CI_DEV_BOT_PAT');
    expect(script).toContain('/commits/${RUN_HEAD_SHA}/pulls');
  });

  it('matches the reporter’s title families', () => {
    // 【補足】レポーターが付ける Issue タイトルの 3 形式（完全一致 / 「— シグネチャ」付き /
    // 「on コミット」付き）を jq でマッチできることを確認する。形式がずれると対象 Issue を見つけられない。
    expect(script).toContain('(.title == $family)');
    expect(script).toContain('startswith($family + " — ")');
    expect(script).toContain('startswith($family + " on ")');
  });

  // 【補足】リゾルバーの run スクリプトを隔離環境で実行するテスト用ヘルパー。
  // 手順:
  //   1. 一時ディレクトリを作り、Issue 一覧（issues.json）、各 Issue の詳細（views/issue-N.json）、
  //      この実行で成功したジョブ一覧（green-jobs.txt）を書き出す。
  //   2. bin/gh に偽の gh コマンド（シェルスクリプト）を置き、PATH の先頭に追加する。
  //      偽 gh は呼ばれた引数を GH_CALL_LOG に追記し、サブコマンドに応じて用意したファイルを返す
  //      （api …/pulls → PR 関連付けの有無、api → 成功ジョブ、issue list/view → JSON、issue close → 何もしない）。
  //   3. ワークフローが本番で受け取る環境変数（RUN_ID, RUN_STARTED_AT など）を擬似的に与えて bash 実行する。
  //   4. 実行結果と gh 呼び出しログを返す。テストはログに 'issue close N' があるかで判定する。
  // 【補足】引数の `{ issues, ..., runEvent = 'push' }` は分割代入（destructuring）+ デフォルト値。
  // Java の名前付き引数ビルダーに近い使い方。
  function runResolver({
    issues,
    views,
    greenJobs,
    runEvent = 'push',
    runHeadSha = '',
    prAssociation = true,
  }) {
    const directory = mkdtempSync(join(tmpdir(), 'main-ci-resolve-'));
    const bin = join(directory, 'bin');
    const ghLog = join(directory, 'gh-calls');
    const greenFile = join(directory, 'green-jobs.txt');
    const issuesFile = join(directory, 'issues.json');
    const viewDir = join(directory, 'views');
    const scriptPath = join(directory, 'resolver.sh');
    mkdirSync(bin);
    mkdirSync(viewDir);
    writeFileSync(greenFile, greenJobs.map((job) => `${job}\n`).join(''));
    writeFileSync(issuesFile, JSON.stringify(issues));
    writeFileSync(scriptPath, script, { mode: 0o755 });
    for (const [number, view] of Object.entries(views)) {
      writeFileSync(
        join(viewDir, `issue-${number}.json`),
        JSON.stringify(view),
      );
    }
    writeFileSync(
      join(bin, 'gh'),
      '#!/bin/sh\n' +
        'printf "%s\\n" "$*" >> "$GH_CALL_LOG"\n' +
        'if [ "$1" = api ]; then\n' +
        '  case "$2" in */pulls) printf "%s\\n" "$GH_PR_ASSOCIATION"; exit 0;; esac\n' +
        '  cat "$GH_GREEN_JOBS"; exit 0\n' +
        'fi\n' +
        'if [ "$1" = issue ] && [ "$2" = list ]; then cat "$GH_ISSUES"; exit 0; fi\n' +
        'if [ "$1" = issue ] && [ "$2" = view ]; then\n' +
        '  cat "$GH_ISSUE_DIR/issue-$3.json" || exit 1\n' +
        '  exit 0\n' +
        'fi\n' +
        'if [ "$1" = issue ] && [ "$2" = close ]; then exit 0; fi\n' +
        'exit 0\n',
      { mode: 0o755 },
    );
    try {
      const result = spawnSync('bash', [scriptPath], {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_CALL_LOG: ghLog,
          GH_GREEN_JOBS: greenFile,
          GH_ISSUES: issuesFile,
          GH_ISSUE_DIR: viewDir,
          GH_PR_ASSOCIATION: prAssociation,
          GH_TOKEN: 'workflow-token',
          CONFIGURED_BOT_LOGIN: 'qwen-code-dev-bot',
          REPO: 'QwenLM/qwen-code',
          RUN_ID: '12345',
          RUN_STARTED_AT: '2026-11-26T12:00:00Z',
          RUN_URL: 'https://github.example/run/12345',
          RUN_HEAD_SHA: runHeadSha,
          RUN_EVENT: runEvent,
          WORKFLOW_NAME:
            runEvent === 'push' ? 'Qwen Code CI' : 'Managed Agent gate',
        },
      });
      return { result, calls: readFileSync(ghLog, 'utf8') };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  // 【補足】`gh issue list` が返す 1 件分の Issue（一覧用の簡易形）を作る。updatedAt の既定値は
  // RUN_STARTED_AT（12:00）より前なので、既定では経過時間ガードを通過する。
  function listedIssue(number, author, updatedAt = '2026-11-26T11:00:00Z') {
    return {
      number,
      title: 'Main CI failed: Qwen Code CI — sample failure',
      author: { login: author },
      updatedAt,
    };
  }

  // 【補足】`gh issue view` が返す詳細形の Issue を作る。本文末尾にレポーターが付ける
  // HTML コメントのマーカー（qwen-managed-agent-ci-failure:…）を入れ、「レポーター所有の記録」と
  // 認識させる。overrides で任意のフィールド（state, comments など）を上書きできる（スプレッド構文 `...`）。
  function issueView(number, body, overrides = {}) {
    return {
      number,
      title: 'Main CI failed: Qwen Code CI — sample failure',
      state: 'OPEN',
      author: { login: 'qwen-code-dev-bot' },
      createdAt: '2026-11-26T10:00:00Z',
      updatedAt: '2026-11-26T11:00:00Z',
      body: `${body}\n\n<!-- qwen-managed-agent-ci-failure:test-run -->`,
      comments: [],
      ...overrides,
    };
  }

  // 【補足】検証内容: レポーター（bot）が作った #101 だけを閉じ、人間が作った #102 は
  // 詳細取得（issue view）すらしないこと。#101 には bot の「失敗ジョブを含まないコメント」と
  // 人間が書いたマーカー付きコメントがあるが、どちらも「最新の認識可能な記録」としては無視され、
  // 本文の Linux unit tests が成功ジョブに含まれるので close される。
  it.skipIf(!replayable)(
    'closes only a reporter-owned issue whose latest recognizable record is covered',
    () => {
      const body = '- [`Linux unit tests`](https://github.example/job/1)';
      const { result, calls } = runResolver({
        issues: [
          listedIssue(101, 'qwen-code-dev-bot'),
          listedIssue(102, 'yiliang114'),
        ],
        views: {
          101: issueView(101, body, {
            comments: [
              {
                author: { login: 'qwen-code-dev-bot' },
                createdAt: '2026-11-26T11:30:00Z',
                body: 'This comment records no failure jobs.',
              },
              {
                author: { login: 'yiliang114' },
                createdAt: '2026-11-26T11:45:00Z',
                body: '<!-- qwen-main-ci-failure:human -->\n- [`Windows unit tests`](https://github.example/job/human)',
              },
            ],
          }),
        },
        greenJobs: ['Linux unit tests'],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(calls).toContain('issue close 101');
      expect(calls).not.toContain('issue close 102');
      expect(calls).not.toContain('issue view 102');
    },
  );

  // 【補足】検証内容: 旧形式（インデント付きの "Failed jobs:" リスト）の Issue でも失敗ジョブ名を
  // 読み取れること。Windows unit tests はこの実行で成功していないので閉じない。
  it.skipIf(!replayable)(
    'keeps a legacy indented job list open when that job was not green',
    () => {
      const body =
        '- Workflow: Qwen Code CI\n- Failed jobs:\n  - `Windows unit tests` — failed in step `Run tests`';
      const { result, calls } = runResolver({
        issues: [listedIssue(201, 'app/github-actions')],
        views: {
          201: issueView(201, body, {
            author: { login: 'app/github-actions' },
            body: `${body}\n\n<!-- qwen-main-ci-failure:legacy -->`,
          }),
        },
        greenJobs: ['Linux unit tests'],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(calls).not.toContain('issue close 201');
    },
  );

  // 【補足】検証内容: Managed Agent gate（PR 上で走るゲート）の失敗 Issue は、
  // 「同じ PR」かつ「同じコミット」の緑の実行でしか閉じないこと。4 ケースを順に確認する:
  //   1. 同じ PR（prAssociation=true）・同じコミット（本文の短縮 SHA で始まる headSha）→ #501 を閉じる
  //   2. 別 PR（prAssociation=false）→ #502 は閉じない
  //   3. 同じ PR だがコミットが作り直された（SHA 不一致）→ #503 は閉じない
  //   4. SHA は一致するが PR 関連付けが無い → #504 は閉じない
  // 【補足】PR の緑は main の退行解消を意味しないため、無関係な PR で誤って閉じないことが重要。
  it.skipIf(!replayable)(
    'retires a PR gate failure only on the same PR and commit',
    () => {
      const sha = 'ec948cf2cdc1';
      const body = `[Run 45591376211](https://github.example/run/45591376211) · commit \`${sha}\`\n\n- [\`SDK Java (full) / MySQL / Java 21\`](https://github.example/job/1)`;
      const greenJobs = ['SDK Java (full) / MySQL / Java 21'];
      const headSha = `${sha}abcdef`;
      const gateView = (number) =>
        issueView(number, body, {
          title: 'Main CI failed: Managed Agent gate — sample failure',
        });
      const gateIssue = (number) => ({
        ...listedIssue(number, 'qwen-code-dev-bot'),
        title: 'Main CI failed: Managed Agent gate — sample failure',
      });
      const { result, calls } = runResolver({
        issues: [gateIssue(501), gateIssue(502), gateIssue(503)],
        views: {
          501: gateView(501),
          502: gateView(502),
          503: gateView(503),
        },
        greenJobs,
        runEvent: 'pull_request',
        runHeadSha: headSha,
        prAssociation: true,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(calls, `${result.stdout}\n${result.stderr}`).toContain(
        'issue close 501',
      );

      const otherPr = runResolver({
        issues: [gateIssue(502)],
        views: { 502: gateView(502) },
        greenJobs,
        runEvent: 'pull_request_review',
        runHeadSha: `${sha}abcdef`,
        prAssociation: false,
      });
      expect(otherPr.result.status, otherPr.result.stderr).toBe(0);
      expect(otherPr.calls).not.toContain('issue close 502');

      const rebuiltCommit = runResolver({
        issues: [gateIssue(503)],
        views: { 503: gateView(503) },
        greenJobs,
        runEvent: 'pull_request',
        runHeadSha: 'a-rebuilt-commit',
        prAssociation: true,
      });
      expect(rebuiltCommit.result.status, rebuiltCommit.result.stderr).toBe(0);
      expect(rebuiltCommit.calls).not.toContain('issue close 503');

      const rebuiltPr = runResolver({
        issues: [gateIssue(504)],
        views: { 504: gateView(504) },
        greenJobs,
        runEvent: 'pull_request',
        runHeadSha: headSha,
        prAssociation: false,
      });
      expect(rebuiltPr.result.status, rebuiltPr.result.stderr).toBe(0);
      expect(rebuiltPr.calls).not.toContain('issue close 504');
    },
  );

  // 【補足】検証内容: 旧来のワークフロー ID（app/github-actions）が書いた過去形式のレポート
  // （コミット単位 / シグネチャ単位の 2 種類のマーカー）も、ジョブが成功していれば閉じられること。
  // it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）で、$name がテスト名に埋め込まれる。
  it.skipIf(!replayable).each([
    { name: 'per-commit', marker: 'qwen-main-ci-failure' },
    { name: 'per-signature', marker: 'qwen-main-ci-failure-sig' },
  ])(
    'closes a covered legacy $name report written by the workflow identity',
    ({ marker }) => {
      const body =
        '- Workflow: Qwen Code CI\n- Failed jobs:\n  - `Windows unit tests` — failed in step `Run tests`';
      const { result, calls } = runResolver({
        issues: [listedIssue(202, 'app/github-actions')],
        views: {
          202: issueView(202, body, {
            author: { login: 'app/github-actions' },
            body: `${body}\n\n<!-- ${marker}:historical -->`,
          }),
        },
        greenJobs: ['Windows unit tests'],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(calls).toContain('issue close 202');
    },
  );

  // 【補足】検証内容: 再発時にレポーターがコメントで追記した失敗ジョブ（macOS unit tests）が
  // 本文（Linux unit tests）より優先されること。最新の失敗は macOS なので、Linux だけ緑でも閉じない。
  it.skipIf(!replayable)(
    'uses the newest reporter failure comment instead of the stale issue body',
    () => {
      const body = '- [`Linux unit tests`](https://github.example/job/1)';
      const comment =
        '- [`macOS unit tests`](https://github.example/job/2)\n\n<!-- qwen-managed-agent-ci-failure:recurrence -->';
      const { result, calls } = runResolver({
        issues: [listedIssue(301, 'qwen-code-dev-bot')],
        views: {
          301: issueView(301, body, {
            comments: [
              {
                author: { login: 'qwen-code-dev-bot' },
                createdAt: '2026-11-26T11:30:00Z',
                body: comment,
              },
            ],
          }),
        },
        greenJobs: ['Linux unit tests'],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(calls).not.toContain('issue close 301');
    },
  );

  // 【補足】検証内容: クローズ直前に Issue の詳細を取り直して状態を再確認すること。
  //   - #401: 最新の bot コメントがジョブ一覧を含まない（認識できない記録）→ 閉じずにログを出す
  //   - #402: 詳細の updatedAt が実行開始時刻と同じ（一覧取得後に更新された）→ 閉じない
  //   - #403: 既に CLOSED → 閉じ直さない
  it.skipIf(!replayable)(
    're-checks issue state before closing and leaves unrecognized records open',
    () => {
      const { result, calls } = runResolver({
        issues: [
          listedIssue(401, 'qwen-code-dev-bot'),
          listedIssue(402, 'qwen-code-dev-bot'),
          listedIssue(403, 'qwen-code-dev-bot'),
        ],
        views: {
          401: issueView(
            401,
            '- [`Linux unit tests`](https://github.example/job/1)',
            {
              comments: [
                {
                  author: { login: 'qwen-code-dev-bot' },
                  createdAt: '2026-11-26T11:30:00Z',
                  body: 'No job list was available for this failure.\n\n<!-- qwen-managed-agent-ci-failure:jobless-recurrence -->',
                },
              ],
            },
          ),
          402: issueView(
            402,
            '- [`Linux unit tests`](https://github.example/job/1)',
            {
              updatedAt: '2026-11-26T12:00:00Z',
            },
          ),
          403: issueView(
            403,
            '- [`Linux unit tests`](https://github.example/job/1)',
            {
              state: 'CLOSED',
            },
          ),
        },
        greenJobs: ['Linux unit tests'],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(calls).not.toContain('issue close 401');
      expect(calls).not.toContain('issue close 402');
      expect(calls).not.toContain('issue close 403');
      expect(result.stdout).toContain(
        'Could not identify the latest failure jobs in #401',
      );
    },
  );
});
