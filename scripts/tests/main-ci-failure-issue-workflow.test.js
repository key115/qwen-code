/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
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
import {
  renderFailureComment,
  testKey,
} from '../../.github/scripts/ci/main-failure-signature.mjs';

// 【補足】このファイルの役割:
// .github/workflows/main-ci-failure-issue.yml（main ブランチ等の CI 失敗を検知して GitHub Issue を
// 起票/追記し、PR ゲート失敗なら PR にコメントするワークフロー）の契約を固定するメタテスト。
// ワークフローの主なジョブ:
//   - analyze: 失敗した実行のログを読み取り専用権限で解析する（古い試行のスキップ判定、送り先
//     （Issue か PR か）の決定、ジョブログのダウンロード、インフラ起因の失敗の判定、失敗要約の作成）
//   - rerun_infra: インフラだけが原因（ランナー喪失・ディスク満杯など）の失敗は Issue にせず再実行する
//   - file_issue: bot の PAT を使って Issue を作成/コメントする（特権ジョブ。リポジトリのコードは実行しない）
//   - report_pr: PR ゲートの失敗を PR にコメントする
// テストの手法は 2 種類: (1) YAML をパースして if 式・権限・ステップ名・スクリプト文字列を固定する静的検査、
// (2) ステップの run スクリプトを bash で実際に実行し、gh などの外部コマンドを偽物に差し替えて挙動を確かめるリプレイ。
// 失敗シグネチャ（どのテストが落ちたか）の計算は .github/scripts/ci/main-failure-signature.mjs が担当。
// AGENTS.md の規約により、関連ワークフロー YAML を変えたらこのテストの更新が必要。
// 【補足】GitHub Actions の「アノテーション（annotation）」とは、スクリプトが `::error::メッセージ` を
// 標準出力に出すとジョブ画面に表示されるエラー注記のこと。このワークフローはそれを読んで失敗の種類を判定する。

// Placeholder values for the shell variables inside an emitted annotation. Only
// the message text decides the signature match, so these just have to be
// plausible.
// 出力されるアノテーション内のシェル変数に入れるダミー値。シグネチャとの照合を決めるのは
// メッセージ本文だけなので、それらしい値でありさえすればよい。
const ANNOTATION_SAMPLES = { value: '0', RPC_RETRY: 'false' };

/**
 * Every `::error::` annotation a shell script can emit, with its `${...}`
 * placeholders filled in.
 *
 * The gate's own suite runs `check-host-load.sh` and matches what it prints, so
 * that file needs no help here. The unit-lane script is not executable from
 * this suite — it needs the workspace tree, a pnpm install and Linux — so its
 * configuration error is read from the script instead of copied into this file:
 * a copy keeps matching its own signature after the message is reworded, which
 * leaves both workflows claiming a string no run can emit, and the repository
 * variable typo these entries exist for is classified as a code failure again.
 *
 * 日本語
 * シェルスクリプトが出力しうるすべての `::error::` アノテーションを、`${...}` の
 * プレースホルダーを埋めた状態で返す。
 *
 * ゲート自身のテストスイートは `check-host-load.sh` を実行して出力を照合するので、そのファイルに
 * ついてはここで手助けする必要はない。一方ユニットテストレーン（unit-lane）のスクリプトはこの
 * スイートからは実行できない（ワークスペース一式・pnpm install・Linux が必要）ため、その設定エラーの
 * 文言はこのファイルにコピーせずスクリプト本体から読み取る。コピーにすると、元のメッセージが
 * 書き換えられた後もコピー同士で照合が通り続け、両ワークフローが「どの実行も出さない文字列」を
 * 主張する状態になり、これらのエントリーが本来対象とするリポジトリ変数の打ち間違いが、再び
 * 「コードの失敗」として分類されてしまう。
 * 【補足】処理: 正規表現で `::error::…` を全部抜き出し、`${VAR}` / `${VAR:-既定値}` を
 * ANNOTATION_SAMPLES → 既定値 → 'x' の優先順で置換する（`??` は null/undefined のときだけ右辺を使う演算子）。
 */
function emittedErrorAnnotations(script) {
  const fill = (template) =>
    template.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
      (_, variable, fallback) =>
        ANNOTATION_SAMPLES[variable] ?? fallback ?? 'x',
    );
  return [...script.matchAll(/::error::([^"\n]*)/g)].map((match) =>
    fill(match[1]),
  );
}

describe('main CI failure issue workflow', () => {
  const workflow = readFileSync(
    '.github/workflows/main-ci-failure-issue.yml',
    'utf8',
  );
  const yml = parse(workflow);
  const jobs = yml.jobs;
  // Collapse line continuations first so pins read like the shell they pin
  // rather than like this file's indentation.
  // まず行継続（行末のバックスラッシュ）を畳むことで、固定する文字列がこのファイルのインデントではなく
  // 対象のシェルスクリプトそのものの見た目で読めるようにする。
  // 【補足】連続する空白・改行を 1 つの空白にまとめ、YAML 内の改行位置に左右されない比較を可能にする。
  const oneLine = (script) =>
    script.replace(/\\\n/g, '\n').replace(/\s+/g, ' ');
  // The infra exclusion names steps by their `name:` in ci.yml, and nothing
  // else joins the two files: renaming the gate step there leaves the jq
  // filter matching nothing, so an infrastructure failure counts as a real one
  // and files a main-CI issue. Derive the name from the workflow rather than
  // re-typing it here and in the fixture.
  // インフラ起因の失敗の除外は、ci.yml 内のステップを `name:` で名指ししており、2 つのファイルを
  // 結びつけるものは他に無い。ci.yml 側でゲートのステップ名を変えると jq のフィルターが何にも一致しなくなり、
  // インフラ障害が本物の失敗として数えられて main CI の Issue が起票されてしまう。だから名前は
  // ここやフィクスチャで打ち直さず、ワークフロー定義から導出する。
  const ciYml = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const linuxAggregateStep = ciYml.jobs.test_ubuntu.steps.find((step) =>
    String(step.run ?? '').includes('BUILD_RESULT'),
  )?.name;
  // The same join for the built-tree handoff: the signature admits those steps
  // by NAME, so a rename in ci.yml leaves it matching no annotation while a
  // hand-typed copy here keeps passing. Every job that fetches the tree uses
  // the same two step names, so the dedupe is what turns six steps into two.
  // ビルド済みツリーの受け渡し（handoff）についても同じ結合を行う。シグネチャはこれらのステップを
  // 「名前」で許可するので、ci.yml で名前を変えるとどのアノテーションにも一致しなくなる一方、
  // ここに手打ちしたコピーは通り続けてしまう。ツリーを取得するジョブはすべて同じ 2 つのステップ名を
  // 使うので、重複排除（new Set）によって 6 ステップが 2 つの名前になる。
  // 【補足】actions/download-artifact を使い、名前に "built tree" を含むステップを全ジョブから集めている。
  const handoffSteps = [
    ...new Set(
      Object.values(ciYml.jobs)
        .flatMap((job) => job.steps ?? [])
        .filter(
          (step) =>
            String(step.uses ?? '').startsWith('actions/download-artifact') &&
            /built tree/i.test(String(step.name ?? '')),
        )
        .map((step) => step.name),
    ),
  ];

  it('watches main failures and Managed Agent PR failures', () => {
    expect(workflow).toContain('workflow_run:');
    // 'SDK Java' and 'Desktop Checks' joined when #14205 moved both suites
    // off pull_request/push onto a daily schedule: a red scheduled run is now
    // their only failure signal, so both ride the same workflow issue as the nightly CLI checks.
    // 'SDK Java' と 'Desktop Checks' は、#14205 で両スイートが pull_request/push から日次スケジュールへ
    // 移ったときに加わった。スケジュール実行の失敗（赤）が唯一の失敗シグナルになったので、
    // 夜間の CLI チェックと同じワークフロー Issue の仕組みに乗せている。
    // 【補足】watchedFiles は「ワークフロー表示名 → .github/workflows/<ファイル名>.yml」の対応表。
    const watchedFiles = {
      'E2E Tests': 'e2e',
      'Managed Agent gate': 'managed-agent-gate',
      'Managed Agent loop verification': 'managed-agent-loop',
      'SDK Java': 'sdk-java',
      'SDK Python': 'sdk-python',
      'Qwen Code CI': 'ci',
      'Desktop Checks': 'desktop-packaging-check',
      'tui-parity': 'tui-parity',
    };
    // workflow_run matches the list as a set, so its order is not pinned.
    // workflow_run はリストを集合として照合するので、順序は固定しない（ソートして比較）。
    expect([...yml.on.workflow_run.workflows].sort()).toEqual(
      Object.keys(watchedFiles).sort(),
    );
    // workflow_run.workflows matches the watched workflow's name: key, so a
    // watch entry is live only while its file still carries that name —
    // renaming one silently unhooks the suite's failure issues, and nothing
    // else here reads the coupling for all of them.
    // workflow_run.workflows は監視対象ワークフローの `name:` キーと照合される。つまり監視エントリーは
    // そのファイルがまだその名前を持っている間だけ有効で、名前を変えると、そのスイートの失敗 Issue は
    // 黙って切り離される。しかも全ワークフローについてこの結合を確認する箇所は、ここ以外に無い。
    for (const [watchedName, watchedFile] of Object.entries(watchedFiles)) {
      const definition = parse(
        readFileSync(`.github/workflows/${watchedFile}.yml`, 'utf8'),
      );
      expect(definition.name, watchedFile).toBe(watchedName);
    }
    expect(workflow).toContain("types: ['completed']");
    // Approval runs use the PR branch, including when they finish after merge.
    // 承認（approval）による実行は、マージ後に終わった場合も含めて PR ブランチを使う。
    // 【補足】そのため workflow_run に branches フィルターを付けてはいけない（types と workflows だけ）。
    expect(Object.keys(yml.on.workflow_run).sort()).toEqual([
      'types',
      'workflows',
    ]);
    expect(workflow).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(workflow).toContain(
      'contains(fromJSON(\'["failure","cancelled"]\'), github.event.workflow_run.conclusion)',
    );
    expect(workflow).toContain(
      "github.event.workflow_run.head_branch == 'main'",
    );
    // Pin the whole expression; substring checks miss an appended `|| true`
    // that would admit unrelated contributor-triggered runs.
    // 式全体を固定する。部分文字列のチェックでは、末尾に `|| true` が付け足されて無関係な
    // コントリビューター起点の実行まで通ってしまう変更を見逃すため。
    // 【補足】条件の要約: 本家リポジトリ かつ 結論が failure/cancelled かつ、次のいずれか:
    //   1. main での push、または main での schedule（名前リストにあるワークフローのみ）
    //   2. SDK Java の手動実行（workflow_dispatch）
    //   3. Managed Agent gate の pull_request / pull_request_review 実行
    expect(jobs.analyze.if).toBe(
      "${{ github.repository == 'QwenLM/qwen-code' && " +
        'contains(fromJSON(\'["failure","cancelled"]\'), github.event.workflow_run.conclusion) && ' +
        "((github.event.workflow_run.head_branch == 'main' && " +
        "(github.event.workflow_run.event == 'push' || " +
        "(github.event.workflow_run.event == 'schedule' && " +
        'contains(fromJSON(\'["E2E Tests","Qwen Code CI","SDK Java","Desktop Checks","tui-parity","Managed Agent loop verification"]\'), github.event.workflow.name)))) || ' +
        "(github.event.workflow_run.event == 'workflow_dispatch' && github.event.workflow.name == 'SDK Java') || " +
        "(github.event.workflow.name == 'Managed Agent gate' && " +
        'contains(fromJSON(\'["pull_request","pull_request_review"]\'), github.event.workflow_run.event))) }}',
    );
    // Only a watched workflow ever raises the event, so a schedule-arm name
    // missing from the watch list is dead — and the pin above, updated in
    // the same edit, would not notice. Target the schedule arm's fromJSON
    // (the one keyed on workflow.name); the conclusion gate now also uses
    // fromJSON, so the first match is no longer the schedule list.
    // イベントを発生させるのは監視対象のワークフローだけなので、スケジュール枝の名前リストにあっても
    // 監視リストに無い名前は死んだ設定になる。しかも同じ編集で更新された上の固定（pin）はそれに気付かない。
    // そこでスケジュール枝の fromJSON（workflow.name をキーにしているもの）を狙って取り出す。
    // 結論（conclusion）のゲートも今は fromJSON を使うので、最初の一致がスケジュールリストとは限らない。
    // 【補足】取り出した各名前について、監視リストにあること・その YAML に schedule トリガーがあることを確認する。
    const scheduledNames = JSON.parse(
      /fromJSON\('(\[[^']*\])'\), github\.event\.workflow\.name/.exec(
        jobs.analyze.if,
      )[1],
    );
    for (const name of scheduledNames) {
      expect(Object.keys(watchedFiles), name).toContain(name);
      expect(
        parse(
          readFileSync(`.github/workflows/${watchedFiles[name]}.yml`, 'utf8'),
        ).on?.schedule ?? [],
        name,
      ).not.toHaveLength(0);
    }
    // Nothing above reads the other direction: a watched workflow with a cron
    // must be in that arm, or its nightly red is filtered out here while this
    // suite stays green (how `E2E Tests` went unlisted since #5859). YAML 1.2
    // keeps `on` a key; a 1.1 parser reads `on` as `true` and empties this.
    // ここまでのチェックは逆方向を見ていない: cron を持つ監視対象ワークフローは必ずスケジュール枝に
    // 含まれなければならず、そうでないとこのスイートは緑のまま、その夜間の失敗がここで除外されてしまう
    // （#5859 以来 `E2E Tests` が載っていなかったのはこれが原因）。YAML 1.2 では `on` はキーのままだが、
    // YAML 1.1 のパーサーは `on` を真偽値 `true` と読むので、この一覧が空になる。
    // 【補足】空になる事故を検出するため、下で「cron 付きが 1 つ以上ある」ことも確認している。
    const cronWatched = Object.entries(watchedFiles)
      .filter(
        ([, f]) =>
          parse(readFileSync(`.github/workflows/${f}.yml`, 'utf8')).on
            ?.schedule,
      )
      .map(([name]) => name);
    expect(cronWatched.length, 'watched with a cron').toBeGreaterThan(0);
    expect(
      cronWatched.filter((name) => !scheduledNames.includes(name)),
      `watched-with-cron: ${cronWatched.join(', ')}`,
    ).toEqual([]);
  });

  // This matrix pins the TRIGGER gate only. A cancelled run now passes the
  // gate (a job timeout concludes cancelled, #16272); whether it is actually
  // reported is decided by the live-step timeout classifier, tested below.
  // この表はトリガーのゲート（analyze ジョブの if 式）だけを固定する。キャンセルされた実行も今は
  // ゲートを通る（ジョブのタイムアウトは cancelled で終わるため、#16272）。実際に報告するかどうかは、
  // 下でテストする live ステップのタイムアウト分類器が決める。
  // 【補足】各行は [ワークフロー名, イベント, ブランチ, 結論, 期待値]。if 式の文字列から `${{` と `}}` を
  // 取り除き、new Function で JavaScript 関数として評価している（GitHub Actions の式構文が JS の式と
  // ほぼ互換であることを利用したトリック）。contains / fromJSON は同等の JS 実装を渡す。
  it.each([
    ['SDK Java', 'workflow_dispatch', 'main', 'failure', true],
    ['SDK Java', 'workflow_dispatch', 'feature', 'failure', true],
    ['SDK Python', 'workflow_dispatch', 'main', 'failure', false],
    ['SDK Java', 'schedule', 'main', 'failure', true],
    ['tui-parity', 'schedule', 'main', 'failure', true],
    ['tui-parity', 'schedule', 'main', 'success', false],
    ['tui-parity', 'schedule', 'main', 'cancelled', true],
    ['E2E Tests', 'push', 'main', 'cancelled', true],
    // A nightly red arrives as a `schedule` event, which the push arm cannot
    // carry by definition — not because the push arm stopped watching this
    // lane: `e2e.yml` still declares `push: main`, and the row above is that
    // path. Both arms matter here; neither row may be dropped for the other.
    // 夜間の失敗は `schedule` イベントとして届くが、push 枝は定義上それを運べない。push 枝がこのレーンの
    // 監視をやめたからではない（`e2e.yml` は今も `push: main` を宣言しており、上の行がその経路）。
    // ここでは両方の枝が重要で、どちらかの行を他方の代わりに削ってはいけない。
    ['E2E Tests', 'schedule', 'main', 'failure', true],
    ['tui-parity', 'schedule', 'main', 'skipped', false],
    ['tui-parity', 'schedule', 'main', 'timed_out', false],
    ['tui-parity', 'schedule', 'feature', 'failure', false],
    ['tui-parity', 'pull_request', 'feature', 'failure', false],
    ['tui-parity', 'workflow_dispatch', 'feature', 'failure', false],
    ['tui-parity', 'workflow_dispatch', 'main', 'failure', false],
    ['Managed Agent gate', 'push', 'main', 'failure', true],
    ['Managed Agent gate', 'pull_request_review', 'feature', 'failure', true],
    ['Managed Agent gate', 'pull_request', 'feature', 'failure', true],
    ['Qwen Code CI', 'pull_request', 'feature', 'failure', false],
    ['Managed Agent gate', 'pull_request_review', 'feature', 'success', false],
  ])(
    'admits %s / %s / %s / %s at the trigger gate: %s',
    (name, event, branch, conclusion, expected) => {
      const evaluate = new Function(
        'github',
        'contains',
        'fromJSON',
        `return (${jobs.analyze.if.slice(3, -2)});`,
      );
      expect(
        evaluate(
          {
            repository: 'QwenLM/qwen-code',
            event: {
              workflow: { name },
              workflow_run: { event, head_branch: branch, conclusion },
            },
          },
          (list, value) => list.includes(value),
          JSON.parse,
        ),
      ).toBe(expected);
    },
  );

  // 【補足】'Select the failure destination'（id: destination）ステップの検証。
  // このステップは失敗の送り先を決め、GITHUB_OUTPUT に次の 2 値を書き出す:
  //   - pr_number: 失敗を報告する PR 番号（無ければ空）
  //   - file_issue: main 退行として Issue を起票するか（true/false）
  // 決定ルール:
  //   1. main ブランチの push / schedule / workflow_dispatch → PR を探さず file_issue=true
  //   2. それ以外 → GitHub API で PR 一覧を取り、head SHA が一致し base が main の PR を探す。
  //      マージ済みなら file_issue=true（PR コメントと Issue の両方）、未マージなら PR コメントのみ。
  //      ただしマージ済み PR の再実行（attempt 2 以降、dispatch を除く）は Issue にしない。
  describe('failure destination', () => {
    const destination = jobs.analyze.steps.find(
      (step) => step.id === 'destination',
    );
    // 【補足】destination ステップの run スクリプトを bash で実行するヘルパー。
    //   - prs: 偽 gh が `gh api …/pulls` の応答として返す PR 一覧
    //   - overrides: 環境変数（EVENT_NAME, HEAD_BRANCH, RUN_ATTEMPT など）の上書き
    //   - ghScript: 偽 gh の中身を丸ごと差し替える（API 失敗の再現など）
    // 偽 gh は受け取った引数を lookup-args に書くので、API の呼び方（state=all, --paginate）も検証できる。
    // 戻り値: { output: GITHUB_OUTPUT の内容, stdout: 標準出力（::warning:: 等）, args: gh に渡された引数 }
    const resolve = (prs, overrides = {}, ghScript) => {
      const tmp = mkdtempSync(join(tmpdir(), 'java-ci-destination-'));
      try {
        writeFileSync(join(tmp, 'pulls.json'), JSON.stringify(prs));
        writeFileSync(
          join(tmp, 'gh'),
          ghScript ??
            `#!/usr/bin/env bash
printf '%s\\n' "$@" > "\${RUNNER_TEMP}/lookup-args"
cat "\${RUNNER_TEMP}/pulls.json"
`,
        );
        chmodSync(join(tmp, 'gh'), 0o755);
        const output = join(tmp, 'output');
        const result = spawnSync(
          'bash',
          ['-eo', 'pipefail', '-c', destination.run],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${tmp}:${process.env.PATH}`,
              RUNNER_TEMP: tmp,
              GITHUB_OUTPUT: output,
              REPO: 'QwenLM/qwen-code',
              EVENT_NAME: 'pull_request_review',
              HEAD_BRANCH: 'ci/java',
              // An approval run records the BASE repository here even when
              // the PR head lives in a fork; the step no longer consults it,
              // and the fork cases below keep passing it to document that.
              // 承認による実行は、PR の head がフォークにある場合でもここに「ベース側」リポジトリを
              // 記録する。ステップはもうこの値を参照しないが、それを明示するために下のフォークの
              // ケースでも渡し続けている。
              HEAD_REPO: 'QwenLM/qwen-code',
              HEAD_SHA: 'tested-head',
              // A fresh approval run, which is what the guard keeps filing.
              // 新規の承認実行（1 回目の試行）。ガードが引き続き報告対象とするのはこのケース。
              RUN_ATTEMPT: '1',
              ...overrides,
            },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        return {
          output: existsSync(output) ? readFileSync(output, 'utf8') : '',
          stdout: result.stdout,
          args: existsSync(join(tmp, 'lookup-args'))
            ? readFileSync(join(tmp, 'lookup-args'), 'utf8')
            : '',
        };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };
    // 【補足】GitHub API の PR オブジェクトの最小形を作るファクトリー。既定は「本家リポジトリの
    // 未マージ PR #14472、head SHA = tested-head、base = main」。extra で一部を上書きする。
    const pr = (extra = {}) => ({
      number: 14472,
      head: { sha: 'tested-head', repo: { full_name: 'QwenLM/qwen-code' } },
      base: { ref: 'main', repo: { full_name: 'QwenLM/qwen-code' } },
      merged_at: null,
      ...extra,
    });

    // 【補足】workflow_run の pull_requests が空でも、PR 一覧 API（全状態・全ページ）から PR を特定できること。
    it('reports an approval failure with no workflow_run pull_requests association', () => {
      const resolved = resolve([pr()]);
      expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
      expect(resolved.stdout).not.toContain('::warning::');
      expect(resolved.args).toContain('state=all');
      expect(resolved.args).toContain('--paginate');
    });
    it('resolves a fork approval run, which records the base repository as its head repository', () => {
      // On a pull_request_review run head_repository is the BASE repository
      // even when the PR head lives in a fork, so a listing filter derived
      // from it finds nothing; the exact head SHA qualifies the PR instead.
      // Measured against the live API on 2026-10-17: 21 of the 60 most
      // recent Managed Agent gate approval runs are fork PRs.
      // pull_request_review の実行では、PR の head がフォークにあっても head_repository は「ベース側」
      // リポジトリになる。そのため、そこから作った一覧フィルターでは何も見つからない。代わりに
      // 正確な head SHA で PR を特定する。2026-10-17 に実 API で計測したところ、直近 60 件の
      // Managed Agent gate の承認実行のうち 21 件がフォーク PR だった。
      const resolved = resolve([
        pr({
          head: {
            sha: 'tested-head',
            repo: { full_name: 'CanReader/qwen-code' },
          },
        }),
      ]);
      expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
    });
    it('passes the attempt to the destination guard', () => {
      // Without this wiring the guard reads an empty attempt and every
      // rerun files exactly as before.
      // この配線が無いとガードは空の試行番号を読み、すべての再実行が以前と同じように起票されてしまう。
      expect(destination.env.RUN_ATTEMPT).toBe(
        '${{ github.event.workflow_run.run_attempt }}',
      );
    });
    it('wires the filed issue URL into the PR commenter', () => {
      // A renamed output renders ISSUE_URL empty, which now selects the
      // recovery branch instead of linking a first comment to its issue.
      // 出力名を変えると ISSUE_URL が空で展開され、最初の PR コメントを Issue にリンクする代わりに
      // 復旧用の分岐が選ばれてしまう。
      // 【補足】ジョブ間の値の受け渡し（steps.issue → file_issue.outputs → needs.file_issue.outputs）の
      // 名前が一致していることを確認している。
      expect(jobs.report_pr.steps[0].env.ISSUE_URL).toBe(
        '${{ needs.file_issue.outputs.issue_url }}',
      );
      expect(jobs.file_issue.outputs.issue_url).toBe(
        '${{ steps.issue.outputs.issue_url }}',
      );
    });
    it('also files an issue when the failed PR already merged', () => {
      expect(resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })]).output).toBe(
        'pr_number=14472\nfile_issue=true\n',
      );
    });
    it.each(['pull_request', 'pull_request_review'])(
      'does not file for a %s rerun of a merged PR workflow',
      (eventName) => {
        // Run 39768204855's attempt 2 re-ran the PR's pre-merge workflow; the
        // lock timeout it hit could not describe main, and filing it created
        // #15239. Main's own push and nightly runs carry that signal. That
        // rerun carried `pull_request`; a rerun of an approval run carries
        // the harness's default. Both are the PR's pre-merge workflow.
        // 実行 39768204855 の試行 2 は PR のマージ前ワークフローを再実行したもので、そこで発生した
        // ロックのタイムアウトは main の状態を表しておらず、起票した結果が #15239 だった。main 自身の
        // push 実行と夜間実行がそのシグナルを担う。その再実行は `pull_request` イベントだったが、
        // 承認実行の再実行はこのヘルパーの既定（pull_request_review）になる。どちらも PR のマージ前ワークフロー。
        const resolved = resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })], {
          EVENT_NAME: eventName,
          RUN_ATTEMPT: '2',
        });
        expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
        expect(resolved.stdout).toContain(
          "Attempt 2 of the PR's pre-merge workflow",
        );
      },
    );
    it('files a fresh dispatch on a merged PR branch', () => {
      // A maintainer's manual run is attempt 1 even when it starts long
      // after the merge; only reruns are stale.
      // メンテナーの手動実行は、マージからずっと後に始まっても試行 1。古い（stale）のは再実行だけ。
      expect(
        resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })], {
          EVENT_NAME: 'workflow_dispatch',
          HEAD_BRANCH: 'ci/java',
        }).output,
      ).toBe('pr_number=14472\nfile_issue=true\n');
    });

    it('files a rerun of a fresh dispatch on a merged PR branch', () => {
      // A dispatch's attempt counts its own manual runs, not a rerun of the
      // PR's pre-merge workflow; suppressing it would drop a real failure of
      // the tree the merged branch now carries.
      // 手動実行（dispatch）の試行番号は、その手動実行自身のやり直し回数であって PR のマージ前
      // ワークフローの再実行ではない。これを抑止すると、マージ済みブランチが今持つツリーの本物の失敗を落としてしまう。
      expect(
        resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })], {
          EVENT_NAME: 'workflow_dispatch',
          HEAD_BRANCH: 'ci/java',
          RUN_ATTEMPT: '2',
        }).output,
      ).toBe('pr_number=14472\nfile_issue=true\n');
    });
    it('falls back to filing when the attempt is unreadable', () => {
      // The guard must not turn a missing payload field into silence: before
      // this change every merged-PR failure filed, and an unreadable attempt
      // keeps that direction — and says so.
      // ガードは「ペイロードのフィールド欠落」を沈黙に変えてはならない。この変更以前はマージ済み PR の
      // 失敗はすべて起票されていたので、試行番号が読めないときもその方向（起票する = fail open）を保ち、
      // その旨を警告として出す。
      const resolved = resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })], {
        RUN_ATTEMPT: '',
      });
      expect(resolved.output).toBe('pr_number=14472\nfile_issue=true\n');
      expect(resolved.stdout).toContain(
        'No run_attempt in the workflow_run payload',
      );
    });
    it('does not report a superseded head, wherever the same-named branch lives', () => {
      // The exact head SHA qualifies the PR: a branch whose head is another
      // commit must not attract the comment meant for this run's commit —
      // including a same-named branch on an unrelated fork.
      // PR を特定するのは正確な head SHA。head が別コミットになったブランチ（無関係なフォーク上の
      // 同名ブランチも含む）に、この実行のコミット向けのコメントを付けてはいけない。
      for (const repo of ['QwenLM/qwen-code', 'someone/qwen-code']) {
        const resolved = resolve([
          pr({ head: { sha: 'new-head', repo: { full_name: repo } } }),
        ]);
        expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
        expect(resolved.stdout).toContain('::warning::');
      }
    });
    it('does not report a PR closed without merging', () => {
      // The listing widened to state=all so a merged PR resolves; a
      // closed-unmerged PR satisfies every other term but must not be handed
      // a permanent bot comment.
      // マージ済み PR も見つけられるよう一覧を state=all に広げた。その結果、マージされずに閉じた PR も
      // 他の条件をすべて満たしてしまうが、そこに消えない bot コメントを付けてはいけない。
      const closed = resolve([pr({ state: 'closed' })]);
      expect(closed.output).toBe('pr_number=\nfile_issue=false\n');
      expect(closed.stdout).toContain('::warning::');
      expect(
        resolve([pr({ state: 'closed', merged_at: '2026-10-17T16:15:57Z' })])
          .output,
      ).toBe('pr_number=14472\nfile_issue=true\n');
    });
    it('never files an issue for a contributor-triggered run, even on a main-named branch', () => {
      // A fork PR can be opened from the contributor's own main branch
      // (managed-agent-gate.yml accepts it); the event allow-list in the
      // first arm is the only thing routing such a run to the PR instead of
      // to a main-regression issue for unmerged code.
      // フォーク PR はコントリビューター自身の main ブランチから作れる（managed-agent-gate.yml はそれを
      // 受け付ける）。そのような実行を「未マージコードについての main 退行 Issue」ではなく PR に送るのは、
      // 最初の分岐にあるイベントの許可リスト（push/schedule/workflow_dispatch のみ）だけである。
      const resolved = resolve(
        [
          pr({
            head: {
              sha: 'tested-head',
              repo: { full_name: 'someone/qwen-code' },
            },
          }),
        ],
        {
          EVENT_NAME: 'pull_request',
          HEAD_BRANCH: 'main',
          HEAD_REPO: 'someone/qwen-code',
        },
      );
      expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
    });
    it.each(['workflow_dispatch', 'schedule'])(
      'files a main %s failure without a PR',
      (event) => {
        const resolved = resolve([], {
          EVENT_NAME: event,
          HEAD_BRANCH: 'main',
        });
        expect(resolved.output).toBe('pr_number=\nfile_issue=true\n');
        expect(resolved.args).toBe('');
        expect(resolved.stdout).not.toContain('::warning::');
      },
    );
    it('still files for a later attempt of a main run', () => {
      // The attempt guard lives in the PR-lookup else branch, so a main run
      // files at every attempt; hoisting it below the `fi` would silently
      // delete main's attempt-2 recovery path.
      // 試行番号ガードは PR 検索側の else 分岐の中にあるので、main の実行は何回目の試行でも起票する。
      // ガードを `fi` の後ろへ移すと、main の試行 2 による復旧経路が黙って消えてしまう。
      expect(
        resolve([], {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          RUN_ATTEMPT: '2',
        }).output,
      ).toBe('pr_number=\nfile_issue=true\n');
    });
    it('warns and reports nothing when the run resolves to no destination', () => {
      // A manual dispatch on a branch with no open PR is admitted and then
      // dropped; the warning keeps the miss distinguishable from "correctly
      // nothing to report".
      // 開いた PR の無いブランチでの手動実行は、ゲートを通った後で捨てられる。警告を出すことで、
      // この取りこぼしを「正しく報告対象なし」と区別できるようにする。
      const resolved = resolve([], {
        EVENT_NAME: 'workflow_dispatch',
        HEAD_BRANCH: 'ci/java-experiment',
      });
      expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
      expect(resolved.stdout).toContain('::warning::');
    });
    it('degrades to no destination when the PR listing fails', () => {
      // The lookup must fail soft like its neighbouring reads: a transient
      // API error aborting this step would fail the analyze job and lose
      // BOTH the PR comment and the issue for a real failure.
      // PR 検索は隣接する読み取り処理と同様に「穏やかに失敗（fail soft）」しなければならない。
      // 一時的な API エラーでこのステップが中断すると analyze ジョブ全体が失敗し、本物の失敗に対する
      // PR コメントと Issue の「両方」が失われる。
      // 【補足】偽 gh が終了コード 1 を返す（認証エラーの JSON / 空出力）2 パターンで確認する。
      for (const body of ['{"message": "Bad credentials"}', '']) {
        const gh = `#!/usr/bin/env bash\nprintf '%s' '${body}'\nexit 1\n`;
        const resolved = resolve([], {}, gh);
        expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
        expect(resolved.stdout).toContain('::warning::');
      }
    });
  });

  // 【補足】'Skip a superseded attempt'（id: live）ステップの検証。このステップは「この報告はもう古いか」を
  // 判定し、superseded（報告しない）と provisional（暫定扱いで報告する）を出力する。判定の流れ:
  //   1. 実行の現在の試行番号を API で読み、イベントの試行番号より新しければ古い（superseded）
  //   2. 結論が cancelled の場合: PR 起点なら報告しない（注記はコントリビューターが書けるので信用しない）。
  //      それ以外は classify-cancelled-run.sh でキャンセル理由を分類する
  //      （concurrency による置き換え / 何も実行されず → 報告しない、timeout / 判定不能 → 報告する）
  //   3. main への push 実行で、その後 main の先端（tip）が進んでいれば、新しい先端での同ワークフロー実行
  //      （後継 successor）を調べる。後継が「決着済みで自分で報告する」なら結果を譲る（superseded）。
  //      後継が未決着なら provisional=true で報告する。
  describe('superseded attempts', () => {
    const live = jobs.analyze.steps.find((step) => step.id === 'live');
    const destination = jobs.analyze.steps.find(
      (step) => step.id === 'destination',
    );
    // 【補足】live ステップの run スクリプトを偽 gh 付きで実行するヘルパー。
    //   - liveAttempt: 偽 gh が「現在の試行番号」として返す値
    //   - options.mainTip: `commits/main` に対して返す main 先端の SHA
    //   - options.successor: 後継実行の "status conclusion id attempt" 文字列（既定は完了・成功）
    //   - options.failCall: 'tip' / 'newer-runs' を指定すると、その API 呼び出しだけ失敗させる
    //   - options.ghScript: 偽 gh を丸ごと差し替える
    // 偽 gh は呼び出しを calls.log に追記するので、どの API が呼ばれた/呼ばれなかったかも検証できる。
    const detect = (liveAttempt, overrides = {}, options = {}) => {
      const {
        ghScript,
        mainTip,
        successor = 'completed success',
        failCall = '',
      } = options;
      const tmp = mkdtempSync(join(tmpdir(), 'java-ci-live-'));
      try {
        writeFileSync(
          join(tmp, 'gh'),
          ghScript ??
            `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/calls.log"
case '${failCall}' in
  tip)
    if [[ "$*" == *commits/main* ]]; then
      printf '%s' '{"message":"Bad credentials"}'
      exit 1
    fi
    ;;
  newer-runs)
    if [[ "$*" == *actions/workflows/*/runs* ]]; then
      printf '%s' '{"message":"Bad credentials"}'
      exit 1
    fi
    ;;
esac
if [[ "$*" == *commits/main* ]]; then
  printf '%s\\n' '${mainTip}'
elif [[ "$*" == *actions/workflows/*/runs* ]]; then
  printf '%s\\n' '${successor}'
else
  printf '%s\\n' "$@" > "\${RUNNER_TEMP}/lookup-args"
  printf '%s\\n' '${liveAttempt}'
fi
`,
        );
        chmodSync(join(tmp, 'gh'), 0o755);
        const output = join(tmp, 'output');
        const summary = join(tmp, 'summary');
        const result = spawnSync('bash', ['-eo', 'pipefail', '-c', live.run], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${tmp}:${process.env.PATH}`,
            RUNNER_TEMP: tmp,
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary,
            REPO: 'QwenLM/qwen-code',
            WORKFLOW_RUN_ID: '39237270547',
            WORKFLOW_ID: '12345',
            RUN_ATTEMPT: '1',
            EVENT_NAME: '',
            HEAD_BRANCH: '',
            HEAD_SHA: '',
            RUN_CONCLUSION: 'failure',
            ...overrides,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        return {
          output: existsSync(output) ? readFileSync(output, 'utf8') : '',
          stdout: result.stdout,
          args: existsSync(join(tmp, 'lookup-args'))
            ? readFileSync(join(tmp, 'lookup-args'), 'utf8')
            : '',
          calls: existsSync(join(tmp, 'calls.log'))
            ? readFileSync(join(tmp, 'calls.log'), 'utf8')
            : '',
          summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '',
        };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };

    // #16272 / review on #16280: a cancelled run reaches the live step (the
    // trigger admits cancelled) and is classified by positive annotation
    // evidence: a timeout reports (even with a coexisting shutdown annotation),
    // a concurrency supersede (shutdown / higher-priority / operation-canceled,
    // no timeout) is skipped, and neither / unreadable fails open to reporting.
    // The stub resolves the requested check-run id (job id 91234 != check-run
    // id 9001, so a URL built from the wrong variable 404s) and applies the
    // caller's --jq with real jq, so both the id extraction and the message
    // projection are exercised (review R1-7).
    // #16272 / #16280 のレビュー対応: キャンセルされた実行も live ステップに到達し（トリガーが cancelled を
    // 受け付けるため）、アノテーションという肯定的な証拠で分類される。タイムアウトなら報告する
    // （シャットダウンのアノテーションが併存していても）。concurrency による置き換え
    // （shutdown / higher-priority / operation-canceled で、タイムアウト無し）ならスキップする。
    // どちらでもない / 読み取れない場合は報告する側に倒す（fail open）。
    // スタブは要求された check-run の ID を解決し（ジョブ ID 91234 ≠ check-run ID 9001 なので、
    // 誤った変数で URL を組み立てると 404 になる）、呼び出し側の --jq を本物の jq で適用する。
    // これにより ID の抽出とメッセージの射影（projection）の両方が実際に動く（レビュー R1-7）。
    // 【補足】classifyCancel(messages) は「キャンセルされた 1 ジョブがあり、そのアノテーションが messages」
    // という状況を作って detect を呼ぶショートカット。
    const classifyCancel = (messages, { unreadable = false } = {}) => {
      const fixture = JSON.stringify(
        (messages ?? []).map((m) => ({ message: m })),
      );
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == */check-runs/*/annotations* ]]; then
  ${unreadable ? 'exit 1' : ''}
  id="$(printf '%s' "$*" | grep -oE 'check-runs/[0-9]+' | head -1 | cut -d/ -f2)"
  [[ "$id" == 9001 ]] || exit 1
  filter=''
  args=("$@")
  for ((i=0;i<\${#args[@]};i++)); do
    if [[ "\${args[i]}" == --jq ]]; then filter="\${args[i+1]}"; fi
  done
  printf '%s' '${fixture}' | jq -r "$filter"
  exit 0
fi
if [[ "$*" == */attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","steps":[{"name":"Set up job"}],"check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":1}'
  exit 0
fi
printf '%s\\n' '1'
`;
      return detect('1', { RUN_CONCLUSION: 'cancelled' }, { ghScript });
    };

    it('pins the RUN_CONCLUSION env input of the live step', () => {
      expect(live.env.RUN_CONCLUSION).toBe(
        '${{ github.event.workflow_run.conclusion }}',
      );
    });

    it('reports a cancelled run backed by a job execution-time timeout', () => {
      const resolved = classifyCancel([
        'The job has exceeded the maximum execution time of 1h0m0s',
      ]);
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('execution-time timeout');
    });

    it('reports a timeout even when a shutdown annotation coexists on the job', () => {
      const resolved = classifyCancel([
        'The job has exceeded the maximum execution time of 1h0m0s',
        'The runner has received a shutdown signal.',
      ]);
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('execution-time timeout');
    });

    it('skips a concurrency cancellation carrying the operation-canceled annotation', () => {
      const resolved = classifyCancel(['The operation was canceled.']);
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('concurrency supersede');
    });

    it('skips a concurrency cancellation carrying the runner shutdown annotation', () => {
      const resolved = classifyCancel([
        'The runner has received a shutdown signal.',
      ]);
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('concurrency supersede');
    });

    it('skips a concurrency cancellation carrying the higher-priority annotation', () => {
      const resolved = classifyCancel([
        'Canceling since a higher priority waiting request is queued.',
      ]);
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('concurrency supersede');
    });

    it('skips a PR-triggered cancellation without trusting contributor annotations', () => {
      const resolved = detect(
        '1',
        {
          RUN_CONCLUSION: 'cancelled',
          EVENT_NAME: 'pull_request',
          HEAD_BRANCH: 'feature',
        },
        { ghScript: '#!/usr/bin/env bash\nexit 1' },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('PR-triggered cancellation');
    });

    it('fails open and reports when the annotations cannot be read', () => {
      // Two cancelled jobs, because with a single one the fall-through prints
      // the same `unknown` as the guard: only a second, readable job can see
      // the guard removed (it would then classify concurrency and skip a real
      // timeout, review R3-4).
      // キャンセルされたジョブを 2 つ用意する。1 つだけだと、処理が素通りした場合もガードと同じ `unknown` を
      // 出力してしまい区別できない。2 つ目の読み取れるジョブがあって初めて、ガードが削除されたことを
      // 検出できる（ガードが無いと concurrency と分類され、本物のタイムアウトをスキップしてしまう。レビュー R3-4）。
      // 【補足】1 つ目（check-run 9001）は注記の読み取りに失敗し、2 つ目（9002）は shutdown の注記を返す。
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == */check-runs/*/annotations* ]]; then
  id="$(printf '%s' "$*" | grep -oE 'check-runs/[0-9]+' | head -1 | cut -d/ -f2)"
  [[ "$id" == 9001 ]] || { printf '%s\\n' 'The runner has received a shutdown signal.'; exit 0; }
  exit 1
fi
if [[ "$*" == */attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","steps":[{"name":"Set up job"}],"check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"},{"id":91235,"conclusion":"cancelled","steps":[{"name":"Set up job"}],"check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9002"}],"total_count":2}'
  exit 0
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { RUN_CONCLUSION: 'cancelled' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('failing open');
    });

    it('fails open and reports an unclassifiable cancellation annotation', () => {
      const resolved = classifyCancel(['Some unrelated annotation.']);
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('failing open');
    });

    it('skips a cancelled run that ran no job (displaced while queued)', () => {
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == */attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[],"total_count":0}'
  exit 0
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { RUN_CONCLUSION: 'cancelled' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      // Nothing ran, so the notice must not name an annotation this path never
      // fetched (review R3-2).
      // 何も実行されていないので、通知メッセージがこの経路では取得していないアノテーションに
      // 言及してはならない（レビュー R3-2）。
      expect(resolved.stdout).toContain('cancelled before any job ran a step');
      expect(resolved.stdout).not.toContain('concurrency supersede');
    });

    it('skips a cancelled job that stopped before its first step', () => {
      // A maintainer cancelling a queued run, or a schedule displaced before
      // any step starts, leaves conclusion `cancelled` with `steps: []` and an
      // annotation neither pattern matches. Reporting it would file a
      // "Main CI failed" issue for a run in which nothing ran (review R1-2).
      // メンテナーがキュー待ちの実行をキャンセルした場合や、スケジュール実行がどのステップも始まる前に
      // 置き換えられた場合、結論は `cancelled`、`steps: []` で、どちらのパターンにも一致しない注記が残る。
      // これを報告すると、何も実行されていない実行について「Main CI failed」Issue を起票してしまう（レビュー R1-2）。
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == */check-runs/*/annotations* ]]; then
  printf '%s\\n' 'The run was canceled by @someone.'
  exit 0
fi
if [[ "$*" == */attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","steps":[],"check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":1}'
  exit 0
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { RUN_CONCLUSION: 'cancelled' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('cancelled before any job ran a step');
    });

    it('reports a cancelled run that also carries a failed job', () => {
      // A job fails, then the next push entering the concurrency group cancels
      // the rest of the run: the run concludes `cancelled` while that job still
      // concludes `failure`. Reading only cancelled jobs would call this a
      // supersede and drop the regression (review R3-1).
      // あるジョブが失敗し、その後 concurrency グループに入った次の push が残りをキャンセルすると、
      // 実行全体の結論は `cancelled` だがそのジョブの結論は `failure` のままになる。キャンセルされたジョブ
      // だけを読むと、これを「置き換え」と見なして退行（regression）を取りこぼす（レビュー R3-1）。
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == */check-runs/*/annotations* ]]; then
  printf '%s\\n' 'The operation was canceled.'
  exit 0
fi
if [[ "$*" == */attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"failure","steps":[{"name":"Build"}],"check_run_url":""},{"id":91235,"conclusion":"cancelled","steps":[{"name":"Set up job"}],"check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":2}'
  exit 0
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { RUN_CONCLUSION: 'cancelled' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('failing open');
    });

    // 【補足】total_count が 2 なのに jobs が 1 件しか返らない（ページが欠けている）場合は、全ジョブを
    // 見たと保証できないので報告する側に倒すこと。
    it('fails open when the jobs pages cannot be certified complete', () => {
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == */check-runs/*/annotations* ]]; then
  printf '%s\\n' 'The operation was canceled.'
  exit 0
fi
if [[ "$*" == */attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":2}'
  exit 0
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { RUN_CONCLUSION: 'cancelled' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('failing open');
    });

    it('skips reporting when the run has moved on to a later attempt', () => {
      // Measured on run 39237270547: attempt 1 failed on the host lock,
      // attempt 2 went green, and this job started hours later, read the green
      // attempt's empty failure list, and filed #14768 for the green head.
      // A moved tip must not add a second, contradictory suppression reason:
      // this event is already stale whatever main's head is.
      // 実行 39237270547 で計測した実例: 試行 1 がホストロックで失敗し、試行 2 は緑になった。このジョブは
      // 数時間後に始まり、緑の試行の空の失敗リストを読んで、緑の head について #14768 を起票してしまった。
      // main の先端が動いていても、2 つ目の矛盾する抑止理由を付け足してはいけない。main の head が
      // 何であれ、このイベントは既に古い（そのため commits/main は呼ばれない）。
      const resolved = detect(
        '2',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: 'new-head' },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('::warning::');
      expect(resolved.stdout).not.toContain('main is now');
      expect(resolved.calls).not.toContain('commits/main');
      expect(resolved.args).toBe(
        'api\nrepos/QwenLM/qwen-code/actions/runs/39237270547\n--jq\n.run_attempt\n',
      );
      // The own-run spellings would query this workflow's run, whose attempt
      // is always 1, and the guard could never see a re-run.
      // 自分自身の実行を指す書き方（github.run_id 等）にすると、このワークフロー自身の実行（試行は常に 1）を
      // 問い合わせてしまい、ガードは再実行を決して検出できない。
      // 【補足】必ず github.event.workflow_run.*（= 失敗した元の実行）の値を使うことを固定している。
      expect(live.env.WORKFLOW_RUN_ID).toBe(
        '${{ github.event.workflow_run.id }}',
      );
      expect(live.env.RUN_ATTEMPT).toBe(
        '${{ github.event.workflow_run.run_attempt }}',
      );
      // The tip comparison reads the triggering run's event and head; the
      // own-run spellings would compare this workflow's own commit.
      // 先端との比較は、トリガー元の実行のイベントと head を読む。自分自身の実行を指す書き方だと、
      // このワークフロー自身のコミットと比較してしまう。
      expect(live.env.EVENT_NAME).toBe(
        '${{ github.event.workflow_run.event }}',
      );
      expect(live.env.HEAD_BRANCH).toBe(
        '${{ github.event.workflow_run.head_branch }}',
      );
      expect(live.env.HEAD_SHA).toBe(
        '${{ github.event.workflow_run.head_sha }}',
      );
      expect(live.env.WORKFLOW_ID).toBe(
        '${{ github.event.workflow_run.workflow_id }}',
      );
    });
    it('reports the attempt that is still the latest', () => {
      expect(detect('1').output).toBe('superseded=false\nprovisional=false\n');
      expect(detect('2', { RUN_ATTEMPT: '2' }).output).toBe(
        'superseded=false\nprovisional=false\n',
      );
      // Stale-attempt supersession is independent of the tip comparison:
      // a bare event never reaches the push arm, and the nightly schedule
      // arm is exempt from it. Folding the attempt check inside that arm
      // would file an issue for an already-green rerun (#14768's shape).
      // 古い試行による置き換え判定は、先端との比較から独立している: 素のイベント（EVENT_NAME 空）は
      // push 枝に到達せず、夜間のスケジュール枝はその比較の対象外。試行チェックを push 枝の中に
      // 畳み込むと、既に緑になった再実行について Issue を起票してしまう（#14768 と同じ形）。
      expect(detect('2').output).toBe('superseded=true\nprovisional=false\n');
      expect(
        detect('2', {
          EVENT_NAME: 'schedule',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        }).output,
      ).toBe('superseded=true\nprovisional=false\n');
    });
    it('skips a push run when main has advanced past its head', () => {
      // Run 39777472391's push run tested 06e59666, main moved on to
      // 3d65e23cf62e before this job analyzed it, and that head's own push
      // run later passed. #15128 had already fixed the host-lock timeout the
      // old run reported, so the per-commit issue filed for 06e59666 (#15259)
      // could only ask for a repair main already contained.
      // 実例: 実行 39777472391 の push 実行は 06e59666 をテストしたが、このジョブが解析する前に main は
      // 3d65e23cf62e に進み、その head 自身の push 実行は後に成功した。古い実行が報告したホストロックの
      // タイムアウトは #15128 で既に直っていたので、06e59666 について起票されたコミット単位の Issue（#15259）は
      // main が既に含んでいる修正を求めるだけのものだった。
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: '06e59666dfaaaa0aaf78af45bc48b0405a8e7d44',
        },
        { mainTip: '3d65e23cf62e00da033dccb8f60f9cfdd9c1b76e' },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain(
        'main is now 3d65e23cf62e00da033dccb8f60f9cfdd9c1b76e',
      );
      expect(resolved.calls).toContain('commits/main');
      // A dropped report files no issue and fails no job; the run page is
      // the only place a maintainer can see why the report is missing.
      // 報告を落としても Issue は作られずジョブも失敗しないので、報告が無い理由をメンテナーが確認できる
      // 場所は実行ページ（GITHUB_STEP_SUMMARY）だけである。
      expect(resolved.summary).toContain(
        'Superseded main-CI failure: run 39237270547 tested 06e59666dfaaaa0aaf78af45bc48b0405a8e7d44',
      );
      expect(resolved.summary).toContain(
        'main is now 3d65e23cf62e00da033dccb8f60f9cfdd9c1b76e',
      );
    });
    it('fails open when main moved but its workflow has no run there', () => {
      // A path-filtered push arm (SDK Python) and a skipped tier leave no run
      // of the same workflow at the new tip. Suppressing then would drop the
      // only report of a real regression, so the successor must exist.
      // パスフィルター付きの push 枝（SDK Python）やスキップされた階層（tier）では、新しい先端に同じ
      // ワークフローの実行が存在しない。そこで抑止すると本物の退行の唯一の報告を落とすので、後継が存在することが条件になる。
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: 'new-head', successor: 'none' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('no newer push run');
      expect(resolved.calls).toContain(
        'actions/workflows/12345/runs?event=push&branch=main&head_sha=new-head&per_page=1',
      );
    });
    it('reports a push run whose successor cannot report its result', () => {
      // The gate admits failure and cancelled runs, but a successor that ended
      // skipped never re-enters this workflow. Crediting its mere existence
      // would drop the only report of a real regression.
      // ゲートは failure と cancelled の実行を受け付けるが、skipped で終わった後継はこのワークフローに
      // 再び入ってこない。後継が存在するだけで結果を譲ると、本物の退行の唯一の報告を落としてしまう。
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: 'new-head', successor: 'completed skipped' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('completed skipped');
      expect(resolved.stdout).toContain('does not own this result');
      expect(resolved.summary).toBe('');
    });

    // 【補足】後継実行（id 555）がタイムアウトでキャンセルされた場合、後継自身が報告するので、
    // この古い実行は報告しない（同じ障害の二重起票を防ぐ）。
    it('lets a timeout-backed cancelled successor own the result (no duplicate)', () => {
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == *commits/main* ]]; then printf '%s\\n' 'new-head'; exit 0; fi
if [[ "$*" == *actions/workflows/*/runs* ]]; then printf '%s\\n' 'completed cancelled 555 1'; exit 0; fi
if [[ "$*" == *actions/runs/555/attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":1}'
  exit 0
fi
if [[ "$*" == */check-runs/9001/annotations* ]]; then
  printf '%s\\n' 'The job has exceeded the maximum execution time of 1h0m0s'
  exit 0
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { EVENT_NAME: 'push', HEAD_BRANCH: 'main', HEAD_SHA: 'old-head' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('the newer push run owns its result');
    });
    it('lets a fail-open cancelled successor own the result (no duplicate)', () => {
      // The successor's own gate reports a `timeout` and also fails open on an
      // unclassifiable `unknown`. Crediting only `timeout` filed one incident
      // twice: the successor reported the tip and this run reported its head.
      // 後継自身のゲートは `timeout` を報告し、分類不能な `unknown` でも報告する側に倒す。`timeout` だけを
      // 譲る対象にしていた頃は、1 つの障害が 2 回起票された（後継が先端を、この実行が自分の head を報告）。
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == *commits/main* ]]; then printf '%s\\n' 'new-head'; exit 0; fi
if [[ "$*" == *actions/workflows/*/runs* ]]; then printf '%s\\n' 'completed cancelled 555 1'; exit 0; fi
if [[ "$*" == *actions/runs/555/attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","steps":[{"name":"Set up job"}],"check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":1}'
  exit 0
fi
if [[ "$*" == */check-runs/9001/annotations* ]]; then
  printf '%s\\n' 'Some unrelated annotation.'
  exit 0
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { EVENT_NAME: 'push', HEAD_BRANCH: 'main', HEAD_SHA: 'old-head' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('the newer push run owns its result');
    });
    it('evaluates the successor jq projection end to end, including the id and attempt fields', () => {
      // The deferral reads successor_id/successor_attempt out of this line's
      // --jq projection, so the stub must hand back raw JSON and let real jq
      // apply the caller's filter — a pre-formatted 'completed cancelled 555 1'
      // would stay green even if `\(.id // "")` were dropped, while production
      // would then bind the attempt number as the id and classify run 1
      // (#16280 R5-5).
      // 譲るかどうかの判定は、この行の --jq 射影から successor_id / successor_attempt を読み取る。だから
      // スタブは生の JSON を返し、呼び出し側のフィルターを本物の jq に適用させなければならない。整形済みの
      // 'completed cancelled 555 1' を返すと、`\(.id // "")` が削除されてもテストは緑のままで、本番では
      // 試行番号を ID として束縛し、実行 1 を分類してしまう（#16280 R5-5）。
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == *commits/main* ]]; then printf '%s\\n' 'new-head'; exit 0; fi
if [[ "$*" == *actions/workflows/*/runs* ]]; then
  filter=''
  args=("$@")
  for ((i=0;i<\${#args[@]};i++)); do
    if [[ "\${args[i]}" == --jq ]]; then filter="\${args[i+1]}"; fi
  done
  printf '%s\\n' '{"workflow_runs":[{"status":"completed","conclusion":"cancelled","id":555,"run_attempt":1}]}' | jq -r "$filter"
  exit 0
fi
if [[ "$*" == *actions/runs/555/attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","steps":[{"name":"Set up job"}],"check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":1}'
  exit 0
fi
if [[ "$*" == */check-runs/9001/annotations* ]]; then
  printf '%s\\n' 'The job has exceeded the maximum execution time of 1h0m0s'
  exit 0
fi
exit 1
`;
      const resolved = detect(
        '1',
        { EVENT_NAME: 'push', HEAD_BRANCH: 'main', HEAD_SHA: 'old-head' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('the newer push run owns its result');
      // Shape pin on the projection itself: both fields the deferral binds
      // must survive any edit to the jq expression.
      // 射影そのものの形を固定する: 判定が束縛する 2 つのフィールドは、jq 式をどう編集しても残っていなければならない。
      expect(live.run).toContain('\\(.id // "")');
      expect(live.run).toContain('\\(.run_attempt // "")');
    });
    it('reports this run when the cancelled successor cannot be read', () => {
      // `unreadable` is a failed read of the successor, not its verdict: the
      // successor's own gate may have read the same run as concurrency and
      // skipped, so deferring here would drop the only report of the regression.
      // `unreadable` は後継の読み取りに失敗しただけで、後継の判定結果ではない。後継自身のゲートは同じ実行を
      // concurrency と読んでスキップしたかもしれないので、ここで譲ると退行の唯一の報告を落としてしまう。
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == *commits/main* ]]; then printf '%s\\n' 'new-head'; exit 0; fi
if [[ "$*" == *actions/workflows/*/runs* ]]; then printf '%s\\n' 'completed cancelled 555 1'; exit 0; fi
if [[ "$*" == *actions/runs/555/attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","steps":[{"name":"Set up job"}],"check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":1}'
  exit 0
fi
if [[ "$*" == */check-runs/9001/annotations* ]]; then
  exit 1
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { EVENT_NAME: 'push', HEAD_BRANCH: 'main', HEAD_SHA: 'old-head' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('does not own this result');
    });
    it('does not let a concurrency-cancelled successor swallow the report', () => {
      // Same shape as the timeout case but the successor's cancelled job carries
      // a supersede annotation, so the classifier says concurrency and the
      // == 'timeout' comparison must be false: the older run still reports.
      // タイムアウトのケースと同じ形だが、後継のキャンセルされたジョブは置き換え（supersede）の注記を
      // 持つので、分類器は concurrency と判定し、== 'timeout' の比較は偽になる。古い実行が引き続き報告する。
      const ghScript = `#!/usr/bin/env bash
if [[ "$*" == *commits/main* ]]; then printf '%s\\n' 'new-head'; exit 0; fi
if [[ "$*" == *actions/workflows/*/runs* ]]; then printf '%s\\n' 'completed cancelled 555 1'; exit 0; fi
if [[ "$*" == *actions/runs/555/attempts/*/jobs* ]]; then
  printf '%s\\n' '{"jobs":[{"id":91234,"conclusion":"cancelled","check_run_url":"https://api.github.com/repos/QwenLM/qwen-code/check-runs/9001"}],"total_count":1}'
  exit 0
fi
if [[ "$*" == */check-runs/9001/annotations* ]]; then
  printf '%s\\n' 'The operation was canceled.'
  exit 0
fi
printf '%s\\n' '1'
`;
      const resolved = detect(
        '1',
        { EVENT_NAME: 'push', HEAD_BRANCH: 'main', HEAD_SHA: 'old-head' },
        { ghScript },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('does not own this result');
    });
    it('reports a push run whose successor has not settled, flagged provisional', () => {
      // A running successor proves nothing yet, and this job cannot wait for
      // it: the hosted pool queued the reporter for 20-100 minutes, so the
      // tip's run is usually young. The successor's own re-entry covers only
      // the failure conclusion, so discarding here loses a real regression
      // whenever that run ends cancelled (#15470). The report is filed with
      // the caveat instead, and the per-signature route hands it to a human
      // rather than autofix, so a stale one costs a close.
      // Every not-yet-final status counts, matching the vocabulary
      // qwen-autofix.yml uses for the same question.
      // 実行中の後継はまだ何も証明しておらず、このジョブはそれを待てない: ホスト型ランナープールは
      // このレポーターを 20〜100 分キューに留めたので、先端の実行は通常まだ若い。後継自身の再入は
      // failure の結論しか扱わないので、ここで捨てると、その実行が cancelled で終わったときに本物の退行を
      // 失う（#15470）。代わりに但し書き付きで起票し、シグネチャ単位の経路は autofix ではなく人間に
      // 渡すので、古い報告のコストは close 1 回で済む。
      // まだ確定していないステータスはすべて対象とし、qwen-autofix.yml が同じ判定に使う語彙と揃える。
      for (const successor of [
        'in_progress',
        'queued',
        'waiting',
        'requested',
        'pending',
      ]) {
        const resolved = detect(
          '1',
          {
            EVENT_NAME: 'push',
            HEAD_BRANCH: 'main',
            HEAD_SHA: 'old-head',
          },
          { mainTip: 'new-head', successor },
        );
        expect(resolved.output).toBe('superseded=false\nprovisional=true\n');
        expect(resolved.stdout).toContain(
          `${successor}, so this report is provisional`,
        );
        expect(resolved.summary).toBe('');
      }
    });
    it('fails open when the newer-run lookup cannot be read', () => {
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: 'new-head', failCall: 'newer-runs' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain(
        'Could not list the newer runs of workflow 12345',
      );
      expect(resolved.calls).toContain('commits/main');
    });
    it('skips a recovery attempt when a newer run owns the tip', () => {
      // #15259 itself was filed by attempt 2: the rerun queued while main
      // advanced to a commit whose own push run owned the result.
      // #15259 自体が試行 2 によって起票された: 再実行がキューにいる間に main が進み、その先のコミット自身の
      // push 実行が結果を持っていた。
      const resolved = detect(
        '2',
        {
          RUN_ATTEMPT: '2',
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: 'new-head', successor: 'completed failure' },
      );
      expect(resolved.output).toBe('superseded=true\nprovisional=false\n');
      expect(resolved.stdout).toContain('main is now new-head');
      expect(resolved.calls).toContain('commits/main');
    });
    it('reports a recovery attempt when the advanced tip has no run', () => {
      // An infrastructure-only attempt 1 dispatches a rerun and files
      // nothing; with no run at the new tip, attempt 2 is the chain's only
      // report of a failure main still carries.
      // インフラだけが原因の試行 1 は再実行を起動して何も起票しない。新しい先端に実行が無ければ、
      // 試行 2 が、main がまだ抱えている失敗についての一連の中で唯一の報告になる。
      const resolved = detect(
        '2',
        {
          RUN_ATTEMPT: '2',
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: 'new-head', successor: 'none' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('no newer push run');
      expect(resolved.calls).toContain('commits/main');
    });
    it('reports a push run while its head is still the tip of main', () => {
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'tested-head',
        },
        { mainTip: 'tested-head' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).not.toContain('::warning::');
      expect(resolved.calls).toContain('commits/main');
    });
    it('fails open when the tip of main is empty', () => {
      // A successful read that prints nothing must not compare as a moved
      // tip: only a non-empty sha that differs from the head suppresses.
      // 読み取りに成功しても何も出力されなかった場合、それを「先端が動いた」と比較してはならない。抑止するのは、
      // 空でなく、かつ head と異なる SHA の場合だけ。
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: '' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
    });
    it('does not compare a scheduled run with the tip of main', () => {
      // A schedule runs at its own head and is the only signal macOS and
      // Windows lanes have; suppressing it because main moved would drop that
      // lane's report for good.
      // スケジュール実行は自身の head で走り、macOS と Windows のレーンにとって唯一のシグナルである。main が
      // 動いたからといってそれを抑止すると、そのレーンの報告は永久に失われる。
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'schedule',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: 'new-head' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.calls).not.toContain('commits/main');
    });
    it.each([['pull_request'], ['pull_request_review'], ['workflow_dispatch']])(
      'does not compare a %s run with the tip of main',
      (event) => {
        // These are the other events the analyze gate admits: the Managed
        // Agent gate's PR arms and the manual SDK Java arm. A fork PR can be
        // opened from the contributor's own main branch, so a moved tip is a
        // real state here and must not suppress the report.
        // これらは analyze ゲートが受け付ける残りのイベント（Managed Agent gate の PR 枝と、SDK Java の
        // 手動実行枝）。フォーク PR はコントリビューター自身の main ブランチから作れるので、ここで先端が
        // 動いているのは実際にありうる状態であり、報告を抑止してはならない。
        const resolved = detect(
          '1',
          {
            EVENT_NAME: event,
            HEAD_BRANCH: 'main',
            HEAD_SHA: 'old-head',
          },
          { mainTip: 'new-head' },
        );
        expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
        expect(resolved.calls).not.toContain('commits/main');
      },
    );
    it('fails open when the tip of main cannot be read', () => {
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: 'old-head',
        },
        { mainTip: 'new-head', failCall: 'tip' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('Could not read the tip of main');
      expect(resolved.calls).toContain('commits/main');
    });
    it('fails open when the event carries no head sha', () => {
      // The comparison is only meaningful with a head to compare; an empty
      // operand must not read as a moved tip.
      // 比較は比べる head があって初めて意味を持つ。空の値を「先端が動いた」と読んではいけない。
      const resolved = detect(
        '1',
        {
          EVENT_NAME: 'push',
          HEAD_BRANCH: 'main',
          HEAD_SHA: '',
        },
        { mainTip: 'new-head' },
      );
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.calls).not.toContain('commits/main');
    });
    it('fails open when the live run cannot be read', () => {
      // Reporting on a transient read error is the safe direction: an issue
      // for a real failure beats silently dropping it.
      // 一時的な読み取りエラーのときは報告するのが安全な方向: 本物の失敗について Issue があるほうが、
      // 黙って落とすよりましだから。
      const gh = `#!/usr/bin/env bash\nprintf '%s' '{"message":"Bad credentials"}'\nexit 1\n`;
      const resolved = detect('', {}, { ghScript: gh });
      expect(resolved.output).toBe('superseded=false\nprovisional=false\n');
      expect(resolved.stdout).toContain('::warning::');
      expect(resolved.stdout).toContain('Could not read run 39237270547');
    });
    it('fails open when the event carries no run attempt', () => {
      // -gt coerces an empty operand to 0, so a field-less event would read
      // as superseded and suppress every report.
      // bash の -gt は空の値を 0 として扱うので、フィールドの無いイベントは「置き換え済み」と読まれ、
      // あらゆる報告を抑止してしまう（スクリプトは -n で空チェックしてから比較している）。
      expect(detect('2', { RUN_ATTEMPT: '' }).output).toBe(
        'superseded=false\nprovisional=false\n',
      );
    });
    it('gates every failure reader on the supersession check', () => {
      // Without this wiring the check would run and still file the issue; the
      // order matters too, because a gate reading an empty output is a no-op.
      // この配線が無いと、チェックは実行されるのに Issue は起票されてしまう。順序も重要で、まだ書かれて
      // いない（空の）出力を読むゲートは何の効果も持たない。
      // 【補足】destination / ログダウンロード / infra の各ステップの if が live の出力を参照し、
      // かつ live がそれらより前にあることを確認する。
      const download = jobs.analyze.steps.find(
        (step) => step.name === 'Download failed job logs',
      );
      const infra = jobs.analyze.steps.find((step) => step.id === 'infra');
      for (const step of [destination, download, infra]) {
        expect(String(step.if), step.name).toBe(
          "${{ steps.live.outputs.superseded != 'true' }}",
        );
      }
      expect(jobs.analyze.steps.indexOf(live)).toBeLessThan(
        jobs.analyze.steps.indexOf(destination),
      );
    });
  });

  it('pins the watched name to the name key of sdk-java.yml', () => {
    // `workflow_run.workflows` matches the watched workflow's `name:` key, not
    // its filename — renaming sdk-java.yml's name must fail here instead of
    // silently stopping the SDK Java failure issues.
    // `workflow_run.workflows` はファイル名ではなく監視対象ワークフローの `name:` キーと照合される。
    // sdk-java.yml の name を変えたら、SDK Java の失敗 Issue が黙って止まるのではなく、ここで失敗しなければならない。
    const sdkJava = parse(
      readFileSync('.github/workflows/sdk-java.yml', 'utf8'),
    );
    expect(sdkJava.name).toBe('SDK Java');
    expect(yml.on.workflow_run.workflows).toContain(sdkJava.name);
  });

  // 【補足】Desktop Checks は run-name（実行ごとに描画されるタイトル）を持つので、workflow_run.name は
  // 実行ごとに変わってしまう。判定や Issue タイトルには固定の workflow.name を使うことを確認する。
  it('uses the workflow name rather than the rendered Desktop run title', () => {
    const desktop = parse(
      readFileSync('.github/workflows/desktop-packaging-check.yml', 'utf8'),
    );
    expect(desktop['run-name']).toBeDefined();
    expect(jobs.analyze.if).toContain('github.event.workflow.name');
    expect(jobs.analyze.if).not.toContain('github.event.workflow_run.name');
    const writer = jobs.file_issue.steps.find((step) => step.id === 'issue');
    expect(writer.env.WORKFLOW_NAME).toBe('${{ github.event.workflow.name }}');
  });

  // 【補足】file_issue ジョブの 'Create or comment on the workflow issue'（id: issue）ステップ（以下 writer）の検証。
  // writer は Issue を起票するか、既存 Issue にコメントするかを決める。2 つの経路がある:
  //   - 集約（aggregate）経路: 失敗テストを特定できなかった実行。ワークフローごとに 1 つの共有 Issue
  //     （タイトル "Main CI failed: <ワークフロー名>"、本文に `<!-- main-ci-failure-aggregate:<ID> -->`）へ
  //     コメントし、タイトルを「— no test identified (latest: 日付)」に更新する。無ければ閉じた集約を再オープン、
  //     それも無ければ新規作成する。
  //   - シグネチャ単位経路: 失敗テストを特定できた実行。テストごとのマーカー（qwen-main-ci-failure-test:…）で
  //     既存 Issue を探し、あれば再発コメント、無ければ新しいトリアージ用 Issue を作る。
  // 古い形式のタイトル（" on <sha>" / " — <テスト名>"）の Issue の「引き継ぎ（adopt）」や、一時的な API 失敗時の
  // 再試行・安全側への倒し方も多数検証している。
  describe('workflow issue reuse', () => {
    const writer = jobs.file_issue.steps.find((step) => step.id === 'issue');
    // 【補足】`gh issue list` が返す bot 作成の Issue（タイトル末尾に suffix を付けられる）を作る。
    const botIssue = (number, suffix = '') => ({
      number,
      title: `Main CI failed: SDK Java${suffix}`,
      author: { login: 'qwen-code-dev-bot' },
    });
    // 【補足】writer の run スクリプトを偽 gh 付きで実行するヘルパー。
    //   - issues: `gh issue list --state open` の応答（配列、または壊れた JSON を試すための文字列）
    //   - opts の主な項目:
    //       lookupFailures … 最初の N 回の open 一覧取得を失敗させる（再試行の検証）
    //       fail*Lookup / failEdit / failBodyRead[For] … 特定の API だけ失敗させる
    //       fail{Comment,Reopen,Create}Once … 書き込みを 1 回だけ失敗させる（gh_write の再試行の検証）
    //       issueBody / issueBodies … `gh issue view --json body` が返す本文（既定 / Issue 番号別）
    //       signatureTitle / testMarkers … analyze から渡るシグネチャ情報（空なら集約経路）
    //       markerIssues … REST API（gh api）での本文マーカー検索結果、closedIssues … 閉じた Issue 一覧
    //       provisional … 暫定報告フラグ、botPat … PAT（空ならワークフロートークンにフォールバック）
    // 偽 gh は呼び出し引数を calls に、使われたトークンを tokens に記録し、引数の形が想定外なら
    // exit 2 で失敗する（API の呼び方の契約も同時に検証できる）。sleep も即終了する偽物に差し替えて待ち時間を省く。
    const run = (issues, opts = {}) => {
      const {
        lookupFailures = 0,
        failMarkerLookup = false,
        failClosedLookup = false,
        failEdit = false,
        failBodyRead = false,
        failBodyReadFor = '',
        failCommentOnce = false,
        failReopenOnce = false,
        failCreateOnce = false,
        issueBody = '<!-- main-ci-failure-aggregate:1234 -->',
        issueBodies = {},
        signatureTitle = '',
        testMarkers = '',
        runAt = '2026-10-24T01:02:03Z',
        markerIssues = [],
        closedIssues = [],
        provisional = false,
        botPat = 'ghp_stub',
      } = opts;
      const tmp = mkdtempSync(join(tmpdir(), 'ci-issue-reuse-'));
      try {
        writeFileSync(
          join(tmp, 'issues.json'),
          typeof issues === 'string' ? issues : JSON.stringify(issues),
        );
        writeFileSync(join(tmp, 'closed.json'), JSON.stringify(closedIssues));
        writeFileSync(join(tmp, 'current-body.md'), issueBody + '\n');
        for (const [number, body] of Object.entries(issueBodies)) {
          writeFileSync(join(tmp, `body-${number}.md`), `${body}\n`);
        }
        writeFileSync(
          join(tmp, 'marker-issues.json'),
          typeof markerIssues === 'string'
            ? markerIssues
            : JSON.stringify(markerIssues),
        );
        writeFileSync(join(tmp, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
        chmodSync(join(tmp, 'sleep'), 0o755);
        writeFileSync(
          join(tmp, 'gh'),
          `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "${tmp}/calls"
printf '%s\\n' "\${GH_TOKEN:-}" >> "${tmp}/tokens"
if [[ "$1 $2" == 'issue list' ]]; then
  [[ "$*" == *'--json number,title,author'* && "$*" != *'--search'* ]] || exit 2
  if [[ "$*" == *'--state open'* ]]; then
    [[ "$*" == *'--limit 3000'* ]] || exit 2
    count=0
    [[ ! -f '${tmp}/lookup-count' ]] || read -r count < '${tmp}/lookup-count'
    count=$((count + 1))
    echo "$count" > '${tmp}/lookup-count'
    [[ "$count" -gt "$LOOKUP_FAILURES" ]] || exit 1
    cat '${tmp}/issues.json'
  elif [[ "$*" == *'--state closed'* ]]; then
    [[ "$*" == *'--limit 1000'* ]] || exit 2
    ${failClosedLookup ? 'exit 1' : `cat '${tmp}/closed.json'`}
  else
    exit 2
  fi
elif [[ "$1" == api ]]; then
  [[ "$*" == *'state=open&per_page=100'* && "$*" == *'--paginate'* ]] || exit 2
  ${failMarkerLookup ? 'exit 1' : `cat '${tmp}/marker-issues.json'`}
elif [[ "$1 $2" == 'issue reopen' ]]; then
  c=0
  [[ ! -f "${tmp}/reopen-count" ]] || read -r c < "${tmp}/reopen-count"
  c=$((c + 1))
  printf '%s\\n' "$c" > "${tmp}/reopen-count"
  [[ "\${FAIL_REOPEN_ONCE:-0}" != '1' || "$c" -gt 1 ]] || exit 1
elif [[ "$1 $2" == 'issue create' ]]; then
  c=0
  [[ ! -f "${tmp}/create-count" ]] || read -r c < "${tmp}/create-count"
  c=$((c + 1))
  printf '%s\\n' "$c" > "${tmp}/create-count"
  [[ "\${FAIL_CREATE_ONCE:-0}" != '1' || "$c" -gt 1 ]] || exit 1
  # Label churn must not prevent creation of the failure record.
  [[ "$*" != *'--label'* ]] || exit 1
  echo 'https://github.com/QwenLM/qwen-code/issues/999'
elif [[ "$1 $2" == 'issue view' ]]; then
  [[ "$*" == *'--json body'* ]] || exit 2
  ${failBodyRead ? 'exit 1' : ':'}
  ${failBodyReadFor ? `[[ "$3" != "${failBodyReadFor}" ]] || exit 1` : ':'}
  if [[ -f "${tmp}/body-$3.md" ]]; then cat "${tmp}/body-$3.md"; else cat '${tmp}/current-body.md'; fi
elif [[ "$1 $2" == 'issue comment' ]]; then
  c=0
  [[ ! -f "${tmp}/comment-count" ]] || read -r c < "${tmp}/comment-count"
  c=$((c + 1))
  printf '%s\\n' "$c" > "${tmp}/comment-count"
  [[ "\${FAIL_COMMENT_ONCE:-0}" != '1' || "$c" -gt 1 ]] || exit 1
elif [[ "$1 $2" == 'issue edit' ]]; then
  ${failEdit ? 'exit 1' : ':'}
  if [[ "$*" == *'--body-file'* ]]; then
    cp "\${@: -1}" '${tmp}/migrated-body.md'
  fi
fi
`,
        );
        chmodSync(join(tmp, 'gh'), 0o755);
        const result = spawnSync(
          'bash',
          ['-eo', 'pipefail', '-c', writer.run],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${tmp}:${process.env.PATH}`,
              RUNNER_TEMP: tmp,
              GITHUB_OUTPUT: join(tmp, 'output'),
              REPO: 'QwenLM/qwen-code',
              WORKFLOW_NAME: 'SDK Java',
              WORKFLOW_ID: '1234',
              BOT_PAT: botPat,
              WORKFLOW_TOKEN: 'ghs_workflow_stub',
              CONFIGURED_BOT_LOGIN: 'qwen-code-dev-bot',
              ISSUE_BODY: 'Run 123 failed at commit abcdef123456',
              RUN_ATTEMPT: '2',
              SIGNATURE_TITLE: signatureTitle,
              TEST_MARKERS: testMarkers,
              PROVISIONAL: provisional ? 'true' : 'false',
              RUN_AT: runAt,
              LOOKUP_FAILURES: String(lookupFailures),
              FAIL_COMMENT_ONCE: failCommentOnce ? '1' : '0',
              FAIL_REOPEN_ONCE: failReopenOnce ? '1' : '0',
              FAIL_CREATE_ONCE: failCreateOnce ? '1' : '0',
            },
          },
        );
        return {
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
          migratedBody: existsSync(join(tmp, 'migrated-body.md'))
            ? readFileSync(join(tmp, 'migrated-body.md'), 'utf8')
            : null,
          calls: existsSync(join(tmp, 'calls'))
            ? readFileSync(join(tmp, 'calls'), 'utf8')
            : '',
          tokens: existsSync(join(tmp, 'tokens'))
            ? readFileSync(join(tmp, 'tokens'), 'utf8')
            : '',
          output: existsSync(join(tmp, 'output'))
            ? readFileSync(join(tmp, 'output'), 'utf8')
            : '',
          body: existsSync(join(tmp, 'issue-body.md'))
            ? readFileSync(join(tmp, 'issue-body.md'), 'utf8')
            : '',
          commentBody: existsSync(join(tmp, 'issue-comment.md'))
            ? readFileSync(join(tmp, 'issue-comment.md'), 'utf8')
            : '',
        };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };

    it.each(['', ' on abcdef123456', ' — Foo.test'])(
      'comments on an open workflow issue with suffix %s',
      (suffix) => {
        const result = run([botIssue(42, suffix)]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 42');
        expect(result.output).toContain(
          'issue_url=https://github.com/QwenLM/qwen-code/issues/42',
        );
        expect(result.calls).not.toContain('issue create');
        // The dated retitle keeps the shared issue fresh in the issue list,
        // whatever shape its machine title had; the body already carries the
        // workflow marker, so a legacy-shaped title is not re-adopted.
        // 日付付きのタイトル変更により、機械的なタイトルがどんな形でも共有 Issue が Issue 一覧の上位に
        // 新しく保たれる。本文には既にワークフローマーカーがあるので、旧形式のタイトルでも再度「引き継ぎ」はしない。
        expect(result.calls).toContain(
          'issue edit 42 --repo QwenLM/qwen-code --title Main CI failed: SDK Java — no test identified (latest: 2026-10-24)',
        );
        expect(result.calls).not.toContain('--remove-label');
        expect(result.calls).not.toMatch(
          /--add-label|--add-assignee|--remove-assignee|autofix\/in-progress/,
        );
        expect(result.body).toContain('Run 123 failed at commit abcdef123456');
        expect(result.body).toContain('Run attempt: 2');
      },
    );

    it('heads a provisional aggregate occurrence with the caveat', () => {
      // The caveat is prepended once, ahead of the route split, so the
      // aggregate's own body file is a third write site: a prepend narrowed to
      // the per-signature branch would silently drop it here.
      // 但し書きは経路の分岐より前に 1 度だけ先頭へ付けられるので、集約側の本文ファイルは 3 つ目の書き込み先になる。
      // 付け足しをシグネチャ単位の分岐だけに狭めると、ここでは黙って消えてしまう。
      const result = run([botIssue(42)], { provisional: true });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue comment 42');
      expect(result.body).toMatch(
        /^> \*\*Provisional\.\*\* Main advanced past this head/,
      );
      expect(result.body).toContain('Run 123 failed at commit abcdef123456');
    });

    // 【補足】ワークフローマーカーの無い旧形式 Issue を集約として引き継ぐときは、autofix 用ラベル
    // （status/ready-for-agent, autofix/approved）を外し、自動修正エージェントの対象から外すこと。
    it('retires the autofix route when adopting a legacy issue without the workflow marker', () => {
      const result = run([botIssue(42, ' on abc123')], {
        issueBody:
          'Main CI failed at commit abc123.\n\n<!-- qwen-main-ci-failure:abc123 -->',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).toContain(
        'issue edit 42 --repo QwenLM/qwen-code --remove-label status/ready-for-agent --remove-label autofix/approved',
      );
      expect(result.calls).toContain(
        'issue edit 42 --repo QwenLM/qwen-code --title Main CI failed: SDK Java — no test identified (latest: 2026-10-24)',
      );
    });

    it('never adopts a per-signature issue as the workflow aggregate', () => {
      // With no exact-titled aggregate in the family, only the body check
      // keeps the no-test occurrence off the per-signature issue — the hijack
      // from the review round, where adoption rewrote the per-signature title
      // into the generic dated one.
      // 系列内に完全一致タイトルの集約 Issue が無い場合、テスト未特定の発生をシグネチャ単位 Issue から
      // 遠ざけているのは本文チェックだけ。レビューで見つかった「乗っ取り（hijack）」がこれで、引き継ぎによって
      // シグネチャ単位 Issue のタイトルが汎用の日付付きタイトルに書き換えられていた。
      const result = run([botIssue(7, ' — Foo.test')], {
        issueBodies: {
          7: 'Tracked failure.\n\n<!-- qwen-main-ci-failure-test:aaa111bbb222 -->\n',
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue create');
      expect(result.calls).not.toContain('issue comment 7');
      expect(result.calls).not.toContain('issue edit 7');
    });

    // 【補足】開いているのがシグネチャ単位 Issue（#7）だけで、閉じた集約（#42）がある場合は #42 を再オープンして使う。
    it('reopens the closed aggregate instead of hijacking the only open per-signature issue', () => {
      const result = run([botIssue(7, ' — Foo.test')], {
        issueBodies: {
          7: '<!-- qwen-main-ci-failure-test:aaa111bbb222 -->\n',
        },
        closedIssues: [
          { ...botIssue(42), body: '<!-- main-ci-failure-aggregate:1234 -->' },
        ],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue reopen 42');
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toContain('issue comment 7');
      expect(result.calls).not.toContain('issue edit 7');
    });

    // 【補足】過去に引き継いで移行（migrate）した集約は、テストマーカーと集約マーカーの両方を本文に持つ。
    // 集約マーカーがある限り集約として選ばれ、既に移行済みなのでラベル除去もしないこと。
    it('still selects a migrated aggregate whose body carries both marker classes', () => {
      const both =
        '<!-- qwen-main-ci-failure-test:aaa111bbb222 -->\n<!-- main-ci-failure-aggregate:1234 -->\n';
      const result = run([botIssue(42, ' — Foo.test')], {
        issueBodies: { 42: both },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).toContain(
        'issue edit 42 --repo QwenLM/qwen-code --title Main CI failed: SDK Java — no test identified (latest: 2026-10-24)',
      );
      expect(result.calls).not.toContain('--remove-label');
    });

    // 【補足】閉じた Issue がシグネチャ単位のものだけなら、それを集約として再オープンせず新規作成すること。
    it('never reopens a resolved per-signature issue as the aggregate', () => {
      const result = run([], {
        closedIssues: [
          {
            ...botIssue(7, ' — Foo.test'),
            body: '<!-- qwen-main-ci-failure-test:aaa111bbb222 -->',
          },
        ],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).not.toContain('issue reopen 7');
      expect(result.calls).toContain('issue create');
    });

    it('reopens a closed aggregate sitting in a mixed closed population', () => {
      // The one population the body filter can flip: a closed per-signature
      // issue beside the closed aggregate. A jq that errs instead of
      // filtering produces no match at all and the writer files a duplicate
      // aggregate — silently, because the fallback swallows it.
      // 本文フィルターの結果が反転しうる唯一の母集団: 閉じた集約の横に閉じたシグネチャ単位 Issue がある場合。
      // フィルタリングせずにエラーになる jq だと一致が何も得られず、writer は重複した集約を起票してしまう。
      // しかもフォールバックがエラーを飲み込むので、それは黙って起きる。
      const result = run([], {
        closedIssues: [
          {
            ...botIssue(7, ' — Foo.test'),
            body: '<!-- qwen-main-ci-failure-test:aaa111bbb222 -->',
          },
          { ...botIssue(42), body: '<!-- main-ci-failure-aggregate:1234 -->' },
        ],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue reopen 42');
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toContain('issue create');
      expect(result.calls).not.toContain('issue reopen 7');
    });

    it('reopens a closed aggregate whose body carries both marker classes', () => {
      // An adopted-and-migrated aggregate keeps its old per-test markers
      // beside the workflow marker; the workflow marker is what keeps it
      // reopenable, so a resolved aggregate is never replaced by a fresh one.
      // 引き継いで移行した集約は、ワークフローマーカーの横に古いテスト単位マーカーを残している。再オープン可能に
      // しているのはワークフローマーカーなので、解決済みの集約が新しいものに置き換えられることはない。
      const both =
        '<!-- qwen-main-ci-failure-test:aaa111bbb222 -->\n<!-- main-ci-failure-aggregate:1234 -->';
      const result = run([], {
        closedIssues: [{ ...botIssue(42, ' — Foo.test'), body: both }],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue reopen 42');
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toContain('issue create');
    });

    it('refuses to write when the open-issue listing cannot be parsed', () => {
      // jq exiting non-zero must not read as an empty family: the signature
      // route would certify a false miss and file a duplicate issue.
      // jq の非ゼロ終了を「系列が空」と読んではいけない。そう読むとシグネチャ経路が「見つからなかった」と
      // 誤って確定し、重複 Issue を起票してしまう。
      const result = run('this is not json{', {
        signatureTitle: 'Main CI failed: SDK Java — src/Foo.test > case',
        testMarkers: 'qwen-main-ci-failure-test:aaa111bbb222',
      });
      expect(result.status).not.toBe(0);
      expect(result.calls).not.toMatch(/issue (comment|create)/);
    });

    // 【補足】再オープンした旧形式 Issue の本文が読めない場合、マーカーの有無が分からないのでラベルは触らず警告だけ出す。
    it('leaves labels alone when the body of a reopened legacy issue cannot be read', () => {
      const result = run([], {
        failBodyRead: true,
        closedIssues: [
          { ...botIssue(42, ' on abc123'), body: 'no markers here' },
        ],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue reopen 42');
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toContain('--remove-label');
      expect(result.stdout).toContain('::warning::');
    });

    it('leaves adoption to the body-marker fallback when a candidate cannot be read', () => {
      // A transient read failure on the true aggregate must not hand the
      // occurrence to the next admissible filing — per-commit bodies pass the
      // marker screen, so skipping ahead can mint a zombie aggregate.
      // 本物の集約の本文読み取りが一時的に失敗しても、発生を次に受け入れ可能な Issue に渡してはいけない。
      // コミット単位の本文はマーカー検査を通ってしまうので、読み飛ばすと「ゾンビ集約」を生み出しうる。
      // 【補足】ここでは #7 の読み取りを失敗させ、REST のマーカー検索（markerIssues）で見つかる #42 に
      // コメントすること、#9 には触れないことを確認する。
      const result = run(
        [botIssue(7, ' — Old.test'), botIssue(9, ' on abc123456789')],
        {
          failBodyReadFor: '7',
          issueBodies: { 9: 'per-commit body with no marker classes' },
          markerIssues: [
            {
              number: 42,
              title: 'Anything human-shaped',
              user: { login: 'qwen-code-dev-bot' },
              body: '<!-- main-ci-failure-aggregate:1234 -->',
            },
          ],
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toContain('issue comment 9');
      expect(result.calls).not.toMatch(/issue (edit|reopen) 9/);
      expect(result.stdout).toContain(
        'leaving adoption to the marker fallback',
      );
    });

    // 【補足】タイトルが似ているだけの別系列（" extra" 付き・別ワークフロー）しか無ければ、固定タイトルの
    // 集約 Issue を新規作成し、トリアージ用ラベルを後から付ける（autofix 関連は付けない）。
    it('creates a fixed-title triage issue when only other workflow issues exist', () => {
      const result = run([
        botIssue(10, ' extra'),
        { ...botIssue(11), title: 'Main CI failed: SDK Python on abc123' },
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain(
        'issue create --repo QwenLM/qwen-code --title Main CI failed: SDK Java --body-file',
      );
      expect(result.calls).toContain(
        'issue edit 999 --repo QwenLM/qwen-code --add-label scope/ci-cd --add-label status/needs-triage',
      );
      expect(result.output).toContain(
        'issue_url=https://github.com/QwenLM/qwen-code/issues/999',
      );
      expect(result.body).toContain('<!-- main-ci-failure-aggregate:1234 -->');
      expect(result.calls).not.toMatch(
        /autofix|ready-for-agent|assignee|issue comment/,
      );
    });

    it('does not adopt a matching title owned by someone other than the reporting bot', () => {
      const result = run([
        { ...botIssue(7), author: { login: 'not-the-bot' } },
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue create');
      expect(result.calls).not.toContain('issue comment 7');
    });

    // 【補足】メンテナーがタイトルを変えた集約でも、本文マーカーで見つけて使うこと。ただし bot 以外の作者・
    // PR（REST API では PR も Issue として返る）・本文 null は除外する。
    it('adopts a retitled bot aggregate by marker and excludes other authors and PRs', () => {
      const marked = {
        number: 42,
        title: 'Investigating Java CI',
        user: { login: 'qwen-code-dev-bot' },
        body: '<!-- main-ci-failure-aggregate:1234 -->',
      };
      const result = run([], {
        markerIssues: [
          { ...marked, number: 1, user: { login: 'someone-else' } },
          { ...marked, number: 2, pull_request: {} },
          { ...marked, number: 3, body: null },
          marked,
        ],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toMatch(/issue (create|edit|reopen)/);
    });

    // 【補足】2 段階の検証:
    //   1. 旧形式 Issue を引き継ぐと、本文末尾に集約マーカーを追記（移行）する。コメントは編集より先。
    //   2. その後メンテナーがタイトルを変えても、移行済み本文のマーカーで同じ Issue を見つけて再利用する
    //      （再移行・タイトル変更はしない）。
    it('migrates an adopted legacy body and reuses it after a maintainer retitles the issue', () => {
      const originalBody =
        'Main CI failed at commit abc123.\n\n<!-- qwen-main-ci-failure:abc123 -->\n\nMaintainer notes: investigate the runner lock.';
      const adopted = run([botIssue(42, ' on abc123')], {
        issueBody: originalBody,
      });
      expect(adopted.status).toBe(0);
      expect(adopted.migratedBody).toBe(
        `${originalBody}\n\n<!-- main-ci-failure-aggregate:1234 -->\n`,
      );
      // The record is pinned as comment-before-edits rather than
      // comment-before-reads because adoption must read the body to route.
      // 記録（コメント）は「読み取りより前」ではなく「編集より前」として固定する。引き継ぎは振り分けのために
      // 本文を読む必要があるから。
      // 【補足】先にコメントしておけば、後続の編集が失敗しても失敗の記録は残る。
      expect(adopted.calls.indexOf('issue comment 42')).toBeLessThan(
        adopted.calls.indexOf('issue edit 42'),
      );
      expect(adopted.calls).toMatch(/issue edit 42 .*--body-file/);

      const retitled = run([], {
        issueBody: adopted.migratedBody,
        markerIssues: [
          {
            number: 42,
            title: 'Investigating Java runner locks',
            user: { login: 'qwen-code-dev-bot' },
            body: adopted.migratedBody,
          },
        ],
      });
      expect(retitled.status).toBe(0);
      expect(retitled.calls).toContain('issue comment 42');
      expect(retitled.calls).not.toMatch(/issue (create|edit)/);
      expect(retitled.migratedBody).toBeNull();
    });

    it.each([
      [
        'read',
        {
          failBodyRead: true,
          markerIssues: [
            {
              number: 42,
              title: 'Main CI failed: SDK Java',
              user: { login: 'qwen-code-dev-bot' },
              body: '<!-- main-ci-failure-aggregate:1234 -->',
            },
          ],
        },
      ],
      ['edit', { failEdit: true, markerIssues: [] }],
    ])(
      'keeps the recorded occurrence when marker migration fails on %s: %j',
      (_kind, failure) => {
        // The per-issue view and the migration edit are both decoration-side
        // reads/writes after the record; the marker fallback's listing scan
        // rescues an unreadable aggregate, and a failed migration edit is
        // only warned about.
        // Issue ごとの本文取得も移行のための編集も、記録（コメント）の後に行う「装飾側」の読み書き。
        // 読めない集約はマーカーのフォールバック（一覧スキャン）が救い、移行編集の失敗は警告だけで済ませる。
        // 【補足】%j は it.each のテスト名にパラメータを JSON 形式で埋め込む書式指定子。
        const result = run([botIssue(42)], {
          issueBody: 'Original unmarked body',
          ...failure,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 42');
        expect(result.output).toContain(
          'issue_url=https://github.com/QwenLM/qwen-code/issues/42',
        );
        expect(result.stdout).toContain('::warning::');
      },
    );

    it('prefers an exact-titled aggregate over an older legacy candidate', () => {
      // Machine-titled candidates sort first, so the standing aggregate wins
      // over an older legacy candidate that could otherwise absorb the
      // occurrence while unreadable or unmarked.
      // 機械的タイトルの完全一致候補が先に並ぶので、常設の集約が、より古い旧形式の候補に勝つ。そうしないと
      // 旧形式の候補が、読めない・マーカー無しの状態のまま発生を吸収してしまいかねない。
      const result = run([botIssue(50), botIssue(42, ' on abc123')]);
      expect(result.calls).toContain('issue comment 50');
      expect(result.output).toContain(
        'issue_url=https://github.com/QwenLM/qwen-code/issues/50',
      );
    });

    it('does not adopt a per-signature issue retitled to the exact machine title', () => {
      // Machine shapes are exempt from nothing: a human can retitle a
      // per-signature issue to the exact title, so every adoption candidate
      // passes the same body screen regardless of title.
      // 機械的タイトルだからといって検査を免除しない: 人間がシグネチャ単位 Issue を完全一致のタイトルに
      // 変えることもあるので、引き継ぎ候補はタイトルに関係なく同じ本文検査を通る。
      const result = run([botIssue(9)], {
        issueBodies: { 9: '<!-- qwen-main-ci-failure-test:aaa111bbb222 -->\n' },
        closedIssues: [
          { ...botIssue(42), body: '<!-- main-ci-failure-aggregate:1234 -->' },
        ],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue reopen 42');
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toContain('issue comment 9');
      expect(result.calls).not.toContain('issue edit 9');
    });

    it('retries a transient light lookup failure and still records the failure', () => {
      const result = run([botIssue(42)], { lookupFailures: 1 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.match(/issue list .*--state open/g)).toHaveLength(2);
      expect(result.calls).toContain('issue comment 42');
    });

    it('retries a transient failure of the record write itself', () => {
      // Every lookup retries 3x; the comment carrying the occurrence gets the
      // same tolerance, or a transient 5xx permanently loses the record.
      // 検索はどれも 3 回まで再試行する。発生を記録するコメントにも同じ耐性が必要で、そうしないと一時的な
      // 5xx エラーで記録が永久に失われる。
      // 【補足】ワークフロー側の gh_write() 関数（最大 3 回、間に sleep）がこの再試行を担う。
      const result = run([botIssue(42)], { failCommentOnce: true });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.match(/issue comment 42/g)).toHaveLength(2);
      expect(result.output).toContain(
        'issue_url=https://github.com/QwenLM/qwen-code/issues/42',
      );
    });

    it('retries a transient reopen failure on the regression path', () => {
      const tracked = `<!-- qwen-main-ci-failure-test:aaa111bbb222 -->\n<!-- main-ci-failure-scope:1234 -->\n`;
      const result = run([], {
        signatureTitle: 'Main CI failed: SDK Java — src/Foo.test > case',
        testMarkers: 'qwen-main-ci-failure-test:aaa111bbb222',
        failReopenOnce: true,
        issueBodies: { 7: tracked },
        closedIssues: [{ ...botIssue(7, ' — Foo.test'), body: tracked }],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.match(/issue reopen 7/g)).toHaveLength(2);
      expect(result.calls).toContain('issue comment 7');
    });

    it('retries a transient create failure for a fresh aggregate', () => {
      const result = run([], { failCreateOnce: true });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.match(/issue create/g)).toHaveLength(2);
      expect(result.output).toContain(
        'issue_url=https://github.com/QwenLM/qwen-code/issues/999',
      );
    });

    // 【補足】open Issue の検索が再試行後も失敗した場合は、何も書き込まずに失敗終了すること
    // （既存 Issue を見落としたまま重複を作るより、ジョブを赤くして気付かせる方を選ぶ）。
    it.each([{ lookupFailures: 3 }, { failMarkerLookup: true }])(
      'does not write when an open lookup fails after retries: %j',
      (opts) => {
        const result = run([], opts);
        expect(result.status).not.toBe(0);
        expect(result.calls).not.toMatch(/issue (create|comment|reopen|edit)/);
        expect(result.calls).not.toContain('--state closed');
      },
    );

    // 【補足】ラベル除去（issue edit）が失敗してジョブが失敗しても、その前にコメントと issue_url の出力は
    // 済んでいること。失敗の記録そのものは失われない。
    it('publishes the issue url and recurrence comment before a failed legacy label retirement', () => {
      const result = run([botIssue(42, ' on abc123')], {
        failEdit: true,
        issueBody: 'An adopted legacy body without the workflow marker',
      });
      expect(result.status).not.toBe(0);
      expect(result.output).toContain(
        'issue_url=https://github.com/QwenLM/qwen-code/issues/42',
      );
      expect(result.calls.indexOf('issue comment 42')).toBeLessThan(
        result.calls.indexOf('issue edit 42'),
      );
    });

    it('keeps a newly created failure record when adding triage labels fails', () => {
      const result = run([], { failEdit: true });
      expect(result.status, result.stderr).toBe(0);
      expect(result.output).toContain(
        'issue_url=https://github.com/QwenLM/qwen-code/issues/999',
      );
      expect(result.calls).toContain('issue create');
      expect(result.calls).toContain('issue edit 999');
    });

    // 【補足】`gh api --paginate` はページごとに JSON 配列を連結して出力する（[...][...]）。全ページを
    // まとめてから最も古い（番号が小さい）一致を選ぶことを確認する。
    it('merges every marker lookup page before choosing the oldest match', () => {
      const marked = {
        user: { login: 'qwen-code-dev-bot' },
        body: '<!-- main-ci-failure-aggregate:1234 -->',
      };
      const result = run([], {
        markerIssues:
          JSON.stringify([{ ...marked, number: 50 }]) +
          JSON.stringify([{ ...marked, number: 42 }]),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toContain('issue create');
    });

    it.each(['', ' — Foo.test'])(
      'reopens a closed bot issue before commenting, with suffix %s',
      (suffix) => {
        const result = run([], {
          issueBody: 'A closed legacy body without the workflow marker',
          closedIssues: [
            { ...botIssue(7), author: { login: 'not-the-bot' } },
            botIssue(42, suffix),
          ],
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue reopen 42');
        expect(result.calls).toContain('issue comment 42');
        expect(result.calls.indexOf('issue reopen 42')).toBeLessThan(
          result.calls.indexOf('issue comment 42'),
        );
        expect(result.calls).not.toContain('issue create');
        expect(result.calls.includes('--remove-label')).toBe(Boolean(suffix));
      },
    );

    it('creates a fresh aggregate when the bounded closed lookup fails', () => {
      const result = run([], { failClosedLookup: true });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('--state closed');
      expect(result.calls).toContain('issue create');
      expect(result.calls).not.toContain('issue reopen');
    });

    // 【補足】concurrency グループをワークフロー ID 単位にし、queue: 'max' でキャンセルせず順番待ちさせる。
    // 同じワークフローの失敗が同時に 2 件来ても「検索 → 書き込み」が直列化され、重複 Issue ができない。
    it('serializes lookup and write per workflow and reuses the failure renderer', () => {
      expect(jobs.file_issue.concurrency).toEqual({
        group: 'main-ci-failure-issue-${{ github.event.workflow.id }}',
        'cancel-in-progress': false,
        queue: 'max',
      });
      expect(writer.env.ISSUE_BODY).toBe(
        '${{ needs.analyze.outputs.comment_body }}',
      );
      expect(writer.env.WORKFLOW_ID).toBe('${{ github.event.workflow.id }}');
      expect(writer.env.BOT_PAT).toBe('${{ secrets.CI_DEV_BOT_PAT }}');
      expect(writer.env.WORKFLOW_TOKEN).toBe('${{ github.token }}');
      expect(writer.env.CONFIGURED_BOT_LOGIN).toBe(
        "${{ vars.AUTOFIX_BOT_LOGIN || 'qwen-code-dev-bot' }}",
      );
      expect(jobs.analyze.outputs.comment_body).toBe(
        '${{ steps.summary.outputs.body }}',
      );
      expect(workflow).not.toContain('apply_autofix_route');
    });

    it('records the failure with the workflow token when the bot PAT is absent', () => {
      // A deleted or renamed CI_DEV_BOT_PAT used to leave GH_TOKEN empty, so
      // gh refused every call and the reporter itself went red — main's
      // failure went unrecorded, which is the silence this workflow exists
      // to prevent. The fallback must also switch the lookup identity: the
      // filings are authored by github-actions[bot] then, and searching for
      // them under the bot's login would file a duplicate every run.
      // 以前は CI_DEV_BOT_PAT が削除・改名されると GH_TOKEN が空になり、gh がすべての呼び出しを拒否して
      // レポーター自身が赤くなっていた。main の失敗は記録されず、それこそこのワークフローが防ぐべき沈黙だった。
      // フォールバック時は検索に使う作者 ID も切り替える必要がある: その場合の起票者は github-actions[bot] なので、
      // bot のログイン名で検索すると毎回重複を起票してしまう。
      const result = run([], { botPat: '' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue create');
      expect(result.stdout).toContain('CI_DEV_BOT_PAT is not configured');
      expect(result.tokens.trim().split('\n')).toEqual(
        expect.arrayContaining(['ghs_workflow_stub']),
      );
      expect(result.tokens).not.toContain('ghp_stub');
    });

    // 【補足】`gh issue list` は GitHub App の作者を 'app/github-actions' と表記する（REST では
    // 'github-actions[bot]'）。PAT 無しで作った集約をこの表記で見つけて再利用できることを確認する。
    it('reuses its own workflow-token aggregate instead of filing a duplicate', () => {
      const result = run(
        [
          {
            ...botIssue(42),
            author: { is_bot: true, login: 'app/github-actions' },
          },
        ],
        { botPat: '' },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue comment 42');
      expect(result.calls).not.toContain('issue create');
    });

    it('still writes as the reporting bot while the PAT is configured', () => {
      const result = run([botIssue(42)]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('issue comment 42');
      expect(result.tokens.trim().split('\n')).toEqual(
        expect.arrayContaining(['ghp_stub']),
      );
      expect(result.tokens).not.toContain('ghs_workflow_stub');
      expect(result.stdout).not.toContain('CI_DEV_BOT_PAT is not configured');
    });

    it('wires the signature route from the analysis through to the writer', () => {
      // The writer branches on SIGNATURE_TITLE, so a rename or a retyped
      // binding anywhere in the chain silently downgrades every run to the
      // aggregate. Pin every hop.
      // writer は SIGNATURE_TITLE で分岐するので、受け渡しの連鎖のどこかで名前を変えたり打ち間違えたりすると、
      // すべての実行が黙って集約経路に格下げされる。受け渡しの各段（hop）を全部固定する。
      // 【補足】流れ: summary ステップの出力 → analyze ジョブの outputs → needs.analyze.outputs → writer の env。
      expect(jobs.analyze.outputs.signature_title).toBe(
        '${{ steps.summary.outputs.signature_title }}',
      );
      expect(jobs.analyze.outputs.test_markers).toBe(
        '${{ steps.summary.outputs.test_markers }}',
      );
      expect(writer.env.SIGNATURE_TITLE).toBe(
        '${{ needs.analyze.outputs.signature_title }}',
      );
      expect(writer.env.TEST_MARKERS).toBe(
        '${{ needs.analyze.outputs.test_markers }}',
      );
      expect(writer.env.RUN_AT).toBe(
        '${{ github.event.workflow_run.updated_at }}',
      );
      const summary = oneLine(
        jobs.analyze.steps.find((step) => step.id === 'summary').run,
      );
      // Both values come from the same analysis the comment was rendered
      // from; a separate extraction could disagree with the reported tests.
      // 両方の値は、コメント本文の描画に使ったのと同じ解析結果（analysis.json）から取り出す。別途抽出すると、
      // 報告したテストと食い違う可能性がある。
      expect(summary).toContain(
        'echo "signature_title=$(jq -r \'.title // ""\' "${RUNNER_TEMP}/analysis.json")"',
      );
      expect(summary).toContain(
        'jq -r \'.searchMarkers[]?\' "${RUNNER_TEMP}/analysis.json"',
      );
    });

    it('wires the provisional flag from the live step through to the writer', () => {
      // Same chain shape, same failure mode: a retyped binding leaves
      // PROVISIONAL empty, so every provisional filing silently loses its
      // caveat; a dropped one is unbound and kills the writer outright.
      // 連鎖の形も失敗の仕方も同じ: 束縛を打ち間違えると PROVISIONAL が空になり、暫定の起票がすべて黙って
      // 但し書きを失う。束縛を消すと変数が未定義になり、`set -u` により writer がその場で落ちる。
      expect(jobs.analyze.outputs.provisional).toBe(
        '${{ steps.live.outputs.provisional }}',
      );
      expect(writer.env.PROVISIONAL).toBe(
        '${{ needs.analyze.outputs.provisional }}',
      );
    });
    // 【補足】シグネチャ単位経路（失敗テストを特定できた実行）の検証。signatureTitle と testMarkers を渡すと
    // writer はこの経路に入る。markerA / markerB は 2 つの失敗テストの重複排除用マーカー。
    // 期待する振る舞い: マーカーを持つ既存 Issue があれば再発コメント + 足りないマーカーの追記、
    // 無ければ新規 Issue（type/bug + status/needs-triage、autofix ラベルは付けない）。
    // どのマーカーも workflow スコープ（main-ci-failure-scope:<ワークフローID>）と組で照合する。
    describe('per-signature routing', () => {
      const signatureTitle =
        'Main CI failed: SDK Java — src/Foo.test > Suite … > case bar';
      const markerA = 'qwen-main-ci-failure-test:aaa111bbb222';
      const markerB = 'qwen-main-ci-failure-test:ccc333ddd444';

      it('files a new triaged issue when no open issue carries the test marker', () => {
        // The aggregate exists and is consulted first; its body carries only the
        // workflow marker, so a named regression never collapses into it.
        // 集約 Issue は存在し最初に参照されるが、その本文はワークフローマーカーしか持たないので、
        // テスト名の分かった退行がそこへ吸収されることはない。
        const result = run([botIssue(42)], {
          signatureTitle,
          testMarkers: `${markerA}\n${markerB}`,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain(
          `issue create --repo QwenLM/qwen-code --title ${signatureTitle} --body-file`,
        );
        expect(result.calls).not.toContain('issue comment');
        expect(result.calls).toContain(
          'issue edit 999 --repo QwenLM/qwen-code --add-label type/bug --add-label status/needs-triage',
        );
        expect(result.output).toContain(
          'issue_url=https://github.com/QwenLM/qwen-code/issues/999',
        );
        expect(result.body).toContain('Run 123 failed at commit abcdef123456');
        expect(result.body).toContain(`<!-- ${markerA} -->`);
        expect(result.body).toContain(`<!-- ${markerB} -->`);
        // The workflow scope rides in every filing: test markers alone carry
        // no workflow component, and the retitled body scan keys on it.
        // ワークフロースコープはすべての起票に含まれる: テストマーカー自体はワークフローの情報を持たず、
        // タイトル変更後の本文スキャンはこのスコープをキーにするため。
        expect(result.body).toContain('<!-- main-ci-failure-scope:1234 -->');
        expect(result.body).not.toContain('main-ci-failure-aggregate');
        expect(result.calls).not.toMatch(/ready-for-agent|autofix|assignee/);
      });

      it('leads a provisional filing with the caveat and still files it', () => {
        // The successor had not settled when the report was prepared, so the
        // issue is filed anyway; the caveat is what lets a reader close it
        // when the newer run turns out to cover the failure.
        // 報告の準備時点で後継がまだ決着していなかったので、Issue はとにかく起票する。但し書きがあるおかげで、
        // 新しい実行がこの失敗をカバーしていたと分かった時点で、読み手がそれを閉じられる。
        const result = run([botIssue(42)], {
          signatureTitle,
          testMarkers: markerA,
          provisional: true,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.body).toMatch(
          /^> \*\*Provisional\.\*\* Main advanced past this head/,
        );
        expect(result.body).toContain('Run 123 failed at commit abcdef123456');
        expect(result.body).toContain(`<!-- ${markerA} -->`);
        // A provisional issue is still a human-triage unit, never autofix
        // work — the whole reason reporting it is affordable.
        // 暫定 Issue も人間がトリアージする単位であり、autofix の作業には決してしない。暫定でも報告してよいと
        // 言える理由はまさにそこにある。
        expect(result.calls).toContain(
          'issue edit 999 --repo QwenLM/qwen-code --add-label type/bug --add-label status/needs-triage',
        );
        expect(result.calls).not.toMatch(/ready-for-agent|autofix|assignee/);
      });

      it('omits the caveat when the tip was settled', () => {
        const result = run([botIssue(42)], {
          signatureTitle,
          testMarkers: markerA,
        });
        expect(result.body).not.toContain('Provisional.');
      });

      it('comments on the issue whose body carries the test marker and accretes new ones', () => {
        const tracked =
          'Earlier report.\n\n<!-- qwen-main-ci-failure-test:aaa111bbb222 -->\n';
        const result = run([botIssue(7, ' — Foo.test'), botIssue(42)], {
          signatureTitle,
          testMarkers: `${markerA}\n${markerB}`,
          issueBodies: { 7: tracked },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 7');
        expect(result.calls).not.toContain('issue create');
        expect(result.output).toContain(
          'issue_url=https://github.com/QwenLM/qwen-code/issues/7',
        );
        // The recurrence is recorded before the marker accretion edit, and a
        // per-signature match never retires the issue's labels.
        // 再発はマーカー追記（accretion）の編集より先に記録される。また、シグネチャ単位の一致では
        // Issue のラベルを外すことはない（タイトルも変えない）。
        expect(result.calls.indexOf('issue comment 7')).toBeLessThan(
          result.calls.indexOf('issue edit 7'),
        );
        expect(result.calls).not.toContain('--remove-label');
        expect(result.calls).not.toContain('--title');
        expect(result.migratedBody).toContain(`<!-- ${markerA} -->`);
        expect(result.migratedBody).toContain(`<!-- ${markerB} -->`);
        // Accretion also back-fills the workflow scope, so a human retitle
        // later still finds the issue through the scoped body scan.
        // 追記の際にワークフロースコープも補完するので、後で人間がタイトルを変えても、スコープ付きの本文スキャンで
        // この Issue を見つけられる。
        expect(result.migratedBody).toContain(
          '<!-- main-ci-failure-scope:1234 -->',
        );
        expect(result.commentBody).toContain(
          'Run 123 failed at commit abcdef123456',
        );
        expect(result.commentBody).toContain('Run attempt: 2');
      });

      it('does not edit the body when every marker is already recorded', () => {
        const tracked = `<!-- ${markerA} -->\n<!-- ${markerB} -->\n<!-- main-ci-failure-scope:1234 -->\n`;
        const result = run([botIssue(7, ' — Foo.test')], {
          signatureTitle,
          testMarkers: `${markerA}\n${markerB}`,
          issueBodies: { 7: tracked },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 7');
        expect(result.calls).not.toContain('issue edit');
      });

      it('heads a provisional recurrence comment with the caveat', () => {
        // A recurrence is written from a separate file than the certified-miss
        // create, so it is its own write site: scoping the prepend to the
        // filing paths would leave a provisional recurrence unmarked.
        // 再発コメントは「見つからなかったので新規作成」の場合とは別のファイルから書き込まれるので、独立した
        // 書き込み先になる。但し書きの付与を起票経路だけに限定すると、暫定の再発コメントには印が付かなくなる。
        const tracked = `<!-- ${markerA} -->\n<!-- main-ci-failure-scope:1234 -->\n`;
        const result = run([botIssue(7, ' — Foo.test')], {
          signatureTitle,
          testMarkers: markerA,
          issueBodies: { 7: tracked },
          provisional: true,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 7');
        expect(result.commentBody).toMatch(
          /^> \*\*Provisional\.\*\* Main advanced past this head/,
        );
        expect(result.commentBody).toContain(
          'Run 123 failed at commit abcdef123456',
        );
      });

      it('keeps the recorded recurrence when the accretion edit fails', () => {
        const result = run([botIssue(7, ' — Foo.test')], {
          signatureTitle,
          testMarkers: `${markerA}\n${markerB}`,
          // The known marker matches; the joined one is what accretion drops.
          // 既知のマーカー（A）は一致する。追記で書き足すはずの B が、編集失敗によって落ちる側。
          issueBodies: { 7: `<!-- ${markerA} -->\n` },
          failEdit: true,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 7');
        expect(result.output).toContain(
          'issue_url=https://github.com/QwenLM/qwen-code/issues/7',
        );
        expect(result.stdout).toContain('::warning::');
      });

      it('falls back to the workflow aggregate when a candidate body cannot be read', () => {
        // A miss cannot be certified against an unreadable body, so the run is
        // recorded on the aggregate the way an unidentified failure is — losing
        // precision, never the record. The aggregate itself is located by the
        // marker fallback's listing scan even when its own view also fails.
        // 読めない本文に対して「見つからなかった」と確定することはできないので、その実行は、テスト未特定の
        // 失敗と同じように集約 Issue に記録する。精度は落ちるが、記録そのものは決して失わない。集約自体は、
        // それ自身の本文取得が失敗しても、マーカーのフォールバック（一覧スキャン）で見つけられる。
        const result = run([botIssue(42)], {
          signatureTitle,
          testMarkers: markerA,
          failBodyRead: true,
          markerIssues: [
            {
              number: 42,
              title: 'Main CI failed: SDK Java',
              user: { login: 'qwen-code-dev-bot' },
              body: '<!-- main-ci-failure-aggregate:1234 -->',
            },
          ],
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(
          'Falling back to the workflow aggregate',
        );
        expect(result.calls).toContain('issue comment 42');
        expect(result.calls).not.toContain('issue create');
      });

      it('never scans issues owned by someone other than the reporting bot', () => {
        const result = run(
          [{ ...botIssue(7), author: { login: 'not-the-bot' } }],
          {
            signatureTitle,
            testMarkers: markerA,
            issueBodies: { 7: `<!-- ${markerA} -->\n` },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue create');
        expect(result.calls).not.toContain('issue comment 7');
      });

      it('finds a human-retitled per-signature issue by the test markers in its body', () => {
        // The retitle drops the issue out of the title family, so the miss is
        // certified only after the open bot issues' bodies are scanned — the
        // same fallback the aggregate route has always had.
        // タイトル変更によってその Issue はタイトル系列から外れるので、「見つからなかった」と確定するのは、
        // 開いている bot の Issue の本文をスキャンした後になる。集約経路が以前から持っていたのと同じフォールバック。
        const retitled = {
          number: 9,
          title: 'Investigating the peer-messaging flake',
          user: { login: 'qwen-code-dev-bot' },
          body: `<!-- ${markerA} -->\n<!-- ${markerB} -->\n<!-- main-ci-failure-scope:1234 -->\n`,
        };
        const result = run(
          [
            {
              number: 9,
              title: 'Investigating the peer-messaging flake',
              author: { login: 'qwen-code-dev-bot' },
            },
          ],
          {
            signatureTitle,
            testMarkers: `${markerA}\n${markerB}`,
            markerIssues: [retitled],
            // The accretion re-read sees the same live body the listing had.
            // 追記のための再読み込みでも、一覧が持っていたのと同じ現在の本文が見える。
            issueBodies: { 9: retitled.body },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 9');
        expect(result.calls).not.toContain('issue create');
        expect(result.calls).not.toContain('issue edit');
        expect(result.output).toContain(
          'issue_url=https://github.com/QwenLM/qwen-code/issues/9',
        );
      });

      it('falls back to the aggregate when the retitled-issue scan fails', () => {
        const result = run([botIssue(42)], {
          signatureTitle,
          testMarkers: markerA,
          failMarkerLookup: true,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(
          'Falling back to the workflow aggregate',
        );
        expect(result.calls).toContain('issue comment 42');
        expect(result.calls).not.toContain('issue create');
      });

      it('never adopts a marker match filed under another workflow', () => {
        // Test markers carry no workflow component: the same test id failing
        // in two watched workflows must not converge onto one issue — the
        // writer's concurrency group serializes only within this workflow.
        // テストマーカーはワークフローの情報を持たない: 監視対象の 2 つのワークフローで同じテスト ID が失敗しても、
        // 1 つの Issue に集約してはいけない。writer の concurrency グループはこのワークフロー内でしか直列化しないため。
        // 【補足】スコープ 9999（別ワークフロー）の Issue は無視され、新規作成になることを確認する。
        const foreign = {
          number: 9,
          title: 'Investigating the same test elsewhere',
          user: { login: 'qwen-code-dev-bot' },
          body: `<!-- ${markerA} -->\n<!-- main-ci-failure-scope:9999 -->\n`,
        };
        const result = run([], {
          signatureTitle,
          testMarkers: markerA,
          markerIssues: [foreign],
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue create');
        expect(result.calls).not.toContain('issue comment 9');
      });

      it('reopens a resolved per-signature issue when its test fails again', () => {
        // Regression reopens the tracker instead of filing beside it — the
        // same lifecycle the aggregate route has always had.
        // 退行時は、隣に新しい Issue を起票するのではなく追跡中の Issue を再オープンする。集約経路が以前から
        // 持っていたのと同じライフサイクル。
        const tracked = `<!-- ${markerA} -->\n`;
        const result = run([], {
          signatureTitle,
          testMarkers: `${markerA}\n${markerB}`,
          issueBodies: { 7: tracked },
          closedIssues: [{ ...botIssue(7, ' — Foo.test'), body: tracked }],
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls.indexOf('issue reopen 7')).toBeLessThan(
          result.calls.indexOf('issue comment 7'),
        );
        expect(result.calls).not.toContain('issue create');
        expect(result.migratedBody).toContain(`<!-- ${markerB} -->`);
        expect(result.migratedBody).toContain(
          '<!-- main-ci-failure-scope:1234 -->',
        );
        expect(result.output).toContain(
          'issue_url=https://github.com/QwenLM/qwen-code/issues/7',
        );
      });

      it('reopens nothing when a closed issue carries a different workflow scope', () => {
        const tracked = `<!-- ${markerA} -->\n<!-- main-ci-failure-scope:9999 -->\n`;
        const result = run([], {
          signatureTitle,
          testMarkers: markerA,
          closedIssues: [
            {
              number: 7,
              title: 'retitled away',
              author: { login: 'qwen-code-dev-bot' },
              body: tracked,
            },
          ],
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).not.toContain('issue reopen 7');
        expect(result.calls).toContain('issue create');
      });

      it('falls back to the aggregate when the closed-issue scan fails', () => {
        const result = run([botIssue(42)], {
          signatureTitle,
          testMarkers: markerA,
          failClosedLookup: true,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 42');
        expect(result.calls).not.toContain('issue create');
      });

      it('does not accrete a marker another family tracker already owns', () => {
        // #20 tracks A, #21 tracks C; a run failing {A, C} comments on #20
        // (oldest hit), but pulling C's marker into #20 would shadow #21:
        // every later C-only run would land on the wrong-numbered issue.
        // #20 は A を、#21 は C を追跡している。{A, C} が失敗した実行は #20（最も古い一致）にコメントするが、
        // C のマーカーを #20 に取り込むと #21 を覆い隠してしまい、以後 C だけが失敗した実行はすべて
        // 番号違いの Issue に行き着く（テスト内では C を markerB で表している）。
        const owned = (marker) =>
          `<!-- ${marker} -->\n<!-- main-ci-failure-scope:1234 -->\n`;
        const result = run(
          [botIssue(20, ' — A.test'), botIssue(21, ' — C.test')],
          {
            signatureTitle,
            testMarkers: `${markerA}\n${markerB}`,
            issueBodies: { 20: owned(markerA), 21: owned(markerB) },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 20');
        expect(result.calls).not.toContain('issue edit');
      });

      it('does not accrete a marker a human-retitled tracker already owns', () => {
        // The retitled owner is out of the title family, so ownership can
        // only be settled through the scoped-body scan the route already has.
        // タイトルを変えられた所有者はタイトル系列から外れているので、所有関係はこの経路が既に持つ
        // スコープ付き本文スキャンでしか確定できない。
        const retitled = {
          number: 9,
          title: 'Investigating the C flake',
          user: { login: 'qwen-code-dev-bot' },
          body: `<!-- ${markerB} -->\n<!-- main-ci-failure-scope:1234 -->\n`,
        };
        const result = run([botIssue(20, ' — A.test')], {
          signatureTitle,
          testMarkers: `${markerA}\n${markerB}`,
          issueBodies: {
            20: `<!-- ${markerA} -->\n<!-- main-ci-failure-scope:1234 -->\n`,
          },
          markerIssues: [retitled],
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 20');
        expect(result.calls).not.toContain('issue edit');
      });

      it('suppresses accretion when a sibling tracker body cannot be read', () => {
        // A scan-time read failure leaves nothing reusable: without cleanup
        // the corpus would consult the truncated leftover file and silently
        // treat the unreadable sibling as owning no markers at all.
        // スキャン時の読み取り失敗では再利用できるものが何も残らない。後始末（rm -f）が無いと、本文一式の
        // 参照時に途中で切れた残骸ファイルを読み、読めなかった兄弟 Issue を「マーカーを何も持たない」と
        // 黙って扱ってしまう。
        const result = run(
          [botIssue(7, ' — C.test'), botIssue(20, ' — A.test')],
          {
            signatureTitle,
            testMarkers: `${markerA}\n${markerB}`,
            failBodyReadFor: '7',
            issueBodies: {
              20: `<!-- ${markerA} -->\n<!-- main-ci-failure-scope:1234 -->\n`,
            },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toContain('issue comment 20');
        expect(result.calls).not.toContain('issue edit');
        expect(result.stdout).toContain(
          'Could not read every sibling tracker body',
        );
      });
    });
  });

  it('hands the helper the failed job and step of a run with no test result', () => {
    // A lane can die before printing test results. Its job/step details must
    // still reach the failure summary so the report remains diagnosable.
    //
    // Each pin below is scoped to the step that owns it and spans a producer
    // together with its consumer. Isolated substrings cannot express this
    // contract — one fetch feeding two jq projections feeding two consumers —
    // and every fragment of it stays green on its own when the wiring between
    // them is cut. Collapsing the line continuations first keeps the pins
    // reading like the shell they pin rather than like this file's indentation.
    // レーンはテスト結果を出力する前に落ちることがある。その場合でもジョブ/ステップの詳細は失敗要約に
    // 届かなければならず、そうして初めて報告から原因を調べられる。
    //
    // 以下の各固定（pin）は、それを所有するステップに範囲を絞り、生産者（producer）とその消費者（consumer）を
    // まとめて含む。孤立した部分文字列ではこの契約（1 回の取得が 2 つの jq 射影に渡り、それぞれ 2 つの
    // 消費者に渡る）を表現できない。間の配線が切れても、断片はそれぞれ単独では緑のままだからだ。
    // 先に行継続を畳んでおくことで、固定がこのファイルのインデントではなく対象のシェルの見た目で読める。
    const steps = jobs.analyze.steps;
    const downloadStep = steps.find(
      (step) => step.name === 'Download failed job logs',
    );
    const download = oneLine(downloadStep.run);
    const summary = oneLine(steps.find((step) => step.id === 'summary').run);

    // `gh api` writes a non-2xx body to stdout before exiting non-zero, so the
    // fetch has to stay non-fatal AND say so. `--paginate` rides the same span
    // because this one fetch feeds both projections, so dropping it caps a
    // wide run at page 1. The slurp merge rides it too: `--paginate` prints
    // one document per page while the comment helper reads the file with a
    // single JSON.parse, so a run wider than one page would silently render a
    // comment naming no job without it.
    // The merge alone is not enough: it merges whichever pages arrived, and
    // that partial list is what every consumer — the infra classifier included
    // — reads as the whole run. The receipt therefore gates the promotion:
    // `total_count` has to match the jobs merged before the staged file
    // replaces `run-jobs.json` — and a response carrying no `total_count` at
    // all cannot certify itself either, so `$total != null` is part of the
    // pass condition rather than a skip.
    // `gh api` は 2xx 以外の応答本文を stdout に書いてから非ゼロで終了するので、取得は致命的エラーにせず、
    // かつ失敗した旨を伝えなければならない。`--paginate` も同じ範囲で固定する。この 1 回の取得が両方の射影を
    // まかなうので、これを外すと大きな実行が 1 ページ目で打ち切られる。slurp（jq -s）によるマージも同様:
    // `--paginate` はページごとに 1 つの JSON 文書を出力するが、コメント用ヘルパーはファイルを 1 回の
    // JSON.parse で読むので、マージが無いと 1 ページを超える実行で、どのジョブ名も含まないコメントが黙って描画される。
    // マージだけでは足りない: 届いたページだけをマージするので、その不完全な一覧が、インフラ分類器を含む
    // すべての消費者に「実行の全体」として読まれてしまう。そこで受領確認（receipt）が昇格を制御する:
    // 一時ファイルが `run-jobs.json` を置き換える前に、`total_count` がマージしたジョブ数と一致しなければならない。
    // `total_count` を全く持たない応答も自らを証明できないので、`$total != null` はスキップ条件ではなく合格条件の一部である。
    // 【補足】つまり「全ページ取得 → 件数照合 → 一致したときだけ mv で本番ファイルに昇格」という手順。
    expect(download).toContain(
      'gh api "repos/${REPO}/actions/runs/${WORKFLOW_RUN_ID}/attempts/${RUN_ATTEMPT}/jobs?per_page=100" --paginate | jq -s \'{jobs: [ .[].jobs[]? ]} as $doc | ([.[].total_count] | max) as $total | if $total != null and ($doc.jobs | length) == $total then $doc else error("incomplete job list: merged \\($doc.jobs | length) of \\($total)") end\' > "${jobs_tmp}"; then mv "${jobs_tmp}" "${jobs_json}"',
    );
    // A run whose pages cannot be read at all degrades the way a missing log
    // does: no stale staging file, an empty list, and a warning.
    // ページが全く読めない実行は、ログが無い場合と同じように劣化させる: 古い一時ファイルを残さず、空の一覧にし、警告を出す。
    expect(download).toContain(
      'else rm -f "${jobs_tmp}" printf \'{"jobs":[]}\\n\' > "${jobs_json}" echo "::warning::Could not read the whole job list of run ${WORKFLOW_RUN_ID}; reporting without it" fi',
    );
    // Producer and consumer are separate spellings: a renamed step id or a
    // retyped binding resolves the expression to '', which the summary reads
    // as "the list was short".
    // 生産側と消費側は別々の綴りで書かれている: ステップ ID を変えたり束縛を打ち間違えたりすると式が '' に
    // 解決され、summary ステップはそれを「一覧が欠けていた」と読んでしまう。
    const jobsCompleteRef = '${{ steps.download.outputs.jobs_complete }}';
    expect(steps.find((step) => step.id === 'download')).toBeTruthy();
    expect(steps.find((step) => step.id === 'summary').env.JOBS_COMPLETE).toBe(
      jobsCompleteRef,
    );
    expect(downloadStep.env.RUN_ATTEMPT).toBe(
      '${{ github.event.workflow_run.run_attempt }}',
    );
    // The download step's two projections share this one fetch of the event's
    // jobs. The cancellation classifier fetches jobs too, but through the shared
    // classify-cancelled-run.sh with parameterized run/attempt (#16272), so it
    // does not use this literal; that script's fetch is pinned below instead.
    // download ステップの 2 つの射影は、イベントのジョブ一覧のこの 1 回の取得を共有する。キャンセル分類器も
    // ジョブ一覧を取得するが、run/attempt をパラメータ化した共有スクリプト classify-cancelled-run.sh 経由
    // （#16272）なのでこのリテラルは使わない。そのスクリプトの取得は代わりに下で固定する。
    expect(
      (
        workflow.match(
          /actions\/runs\/\$\{WORKFLOW_RUN_ID\}\/attempts\/\$\{RUN_ATTEMPT\}\/jobs/g,
        ) ?? []
      ).length,
    ).toBe(1);
    // Pin the full fetch (query + --paginate), not a URL fragment: a substring
    // pin would survive dropping ?per_page=100 or --paginate (#16280 R2-4).
    // URL の断片ではなく、取得全体（クエリ + --paginate）を固定する。部分文字列の固定では、?per_page=100 や
    // --paginate を削除しても通ってしまう（#16280 R2-4）。
    const classifierScript = readFileSync(
      '.github/scripts/ci/classify-cancelled-run.sh',
      'utf8',
    );
    expect(classifierScript).toContain(
      'actions/runs/${run_id}/attempts/${attempt}/jobs?per_page=100"',
    );
    expect(classifierScript).toContain('--paginate > "${pages}"');
    // The ids projection is bound to the array the download loop iterates and to
    // the payload the fetch wrote. Swapping it with the TSV projection below
    // hands the reader whole TSV lines so every log download 404s. Renaming
    // the array on one side loses failing-test details while the job/step
    // summary still renders.
    // ID の射影は、ダウンロードのループが反復する配列と、取得が書いたペイロードの両方に結び付いている。
    // 下の TSV 射影と取り違えると、読み手に TSV の行全体が渡り、ログのダウンロードがすべて 404 になる。
    // 片側だけで配列名を変えると、ジョブ/ステップの要約は描画されるのに失敗テストの詳細が失われる。
    expect(download).toContain(
      'job_ids=() while IFS= read -r job_id; do job_ids+=("${job_id}") done < <( jq -r \'.jobs[] | select(.conclusion == "failure" or .conclusion == "cancelled") | .id\' "${jobs_json}" 2>/dev/null )',
    );
    expect(download).toContain(
      'for job_id in ${job_ids[@]+"${job_ids[@]}"}; do',
    );
    // The same bindings for the projection this PR adds, plus the `|| true` that
    // keeps an errored jobs response from aborting the step under `bash -e`
    // before a failure summary is rendered, and the `2>/dev/null` that keeps the
    // resulting jq parse error out of the log.
    // この PR が追加した射影にも同じ束縛を固定する。加えて、エラー応答のジョブ一覧で `bash -e` によりステップが
    // 失敗要約の描画前に中断されないようにする `|| true` と、結果として出る jq のパースエラーをログから
    // 締め出す `2>/dev/null` も固定する。
    // 【補足】failed-jobs.tsv の各行は「ジョブ名<TAB>失敗ステップ名…」の形になる。
    expect(download).toContain(
      'jq -r \'.jobs[] | select(.conclusion == "failure" or .conclusion == "cancelled") | [.name] + [.steps[] | select(.conclusion == "failure" or .conclusion == "cancelled") | .name] | @tsv\' "${jobs_json}" 2>/dev/null > "${RUNNER_TEMP}/failed-jobs.tsv" || true',
    );
    // Keep the TSV job details in the analysis payload. The span ends at the
    // first analysis redirect, so the later comment invocation cannot satisfy it.
    // TSV のジョブ詳細を解析ペイロードに含め続ける。照合範囲は最初の analysis.json へのリダイレクトで終わるので、
    // 後に続くコメント生成の呼び出しがこの条件を代わりに満たしてしまうことはない。
    const analyzeInvocation = summary.match(
      /node "\$\{helper\}" analyze .*?> "\$\{RUNNER_TEMP\}\/analysis\.json"/,
    )?.[0];
    expect(analyzeInvocation, 'the analyze invocation').toContain(
      '--jobs "${RUNNER_TEMP}/failed-jobs.tsv"',
    );
  });

  it('reads the jobs of the event attempt, not the latest attempt', () => {
    // Measured on run 39237270547: attempt 1's jobs carry the host-lock
    // annotation while attempt 2's are green. The supersession guard clears
    // the event when it starts, but the run can move on while this step
    // paginates, so the read itself must name the event's attempt.
    // 実行 39237270547 で計測: 試行 1 のジョブはホストロックのアノテーションを持ち、試行 2 のジョブは緑。
    // 置き換えガードは開始時点でイベントを通過させるが、このステップがページ送りしている間に実行が先へ
    // 進むことがあるので、読み取り自体がイベントの試行番号を名指ししなければならない
    // （「最新の試行」を返す API を使うと、緑の試行のジョブを読んでしまう）。
    const step = jobs.analyze.steps.find(
      (candidate) => candidate.name === 'Download failed job logs',
    );
    const tmp = mkdtempSync(join(tmpdir(), 'java-ci-download-'));
    try {
      writeFileSync(
        join(tmp, 'gh'),
        `#!/usr/bin/env bash
printf '%s\\n' "$@" > "\${RUNNER_TEMP}/jobs-args"
printf '%s\\n' '{"jobs":[]}'
`,
      );
      chmodSync(join(tmp, 'gh'), 0o755);
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${tmp}:${process.env.PATH}`,
          RUNNER_TEMP: tmp,
          REPO: 'QwenLM/qwen-code',
          WORKFLOW_RUN_ID: '39237270547',
          RUN_ATTEMPT: '1',
          GITHUB_OUTPUT: join(tmp, 'output'),
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(tmp, 'jobs-args'), 'utf8')).toContain(
        'attempts/1/jobs',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses a job list it cannot certify complete', () => {
    // Page 1 arrives and page 2 fails, so `gh api` exits non-zero — but jq has
    // already merged the page it got, and that truncated list reads exactly
    // like a whole run to the projections below and to the infra classifier
    // built on the same file. Spawned without pipefail on purpose: the
    // receipt, not the pipeline status, is what has to reject it.
    // 1 ページ目が届き 2 ページ目が失敗すると `gh api` は非ゼロで終了するが、jq は届いたページを既にマージしており、
    // その途中で切れた一覧は、下の射影や同じファイルに基づくインフラ分類器にとって実行全体とまったく同じに見える。
    // あえて pipefail なしで起動する: パイプラインの終了ステータスではなく、受領確認（件数照合）こそがそれを
    // 拒否しなければならないから。
    const step = jobs.analyze.steps.find(
      (candidate) => candidate.name === 'Download failed job logs',
    );
    const page = (ids) => ({
      total_count: 2,
      jobs: ids.map((id) => ({
        id,
        name: `java-${id}`,
        conclusion: 'failure',
        steps: [],
      })),
    });
    // 【補足】pages（各ページの応答本文と、その後に失敗させるか）を順に出力する偽 gh を作り、download ステップを実行する。
    // 戻り値: 最終的な run-jobs.json のジョブ一覧、一時ファイルが残ったか、jobs_complete 出力の値。
    const runPages = (pages) => {
      const tmp = mkdtempSync(join(tmpdir(), 'java-ci-pages-'));
      try {
        writeFileSync(
          join(tmp, 'gh'),
          `${[
            '#!/usr/bin/env bash',
            // The log downloads that follow this fetch are a separate call;
            // only the jobs listing is under test here.
            // この取得の後に続くログのダウンロードは別の呼び出し。ここでテストしているのはジョブ一覧だけ。
            '[[ "$*" == *"/logs"* ]] && exit 0',
            ...pages.flatMap((entry) => [
              `printf '%s\\n' '${JSON.stringify(entry.body)}'`,
              ...(entry.fail
                ? [`printf '%s\\n' '{"message":"rate limited"}'`, 'exit 1']
                : []),
            ]),
          ].join('\n')}\n`,
        );
        chmodSync(join(tmp, 'gh'), 0o755);
        const result = spawnSync('bash', ['-e', '-c', step.run], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${tmp}:${process.env.PATH}`,
            RUNNER_TEMP: tmp,
            REPO: 'QwenLM/qwen-code',
            WORKFLOW_RUN_ID: '39045740099',
            RUN_ATTEMPT: '1',
            GH_TOKEN: 'fake',
            GITHUB_OUTPUT: join(tmp, 'output'),
          },
        });
        expect(result.status, result.stderr).toBe(0);
        return {
          stdout: result.stdout,
          jobs: JSON.parse(readFileSync(join(tmp, 'run-jobs.json'), 'utf8'))
            .jobs,
          staged: existsSync(join(tmp, 'run-jobs.json.tmp')),
          complete: /jobs_complete=(\w+)/.exec(
            readFileSync(join(tmp, 'output'), 'utf8'),
          )?.[1],
        };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };

    const truncated = runPages([
      { body: page([9001]) },
      { body: page([]), fail: true },
    ]);
    expect(truncated.jobs).toEqual([]);
    expect(truncated.staged).toBe(false);
    expect(truncated.complete).toBe('false');
    expect(truncated.stdout).toContain(
      '::warning::Could not read the whole job list of run',
    );

    // A response carrying no `total_count` at all cannot be certified
    // complete either — this is the input on which a pass condition written
    // `$total == null or …` would publish page 1 as the whole run.
    // `total_count` を全く持たない応答も完全とは証明できない。合格条件を `$total == null or …` と書いていたら、
    // まさにこの入力で 1 ページ目を実行全体として公開してしまう。
    const noReceipt = runPages([
      { body: { jobs: page([9001]).jobs } },
      { body: { jobs: [] }, fail: true },
    ]);
    expect(noReceipt.jobs).toEqual([]);
    expect(noReceipt.staged).toBe(false);
    expect(noReceipt.complete).toBe('false');

    // gh can also exit 0 with fewer jobs than it declares; the pipeline status
    // cannot see that, so the receipt is the only guard that does.
    // gh が、宣言した件数より少ないジョブで終了コード 0 を返すこともある。パイプラインの終了ステータスでは
    // それを検出できないので、受領確認だけがそれを防ぐ唯一のガードになる。
    const shortButClean = runPages([{ body: page([9001]) }]);
    expect(shortButClean.jobs).toEqual([]);
    expect(shortButClean.complete).toBe('false');

    // Positive control: every page arrives, and the merged list — including
    // the failure that only page 2 carries — is promoted as a whole.
    // 陽性対照（positive control）: 全ページが届けば、マージした一覧（2 ページ目にしか無い失敗も含む）が
    // まるごと昇格される。
    const complete = runPages([{ body: page([9001]) }, { body: page([9101]) }]);
    expect(complete.jobs.map((job) => job.id)).toEqual([9001, 9101]);
    expect(complete.staged).toBe(false);
    expect(complete.complete).toBe('true');
    expect(complete.stdout).not.toContain('::warning::');
  });

  it('passes --allow-escape-sequences so gh does not refuse the colourised logs', () => {
    // gh >= 2.97.0 (GHSA-3m3g-3wcr-px46) refuses to print a raw response
    // carrying terminal escape sequences unless the flag opts out, and the
    // colourised vitest/pytest logs always carry them: without the flag
    // every download fails deterministically — a retry would hit the
    // identical refusal — so analyze finds no tests for the comment renderer
    // and the summary degrades to job/step names. The analyzer strips ANSI, so
    // the escapes never reach an issue body.
    // gh 2.97.0 以降（GHSA-3m3g-3wcr-px46）は、端末のエスケープシーケンスを含む生の応答の出力を、このフラグで
    // 明示的に許可しない限り拒否する。vitest/pytest のカラー付きログは必ずそれを含むので、フラグが無いと
    // すべてのダウンロードが決定的に失敗する（再試行しても同じ拒否に当たる）。その結果 analyze はコメント用に
    // テストを 1 つも見つけられず、要約はジョブ/ステップ名だけに劣化する。解析側で ANSI を除去するので、
    // エスケープシーケンスが Issue 本文に届くことはない。
    const download = oneLine(
      jobs.analyze.steps.find(
        (step) => step.name === 'Download failed job logs',
      ).run,
    );
    expect(download).toContain(
      'if ! gh api "repos/${REPO}/actions/jobs/${job_id}/logs" --allow-escape-sequences > "${log_dir}/${job_id}.log"; then',
    );
    // The warn-and-drop fallback is unchanged: a log that still fails only
    // costs precision, never the issue.
    // 「警告して捨てる」フォールバックは変わらない: それでも失敗するログは精度を損なうだけで、Issue 自体は失わない。
    expect(download).toContain(
      'echo "::warning::Could not download the log of job ${job_id}" rm -f "${log_dir}/${job_id}.log"',
    );
  });

  it('uses a random heredoc delimiter for the multiline body output', () => {
    // A constant delimiter lets failure-summary text end the heredoc early
    // and inject fresh GITHUB_OUTPUT keys.
    // 固定の区切り文字だと、失敗要約のテキスト（ログ由来で外部から制御されうる）がヒアドキュメントを途中で終わらせ、
    // 新しい GITHUB_OUTPUT のキーを注入できてしまう。
    // 【補足】GITHUB_OUTPUT に複数行の値を書くには `name<<区切り … 区切り` の形式を使う。区切りを毎回ランダムに
    // することで、本文中に同じ文字列が現れて出力が改ざんされる攻撃（出力インジェクション）を防ぐ。
    expect(workflow).toContain('openssl rand -hex 16');
    expect(workflow).toContain('echo "body<<${delim}"');
    expect(workflow).toContain('echo "${delim}"');
    expect(workflow).not.toContain('body<<QWEN_MAIN_CI_FAILURE_BODY\n');
  });

  describe('infrastructure-only failures', () => {
    // 2026-10-06: both ubuntu legs of an SDK Java push run were assigned to
    // one ECS pool whose runners lost the server before executing a single
    // step, and the watcher minted one autofix issue per commit for it
    // (#13510, #13511) — work no code change could resolve. The PR scan has
    // auto-rerun this annotation class for months (qwen-autofix.md#af-076);
    // this lane now does the same for main runs — once, because the rerun's
    // own completion re-enters this workflow at attempt 2 and files then if
    // the break persists (a merged PR's rerun is suppressed as a stale
    // pre-merge head).
    // 2026-10-06: SDK Java の push 実行の ubuntu レーン 2 本が、1 ステップも実行しないうちにランナーが
    // サーバーとの接続を失う ECS プールに割り当てられ、監視側はコミットごとに autofix 用 Issue を 1 件ずつ
    // 作った（#13510, #13511）。どんなコード変更でも解決できない作業だった。PR スキャン側はこの種の
    // アノテーションを何か月も前から自動再実行していた（qwen-autofix.md#af-076）。このレーンも今は main の
    // 実行で同じことをする。再実行は 1 回だけ: 再実行自体の完了が試行 2 としてこのワークフローに再び入り、
    // 障害が続いていればそこで起票するため（マージ済み PR の再実行は、古いマージ前 head として抑止される）。
    // 【補足】infra ステップが INFRA_FAILURE_SIGNATURES（正規表現）で失敗ジョブのアノテーションを照合し、
    // すべてがインフラ起因なら infra_only=true を出力する。それを受けて rerun_infra ジョブが失敗ジョブを再実行する。
    const infraStep = jobs.analyze.steps.find((step) => step.id === 'infra');
    const rerunJob = jobs.rerun_infra;
    const infraScript = oneLine(infraStep.run);

    it('publishes an infra_only verdict from a dedicated analyze step', () => {
      expect(jobs.analyze.outputs.infra_only).toBe(
        '${{ steps.infra.outputs.infra_only }}',
      );
      expect(infraStep.env.RUN_ATTEMPT).toBe(
        '${{ github.event.workflow_run.run_attempt }}',
      );
      // The verdict feeds the rerun job's gate; a missing or renamed output
      // leaves the rerun unreachable and this wiring green only by accident.
      // 判定結果は再実行ジョブのゲートに渡る。出力が無い・名前が変わると再実行に到達できなくなり、
      // この配線は偶然緑のままになってしまう。
      expect(String(rerunJob.if)).toContain(
        "needs.analyze.outputs.infra_only == 'true'",
      );
      // The rerun holds actions: write while infra_only is classified from
      // check-run annotation text — text a fork's own steps print — so it is
      // gated to the destinations that file (main runs and merged PRs). An
      // open PR's infra death is left for its author to retrigger, and the
      // classifier's output never reaches the write token on an untrusted
      // run.
      // 再実行ジョブは actions: write 権限を持つ一方、infra_only はチェックランのアノテーション文字列
      // （フォークのステップ自身が出力できる文字列）から分類される。そのため、起票対象の送り先（main の実行と
      // マージ済み PR）に限定している。開いている PR のインフラ障害は作者が再トリガーするのに任せ、
      // 信頼できない実行では分類器の出力が書き込み用トークンに届くことはない。
      // 【補足】これはセキュリティ上の境界: 外部コントリビューターが偽のアノテーションを出して再実行を誘発できないようにする。
      expect(String(rerunJob.if)).toContain(
        "needs.analyze.outputs.file_issue == 'true'",
      );
      // A provisional report is for a head main already replaced: the rerun
      // would spend pool capacity on it and could not re-enter here.
      // 暫定報告は main が既に置き換えた head についてのもの。再実行してもランナープールの容量を浪費するだけで、
      // ここに再び入ってくることもできない。
      expect(String(rerunJob.if)).toContain(
        "needs.analyze.outputs.provisional != 'true'",
      );
    });

    it('uses the same signature list as the PR-scan rerun of qwen-autofix.yml', () => {
      // Two lanes classify the same failure class; a signature added on one
      // side only splits the fleet's behavior. The equality pin — not a
      // shared constant, which workflow YAML cannot express — is what keeps
      // them in lockstep.
      // 2 つのレーンが同じ種類の失敗を分類している。シグネチャを片側だけに追加すると、全体の振る舞いが
      // 分裂する。両者を足並み揃えて保つのは、この等値の固定である（ワークフロー YAML では共有定数を表現できない）。
      const autofix = parse(
        readFileSync('.github/workflows/qwen-autofix.yml', 'utf8'),
      );
      expect(infraStep.env.INFRA_FAILURE_SIGNATURES).toBe(
        autofix.env.INFRA_FAILURE_SIGNATURES,
      );
      expect(infraStep.env.INFRA_FAILURE_SIGNATURES).toContain(
        'lost communication with the server',
      );
      // A per-host lock starvation (#14550) is the same class: the annotation
      // names a lock budget, not an assertion.
      // ホスト単位のロック枯渇（#14550）も同じ種類: アノテーションが示すのはロックの待ち時間予算であって、
      // テストのアサーションではない。
      expect(infraStep.env.INFRA_FAILURE_SIGNATURES).toContain(
        'lock not acquired within',
      );
    });

    it('reruns on a host load refusal but files on a deterministic configuration error', () => {
      // A refusal is the one failure whose whole purpose is "re-run me": a
      // re-run can land the job on another host, so both classifiers must see
      // it as infrastructure. A mistyped threshold is the opposite — the
      // repository variable cannot change between attempts, so a re-run fails
      // identically and this workflow must file the record instead. These are
      // the strings the gate actually emits; its own suite pins the breach
      // against both lists.
      // 「拒否」は、その目的自体が「再実行してくれ」である唯一の失敗: 再実行すればジョブが別のホストに
      // 割り当てられうるので、両方の分類器がそれをインフラ起因と見なさなければならない。しきい値の打ち間違いは
      // その逆で、リポジトリ変数は試行の間に変わらないので再実行しても同じように失敗する。だからこのワークフローは
      // 代わりに記録を起票しなければならない。ここに並べたのはゲートが実際に出力する文字列で、ゲート自身の
      // テストスイートが「超過（breach）」の文字列を両方のリストに対して固定している。
      const breach =
        '::error::Host load gate breached on ecs-qwen-hk1-4: five-minute load 145.00 on 64 CPUs';
      expect(
        new RegExp(infraStep.env.INFRA_FAILURE_SIGNATURES, 'i').test(breach),
        breach,
      ).toBe(true);
      for (const annotation of [
        "::error::HOST_LOAD_MAX_RATIO must be a positive number or 'off', got '0'",
        "::error::HOST_LOAD_MAX_WAIT_TRIES must be a positive integer, got '0'",
        "::error::HOST_LOAD_WAIT_SECONDS must be a positive integer, got 'many'",
      ]) {
        expect(
          new RegExp(infraStep.env.INFRA_FAILURE_SIGNATURES, 'i').test(
            annotation,
          ),
          annotation,
        ).toBe(false);
      }
      // The equality pin above still holds: qwen-autofix keeps the same rerun
      // class and routes these three through its own CONFIG_FAILURE_SIGNATURES
      // (no rerun, no agent round, PR skipped for a human).
      // 上の等値の固定は引き続き成り立つ: qwen-autofix も同じ再実行の分類を保ち、これら 3 つは自前の
      // CONFIG_FAILURE_SIGNATURES 経由で扱う（再実行なし、エージェントによる修正ラウンドなし、PR は人間に任せてスキップ）。
      const autofix = parse(
        readFileSync('.github/workflows/qwen-autofix.yml', 'utf8'),
      );
      expect(autofix.env.CONFIG_FAILURE_SIGNATURES).toContain(
        'HOST_LOAD_MAX_RATIO must be a positive number',
      );
      expect(autofix.env.INFRA_FAILURE_SIGNATURES).not.toContain(
        'HOST_LOAD_MAX_RATIO must be a positive number',
      );
    });

    it('reruns on a disk floor refusal but files on its own malformed floor', () => {
      // The disk floor gate is the same "re-run me" class as the host load
      // gate, and it was missing from both lists while its sibling was
      // present. Measured 2026-11-12: /tmp on the host behind
      // ecs-qwen-hz3-10/hz3-12 held 10,3xx free inodes against a 100,000
      // floor, so `web-shell E2E Smoke (shard 1/2)` failed at the gate on
      // two PRs (#17022, #17011) before installing anything — every step
      // after it skipped. A re-run lands on a host with headroom; an agent
      // round cannot fix another machine's inode count.
      //
      // The inode arm is the one that reads as a code failure: the volume
      // still reports 105 GiB free at 15% used, so neither `ENOSPC` nor
      // `No space left on device` appears anywhere in the annotation.
      // ディスク下限ゲートは、ホスト負荷ゲートと同じ「再実行してくれ」の種類なのに、兄弟が載っている両リストから
      // 漏れていた。2026-11-12 の計測: ecs-qwen-hz3-10/hz3-12 の背後のホストの /tmp は、下限 100,000 に対して
      // 空き inode が 10,3xx しかなく、`web-shell E2E Smoke (shard 1/2)` は 2 つの PR（#17022, #17011）で
      // 何もインストールする前にゲートで失敗し、以降のステップはすべてスキップされた。再実行すれば余裕のある
      // ホストに割り当てられるが、エージェントの修正ラウンドで他のマシンの inode 数は直せない。
      //
      // inode の枝は「コードの失敗」に見えてしまう方: ボリュームは使用率 15% で 105 GiB の空きを報告しているので、
      // アノテーションのどこにも `ENOSPC` も `No space left on device` も現れない。
      for (const breach of [
        '::error::Disk floor breached on ecs-qwen-hz3-12: /tmp has 10300 free inodes, below the 100000 floor. Failing before the heavy step instead of dying on ENOSPC mid-run — re-run the job to land on a host with headroom.',
        '::error::Disk floor breached on ecs-qwen-hz3-10: /tmp has 1048576 KiB free, below the 2097152 KiB floor. Failing before the heavy step instead of dying on ENOSPC mid-run — re-run the job to land on a host with headroom.',
        '::error::Disk floor breached on ecs-qwen-hk1-4: /data is 95% used, at or above the 94% ceiling.',
      ]) {
        expect(
          new RegExp(infraStep.env.INFRA_FAILURE_SIGNATURES, 'i').test(breach),
          breach,
        ).toBe(true);
      }
      // A malformed floor is the opposite: the repository variable cannot
      // change between attempts, so a re-run fails identically and the
      // record belongs in an issue. These are check-disk-floor.sh's own
      // messages, and none may contain the breach phrase.
      // 下限値の書式誤りはその逆: リポジトリ変数は試行の間に変わらないので再実行しても同じように失敗し、
      // 記録は Issue にすべきもの。これらは check-disk-floor.sh 自身のメッセージで、どれも「breach」の
      // 文言を含んではならない。
      const autofix = parse(
        readFileSync('.github/workflows/qwen-autofix.yml', 'utf8'),
      );
      for (const annotation of [
        '::error::DISK_FLOOR_MIN_FREE_KB must be a non-negative integer of at most 18 digits',
        '::error::DISK_FLOOR_MIN_FREE_INODES must be a non-negative integer of at most 18 digits',
        '::error::DISK_FLOOR_MAX_USED_PCT must be a percentage between 1 and 100',
      ]) {
        expect(
          new RegExp(infraStep.env.INFRA_FAILURE_SIGNATURES, 'i').test(
            annotation,
          ),
          annotation,
        ).toBe(false);
        expect(
          new RegExp(autofix.env.CONFIG_FAILURE_SIGNATURES, 'i').test(
            annotation,
          ),
          annotation,
        ).toBe(true);
      }
    });

    it('recognises the CI configuration errors as infrastructure', () => {
      // A mistyped repository variable fails before any suite runs. Both
      // classifiers must see it as infrastructure, or a variable typo files a
      // code-failure issue and sends autofix after the wrong thing. The lanes
      // script also reports ordinary runtime failures, so this checks the
      // configuration-error shape — an all-caps variable name followed by
      // "must be" — and reads the wording from the script, so a reworded
      // message reddens here instead of silently leaving both workflows with a
      // signature no run can emit.
      // リポジトリ変数の打ち間違いは、どのスイートも走る前に失敗する。両方の分類器がそれをインフラ起因と
      // 見なさなければならず、そうでないと変数の打ち間違いが「コードの失敗」Issue として起票され、autofix が
      // 見当違いのものを追いかける。レーンのスクリプトは通常の実行時失敗も報告するので、ここでは設定エラーの形
      // （全大文字の変数名の後に "must be" が続く）を確認し、文言はスクリプトから読み取る。そうすれば文言が
      // 変わったときにここが赤くなり、両ワークフローが「どの実行も出さないシグネチャ」を黙って持ち続けることはない。
      const annotations = emittedErrorAnnotations(
        readFileSync('.github/scripts/ci/run-unit-test-lanes.sh', 'utf8'),
      ).filter((annotation) => /^[A-Z][A-Z0-9_]+ must be\b/.test(annotation));
      expect(annotations.length).toBeGreaterThanOrEqual(1);
      for (const annotation of annotations) {
        expect(
          new RegExp(infraStep.env.INFRA_FAILURE_SIGNATURES, 'i').test(
            annotation,
          ),
          annotation,
        ).toBe(true);
      }
    });

    it('recognises the built-tree handoff expiring as infrastructure', () => {
      // #16927: the artifact fetch can expire at its 15-minute cap, so the job
      // reddens the required check having executed no test at all, and on main
      // the unclassified annotation files a code-failure issue for a commit
      // that never ran. That is infrastructure by the same rule as a lost
      // runner — it clears when the re-run lands elsewhere. What makes the
      // transfer stall is OPEN: #16927's 09:26:51Z measurements retract the
      // earlier proxy theory (the download redirects to
      // `productionresultssa<N>.blob.core.windows.net`; direct and proxied
      // transfers both swung between ~2.3 MB/s and near-stall; `hk5`, which has
      // no proxy at all, also fell to 451 KB/s), so this classifies the failure
      // without diagnosing it, and a fix belongs to its own change.
      //
      // The wording of the annotation was captured from job 131012882515; the
      // step names come from ci.yml, so a rename there reddens here instead of
      // leaving the signature anchored to a name no run reports. The length pin
      // is the fail-closed half: an empty derivation would make the loop below
      // assert nothing at all.
      // #16927: 成果物（artifact）の取得は 15 分の上限で時間切れになることがあり、その場合ジョブはテストを 1 つも
      // 実行しないまま必須チェックを赤くし、main では分類されないアノテーションのせいで、実行すらされなかった
      // コミットについて「コードの失敗」Issue が起票される。これは失われたランナーと同じ規則でインフラ起因であり、
      // 再実行が別の場所に割り当てられれば解消する。転送が停滞する原因は未解明（OPEN）: #16927 の 09:26:51Z の
      // 計測は以前のプロキシ説を撤回している（ダウンロードは `productionresultssa<N>.blob.core.windows.net` に
      // リダイレクトされ、直接転送もプロキシ経由も ~2.3 MB/s とほぼ停止の間を揺れ、プロキシの無い `hk5` も
      // 451 KB/s まで落ちた）。よってここでは原因を診断せずに失敗を分類するだけで、修正は別の変更で行う。
      //
      // アノテーションの文言はジョブ 131012882515 から採取した。ステップ名は ci.yml から取るので、そちらで
      // 名前を変えるとここが赤くなり、どの実行も報告しない名前にシグネチャが固定されたままにはならない。
      // 件数の固定は「閉じる側に倒す（fail closed）」半分: 導出結果が空だと、下のループは何も検証しなくなる。
      expect(handoffSteps, 'built-tree handoff steps missing').toHaveLength(2);
      const retryStep = handoffSteps.find((step) => /^Retry\b/i.test(step));
      expect(retryStep, 'no retry step among the handoff steps').toBeTruthy();
      // Only the retry is admitted. The first download runs with
      // `continue-on-error: true`, so its timeout cannot end the job and its
      // annotation survives on the check run even when the retry recovers.
      // 許可するのは再試行（Retry）ステップだけ。最初のダウンロードは `continue-on-error: true` で実行されるので、
      // そのタイムアウトでジョブは終わらず、再試行で回復した場合でもそのアノテーションはチェックランに残る。
      expect(
        new RegExp(infraStep.env.INFRA_FAILURE_SIGNATURES, 'i').test(
          `The action '${retryStep}' has timed out after 15 minutes.`,
        ),
        retryStep,
      ).toBe(true);
    });

    it('files a recovered first download instead of calling the run infrastructure', () => {
      // The retry-only narrowing, as a blob: check run 131031419699 reports
      // both handoff steps `success`, and its nine annotations are six
      // AssertionErrors, one `Process completed with exit code 1.`, one warning
      // about a 502 while creating the deflake issue, and one stale `Download
      // the built tree` timeout from the attempt the retry recovered. The base
      // list carried no handoff branch at all, so that blob matched none of its
      // signatures and was never infrastructure there — and on that event this
      // workflow did not run: the run is a pull request, which its `analyze`
      // gate excludes, so nothing was filed or suppressed. Two annotation lines
      // stand in for the blob; the run must stay a code failure, which here is
      // "does not match" — this workflow files instead of rerunning.
      // Derived, not typed: renaming the first download's step in ci.yml has
      // to move this blob with it, or the case would keep asserting a name no
      // run reports.
      // 再試行だけに絞り込んだことを、アノテーションの塊（blob）で確認する: チェックラン 131031419699 は両方の
      // 受け渡しステップを `success` と報告しており、その 9 件のアノテーションは AssertionError 6 件、
      // `Process completed with exit code 1.` 1 件、deflake Issue 作成時の 502 についての警告 1 件、そして
      // 再試行が回復した試行で出た古い `Download the built tree` のタイムアウト 1 件だった。ベースのリストには
      // 受け渡しの分岐が全く無かったので、その塊はどのシグネチャにも一致せず、そこでインフラ扱いされることは
      // なかった。しかもそのイベントではこのワークフローは動いていない（実行は PR で、`analyze` ゲートが除外する
      // ため、何も起票も抑止もされなかった）。ここでは 2 行のアノテーションで塊を代表させる。実行は「コードの
      // 失敗」のままでなければならず、ここではそれが「一致しない」= このワークフローは再実行ではなく起票する、を意味する。
      // 手打ちではなく導出: ci.yml で最初のダウンロードのステップ名を変えたら、この塊も一緒に変わらなければならない。
      // そうでないと、どの実行も報告しない名前を検証し続けることになる。
      const firstDownloadStep = handoffSteps.find(
        (step) => !/^Retry\b/i.test(step),
      );
      expect(
        firstDownloadStep,
        'no first-download step in ci.yml',
      ).toBeTruthy();
      const blob = [
        `The action '${firstDownloadStep}' has timed out after 15 minutes.`,
        "The action 'Run tests and generate reports' has timed out after 15 minutes.",
      ].join('\n');
      expect(
        new RegExp(infraStep.env.INFRA_FAILURE_SIGNATURES, 'i').test(blob),
      ).toBe(false);
    });

    it('does not let the handoff signature swallow a hung test or install step', () => {
      // The signature is anchored to the retry's step name, not to
      // 'has timed out after'. Widening it to the bare phrase would reclassify
      // every step timeout as infrastructure: a test that genuinely hangs
      // would be re-run instead of reported, and on a PR autofix would chase a
      // rerun that can never go green. These must stay code failures.
      // シグネチャは 'has timed out after' という文言ではなく、再試行ステップの名前に固定されている。素の文言に
      // 広げると、あらゆるステップのタイムアウトがインフラ扱いに再分類される: 本当にハングしているテストが
      // 報告されずに再実行され、PR では autofix が決して緑にならない再実行を追いかける。以下は「コードの失敗」の
      // ままでなければならない。
      for (const annotation of [
        "The action 'Run tests and generate reports' has timed out after 45 minutes.",
        "The action 'Run required no-AK integration gate' has timed out after 20 minutes.",
        "The action 'Run web-shell browser smoke' has timed out after 30 minutes.",
        "The action 'Install Dependencies' has timed out after 30 minutes.",
        'Error: The operation was canceled.',
      ]) {
        expect(
          new RegExp(infraStep.env.INFRA_FAILURE_SIGNATURES, 'i').test(
            annotation,
          ),
          annotation,
        ).toBe(false);
      }
    });

    it('classifies per failed job and only when EVERY one is infrastructure', () => {
      // The annotation read is per check-run id taken from the jobs payload's
      // own check_run_url, and the match is the same grep the PR scan uses.
      // アノテーションはジョブ一覧ペイロード自身の check_run_url から取った check-run ID ごとに読み、照合には
      // PR スキャンと同じ grep を使う。
      // 【補足】jq 式は「失敗ジョブのうち、集約・報告用ステップ（Report the tier result 等）だけが失敗した
      // ジョブを除外」し、残りの「ジョブ ID<TAB>check-run ID」を出力する。集約ジョブは下位ジョブの失敗を
      // 伝えるだけで、それ自体はインフラ注記を持たないため、数に入れると判定を誤る。
      expect(infraScript).toContain(
        'jq -r \'.jobs[] | select(.conclusion == "failure") | select(([(.steps // [])[] | select(.conclusion == "failure") | .name] | map(select(. == "Report the tier result" or . == "Require every macOS test group to pass" or . == "Require the build and every Linux test shard to pass")) | length) == 0) | [(.id | tostring), ((.check_run_url // "") | split("/")[-1])] | @tsv\'',
      );
      // The literal above is only correct while it matches ci.yml's step name.
      // 上のリテラルが正しいのは、ci.yml のステップ名と一致している間だけ。
      expect(linuxAggregateStep, 'test_ubuntu gate step missing').toBeTruthy();
      expect(infraScript).toContain(linuxAggregateStep);
      expect(infraScript).toContain(
        'gh api --paginate "repos/${REPO}/check-runs/${check_run_id}/annotations"',
      );
      expect(infraScript).toContain(
        'grep -qiE "${INFRA_FAILURE_SIGNATURES}" <<< "${annotations}"',
      );
      // A mixed run — one real test failure beside one dead runner — must
      // still file: only a unanimous vote suppresses the issue.
      // 混在した実行（本物のテスト失敗 1 件と、死んだランナー 1 件）は起票しなければならない。Issue を抑止できる
      // のは全会一致（全失敗ジョブがインフラ起因）の場合だけ。
      expect(infraScript).toContain(
        '[[ "${total}" -gt 0 && "${infra}" -eq "${total}" ]]',
      );
    });

    it('fails closed: later attempts, empty failure lists, and unreadable annotations all file', () => {
      // The attempt guard is what stops a rerun loop: on main a persistent
      // break re-fails at attempt 2 and files then. Negate it and the pin
      // below goes red.
      // 試行番号ガードが再実行の無限ループを止める: main で障害が続けば試行 2 で再び失敗し、そこで起票する。
      // ガードを否定すると下の固定が赤くなる。
      expect(infraScript).toContain('if [[ "${RUN_ATTEMPT}" == \'1\' ]]; then');
      // Without the count guard an empty failure set is vacuously "all
      // infrastructure" and a run whose job list could not be fetched would
      // never be reported.
      // 件数ガードが無いと、空の失敗集合は空虚に（vacuously）「すべてインフラ起因」となり、ジョブ一覧を
      // 取得できなかった実行は決して報告されなくなる。
      expect(infraScript).toContain('"${total}" -gt 0');
      // The default is filing: the flag flips only inside the guarded block.
      // 既定は起票: フラグが反転するのはガードされたブロックの中だけ。
      expect(infraScript).toContain('infra_only=false');
      // An errored annotations fetch must degrade to "not infrastructure",
      // never abort the step or fabricate a match.
      // アノテーション取得がエラーになったら「インフラ起因ではない」に劣化させる。ステップを中断したり、
      // 一致を捏造したりしてはならない。
      expect(infraScript).toContain(
        '--jq \'[.[].message] | join("\\n")\' 2>/dev/null || true',
      );
    });

    // The gate workflow's reporter job is always() and fails with only the
    // tier-result error — no infrastructure signature — so without the
    // exclusion pinned above every Managed Agent gate lane failure counted
    // as an unclassified job and an infra-killed lane filed an issue instead
    // of rerunning. These cases run the step body against fixture job lists.
    // ゲートワークフローの報告ジョブは always() で、階層結果のエラー（インフラのシグネチャを含まない）だけで
    // 失敗する。そのため上で固定した除外が無いと、Managed Agent gate のレーン失敗はすべて「分類されない
    // ジョブ」として数えられ、インフラで落ちたレーンが再実行されずに Issue として起票されていた。
    // 以下のケースは、フィクスチャのジョブ一覧に対して infra ステップ本体を実行する。
    // 【補足】failedJob = 失敗ジョブ 1 件、reporterJob = 「Report the tier result」ステップだけが失敗した報告ジョブ。
    const failedJob = (id, checkId, steps) => ({
      id,
      conclusion: 'failure',
      check_run_url: `https://api.github.com/repos/QwenLM/qwen-code/check-runs/${checkId}`,
      steps,
    });
    const REPORTER_STEP = 'Report the tier result';
    const reporterJob = (id, checkId) =>
      failedJob(id, checkId, [
        { name: 'Set up job', conclusion: 'success' },
        { name: REPORTER_STEP, conclusion: 'failure' },
        { name: 'Complete job', conclusion: 'success' },
      ]);
    // 【補足】classify(jobs, annotations): run-jobs.json に jobs を書き、check-run ID ごとのアノテーション
    // （annotations の {ID: メッセージ}）を返す偽 gh を用意して infra ステップを実行し、GITHUB_OUTPUT の内容
    // （infra_only=true/false）を返す。
    const classify = (jobs, annotations) => {
      const tmp = mkdtempSync(join(tmpdir(), 'infra-classify-'));
      try {
        const bin = join(tmp, 'bin');
        mkdirSync(bin);
        writeFileSync(
          join(bin, 'gh'),
          [
            '#!/usr/bin/env bash',
            'id="$(printf \'%s \' "$@" | grep -oE \'check-runs/[0-9]+\' | cut -d/ -f2)"',
            'cat "${ANN_DIR}/${id}.txt" 2>/dev/null || true',
          ].join('\n'),
        );
        chmodSync(join(bin, 'gh'), 0o755);
        const annDir = join(tmp, 'annotations');
        mkdirSync(annDir);
        for (const [id, message] of Object.entries(annotations)) {
          writeFileSync(join(annDir, `${id}.txt`), message);
        }
        writeFileSync(join(tmp, 'run-jobs.json'), JSON.stringify({ jobs }));
        const output = join(tmp, 'output');
        writeFileSync(output, '');
        // Bash 3.2 misparses apostrophes in process-substitution comments.
        // Bash 3.2（macOS 標準）はプロセス置換内のコメントにあるアポストロフィを誤って解釈する。
        // 【補足】そのため実行前に行頭が # のコメント行を正規表現で取り除いている。
        const result = spawnSync(
          'bash',
          ['-c', infraStep.run.replace(/^\s*#.*$/gm, '')],
          {
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              RUNNER_TEMP: tmp,
              RUN_ATTEMPT: '1',
              REPO: 'QwenLM/qwen-code',
              GH_TOKEN: 'fake',
              INFRA_FAILURE_SIGNATURES: infraStep.env.INFRA_FAILURE_SIGNATURES,
              ANN_DIR: annDir,
              GITHUB_OUTPUT: output,
            },
            encoding: 'utf8',
          },
        );
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(output, 'utf8');
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };

    it('reruns when the only unannotated failure is the gate reporter', () => {
      // This PR's run 38936748280: the lane died with its runner while the
      // reporter failed with the tier-result error — infra, once the
      // derivative reporter is out of the tally.
      // この PR の実行 38936748280: レーンはランナーとともに死に、報告ジョブは階層結果のエラーで失敗した。
      // 派生的な報告ジョブを集計から外せば、インフラ起因と判定できる。
      const out = classify(
        [
          failedJob(1001, 9001, [
            { name: 'Run Managed Agent tests', conclusion: 'failure' },
          ]),
          reporterJob(1002, 9002),
        ],
        {
          9001: 'lost communication with the server',
          9002: 'Process completed with exit code 1.\nThe fast tier cancelled.',
        },
      );
      expect(out).toContain('infra_only=true');
    });

    it('still reruns when every failed job carries an infra annotation', () => {
      const out = classify(
        [
          failedJob(1001, 9001, [
            { name: 'Run Managed Agent tests', conclusion: 'failure' },
          ]),
        ],
        { 9001: 'No space left on device' },
      );
      expect(out).toContain('infra_only=true');
    });

    // 【補足】macOS / Linux の集約ゲートジョブが失敗している場合、集約は除外し、その背後のシャード（実テスト）の
    // アノテーションで判定すること。シャードがディスク不足なら true、アサーション失敗なら false。
    it.each(
      [
        ['macOS', 'Require every macOS test group to pass'],
        ['Linux', linuxAggregateStep],
      ].flatMap(([lane, gate]) => [
        [lane, gate, 'No space left on device', 'true'],
        [lane, gate, 'AssertionError: expected the daemon to answer', 'false'],
      ]),
    )(
      'classifies the shard behind a failed %s aggregate (%s): %s',
      (_lane, gate, message, expected) => {
        const out = classify(
          [
            failedJob(1001, 9001, [
              { name: 'Run tests and generate reports', conclusion: 'failure' },
            ]),
            failedJob(1002, 9002, [
              {
                name: gate,
                conclusion: 'failure',
              },
            ]),
          ],
          { 9001: message, 9002: 'Process completed with exit code 1.' },
        );
        expect(out).toContain(`infra_only=${expected}`);
      },
    );

    it('keeps counting the reporter when its own runner died before any step', () => {
      // Filtering by the failing STEP name is what keeps this rerun: no step
      // failed, so the job still counts and its infra annotation matches.
      // 失敗した「ステップ名」で除外しているからこそ再実行になる: どのステップも失敗していないので、
      // このジョブは集計に残り、そのインフラ注記が一致する（ジョブ名で除外していたら見逃していた）。
      const out = classify([failedJob(1002, 9002, [])], {
        9002: 'The runner has received a shutdown signal',
      });
      expect(out).toContain('infra_only=true');
    });

    it('files when a lane failure carries no infra annotation', () => {
      const out = classify(
        [
          failedJob(1001, 9001, [{ name: 'Run tests', conclusion: 'failure' }]),
          reporterJob(1002, 9002),
        ],
        {
          9001: 'AssertionError: expected the daemon to answer',
          9002: 'Process completed with exit code 1.',
        },
      );
      expect(out).toContain('infra_only=false');
    });

    it('files when a demoted lock wait sits beside a suite failure', () => {
      // The demoted sdk-java wait emits its own warning without the pinned
      // `lock not acquired within` signature, so a code failure on a
      // contended host must file an issue rather than rerun as infra.
      // 格下げされた sdk-java のロック待ちは、固定済みの `lock not acquired within` シグネチャを含まない
      // 独自の警告を出す。そのため、混雑したホスト上でのコードの失敗は、インフラとして再実行するのではなく
      // Issue として起票されなければならない。
      const out = classify(
        [
          failedJob(1001, 9001, [
            { name: 'Run Java SDK tests (self-hosted)', conclusion: 'failure' },
          ]),
        ],
        {
          9001:
            '::warning::sdk-java host lock wait exhausted after 30 minutes; Maven cache write-back skipped; the suite result above is unaffected\n' +
            'AssertionError: expected the suite to pass',
        },
      );
      expect(out).toContain('infra_only=false');
    });

    // 【補足】rerun_infra ジョブは最小権限（actions: write のみ）で、PAT も checkout も使わず、
    // REST API の rerun-failed-jobs で失敗ジョブだけを再実行すること。
    it('reruns the failed jobs once, with actions:write and no PAT or checkout', () => {
      expect(rerunJob.needs).toBe('analyze');
      expect(rerunJob.permissions).toEqual({ actions: 'write' });
      const rendered = JSON.stringify(rerunJob);
      expect(rendered).not.toContain('CI_DEV_BOT_PAT');
      expect(rendered).not.toContain('actions/checkout');
      expect(oneLine(rerunJob.steps[0].run)).toContain(
        'gh api -X POST "repos/${REPO}/actions/runs/${WORKFLOW_RUN_ID}/rerun-failed-jobs"',
      );
    });

    it('files the issue unless the infra rerun actually ran', () => {
      // rerun_infra is SKIPPED on the ordinary path, and a skipped need is
      // not a success — without always() the file job would silently never
      // run again.
      // 通常の経路では rerun_infra は SKIPPED になり、スキップされた依存（need）は成功扱いではない。
      // always() が無いと、起票ジョブは二度と黙って実行されなくなる。
      // 【補足】GitHub Actions では needs のジョブがスキップされると、既定では後続ジョブもスキップされる。
      expect(jobs.file_issue.needs).toEqual(['analyze', 'rerun_infra']);
      const condition = String(jobs.file_issue.if);
      expect(condition).toContain('always()');
      expect(condition).toContain("needs.analyze.result == 'success'");
      expect(condition).toContain("needs.analyze.outputs.file_issue == 'true'");
      expect(condition).toContain("needs.analyze.outputs.infra_only != 'true'");
      // A rerun that could not be dispatched must not swallow the report:
      // the issue is then the only record of a red main.
      // 再実行を起動できなかった場合に報告が飲み込まれてはならない。そのときは Issue が main が赤いことの唯一の記録になる。
      expect(condition).toContain("needs.rerun_infra.result != 'success'");
    });

    it('reports an open PR infra-only run without rerunning or filing', () => {
      // infra_only is only ever true at attempt 1, so this fixture is an
      // open PR's infra death, not a merged PR rerun: an untrusted run gets
      // neither actions: write nor an issue, only the comment on the PR.
      // infra_only が true になるのは試行 1 のときだけなので、このフィクスチャはマージ済み PR の再実行ではなく、
      // 開いている PR のインフラ障害を表す。信頼できない実行には actions: write も Issue も与えず、PR への
      // コメントだけにする。
      // 【補足】ここでも if 式を new Function で JS として評価し、needs の値を差し替えて結果を確かめている。
      const evaluate = (condition, needs) =>
        new Function('needs', 'always', `return (${condition.slice(3, -2)});`)(
          needs,
          () => true,
        );
      const needs = {
        analyze: {
          result: 'success',
          outputs: {
            infra_only: 'true',
            file_issue: 'false',
            comment_body: 'body',
            pr_number: '14472',
          },
        },
        rerun_infra: { result: 'skipped' },
      };
      expect(evaluate(String(rerunJob.if), needs)).toBe(false);
      expect(evaluate(String(jobs.file_issue.if), needs)).toBe(false);
    });

    it('keeps the comment but suppresses the issue and rerun for a merged PR rerun', () => {
      // The reachable shape for a merged PR's attempt >= 2: infra_only is
      // forced false outside attempt 1, and the destination cleared
      // file_issue. The comment is then the failure's only record.
      // マージ済み PR の試行 2 以降として実際に到達しうる形: 試行 1 以外では infra_only は強制的に false になり、
      // destination が file_issue を false にした。このとき PR コメントが失敗の唯一の記録になる。
      const evaluate = (condition, needs) =>
        new Function('needs', 'always', `return (${condition.slice(3, -2)});`)(
          needs,
          () => true,
        );
      const needs = {
        analyze: {
          result: 'success',
          outputs: {
            infra_only: 'false',
            file_issue: 'false',
            comment_body: 'body',
            pr_number: '14472',
          },
        },
        rerun_infra: { result: 'skipped' },
      };
      expect(evaluate(String(rerunJob.if), needs)).toBe(false);
      expect(evaluate(String(jobs.file_issue.if), needs)).toBe(false);
      expect(evaluate(String(jobs.report_pr.if), needs)).toBe(true);
    });

    // 【補足】report_pr ジョブ（PR へのコメント）の if 式の真理値表。各行は
    // [infra_only, rerun_infra の結果, analyze の結果, コメント本文, 期待値]。
    // インフラ起因で再実行に成功したときだけコメントしない。analyze が失敗しても本文があればコメントする。
    it.each([
      ['false', 'skipped', 'success', 'body', true],
      ['true', 'success', 'success', 'body', false],
      ['true', 'failure', 'success', 'body', true],
      ['true', 'skipped', 'success', 'body', true],
      ['false', 'skipped', 'failure', 'body', true],
      ['false', 'skipped', 'failure', '', false],
    ])(
      'reports infra=%s rerun=%s analyze=%s body=%s: %s',
      (infra, rerun, result, body, expected) => {
        const evaluate = new Function(
          'needs',
          'always',
          `return (${jobs.report_pr.if.slice(3, -2)});`,
        );
        expect(
          evaluate(
            {
              analyze: {
                result,
                outputs: {
                  infra_only: infra,
                  comment_body: body,
                  pr_number: '14472',
                },
              },
              rerun_infra: { result: rerun },
            },
            () => true,
          ),
        ).toBe(expected);
      },
    );
  });

  // 【補足】summary ステップ（'Build the PR failure summary'）の検証。analyze ジョブは読み取り専用なので、
  // Issue を検索せずに（偽 gh は常に失敗する）失敗要約の本文だけを作り、出力 body に書き出せること。
  // あわせて、ジョブ一覧が完全に読めなかった（JOBS_COMPLETE=false）場合に、その旨の一文が本文に入ることも確認する。
  it('prepares the failure summary without looking up an issue', () => {
    const summary = jobs.analyze.steps.find((step) => step.id === 'summary');
    expect(jobs.analyze.outputs.comment_body).toBe(
      '${{ steps.summary.outputs.body }}',
    );
    expect(jobs.report_pr.steps[0].env.COMMENT_BODY).toBe(
      '${{ needs.analyze.outputs.comment_body }}',
    );
    const tmp = mkdtempSync(join(tmpdir(), 'java-ci-summary-'));
    try {
      writeFileSync(join(tmp, 'gh'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(tmp, 'gh'), 0o755);
      writeFileSync(
        join(tmp, 'failed-jobs.tsv'),
        'Hosted processes\tRun tests\n',
      );
      writeFileSync(join(tmp, 'run-jobs.json'), JSON.stringify({ jobs: [] }));
      const output = join(tmp, 'output');
      const env = {
        ...process.env,
        PATH: `${tmp}:${process.env.PATH}`,
        RUNNER_TEMP: tmp,
        GITHUB_OUTPUT: output,
        REPO: 'QwenLM/qwen-code',
        INFRA_ONLY: 'true',
        JOBS_COMPLETE: 'true',
        WORKFLOW_NAME: 'Managed Agent gate',
        WORKFLOW_RUN_ID: '39045740099',
        WORKFLOW_RUN_URL:
          'https://github.com/QwenLM/qwen-code/actions/runs/39045740099',
        WORKFLOW_RUN_AT: '2026-10-18T00:00:00Z',
        HEAD_SHA: 'abc123456789',
      };
      const prepared = spawnSync(
        'bash',
        ['-eo', 'pipefail', '-c', summary.run],
        { env, encoding: 'utf8' },
      );
      expect(prepared.status, prepared.stderr).toBe(0);
      const body = readFileSync(output, 'utf8');
      const delimiter = body.split('\n')[0].slice('body<<'.length);
      // The body heredoc is followed by the signature-routing outputs; its
      // closing delimiter must still land on its own line, and a run with no
      // identified test emits an empty title and an empty marker list.
      // 本文のヒアドキュメントの後にはシグネチャ振り分け用の出力が続く。本文の閉じ区切りは引き続き単独の行に
      // 置かれなければならず、テストが特定されなかった実行は空のタイトルと空のマーカー一覧を出力する。
      expect(body).toContain(`\n${delimiter}\n`);
      expect(body).toContain('\nsignature_title=\n');
      expect(body).toMatch(
        /test_markers<<QWEN_TEST_MARKERS_[0-9a-f]+\nQWEN_TEST_MARKERS_[0-9a-f]+\n$/,
      );
      expect(body).toContain('### `Managed Agent gate` failed');
      expect(body).toContain('GitHub runner infrastructure failed');
      // A certified job list must not carry the degradation sentence.
      // 完全性が証明されたジョブ一覧には、劣化を知らせる一文を含めてはならない。
      expect(body).not.toContain('could not be read in full');

      // An unread list leaves the same body looking like a run with no
      // identifiable failure, so the reader has to be told. This body is also
      // what the issue record publishes, so one flag covers both surfaces.
      // 一覧が読めなかった場合も本文は「失敗を特定できなかった実行」と同じに見えてしまうので、読み手に
      // そのことを伝えなければならない。この本文は Issue の記録としても公開されるので、1 つのフラグで
      // PR コメントと Issue の両方をカバーできる。
      const degradedOut = join(tmp, 'output-degraded');
      const degraded = spawnSync(
        'bash',
        ['-eo', 'pipefail', '-c', summary.run],
        {
          env: {
            ...env,
            GITHUB_OUTPUT: degradedOut,
            JOBS_COMPLETE: 'false',
          },
          encoding: 'utf8',
        },
      );
      expect(degraded.status, degraded.stderr).toBe(0);
      expect(readFileSync(degradedOut, 'utf8')).toContain(
        'The job list could not be read in full',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('emits the signature title and markers from the analysis', () => {
    // The writer routes on these two outputs, so pin them against a log that
    // actually names a failing test: the title is the helper's issue title,
    // the markers are the body's dedupe keys.
    // writer はこの 2 つの出力で振り分けるので、失敗テストを実際に名指しするログに対して固定する:
    // タイトルはヘルパーが作る Issue タイトル、マーカーは本文の重複排除キー。
    // 【補足】ログの「FAIL src/foo.test.ts > suite > case fails」行から、main-failure-signature.mjs が
    // テスト ID を抽出し、testKey() でハッシュ化したマーカーを作る。
    const summary = jobs.analyze.steps.find((step) => step.id === 'summary');
    const tmp = mkdtempSync(join(tmpdir(), 'java-ci-summary-sig-'));
    try {
      writeFileSync(join(tmp, 'gh'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(tmp, 'gh'), 0o755);
      writeFileSync(join(tmp, 'failed-jobs.tsv'), 'Lane\tRun tests\n');
      writeFileSync(join(tmp, 'run-jobs.json'), JSON.stringify({ jobs: [] }));
      mkdirSync(join(tmp, 'failed-logs'));
      writeFileSync(
        join(tmp, 'failed-logs', 'job.log'),
        '2026-10-24T00:00:00.0000000Z  FAIL src/foo.test.ts > suite > case fails\n',
      );
      const output = join(tmp, 'output');
      const prepared = spawnSync(
        'bash',
        ['-eo', 'pipefail', '-c', summary.run],
        {
          env: {
            ...process.env,
            PATH: `${tmp}:${process.env.PATH}`,
            RUNNER_TEMP: tmp,
            GITHUB_OUTPUT: output,
            REPO: 'QwenLM/qwen-code',
            INFRA_ONLY: 'false',
            JOBS_COMPLETE: 'true',
            WORKFLOW_NAME: 'Managed Agent gate',
            WORKFLOW_RUN_ID: '39045740099',
            WORKFLOW_RUN_URL:
              'https://github.com/QwenLM/qwen-code/actions/runs/39045740099',
            HEAD_SHA: 'abc123456789',
          },
          encoding: 'utf8',
        },
      );
      expect(prepared.status, prepared.stderr).toBe(0);
      const out = readFileSync(output, 'utf8');
      expect(out).toContain(
        'signature_title=Main CI failed: Managed Agent gate — src/foo.test.ts > … > case fails\n',
      );
      const key = testKey('src/foo.test.ts > suite > case fails');
      expect(out).toContain(`qwen-main-ci-failure-test:${key}\n`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // 【補足】bot の PAT（CI_DEV_BOT_PAT）を参照する特権ジョブの一覧。後半のテストで、これらのジョブが
  // リポジトリのコードを checkout・実行しないこと等を検証するために使う。
  const privilegedJobs = Object.entries(jobs).filter(([, job]) =>
    JSON.stringify(job).includes('CI_DEV_BOT_PAT'),
  );

  // 【補足】report_pr ジョブの PR コメント「upsert」（既存の bot コメントがあれば PATCH で更新、無ければ POST で
  // 新規作成）の検証。各行は [既存コメントの作者, 期待メソッド, 期待エンドポイント, ISSUE_URL,
  // コメント検索の失敗回数, 既存コメントが追跡 Issue へのリンクを持つか, 公開の失敗回数]。
  //   - 既存コメントが github-actions[bot] のものなら PATCH、コントリビューターのものなら新規 POST
  //   - 検索が 3 回失敗したら何も書かない（null）
  //   - Issue へのリンクは、新規起票の URL を優先し、無ければ前回のコメントから引き継ぐ（重複させない）
  it.each([
    [
      'github-actions[bot]',
      'PATCH',
      'issues/comments/456',
      'https://github.com/QwenLM/qwen-code/issues/14500',
      0,
      false,
    ],
    ['contributor', 'POST', 'issues/14472/comments', '', 0, false],
    // The first report on a fresh issue is a POST carrying the link; a
    // regrouping that emits it only on PATCH would drop it from that comment.
    // 新しい Issue についての最初の報告は、リンクを含む POST になる。リンクを PATCH のときだけ出すように
    // 組み替えると、そのコメントからリンクが落ちる。
    [
      'contributor',
      'POST',
      'issues/14472/comments',
      'https://github.com/QwenLM/qwen-code/issues/14500',
      0,
      false,
    ],
    ['github-actions[bot]', 'PATCH', 'issues/comments/456', '', 1, false],
    // A suppressed rerun finds the comment an earlier attempt linked to a
    // still-open issue; the whole-body PATCH must not drop that link.
    // 抑止された再実行は、以前の試行がまだ開いている Issue にリンクしたコメントを見つける。本文全体を
    // 置き換える PATCH でそのリンクを落としてはならない。
    ['github-actions[bot]', 'PATCH', 'issues/comments/456', '', 0, true, 0],
    // A publish failure on attempt 1 re-enters the loop with the body already
    // written once; the assembly truncate must keep the link single.
    // 1 回目の公開に失敗すると、本文を 1 度書いた状態でループに再び入る。本文組み立て時の切り詰め（truncate）で、
    // リンクが 1 つだけになるよう保たなければならない。
    ['github-actions[bot]', 'PATCH', 'issues/comments/456', '', 0, true, 1],
    // A freshly filed issue outranks a link recovered from the earlier
    // attempt's comment, which pointed at a different issue.
    // 新しく起票した Issue は、以前の試行のコメントから回収したリンク（別の Issue を指していた）より優先される。
    [
      'github-actions[bot]',
      'PATCH',
      'issues/comments/456',
      'https://github.com/QwenLM/qwen-code/issues/14500',
      0,
      true,
      0,
    ],
    ['github-actions[bot]', null, null, '', 3, false, 0],
  ])(
    'upserts a %s comment via %s with %s and issue=%s after %s lookup errors (existing tracking: %s)',
    (
      login,
      method,
      endpoint,
      issueUrl,
      failures,
      existingTracking,
      publishFailures = 0,
    ) => {
      const tmp = mkdtempSync(join(tmpdir(), 'java-ci-comment-'));
      try {
        const step = jobs.report_pr.steps[0];
        const comment = renderFailureComment({
          analysis: { workflow: 'Managed Agent gate', tests: [] },
          occurrence: {
            sha: 'abc123456789',
            runId: '39045740099',
            runUrl:
              'https://github.com/QwenLM/qwen-code/actions/runs/39045740099',
          },
        });
        const existingBody = existingTracking
          ? `${comment}\n[Tracking issue](https://github.com/QwenLM/qwen-code/issues/15240)\n`
          : comment;
        writeFileSync(
          join(tmp, 'comments.json'),
          JSON.stringify(
            [123, 456].map((id) => ({
              id,
              user: { login },
              body: existingBody,
            })),
          ),
        );
        writeFileSync(
          join(tmp, 'gh'),
          `#!/usr/bin/env bash
if [[ "$*" == *--paginate* ]]; then
  count=$(cat "\${RUNNER_TEMP}/lookups" 2>/dev/null || echo 0)
  count=$((count + 1))
  echo "$count" > "\${RUNNER_TEMP}/lookups"
  if [[ "$count" -le "\${LOOKUP_FAILURES}" ]]; then exit 1; fi
  cat "\${RUNNER_TEMP}/comments.json"
else
  count=$(cat "\${RUNNER_TEMP}/publishes" 2>/dev/null || echo 0)
  count=$((count + 1))
  echo "$count" > "\${RUNNER_TEMP}/publishes"
  if [[ "$count" -le "\${PUBLISH_FAILURES:-0}" ]]; then exit 1; fi
  printf '%s\n' "$@" > "\${RUNNER_TEMP}/published-args"
fi
`,
        );
        writeFileSync(join(tmp, 'sleep'), '#!/bin/sh\nexit 0\n');
        chmodSync(join(tmp, 'gh'), 0o755);
        chmodSync(join(tmp, 'sleep'), 0o755);
        const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${tmp}:${process.env.PATH}`,
            RUNNER_TEMP: tmp,
            REPO: 'QwenLM/qwen-code',
            PR_NUMBER: '14472',
            WORKFLOW_RUN_ID: '39045740099',
            COMMENT_BODY: comment,
            ISSUE_URL: issueUrl,
            LOOKUP_FAILURES: String(failures),
            PUBLISH_FAILURES: String(publishFailures),
          },
        });
        expect(result.status, result.stderr).toBe(method ? 0 : 1);
        const published = join(tmp, 'published-args');
        if (method) {
          const publishedArgs = readFileSync(published, 'utf8');
          expect(publishedArgs).toContain(
            `${method}\nrepos/QwenLM/qwen-code/${endpoint}\n`,
          );
          // Tie the body assertions to the publish call itself: a repointed
          // body argument would ship a linkless comment while the assembly
          // file this test inspects still looked right.
          // 本文に関するアサーションを公開呼び出しそのものに結び付ける: 本文の引数が別のファイルを指すように
          // 変わると、このテストが調べる組み立てファイルは正しく見えたまま、リンクの無いコメントが送られてしまう。
          expect(publishedArgs).toContain(
            `-F\nbody=@${join(tmp, 'pr-comment.md')}\n`,
          );
          const publishedBody = readFileSync(
            join(tmp, 'pr-comment.md'),
            'utf8',
          );
          expect(publishedBody).toContain(comment);
          const expectedTracking =
            issueUrl ||
            (existingTracking
              ? 'https://github.com/QwenLM/qwen-code/issues/15240'
              : '');
          if (expectedTracking) {
            expect(publishedBody).toContain(
              `[Tracking issue](${expectedTracking})`,
            );
            expect(publishedBody.match(/\[Tracking issue\]\(/g)).toHaveLength(
              1,
            );
          } else {
            expect(publishedBody.includes('[Tracking issue]')).toBe(false);
          }
          // The emitter's line must stay the one the recovery grep accepts;
          // decorating it would silently drop the link on a suppressed rerun.
          // 出力側の行は、回収用の grep が受け付ける形のままでなければならない。装飾を加えると、抑止された
          // 再実行でリンクが黙って落ちる。
          // 【補足】ワークフロー本体の `grep -m1 -E '…'` の正規表現を取り出し、公開した本文に一致するかを確かめている。
          if (issueUrl) {
            const recoveryPattern = step.run.match(/grep -m1 -E '([^']*)'/)[1];
            expect(new RegExp(recoveryPattern, 'm').test(publishedBody)).toBe(
              true,
            );
          }
        } else {
          // A lookup-exhausted run must not publish, or every failed lookup
          // duplicates the bot comment.
          // 検索を再試行し尽くした実行は公開してはならない。そうしないと、検索に失敗するたびに bot コメントが重複する。
          expect(existsSync(published)).toBe(false);
        }
        expect(JSON.stringify(jobs.report_pr)).not.toContain(
          'actions/checkout',
        );
        expect(JSON.stringify(jobs.report_pr)).not.toContain('CI_DEV_BOT_PAT');
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('grants the PR comment writer access to pull requests', () => {
    expect(jobs.report_pr.permissions).toEqual({
      issues: 'write',
      'pull-requests': 'write',
    });
  });

  it('keeps the bot PAT in a job that runs no repository code', () => {
    // The job that can write as the bot must not check out or execute anything
    // from the repository; it only consumes strings produced elsewhere.
    // bot として書き込めるジョブは、リポジトリから何も checkout・実行してはならない。他所で作られた文字列を
    // 消費するだけにする。
    // 【補足】PR のコードが PAT を盗む（悪意あるスクリプトを特権ジョブ内で実行させる）経路を構造的に塞ぐための分離。
    expect(privilegedJobs).toHaveLength(1);
    for (const [name, job] of privilegedJobs) {
      const rendered = JSON.stringify(job);
      expect(rendered, name).not.toContain('actions/checkout');
      expect(rendered, name).not.toContain('main-failure-signature.mjs');
      expect(job.permissions, name).toEqual({ issues: 'write' });
    }
  });

  it('pins the analyze checkout and drops persist-credentials', () => {
    // The read-only analyze job does check out the repo (it runs the helper),
    // so pin it to a SHA rather than a mutable tag and never leave the workflow
    // token on the runner.
    // 読み取り専用の analyze ジョブは（ヘルパーを実行するため）リポジトリを checkout する。だから可変のタグ
    // ではなく SHA で固定し、ワークフロートークンをランナー上に残さない（persist-credentials: false）。
    const checkout = jobs.analyze.steps.find((step) =>
      String(step.uses ?? '').startsWith('actions/checkout'),
    );
    expect(checkout).toBeDefined();
    expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(checkout.with['persist-credentials']).toBe(false);
  });

  it('keeps the log analysis away from the bot PAT and from write scopes', () => {
    const analyze = jobs.analyze;
    expect(JSON.stringify(analyze)).not.toContain('CI_DEV_BOT_PAT');
    // Reading job logs needs `actions: read`; the infrastructure detector
    // reads check-run annotations, which are gated behind `checks: read`.
    // Nothing here needs write.
    // ジョブログの読み取りには `actions: read` が必要で、インフラ検出器はチェックランのアノテーションを読むので
    // `checks: read` が必要。ここで書き込み権限を要するものは何もない。
    expect(analyze.permissions).toEqual({
      actions: 'read',
      checks: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(privilegedJobs[0][1].needs).toEqual(['analyze', 'rerun_infra']);
  });
});

describe('cancelled-run classifier (real script)', () => {
  // Runs .github/scripts/ci/classify-cancelled-run.sh itself against a stubbed
  // gh, so the verdict precedence is measured in the shipped script rather
  // than re-implemented here (#16280 R5-1).
  // .github/scripts/ci/classify-cancelled-run.sh そのものを偽 gh に対して実行するので、判定の優先順位は
  // ここで再実装したものではなく、出荷されるスクリプトで測定される（#16280 R5-1）。
  // 【補足】スクリプトはキャンセルされたジョブごとにアノテーションを読み、timeout / concurrency /
  // nothing-executed / unknown / unreadable のいずれかを標準出力に返す。優先順位: 確認済みの timeout が最優先、
  // 読めないジョブがあれば concurrency とは断定できず unreadable。
  const script = readFileSync(
    '.github/scripts/ci/classify-cancelled-run.sh',
    'utf8',
  );
  const cancelledJob = (id, checkId) => ({
    id,
    conclusion: 'cancelled',
    check_run_url: `https://api.github.com/repos/QwenLM/qwen-code/check-runs/${checkId}`,
    steps: [{ name: 'Run tests', conclusion: 'cancelled' }],
  });
  // 【補足】jobs をジョブ一覧 API の応答として返し、annotations（{check-run ID: メッセージ}）を各アノテーションとして、
  // unreadableIds の check-run は読み取り失敗として返す偽 gh を用意し、スクリプトの出力（判定結果）を返す。
  const classify = (jobs, annotations, unreadableIds = []) => {
    const tmp = mkdtempSync(join(tmpdir(), 'cancel-classify-'));
    try {
      const bin = join(tmp, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'gh'),
        [
          '#!/usr/bin/env bash',
          'args="$*"',
          'if [[ "${args}" == *"/jobs?per_page=100"* ]]; then',
          '  cat "${JOBS_JSON}"',
          '  exit 0',
          'fi',
          'id="$(printf \'%s \' "$@" | grep -oE \'check-runs/[0-9]+\' | cut -d/ -f2)"',
          'if [[ -f "${ANN_DIR}/${id}.fail" ]]; then exit 1; fi',
          'jq -r \'.[].message\' "${ANN_DIR}/${id}.json" 2>/dev/null || true',
        ].join('\n'),
      );
      chmodSync(join(bin, 'gh'), 0o755);
      const annDir = join(tmp, 'annotations');
      mkdirSync(annDir);
      for (const [id, message] of Object.entries(annotations)) {
        writeFileSync(
          join(annDir, `${id}.json`),
          JSON.stringify([{ message }]),
        );
      }
      for (const id of unreadableIds) {
        writeFileSync(join(annDir, `${id}.fail`), '');
      }
      const jobsJson = join(tmp, 'jobs.json');
      writeFileSync(
        jobsJson,
        JSON.stringify({ total_count: jobs.length, jobs }),
      );
      const result = spawnSync(
        'bash',
        ['-c', script, 'classify-cancelled-run.sh', '123', '1'],
        {
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: tmp,
            REPO: 'QwenLM/qwen-code',
            JOBS_JSON: jobsJson,
            ANN_DIR: annDir,
          },
          encoding: 'utf8',
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  it('keeps a confirmed timeout when a sibling annotation read fails', () => {
    // R5-1: the old early-exit downgraded this run to unreadable and buried
    // the timeout evidence this PR exists to surface.
    // R5-1: 以前の早期終了は、この実行を unreadable に格下げし、この PR が明らかにしようとしている
    // タイムアウトの証拠を埋もれさせていた。
    expect(
      classify(
        [cancelledJob(1001, 9001), cancelledJob(1002, 9002)],
        { 9001: 'The job exceeded the maximum execution time of 360 minutes' },
        [9002],
      ),
    ).toBe('timeout');
  });

  it('still reports unreadable when no timeout was confirmed', () => {
    expect(classify([cancelledJob(1001, 9001)], {}, [9001])).toBe('unreadable');
  });

  it('does not certify a supersede over an unread sibling', () => {
    // The unread job could have carried the timeout annotation, so a
    // concurrency verdict from the readable job is not certifiable.
    // 読めなかったジョブがタイムアウトのアノテーションを持っていたかもしれないので、読めたジョブから得た
    // concurrency という判定は確定できない。
    expect(
      classify(
        [cancelledJob(1001, 9001), cancelledJob(1002, 9002)],
        { 9001: 'The runner has received a shutdown signal' },
        [9002],
      ),
    ).toBe('unreadable');
  });

  it('keeps the readable verdicts unchanged', () => {
    expect(
      classify([cancelledJob(1001, 9001), cancelledJob(1002, 9002)], {
        9001: 'The job exceeded the maximum execution time of 360 minutes',
        9002: 'The runner has received a shutdown signal',
      }),
    ).toBe('timeout');
    expect(
      classify([cancelledJob(1001, 9001)], {
        9001: 'Canceling since a higher priority run is waiting',
      }),
    ).toBe('concurrency');
    expect(
      classify([cancelledJob(1001, 9001)], { 9001: 'Some unrelated note' }),
    ).toBe('unknown');
  });
});
