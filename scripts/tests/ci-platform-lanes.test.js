/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The macOS and Windows lanes, and the gate that decides when they run.
//
// They were gated on `merge_group` alone while no merge queue was enabled, so
// they had not run since 2026-07-02: reported as "skipped" on every pull
// request — which reads as agreement — and never reached afterwards. The
// repository's only non-Linux, non-GNU signal was silently off, and a macOS
// failure shipped and sat in `main` (#9220). Nothing here can prove a lane
// ran; what these tests hold is the wiring that lets it: the triggers, the
// nightly's blast radius, and the alerting that makes a nightly failure
// visible.
//
// The pull-request trigger and its platform-sensitivity classifier are OFF
// while the standing Windows failures are being fixed (see the note above
// test_macos in ci.yml): on pull requests the Windows lane was reporting
// failures on every PR for defects no PR caused, and neither lane gates a
// merge. That leaves the nightly as the lanes' ONLY live trigger, so the
// assertions here are the wiring that keeps it alive — the schedule exists,
// both lanes accept it, nothing else rides it, and its failure files an
// issue. Restoring the pull-request path means reverting the commit that
// carried this change; the classifier script and its tests were left in
// place so that stays a revert.
//
// 日本語
// macOS と Windows のレーン（CI ジョブ）と、それらをいつ実行するかを決めるゲート。
//
// これらは merge queue が有効になっていない間も `merge_group` イベントだけを条件にしていたため、
// 2026-07-02 以降一度も実行されていなかった。すべての PR で "skipped" と表示され — これは
// 「問題なし」と読めてしまう — その後も一度も到達しなかった。リポジトリで唯一の Linux 以外・GNU 以外の
// シグナルが黙って止まっており、macOS の不具合が出荷されて `main` に居座った（#9220）。
// ここにはレーンが「実行された」ことを証明できるものは無い。これらのテストが保持するのは、実行を
// 可能にする配線 — トリガー、夜間実行（nightly）の影響範囲、そして夜間実行の失敗を可視化する通知 — である。
//
// Windows の常態化した失敗を修正している間、PR トリガーとそのプラットフォーム感度の分類器
// （classifier）は無効になっている（ci.yml の test_macos の上にある注記を参照）: PR では Windows レーンが、
// どの PR も原因ではない不具合のためにすべての PR で失敗を報告しており、しかもどちらのレーンも
// マージの条件ではない。その結果、夜間実行がこれらのレーンの「唯一の」生きたトリガーになっている。
// そのためここでのアサーションは、それを生かし続ける配線 — スケジュールが存在し、両レーンがそれを受け入れ、
// 他のジョブは相乗りせず、失敗すれば Issue が起票される — である。PR 経路を復活させるには、この変更を
// 含むコミットを revert すればよい。それが revert だけで済むよう、分類器スクリプトとそのテストは残してある。
//
// 【補足】このファイルの役割: メインの CI 定義 .github/workflows/ci.yml（と main-ci-failure-issue.yml）を
// YAML としてパースし、ジョブの条件式（if）、タイムアウト、ランナー選択（runs-on）、成果物アップロード等の
// 「配線」を固定するメタテスト。GitHub Actions の式（`${{ ... }}`）の一部は JS の式として評価し直して
// 実際の真偽を確かめる（new Function による動的評価）。ci.yml を変更したらこのテストも更新すること。

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const failureIssue = parse(
  readFileSync('.github/workflows/main-ci-failure-issue.yml', 'utf8'),
);
// `on:` parses as the boolean true in YAML 1.1.
// YAML 1.1 では `on:` が真偽値 true としてパースされる。
// 【補足】そのため triggers は ci[true]（キーが true）か ci['on'] のどちらかから取る。
const triggers = ci[true] ?? ci['on'];
// 【補足】LANES: 夜間実行だけで動く非 Linux レーン。PUSH_JOBS: main への push で動く主要ジョブ。
// condOf(job): そのジョブの `if:` 条件式を文字列で取得する（無ければ空文字）。
const LANES = ['test_macos_shards', 'test_windows'];
const PUSH_JOBS = [
  'classify_pr',
  'test_build',
  'test',
  'test_ubuntu',
  'lint_and_static',
];
const condOf = (job) => String(ci.jobs[job].if ?? '');

// 【補足】macOS のテストは 7 つのシャード（分割実行単位）に分かれ、集約ジョブ test_macos が
// 元のチェック名を保ったまま全シャードの成否をまとめる構成を検証する。
describe('complete macOS test groups', () => {
  // 【補足】重い cli（3 分割）と core（2 分割）、残り（rest）、scripts の全グループがマトリクスにあり、
  // fail-fast: false（1 つ落ちても他を止めない）であること。
  it('partitions both heavy suites and retains every remaining test group', () => {
    const job = ci.jobs.test_macos_shards;
    expect(job.strategy['fail-fast']).toBe(false);
    expect(job.strategy.matrix.include).toEqual([
      { group: 'cli', shard: '1/3' },
      { group: 'cli', shard: '2/3' },
      { group: 'cli', shard: '3/3' },
      { group: 'core', shard: '1/2' },
      { group: 'core', shard: '2/2' },
      { group: 'rest', shard: '' },
      { group: 'scripts', shard: '' },
    ]);
    const step = job.steps.find(
      (candidate) => candidate.name === 'Run tests and generate reports',
    );
    expect(step.env.MACOS_TEST_GROUP).toBe('${{ matrix.group }}');
    expect(step.env.MACOS_TEST_SHARD).toBe('${{ matrix.shard }}');
    expect(step.run).toContain(
      'node scripts/run-macos-ci-group.js "$MACOS_TEST_GROUP" "$MACOS_TEST_SHARD"',
    );
  });

  // 【補足】集約ジョブは always() で常に実行され、シャード結果が success 以外（failure / cancelled /
  // skipped / 空）ならシェルの test コマンドで失敗すること。実際に bash で実行して確かめる。
  it('keeps the original check name and rejects incomplete matrix results', () => {
    const aggregate = ci.jobs.test_macos;
    expect(aggregate.name).toBe('Test (macos-latest, Node 22.x)');
    expect(aggregate.needs).toBe('test_macos_shards');
    expect(aggregate.if).toContain('always()');
    const [step] = aggregate.steps;
    expect(step.env.MACOS_RESULT).toBe('${{ needs.test_macos_shards.result }}');
    expect(step.run).toBe('test "$MACOS_RESULT" = success');
    for (const result of ['failure', 'cancelled', 'skipped', '']) {
      expect(() =>
        execFileSync('bash', ['-c', step.run], {
          env: { ...process.env, MACOS_RESULT: result },
          stdio: 'pipe',
        }),
      ).toThrow();
    }
  });

  it('keeps the aggregate gate on exactly the events the shards run on', () => {
    // The aggregate only reads `needs.test_macos_shards.result`, so a gate
    // that drifts from the shards' makes the preserved check name report
    // `skipped` while the seven legs run and fail.
    // 集約ジョブは `needs.test_macos_shards.result` しか読まないので、ゲート条件がシャード側とずれると、
    // 7 つの leg が実行されて失敗しているのに、保持しているチェック名は `skipped` と報告してしまう。
    for (const event of ['merge_group', 'schedule', 'workflow_dispatch']) {
      expect(gateRunsOn(condOf('test_macos'), event)).toBe(
        gateRunsOn(condOf('test_macos_shards'), event),
      );
    }
    expect(gateRunsOn(condOf('test_macos'), 'pull_request')).toBe(false);
  });
});

// The extended ceilings below, except the test lane's, are scoped to the
// self-hosted pool: `runs-on` falls back to ubuntu-latest when
// MAINTAINER_ECS_RUNNER_DISABLED=true (and, for the association-gated lanes,
// for untrusted fork PRs with the disposable pool disabled), so hosted paths keep the
// pre-contention ceiling. The ARM64 fleet renders
// `["self-hosted", "linux", "arm64"]` — no `ecs-qwen` label — so the scope
// cannot key on the x64 fleet's name. Evaluate the real timeout expression for
// each routing instead of pinning a bare number -- the same
// substitute-then-evaluate technique
// `.github/scripts/ci-runner-routing.test.mjs` uses on `runs-on` -- so a
// regression to an unconditional ceiling fails here instead of reading as a
// passing constant.
//
// 日本語
// 以下の延長されたタイムアウト上限は、test レーンのものを除き、セルフホストのランナープールに限定される:
// MAINTAINER_ECS_RUNNER_DISABLED=true のとき（および、関係性で制限されたレーンでは、使い捨てプールが
// 無効な状態の信頼されないフォーク PR のとき）`runs-on` は ubuntu-latest にフォールバックするので、
// ホステッドの経路は混雑前の上限を維持する。ARM64 のランナー群は `["self-hosted", "linux", "arm64"]` と
// 展開される — `ecs-qwen` ラベルは無い — ので、x64 ランナー群の名前で範囲を判定することはできない。
// 素の数値を固定するのではなく、ルーティングごとに本物のタイムアウト式を評価する — これは
// `.github/scripts/ci-runner-routing.test.mjs` が `runs-on` に使っているのと同じ「置換してから評価する」
// 手法 — ことで、無条件の上限に戻ってしまう退行が、通る定数として見逃されるのではなく、ここで失敗する。
const ECS_RUNNER = '["self-hosted", "linux", "x64", "ecs-qwen"]';
const ARM_RUNNER = '["self-hosted", "linux", "arm64"]';
const HOSTED_RUNNER = '["ubuntu-latest"]';
// The classifier output a job's own `runs-on` reads. Deriving it is what makes
// a ceiling pointed at the OTHER output red: only this name is substituted, so
// `lint_runner` left inside a gate that runs on `ubuntu_runner` survives the
// substitution and trips the unmodelled-term throw below.
// ジョブ自身の `runs-on` が読む分類器（classify_pr）の出力名。これを導出することで、「もう一方の」
// 出力を指しているタイムアウト上限が赤になる: 置換されるのはこの名前だけなので、`ubuntu_runner` で
// 動くジョブのゲートに `lint_runner` が残っていると置換されずに残り、下の「モデル化されていない項」の
// 例外に引っかかる。
const runnerOutputOf = (job) => {
  const names = [
    ...new Set(
      [
        ...String(ci.jobs[job]['runs-on']).matchAll(
          /needs\.classify_pr\.outputs\.(\w+)/g,
        ),
      ].map((match) => match[1]),
    ),
  ];
  if (names.length !== 1) {
    throw new Error(
      `${job} runs-on names ${names.length} classifier outputs: ${names}`,
    );
  }
  return names[0];
};
const timeoutMinutesOn = (job, runner) => {
  // The same `|| '["ubuntu-latest"]'` default the runs-on expression carries:
  // a missing output (classify_pr skipped) is the hosted routing. The caller
  // passes the value of the output the job itself reads — ubuntu_runner for
  // the association-gated lanes, lint_runner for lint_and_static and
  // integration_no_ak.
  // runs-on 式が持つのと同じ `|| '["ubuntu-latest"]'` の既定値: 出力が無い（classify_pr がスキップされた）
  // 場合はホステッドのルーティングになる。呼び出し側は、ジョブ自身が読む出力の値を渡す — 関係性で
  // 制限されたレーンなら ubuntu_runner、lint_and_static と integration_no_ak なら lint_runner。
  // 【補足】手順: 1. `${{ }}` を外す 2. `contains(<出力> || 既定, 'self-hosted')` を true/false に置換
  // 3. fromJSON( を ( に置換 4. まだ未知の項が残っていれば例外 5. 残った式を JS として評価し数値を返す。
  const effective = runner || HOSTED_RUNNER;
  const output = runnerOutputOf(job);
  let expr = String(ci.jobs[job]['timeout-minutes'])
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
    .replace(
      new RegExp(
        `contains\\(needs\\.classify_pr\\.outputs\\.${output} \\|\\| '\\["ubuntu-latest"\\]', 'self-hosted'\\)`,
        'g',
      ),
      String(effective.includes('self-hosted')),
    )
    .replace(/fromJSON\(/g, '(');
  if (/needs\.|contains\(|fromJSON\(/.test(expr)) {
    throw new Error(
      `${job} timeout carries a term this guard does not model: ${expr}`,
    );
  }
  return Number(new Function(`return (${expr});`)());
};

// 【補足】テスト結果（JUnit XML）を成果物（artifact）として保存するステップの検証。
// 失敗した実行でもレポートが残るか、成果物名がフォーク/本家・シャードで区別されるか等を確認する。
describe('raw JUnit report retention', () => {
  const steps = ci.jobs.test.steps;
  const upload = steps.find(
    (step) => step.name === 'Upload Test Results Artifact',
  );
  // The rule `gateRunsOn` states for itself applies here too: a context term
  // these stubs do not model must throw rather than read as `undefined`,
  // where an inequality such as `x != true` would silently evaluate true.
  // `gateRunsOn` が自身について述べている規則はここにも当てはまる: このスタブがモデル化していない
  // コンテキストの項は、`undefined` として読まれるのではなく例外を投げなければならない。`x != true` のような
  // 不等式は、undefined だと黙って true に評価されてしまうから。
  // 【補足】Proxy（Java の動的プロキシに近い）でオブジェクトを包み、存在しないプロパティへの
  // アクセスを検知して例外にしている。入れ子のオブジェクトも再帰的に包む。
  const loud = (value, path) =>
    typeof value !== 'object' || value === null
      ? value
      : new Proxy(value, {
          get: (target, key) => {
            if (typeof key === 'symbol' || key in target) {
              return loud(target[key], `${path}${String(key)}.`);
            }
            throw new Error(
              `gate carries a term this guard does not model: ${path}${String(key)}`,
            );
          },
        });

  // 【補足】GitHub Actions の式を JS として評価するヘルパー。github / needs / steps コンテキストと
  // always() 関数をスタブで与え、イベント種別・PR 元リポジトリ・skip_ci・CI プロファイルを切り替える。
  const evaluate = (expression, event, headRepo, skipCi, profile) =>
    new Function(
      'github',
      'needs',
      'steps',
      'always',
      `return (${expression.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')});`,
    )(
      loud(
        {
          event_name: event,
          repository: 'QwenLM/qwen-code',
          event: { pull_request: { head: { repo: { full_name: headRepo } } } },
        },
        'github.',
      ),
      loud({ classify_pr: { outputs: { skip_ci: skipCi } } }, 'needs.'),
      loud({ ci_profile: { outputs: { ci_profile: profile } } }, 'steps.'),
      () => true,
    );

  it.each([
    [
      'pull_request',
      'contributor/qwen-code',
      'test-results-fork-22.x-ubuntu-latest',
    ],
    ['pull_request', 'QwenLM/qwen-code', 'test-results-22.x-ubuntu-latest'],
    ['push', '', 'test-results-22.x-ubuntu-latest'],
  ])(
    'retains reports for %s from %s, including failed runs',
    (event, repo, name) => {
      expect(upload.if).toContain('always()');
      expect(evaluate(upload.if, event, repo, 'false', 'full')).toBe(true);
      // Each shard uploads under its own name: upload-artifact v4+ rejects
      // a duplicate within the run.
      // 各シャードは自分専用の名前でアップロードする: upload-artifact v4 以降は同じ実行内での
      // 名前の重複を拒否するため。
      const shardSuffix = '-shard-${{ matrix.shard }}';
      expect(upload.with.name.endsWith(shardSuffix)).toBe(true);
      const prefix = upload.with.name.slice(0, -shardSuffix.length);
      expect(evaluate(prefix, event, repo, 'false', 'full')).toBe(name);
      expect(evaluate(upload.if, event, repo, 'true', 'full')).toBe(false);
      expect(evaluate(upload.if, event, repo, 'false', 'web-shell-only')).toBe(
        false,
      );
      expect(evaluate(upload.if, event, repo, 'false', '')).toBe(false);
    },
  );

  it('uploads raw XML for seven days without requiring a report to exist', () => {
    // Pinned to the 40-hex SHA, not the bare action name: this step now runs
    // on every full-profile lane inside a job holding `checks: write`, so a
    // relaxation to a mutable tag must not pass unnoticed.
    // アクション名だけでなく 40 桁 16 進の SHA に固定する: このステップは今や `checks: write` 権限を持つ
    // ジョブ内のすべての full プロファイルのレーンで実行されるので、書き換え可能なタグへの緩和を
    // 見逃してはならない（サプライチェーン攻撃対策）。
    expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    // `*` does not cross `/`, so a single-level pattern cannot reach a
    // nested workspace's report (packages/channels/base/junit.xml); `**`
    // keeps every depth. Both workspace trees report: the side lane runs
    // integrations/* too. The globber follows symlinks, and pnpm links each
    // workspace into its dependents' node_modules, so the exclusion keeps
    // every report from being packed once per link.
    // `*` は `/` をまたがないので、1 階層のパターンでは入れ子のワークスペースのレポート
    // （packages/channels/base/junit.xml）に届かない。`**` ならどの深さも拾える。両方のワークスペース
    // ツリーがレポートを出す: サイドレーンは integrations/* も実行する。glob 処理はシンボリックリンクを
    // 辿り、pnpm は各ワークスペースを依存先の node_modules にリンクするので、除外指定によって
    // 各レポートがリンクの数だけ重複して詰め込まれるのを防ぐ。
    expect(upload.with.path).toBe(
      'packages/**/junit.xml\nintegrations/**/junit.xml\n!**/node_modules/**\n',
    );
    expect(upload.with['retention-days']).toBe(7);
    expect(upload.with['if-no-files-found']).toBe('ignore');
  });

  it('throws on a context term the stubs do not model', () => {
    // An inequality over an unmodelled term would otherwise read `undefined`
    // and pass: `undefined != true` is true, so all three rows above would
    // stay green while asserting nothing about the new term.
    // そうしないと、モデル化されていない項を含む不等式は `undefined` と読まれて通ってしまう:
    // `undefined != true` は true なので、上の 3 行はすべて緑のまま、新しい項について何も検証しなくなる。
    expect(() =>
      evaluate(
        '${{ github.event.pull_request.draft != true }}',
        'push',
        '',
        'false',
        'full',
      ),
    ).toThrow(/does not model/);
  });

  // 【補足】レポート公開（バッジ等）は失敗しても CI を止めない「参考扱い」、ユニットテストの失敗は
  // CI を止める（exit "$RC" で終了コードを伝える）、という役割分担を確認する。
  it('keeps report publication advisory and unit-test failures blocking', () => {
    const publisher = steps.find(
      (step) => step.name === 'Publish Test Report (for non-forks)',
    );
    const unitTests = steps.find((step) => step.id === 'unit_tests');
    expect(publisher['continue-on-error']).toBe(true);
    expect(publisher.with['fail-on-error']).toBe('false');
    // The badge reads the same reports as the artifact upload, but it cannot
    // copy that step's pattern: this action splits `path` on commas and globs
    // each segment on its own, so `!**/node_modules/**` is a no-op segment and
    // every pnpm link copy counts. List each workspace depth explicitly
    // instead (flat packages, packages/channels/*, the cua-driver tree and
    // integrations/*); the scripts suite checks the set against the workspace
    // declarations.
    // バッジは成果物アップロードと同じレポートを読むが、そのステップのパターンをそのまま使うことは
    // できない: このアクションは `path` をカンマで分割して各部分を個別に glob するので、
    // `!**/node_modules/**` は何もしない部分になり、pnpm のリンクのコピーがすべて数えられてしまう。
    // 代わりにワークスペースの各深さを明示的に列挙する（平坦な packages、packages/channels/*、
    // cua-driver のツリー、integrations/*）。scripts のテストスイートがこの集合をワークスペースの
    // 宣言と照合している。
    expect(publisher.with.path).toBe(
      'packages/*/junit.xml,packages/channels/*/junit.xml,packages/cua-driver/typescript/junit.xml,integrations/*/junit.xml',
    );
    expect(upload['continue-on-error']).toBe(true);
    expect(unitTests['continue-on-error']).not.toBe(true);
    expect(unitTests.run).toContain('exit "$RC"');
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(publisher));
  });
});

// The smoke lane keeps the classifier's trust decision and hosted overrides
// but picks its own architecture, so its `runs-on` cannot be compared with
// another lane's. Evaluate the real expression the way
// `.github/scripts/ci-runner-routing.test.mjs` does.
// スモークレーンは分類器の信頼判定とホステッドへの上書きを保ちつつ、アーキテクチャを独自に選ぶので、
// その `runs-on` を他のレーンと比較することはできない。`.github/scripts/ci-runner-routing.test.mjs` と
// 同じやり方で本物の式を評価する。
// 【補足】runnerOn(job, runner) は、分類器の出力に runner を入れたときに runs-on が何に評価されるかを返す。
const runnerOn = (job, runner) => {
  const output = runnerOutputOf(job);
  const expression = String(ci.jobs[job]['runs-on'])
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '');
  return new Function(
    'needs',
    'fromJSON',
    'contains',
    `return (${expression});`,
  )(
    { classify_pr: { outputs: { [output]: runner } } },
    JSON.parse,
    (labels, label) => labels.includes(label),
  );
};

it('gives the shared Linux test lane one ceiling on both pools', () => {
  // The unsharded suite outgrew 60 minutes on hosted runners: on 2026-10-17,
  // 17 of the 30 hosted runs that ended on their own were cancelled at 60.
  // Each shard runs half of it, beside one build of the tree.
  // 分割前のテストスイートはホステッドランナーで 60 分を超えるようになった: 2026-10-17 には、自力で
  // 終了したホステッドの 30 実行のうち 17 が 60 分でキャンセルされた。各シャードはその半分を実行し、
  // それとは別にツリーのビルドを 1 回行う。
  for (const runner of [ECS_RUNNER, HOSTED_RUNNER, '']) {
    expect(timeoutMinutesOn('test_build', runner)).toBe(45);
    expect(timeoutMinutesOn('test', runner)).toBe(60);
  }
  expect(ci.jobs.test.strategy['fail-fast']).toBe(false);
  expect(ci.jobs.test.strategy.matrix.shard).toEqual([1, 2]);
});

it('skips every build-consuming shard step when test_build failed', () => {
  // `!cancelled()` is true when a needed job fails, so without this term a
  // failed build still starts both shards: each pays a full install and
  // then dies at the missing artifact, and every shard reports artifact
  // plumbing as its failing step instead of the build that broke. The steps
  // are gated, not the job or the matrix: `test_ubuntu` compares
  // `needs.test.result` to `success`, so a shard must still conclude success
  // when the build failed and let the aggregate report the failure.
  // `!cancelled()` は必要なジョブが失敗しても true なので、この項が無いと、ビルドが失敗しても両シャードが
  // 開始してしまう: 各シャードがフルインストールの時間を払った後で成果物が無いために落ち、壊れたビルドでは
  // なく成果物の受け渡し部分を失敗ステップとして報告する。ゲートを付けるのはジョブやマトリクスではなく
  // ステップ: `test_ubuntu` は `needs.test.result` を `success` と比較するので、ビルドが失敗しても
  // シャードは success で終わり、失敗の報告は集約ジョブに任せなければならない。
  const steps = new Map(
    (ci.jobs.test.steps ?? []).map((step) => [step.name, step]),
  );
  for (const name of [
    'Install dependencies',
    'Download the built tree',
    'Unpack the built tree',
    'Run tests and generate reports',
    'Package and scan Chrome extension artifacts',
  ]) {
    expect(String(steps.get(name)?.if ?? ''), name).toContain(
      "needs.test_build.result == 'success'",
    );
  }
});

it('keeps every blocking test_build step under the job ceiling', () => {
  // The job cap cancels the job, and a cancelled job skips the failure-gated
  // collectors at the end — the file they upload is the reason this job has
  // them. A step cap fails only that step, so the collectors still run. Each
  // cap therefore has to fire before the job's.
  // ジョブの上限はジョブをキャンセルし、キャンセルされたジョブは最後にある「失敗時だけ動く」収集ステップを
  // スキップする — それらがアップロードするファイルこそ、このジョブにそれらがある理由なのに。ステップの上限は
  // そのステップだけを失敗させるので、収集ステップは引き続き実行される。したがって各ステップの上限は
  // ジョブの上限より先に発動しなければならない。
  const jobCap = Number(ci.jobs.test_build['timeout-minutes']);
  const steps = new Map(
    (ci.jobs.test_build.steps ?? []).map((step) => [step.name, step]),
  );
  for (const name of [
    'Install dependencies',
    'Build',
    'Pack the build cache',
    'Archive the built tree',
  ]) {
    const minutes = steps.get(name)?.['timeout-minutes'];
    expect(typeof minutes, `${name} has no step timeout`).toBe('number');
    expect(minutes, `${name} cannot outlast the job`).toBeLessThan(jobCap);
  }
});

it('keeps every shard step cap under the job ceiling', () => {
  // Same reason as the build job: the job cap cancels the job, and a cancelled
  // job skips the failure-gated disk-pressure collector at the end. The caps
  // are pinned one by one rather than summed — they are alternatives in
  // practice, since a step only runs when the previous one left work to do,
  // and install plus the test step already add up past the ceiling by design.
  // The job cap therefore stays the outer backstop, not the sum of the parts.
  // ビルドジョブと同じ理由: ジョブの上限はジョブをキャンセルし、キャンセルされたジョブは最後の
  // 失敗時用ディスク逼迫の収集ステップをスキップする。上限は合計ではなく 1 つずつ固定している — 実際には
  // 前のステップがやるべき作業を残した場合にだけ次が走るので互いに択一的であり、インストールとテストの
  // ステップを足すと意図的に上限を超える。そのためジョブの上限は部分の合計ではなく、外側の最終防衛線のまま。
  const jobCap = Number(ci.jobs.test['timeout-minutes']);
  const steps = new Map(
    (ci.jobs.test.steps ?? []).map((step) => [step.name, step]),
  );
  for (const name of [
    'Install dependencies',
    'Download the built tree',
    'Retry downloading the built tree',
    'Run tests and generate reports',
  ]) {
    const minutes = steps.get(name)?.['timeout-minutes'];
    expect(typeof minutes, `${name} has no step timeout`).toBe('number');
    expect(minutes, `${name} cannot outlast the job`).toBeLessThan(jobCap);
  }
});

// 【補足】ブランチ保護で「必須」とされる Linux のチェック（test_ubuntu）は、ビルドと全シャードが
// 成功したときだけ成功を報告する集約ジョブであることを確認する。
it('reports the required Linux check only when the build and every shard pass', () => {
  const gate = ci.jobs.test_ubuntu;
  expect(gate.name).toBe('Test (ubuntu-latest, Node 22.x)');
  expect(gate.needs).toEqual(['classify_pr', 'test_build', 'test']);
  // The gate follows the shards' fleet (the sibling aggregates' shape):
  // pinning a REQUIRED context to the manually sized disposable pool
  // parked it in an empty-runner queue for 110 minutes.
  // ゲートはシャードと同じランナー群に従う（兄弟の集約ジョブと同じ形）: 「必須」のコンテキストを
  // 手動でサイズ調整する使い捨てプールに固定したところ、ランナーのいないキューで 110 分待たされた。
  expect(gate['runs-on']).toBe(
    '${{ fromJSON(needs.classify_pr.outputs.ubuntu_runner || \'["ubuntu-latest"]\') }}',
  );
  expect(condOf('test_ubuntu')).toBe(condOf('test'));
  expect(gate.steps[0].run).toBe(
    'test "$BUILD_RESULT" = success && test "$SHARDS_RESULT" = success',
  );
  // The shard count in the step's --shard has to match the matrix.
  // ステップの --shard に書くシャード総数はマトリクスと一致しなければならない。
  const run = ci.jobs.test.steps.find(
    (step) => step.name === 'Run tests and generate reports',
  );
  expect(run.env.UNIT_TEST_SHARD).toBe(
    `\${{ matrix.shard }}/${ci.jobs.test.strategy.matrix.shard.length}`,
  );
  // The per-shard job names publish the same denominator to the check list,
  // the developer docs and the autofix evidence lane. Derive it from the
  // matrix so a retune cannot widen the matrix while the name stays behind.
  // シャードごとのジョブ名は、同じ分母（総数）をチェック一覧・開発者向けドキュメント・autofix の
  // 証拠収集レーンに公開する。マトリクスから導出することで、調整時にマトリクスだけ広げて名前が
  // 取り残される、ということが起きないようにする。
  expect(ci.jobs.test.name).toBe(
    `Linux unit tests (shard \${{ matrix.shard }}/${ci.jobs.test.strategy.matrix.shard.length})`,
  );
});

// 【補足】ビルドジョブ（test_build）が作ったツリーを成果物として各シャード（test）へ渡す
// 「受け渡し」の両端（アップロード名・ダウンロード名・展開パス）が一致していることを固定する。
it('pins the build-to-shard artifact handoff on both ends', () => {
  const built = new Map(
    (ci.jobs.test_build.steps ?? []).map((step) => [step.name, step]),
  );
  const shard = new Map(
    (ci.jobs.test.steps ?? []).map((step) => [step.name, step]),
  );

  // The shards install with QWEN_SKIP_PREPARE and never build packages/*/dist
  // themselves, so the archive must define the tree with the same path list
  // `pack` uses — a local copy that drifts ships a tree nothing tested.
  // シャードは QWEN_SKIP_PREPARE 付きでインストールし、packages/*/dist を自分ではビルドしない。
  // そのためアーカイブは `pack` が使うのと同じパス一覧でツリーを定義しなければならない — 独自に持った
  // コピーがずれると、誰もテストしていないツリーを出荷することになる。
  const archive = built.get('Archive the built tree').run;
  expect(archive).toContain('node scripts/ci-build-cache.mjs paths');
  expect(archive).not.toContain('git ls-files');

  // Four coupled literals tie the producer to the consumers. Renaming any one
  // fails both shards at unpack after a full build, on the required
  // check, so the name has to be pinned in one place.
  // 4 つの結び付いたリテラルが生成側と利用側をつないでいる。どれか 1 つの名前を変えると、フルビルドの
  // 後の展開（unpack）で両シャードが失敗し、それが「必須」チェック上で起きる。だから名前は 1 か所で固定する。
  const name = built.get('Upload the built tree').with.name;
  expect(name).toBeTruthy();
  expect(shard.get('Download the built tree').with.name).toBe(name);
  expect(shard.get('Retry downloading the built tree').with.name).toBe(name);
  // Both attempts have to outlast the slow tail, not the median: two shards
  // fetch this same artifact at once, the slowest completed one on main took
  // just under five minutes, and one exceeded the old five-minute cap on two
  // runs in a row, skipping the unpack entirely.
  // 両方の試行は中央値ではなく遅い側の裾（slow tail）に耐えなければならない: 2 つのシャードが同時に
  // 同じ成果物を取得し、main で完了したもののうち最も遅いものは 5 分弱かかり、ある実行では以前の 5 分の
  // 上限を 2 回連続で超えて展開が丸ごとスキップされた。
  for (const step of [
    'Download the built tree',
    'Retry downloading the built tree',
  ]) {
    expect(shard.get(step)?.['timeout-minutes'], step).toBe(15);
  }
  expect(shard.get('Unpack the built tree').run).toContain(
    `\${RUNNER_TEMP}/${name}/${name}.tgz`,
  );
});

// 【補足】古い PR のチェックアウトでも、ビルド側ホスト向けのネイティブアセットを利用側ホスト向けに
// 作り直すこと（「Unpack the built tree」ステップを実際に bash で実行して確認）。手順:
//   1. 一時ディレクトリに、古い ci-build-cache.mjs（使い方表示で例外を投げる = 新機能が無い版）と
//      ホストのネイティブファイルをコピーするだけの偽 copy_bundle_assets.js を置く
//   2. ビルド側ホストの native.so を含む dist を tgz にしてから dist を消す
//   3. 展開ステップを実行し、dist/cli.js は成果物のまま、native.so は利用側ホストのものに
//      置き換わっていることを確認する（アーキテクチャの違うバイナリを使わないため）
it
  .skipIf(process.platform === 'win32')
  .each(['test', 'web_shell_e2e_smoke', 'integration_no_ak'])(
  'refreshes host assets on older PR checkouts in %s',
  (job) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-host-assets-'));
    try {
      mkdirSync(join(root, 'scripts'));
      mkdirSync(join(root, 'dist', 'opentui-assets'), { recursive: true });
      writeFileSync(join(root, 'package.json'), '{"type":"module"}');
      writeFileSync(
        join(root, 'scripts', 'ci-build-cache.mjs'),
        'throw new Error("usage: ci-build-cache.mjs key | build <dir> | pack <dir> | paths");',
      );
      writeFileSync(
        join(root, 'scripts', 'copy_bundle_assets.js'),
        `import { copyFileSync } from 'node:fs';
export function copyOpenTuiAssets() {
  copyFileSync('host-native.so', 'dist/opentui-assets/native.so');
}
`,
      );
      writeFileSync(join(root, 'host-native.so'), 'consumer-host');
      writeFileSync(join(root, 'dist', 'cli.js'), 'built-bundle');
      writeFileSync(
        join(root, 'dist', 'opentui-assets', 'native.so'),
        'build-host',
      );
      const runnerTemp = join(root, 'runner-temp');
      const artifact = join(runnerTemp, 'unit-test-tree');
      mkdirSync(artifact, { recursive: true });
      execFileSync(
        'tar',
        ['-czf', join(artifact, 'unit-test-tree.tgz'), 'dist'],
        {
          cwd: root,
        },
      );
      rmSync(join(root, 'dist'), { recursive: true });

      const unpack = ci.jobs[job].steps.find(
        (step) => step.name === 'Unpack the built tree',
      );
      execFileSync('bash', ['-e', '-o', 'pipefail', '-c', unpack.run], {
        cwd: root,
        env: { ...process.env, RUNNER_TEMP: runnerTemp },
      });

      expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe(
        'built-bundle',
      );
      expect(
        readFileSync(join(root, 'dist', 'opentui-assets', 'native.so'), 'utf8'),
      ).toBe('consumer-host');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// 【補足】integration_no_ak（API キー不要の結合テスト）のタイムアウトは、セルフホスト（ECS）では
// 依存関係インストールの時間を見込んで 60 分、ホステッドでは混雑前の 30 分であること。
it('keeps the no-AK gate above its dependency-install budget on ECS', () => {
  expect(timeoutMinutesOn('integration_no_ak', ECS_RUNNER)).toBe(60);
});

it('keeps the no-AK gate on its pre-contention ceiling when hosted', () => {
  expect(timeoutMinutesOn('integration_no_ak', HOSTED_RUNNER)).toBe(30);
  expect(timeoutMinutesOn('integration_no_ak', '')).toBe(30);
});

it('keeps lint_and_static sized for cold-cache pool runs', () => {
  // Both numbers are measured, not predicted: a flat 45 was tried first and
  // the lane was beheaded twice running honestly on cold-cache hk3 pool
  // runners — at 30 flat (install 892s vs the sibling Test job's 347s) and
  // again at 45 (install 940s, bundle closure 681s vs a warm 171s, every
  // step 2–4x). Routed like test's 120/60 and no_ak's 60/30 for the same
  // pool-contention reason; hosted keeps the tighter ceiling so a genuine
  // hang there does not burn the ECS allowance.
  // 両方の数値は予測ではなく実測による: 最初は一律 45 分を試したが、キャッシュの冷えた hk3 プールの
  // ランナーでまっとうに動いていたレーンが 2 回打ち切られた — 一律 30 分のとき（インストール 892 秒、
  // 兄弟の Test ジョブは 347 秒）と、45 分のとき（インストール 940 秒、バンドルの閉包計算 681 秒、温まった
  // 状態では 171 秒、全ステップが 2〜4 倍）。同じプール混雑の理由で、test の 120/60 や no_ak の 60/30 と
  // 同様に振り分けている。ホステッドはより厳しい上限を保つので、そこで本当にハングしても ECS の
  // 割り当てを浪費しない。
  expect(timeoutMinutesOn('lint_and_static', ECS_RUNNER)).toBe(90);
  expect(timeoutMinutesOn('lint_and_static', HOSTED_RUNNER)).toBe(45);
  expect(timeoutMinutesOn('lint_and_static', '')).toBe(45);
});

it('gives the ARM64 fleet the same contended-pool ceilings as the x64 pool', () => {
  // `LINUX_RUNNER_FLEET=arm64` renders ["self-hosted", "linux", "arm64"] — the
  // same reserved, shared hosts without the x64 fleet's `ecs-qwen` label. A
  // fleet-name scope would price them as hosted and behead lint at 45 / no_ak
  // at 30, which reads as an ARM compatibility failure.
  // `LINUX_RUNNER_FLEET=arm64` は ["self-hosted", "linux", "arm64"] と展開される — x64 ランナー群の
  // `ecs-qwen` ラベルを持たない、同じく予約された共有ホスト。ランナー群の名前で範囲を決めると、これらを
  // ホステッド扱いにして lint を 45 分、no_ak を 30 分で打ち切ってしまい、ARM の互換性の問題に見えてしまう。
  expect(timeoutMinutesOn('lint_and_static', ARM_RUNNER)).toBe(90);
  expect(timeoutMinutesOn('integration_no_ak', ARM_RUNNER)).toBe(60);
});

it('routes the browser smoke to ARM64 independently of the shared Linux test lane', () => {
  // The lane keeps the classifier's trust decision and hosted overrides, but
  // it no longer inherits the ordinary Linux fleet's architecture.
  // このレーンは分類器の信頼判定とホステッドへの上書きを保つが、通常の Linux ランナー群の
  // アーキテクチャはもう継承しない。
  expect(runnerOn('web_shell_e2e_smoke', ECS_RUNNER)).toEqual([
    'self-hosted',
    'linux',
    'arm64',
  ]);
  expect(runnerOn('web_shell_e2e_smoke', HOSTED_RUNNER)).toEqual([
    'ubuntu-latest',
  ]);
  // A missing classifier output (classify_pr skipped) is the hosted routing.
  // 分類器の出力が無い（classify_pr がスキップされた）場合はホステッドのルーティングになる。
  expect(runnerOn('web_shell_e2e_smoke', '')).toEqual(['ubuntu-latest']);
  const smoke = ci.jobs.web_shell_e2e_smoke.steps.find(
    (step) => step.name === 'Run web-shell browser smoke',
  );
  // Each of the two shards runs half of the smoke at the hosted
  // worker count; the transcript gate runs once, on the first shard.
  // 2 つのシャードはそれぞれ、ホステッドと同じワーカー数でスモークの半分を実行する。
  // トランスクリプトのゲートは最初のシャードで 1 回だけ実行する。
  expect(smoke.run).toMatch(
    / -- --shard=\$\{\{ matrix\.shard \}\}\/2 --workers=2$/,
  );
  // On self-hosted runners, the smoke command runs in an isolated loopback-only
  // network namespace so sibling Docker/veth churn cannot trigger Chromium
  // net::ERR_NETWORK_CHANGED aborts. Keep the `-f` guard for open PRs whose
  // checked-out head.sha predates the script.
  // セルフホストのランナーでは、スモークのコマンドをループバックのみの隔離されたネットワーク名前空間
  // （network namespace）で実行し、隣の Docker/veth の変動で Chromium が net::ERR_NETWORK_CHANGED で
  // 中断しないようにする。チェックアウトした head.sha がこのスクリプトより古い、オープン中の PR のために
  // `-f` による存在確認を残しておく。
  expect(smoke.run).toContain(
    'if [ ! -f .github/scripts/ci/run-in-isolated-netns.sh ]; then',
  );
  expect(smoke.run).toContain(
    'bash .github/scripts/ci/run-in-isolated-netns.sh -- ',
  );
  expect(smoke.env.RUNNER_ENVIRONMENT).toBe('${{ runner.environment }}');
  expect(ci.jobs.web_shell_e2e_smoke.strategy.matrix.shard).toEqual([1, 2]);
  expect(ci.jobs.web_shell_e2e_smoke.strategy['fail-fast']).toBe(false);
  // Same denominator contract as the unit lane: the per-shard name must
  // track the matrix, not sit behind it on the next retune.
  // ユニットテストのレーンと同じ分母の契約: シャードごとの名前はマトリクスに追従しなければならず、
  // 次の調整で取り残されてはならない。
  expect(ci.jobs.web_shell_e2e_smoke.name).toBe(
    `web-shell E2E Smoke (shard \${{ matrix.shard }}/${ci.jobs.web_shell_e2e_smoke.strategy.matrix.shard.length})`,
  );
  const result = ci.jobs.web_shell_e2e_smoke_result;
  expect(result.name).toBe('web-shell E2E Smoke (ubuntu-latest, Node 22.x)');
  expect(result.needs).toEqual([
    'classify_pr',
    'test_build',
    'web_shell_e2e_smoke',
  ]);
  // The smoke tests test_build's tree instead of building its own, and a
  // draft skips it along with the no-AK integration gate.
  // スモークは自前でビルドせず test_build のツリーをテストする。ドラフト PR では no-AK 結合テストの
  // ゲートと一緒にスキップされる。
  expect(ci.jobs.web_shell_e2e_smoke.needs).toEqual([
    'classify_pr',
    'test_build',
    'lint_and_static',
    'test_ubuntu',
    'integration_no_ak_result',
  ]);
  expect(condOf('web_shell_e2e_smoke')).toContain(
    "needs.test_build.result == 'success'",
  );
  expect(condOf('web_shell_e2e_smoke')).toContain(
    '!github.event.pull_request.draft',
  );
  const smokeSteps = ci.jobs.web_shell_e2e_smoke.steps.map((x) => x.name);
  expect(smokeSteps).not.toContain('Build');
  expect(smokeSteps).toContain('Unpack the built tree');
  expect(result['runs-on']).toBe(ci.jobs.web_shell_e2e_smoke['runs-on']);
  expect(result.steps[0].run).toBe('test "$SMOKE_RESULT" = success');
  expect(smoke.env.TMPDIR).toBe('${{ runner.temp }}');
  const transcript = ci.jobs.web_shell_e2e_smoke.steps.find(
    (step) => step.name === 'Run transcript document browser gate',
  );
  expect(transcript.env.TMPDIR).toBe('${{ runner.temp }}');
  expect(transcript.env.NODE_USE_ENV_PROXY).toBe('1');
  expect(transcript.if).toBe('${{ matrix.shard == 1 }}');
  // The transcript gate fetches the pinned legacy renderer from unpkg/npm, so
  // it must stay outside the loopback-only netns wrapper.
  // トランスクリプトのゲートは固定版の旧レンダラーを unpkg/npm から取得するので、ループバックのみの
  // netns ラッパーの外に置かなければならない。
  expect(transcript.run).not.toContain('run-in-isolated-netns.sh');
  // Slow hosted browser installs took over 23 min, so reserve time in the
  // 75-minute job for transcript/smoke tests and artifact upload, while the
  // install step itself stays bounded. Two shards run half the suite each,
  // so the cap carries the headroom the four-way split had at 60.
  // ホステッドでのブラウザーのインストールが遅く 23 分を超えたことがあるので、75 分のジョブの中で
  // トランスクリプト/スモークのテストと成果物アップロードの時間を確保しつつ、インストールのステップ自体にも
  // 上限を付ける。2 つのシャードがそれぞれスイートの半分を実行するので、この上限は 4 分割で 60 分だった
  // ときと同じ余裕を持つ。
  expect(timeoutMinutesOn('web_shell_e2e_smoke', ECS_RUNNER)).toBe(75);
  expect(timeoutMinutesOn('web_shell_e2e_smoke', HOSTED_RUNNER)).toBe(75);
  expect(timeoutMinutesOn('web_shell_e2e_smoke', '')).toBe(75);
  const hostedInstall = ci.jobs.web_shell_e2e_smoke.steps.find(
    (step) => step.name === 'Install Playwright Chromium and WebKit (hosted)',
  );
  expect(hostedInstall['timeout-minutes']).toBe(30);
});

// Evaluate the job conditions for each event and upstream result.
//
// It decides by EVALUATING each gate for the event, not by looking for tokens
// in it — the same substitute-then-evaluate technique
// `.github/scripts/ci-runner-routing.test.mjs` uses on `runs-on`. Token
// probes are connective-blind: an `&&`→`||` flip inside an excluded job, or an
// allowlisted equality paired with an event-neutral disjunct under `||`,
// changes which jobs run while every substring stays exactly where it was.
// Evaluation sees the change because it computes the answer instead of
// pattern-matching the question, and it needs no expression parser of our own.
//
// Any context term the substitutions do not model throws rather than reading
// as false, so a gate that grows a new input is re-read here instead of
// silently degrading this guard.
//
// 日本語
// 各イベントと上流ジョブの結果について、ジョブの条件を評価する。
//
// 判定は各ゲートをそのイベントについて「評価する」ことで行い、ゲート内のトークンを探すことでは行わない
// — `.github/scripts/ci-runner-routing.test.mjs` が `runs-on` に使っているのと同じ「置換してから評価する」
// 手法。トークンの探索は接続詞（&& / ||）を見分けられない: 除外されたジョブ内の `&&`→`||` の反転や、
// 許可リストにある等式を `||` でイベントに無関係な選言と組み合わせる変更は、すべての部分文字列を元の
// 位置に残したまま、どのジョブが実行されるかを変えてしまう。評価なら、問いのパターンを照合するのではなく
// 答えを計算するので変化に気付けるし、独自の式パーサーも必要ない。
//
// 置換がモデル化していないコンテキストの項は、false として読まれるのではなく例外を投げる。そのため
// ゲートに新しい入力が増えたら、このガードが黙って劣化するのではなく、ここで読み直されることになる。
//
// 【補足】gateRunsOn(cond, event, results) の手順:
//   1. 条件が空ならジョブは常に実行される（true）
//   2. `${{ }}` を外し、cancelled()/always()/github.event_name/各 needs の結果などを JS の値に置換
//   3. GitHub 式の == / != を JS の === / !== に変換（一時的なマーカー @EQ@/@NE@ を経由して二重変換を防ぐ）
//   4. まだ github. / needs. 等が残っていれば未対応の項として例外
//   5. new Function で JS として評価し真偽を返す
const gateRunsOn = (cond, event, results = {}) => {
  if (String(cond ?? '').trim() === '') return true;
  let e = String(cond)
    .replace(/\$\{\{/g, ' ')
    .replace(/\}\}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const subs = [
    [/!cancelled\(\)/g, 'true'],
    [/cancelled\(\)/g, 'false'],
    [/always\(\)/g, 'true'],
    [/github\.event_name/g, `"${event}"`],
    // These pins model a normal run: a gate keyed on any other value of a
    // modeled output (e.g. `ci_profile != 'full'`, `skip_ci == 'true'`)
    // evaluates here at the pin and may mis-report its reachability —
    // re-derive this helper's verdict before adding such a gate.
    // これらの固定値は通常の実行をモデル化している: モデル化した出力の別の値をキーにするゲート
    // （例: `ci_profile != 'full'`, `skip_ci == 'true'`）は、ここでは固定値で評価されるため、到達可能性を
    // 誤って報告する可能性がある — そのようなゲートを追加する前に、このヘルパーの判定を導き直すこと。
    [/needs\.classify_pr\.outputs\.skip_ci/g, '"false"'],
    [/needs\.classify_pr\.outputs\.ci_profile/g, '"full"'],
    // A normal run: the build passed and the pull request is not a draft.
    // 通常の実行: ビルドは成功し、PR はドラフトではない。
    [/needs\.test_build\.result/g, '"success"'],
    [
      /needs\.(classify_pr|lint_and_static|test_ubuntu|integration_no_ak_result|web_shell_e2e_smoke)\.result/g,
      (_, job) => JSON.stringify(results[job] ?? 'success'),
    ],
    [/github\.event\.pull_request\.draft/g, 'false'],
    [
      /github\.event\.pull_request\.head\.repo\.full_name/g,
      event === 'pull_request' ? '"QwenLM/qwen-code"' : '""',
    ],
    [/github\.repository/g, '"QwenLM/qwen-code"'],
  ];
  for (const [re, v] of subs) e = e.replace(re, v);
  e = e
    .replace(/!==/g, '@NE@')
    .replace(/===/g, '@EQ@')
    .replace(/!=/g, '@NE@')
    .replace(/==/g, '@EQ@')
    .replace(/@NE@/g, '!==')
    .replace(/@EQ@/g, '===');
  if (/github\.|needs\.|steps\.|vars\.|inputs\./.test(e)) {
    throw new Error(`gate carries a term this guard does not model: ${e}`);
  }
  return Boolean(new Function(`return (${e});`)());
};

// 【補足】PR でのブラウザースモークは、必須チェック（分類・lint・Linux テスト・no-AK 結合テスト）が
// すべて成功した後でだけ実行される。PR で結合テストがスキップされた場合も実行しないが、
// 手動実行（workflow_dispatch）なら実行する。
it('defers PR browser smoke until every required check passes', () => {
  const smoke = condOf('web_shell_e2e_smoke');
  expect(gateRunsOn(smoke, 'pull_request')).toBe(true);
  for (const job of [
    'classify_pr',
    'lint_and_static',
    'test_ubuntu',
    'integration_no_ak_result',
  ]) {
    expect(gateRunsOn(smoke, 'pull_request', { [job]: 'failure' })).toBe(false);
  }
  const noIntegration = { integration_no_ak_result: 'skipped' };
  expect(gateRunsOn(smoke, 'pull_request', noIntegration)).toBe(false);
  expect(gateRunsOn(smoke, 'workflow_dispatch', noIntegration)).toBe(true);
});

// 【補足】スモークの結果集約ジョブは、シャードがスキップされたときは動かず、失敗したときは動いて失敗を報告する。
it('reports the browser smoke result only when the shards ran', () => {
  const summary = condOf('web_shell_e2e_smoke_result');
  expect(
    gateRunsOn(summary, 'pull_request', { web_shell_e2e_smoke: 'skipped' }),
  ).toBe(false);
  expect(
    gateRunsOn(summary, 'pull_request', { web_shell_e2e_smoke: 'failure' }),
  ).toBe(true);
});

// Asserts both directions: the jobs that must run on `event` do, and every
// other job does not. The positive half matters as much — a gate that stops
// admitting its own event turns the lane off with nothing else going red.
// 両方向を検証する: `event` で実行されるべきジョブは実行され、それ以外のジョブはすべて実行されない。
// 肯定側も同じくらい重要 — 自分のイベントを受け付けなくなったゲートは、他に何も赤にならないまま
// レーンを止めてしまう。
const assertEventReachesOnly = (event, allowedJobs) => {
  for (const [name, job] of Object.entries(ci.jobs)) {
    const reached = gateRunsOn(job.if, event);
    expect(
      reached,
      allowedJobs.includes(name)
        ? `${name} no longer runs on ${event}`
        : `${name} would also run on ${event}`,
    ).toBe(allowedJobs.includes(name));
  }
};

// 【補足】macOS/Windows レーンのトリガー（いつ動くか）の配線を検証する describe。
describe('platform lanes — triggers', () => {
  it('gives the workflow a scheduled trigger', () => {
    // Without it the lanes have no path to `main` at all: `ci.yml`'s push
    // trigger is accepted only by `test`, `lint_and_static`, and the
    // `classify_pr` they depend on,
    // so a merge-queue-only gate on a repository with no merge queue is an off
    // switch for these two.
    // これが無いと、レーンには `main` への経路がまったく無い: `ci.yml` の push トリガーを受け付けるのは
    // `test`、`lint_and_static`、そしてそれらが依存する `classify_pr` だけなので、merge queue の無い
    // リポジトリで merge queue だけを条件にするのは、この 2 つのレーンのオフスイッチになる。
    expect(triggers.schedule).toBeDefined();
    expect(Array.isArray(triggers.schedule)).toBe(true);
    expect(triggers.schedule[0].cron).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
  });

  for (const lane of LANES) {
    it(`${lane} runs on the schedule, the queue, and a dispatch`, () => {
      const cond = condOf(lane);
      // Presence AND the disjunction between clauses: an `&&` where a `||`
      // belongs leaves the gate unsatisfiable for a trigger (event_name is
      // single-valued) while a presence-only check stays green.
      // 存在に加えて節の間の選言（||）も確認する: `||` であるべき所が `&&` だと、ゲートはどのトリガーでも
      // 満たせなくなる（event_name は 1 つの値しか取らない）のに、存在だけのチェックは緑のままになる。
      expect(cond).toMatch(/event_name == 'merge_group'\s*\|\|/);
      expect(cond).toMatch(/event_name == 'schedule'\s*\|\|/);
      expect(cond).toContain("github.event_name == 'workflow_dispatch'");
    });

    it(`${lane} stays off the pull-request path while it is red there`, () => {
      // Half a restoration is worse than none: a pull_request arm put back
      // without its classifier (or the reverse) either runs the lanes on
      // every PR or consults an output no job produces. Restore the trigger
      // by reverting the commit that removed it, not by editing one side.
      // 中途半端な復元は、しないより悪い: 分類器なしで pull_request の分岐だけを戻す（あるいはその逆）と、
      // すべての PR でレーンが走るか、どのジョブも生成しない出力を参照するかのどちらかになる。トリガーは
      // 片側を編集するのではなく、それを取り除いたコミットを revert して復元すること。
      const cond = condOf(lane);
      expect(cond).not.toContain("'pull_request'");
      expect(cond).not.toContain('platform_sensitive');
      expect(ci.jobs[lane].needs).not.toContain('classify_platform');
    });

    it(`${lane}'s triggers are alternatives, not requirements`, () => {
      // The clause-presence assertions above survive a connective mutation:
      // `||` → `&&` between two event clauses leaves every string in place
      // and makes the gate unsatisfiable for every trigger, silently turning
      // both lanes off again — the exact state this PR exists to end. Read
      // the event group and require it to be a disjunction.
      // 上の節の存在チェックは接続詞の変異をすり抜ける: 2 つのイベント節の間の `||` → `&&` は、すべての
      // 文字列をそのまま残しつつ、どのトリガーでもゲートを満たせなくし、両レーンを再び黙って止めてしまう —
      // この PR が終わらせるために存在するまさにその状態。イベントのグループを読み取り、それが選言で
      // あることを要求する。
      const cond = condOf(lane).replace(/\s+/g, ' ');
      // From the first event clause to the close of the group — not from the
      // first `(`, which belongs to `!cancelled()`.
      // 最初のイベント節からグループの閉じ括弧まで — `!cancelled()` に属する最初の `(` からではない。
      const group = cond.slice(
        cond.indexOf('github.event_name'),
        cond.lastIndexOf(')'),
      );
      expect(group).toContain("github.event_name == 'schedule'");
      expect(group.split('||').length).toBeGreaterThanOrEqual(3);
      for (const clause of group.split('||')) {
        expect(
          clause,
          `event clause is conjoined: ${clause.trim()}`,
        ).not.toContain('&&');
      }
    });

    it(`${lane} survives an upstream skip`, () => {
      // classify_pr is still a `needs` edge; without `!cancelled()` a skip
      // or failure there would skip the lane on the nightly too.
      // classify_pr は今も `needs` の依存先なので、`!cancelled()` が無いと、そこでのスキップや失敗によって
      // 夜間実行でもレーンがスキップされてしまう。
      expect(condOf(lane)).toContain('!cancelled()');
    });
  }

  for (const lane of LANES) {
    it(`${lane} is bounded so a hang cannot burn the 360-minute default`, () => {
      // The nightly's alert fires only when the run completes; a lane hung
      // on a host-specific prompt otherwise sits out GitHub's default
      // timeout before it fails and anyone is told.
      // 夜間実行の通知は実行が完了したときにしか発火しない。そうでないと、ホスト固有のプロンプトで
      // ハングしたレーンは、失敗して誰かに知らされるまで GitHub の既定のタイムアウト（360 分）を待ち続ける。
      expect(ci.jobs[lane]['timeout-minutes'], lane).toBe(60);
    });
  }

  for (const lane of LANES) {
    it(`${lane}'s steps are gated for every trigger it now has`, () => {
      // The first thing the revived triggers hit was not a test failure but
      // the lane's own plumbing: a `verify-checkout-head` step written when
      // this lane ran in the merge queue alone, with `expected_sha` naming
      // only `github.event.merge_group.head_sha`. On a pull request that
      // input is empty and the step fails the lane before a single test
      // runs. A step whose inputs name one event must be gated to that
      // event — for every step in a job that now runs on four.
      // 復活したトリガーが最初に当たったのはテストの失敗ではなく、レーン自身の配管だった: このレーンが
      // merge queue だけで動いていた頃に書かれた `verify-checkout-head` ステップで、その `expected_sha` は
      // `github.event.merge_group.head_sha` だけを指していた。PR ではその入力が空になり、テストが 1 つも
      // 実行される前にステップがレーンを失敗させる。入力が 1 つのイベントを名指しするステップは、そのイベントに
      // ゲートされなければならない — 今や 4 つのイベントで動くジョブのすべてのステップについて。
      for (const step of ci.jobs[lane].steps ?? []) {
        // Every place a step can read an event context, not just `with:` —
        // an interpolation in `run:` or `env:` is the same defect wearing a
        // different key.
        // `with:` だけでなく、ステップがイベントのコンテキストを読めるすべての場所 — `run:` や `env:` 内の
        // 埋め込みも、別のキーをまとった同じ不具合である。
        const inputs = JSON.stringify({
          with: step.with ?? {},
          env: step.env ?? {},
          run: step.run ?? '',
        });
        const gate = String(step.if ?? '');
        for (const [context, event] of [
          ['github.event.merge_group', "'merge_group'"],
          ['github.event.pull_request', "'pull_request'"],
        ]) {
          if (!inputs.includes(context)) continue;
          const guarded =
            inputs.includes(`github.event_name == ${event}`) ||
            gate.includes(`github.event_name == ${event}`);
          expect(
            guarded,
            `${lane} step "${step.name}" reads ${context} on every trigger`,
          ).toBe(true);
        }
      }
    });
  }

  it('keeps a nightly run to exactly the two lanes', () => {
    // A `schedule:` trigger fires the whole workflow. Every other job must
    // therefore either exclude `schedule` outright or gate on an event
    // allowlist that cannot contain it — otherwise the nightly quietly
    // becomes a full CI run every day.
    // `schedule:` トリガーはワークフロー全体を起動する。したがって他のすべてのジョブは、`schedule` を
    // 明示的に除外するか、それを含み得ないイベントの許可リストでゲートしなければならない — そうしないと
    // 夜間実行が、毎日こっそりフル CI の実行になってしまう。
    assertEventReachesOnly('schedule', [...LANES, 'test_macos']);
  });
});

// The post-merge push lane on `main`.
//
// `ci.yml` carried no push trigger while no merge queue was enabled, so
// nothing validated the merged tree before it landed and the only check after
// it was the ~40-minute E2E — a regression could sit in `main` for hours. The
// trigger is back, taken by `test`, `lint_and_static`, and the `classify_pr`
// they depend on.
//
// The runner-routing tests in `.github/scripts/ci-runner-routing.test.mjs`
// cannot reach any of this: they drive `pick_runner`'s shell directly with
// EVENT_NAME=push, bypassing the trigger and all three job gates, so they stay
// green if either loses its push arm. What is pinned here is the YAML half —
// the same class of invariant as `keeps a nightly run to exactly the two
// lanes` above, and for the same reason: every mutation below leaves the whole
// suite green while silently turning the lane off, widening it, or pointing it
// at the wrong tree.
//
// 日本語
// `main` へのマージ後の push レーン。
//
// merge queue が有効でない間 `ci.yml` には push トリガーが無かったので、マージされたツリーを取り込む前に
// 検証するものが無く、取り込み後の唯一のチェックは約 40 分の E2E だった — 退行が何時間も `main` に
// 居座り得た。トリガーは復活し、`test`、`lint_and_static`、そしてそれらが依存する `classify_pr` が受け持つ。
//
// `.github/scripts/ci-runner-routing.test.mjs` のランナー振り分けテストはこのどれにも届かない: それらは
// EVENT_NAME=push で `pick_runner` のシェルを直接動かし、トリガーと 3 つのジョブゲートすべてを迂回するので、
// どちらかが push の分岐を失っても緑のままになる。ここで固定するのは YAML 側の半分 — 上の
// `keeps a nightly run to exactly the two lanes` と同じ種類の不変条件で、理由も同じ: 下のどの変異も、
// スイート全体を緑のまま、レーンを黙って止めたり、広げたり、間違ったツリーに向けたりする。
describe('post-merge push lane', () => {
  const stepOf = (job, name) =>
    (ci.jobs[job].steps ?? []).find((s) => s.name === name);

  it('is triggered on main and nowhere else', () => {
    // Drop the trigger and the post-merge signal is gone with it; widen the
    // branch list and every dev branch push spends a pool runner.
    // The whole object, not just `branches`: a sibling `tags:` key would
    // widen the lane to every tag push while `branches` still read `['main']`.
    // That also breaks the size ratchet — on a tag-creation push
    // `github.event.before` is all zeros, so WORKFLOW_SIZE_BASE_SHA is
    // unresolvable and both enforcers take their strict arm — and
    // main-ci-failure-issue.yml's `head_branch == 'main'` filter means no
    // issue is filed for tag runs: a silent red on release day.
    // トリガーを消せばマージ後のシグナルも一緒に消える。ブランチ一覧を広げれば、開発ブランチへの push の
    // たびにプールのランナーを消費する。
    // `branches` だけでなくオブジェクト全体を比較する: 兄弟の `tags:` キーがあると、`branches` は
    // `['main']` のままなのにレーンがすべてのタグ push に広がる。それはサイズのラチェット（増加だけを
    // 防ぐ仕組み）も壊す — タグ作成の push では `github.event.before` が全ゼロになり、WORKFLOW_SIZE_BASE_SHA を
    // 解決できず、両方の強制側が厳格な分岐を取る — しかも main-ci-failure-issue.yml の
    // `head_branch == 'main'` フィルタのため、タグの実行では Issue が起票されない: リリース日に黙って赤になる。
    expect(triggers.push).toEqual({ branches: ['main'] });
  });

  it("lint_and_static shares test's exact gate", () => {
    // The split exists so this job can become a required check on its own;
    // its gate is therefore as security-relevant as test's. One equality
    // rides on test's whole-literal pin below: if the two gates ever
    // diverge — someone widening or narrowing the lint lane independently —
    // this fails before the divergence ships, and the literal pin still
    // guards the shared shape.
    // ジョブを分割したのは、このジョブを単独で必須チェックにできるようにするため。したがってそのゲートは
    // test のゲートと同じくらいセキュリティ上重要。1 つの等式が、下にある test の「リテラル全体」の固定に
    // 乗っている: 2 つのゲートが食い違えば — 誰かが lint レーンだけを独自に広げたり狭めたりすれば —
    // 食い違いが出荷される前にここが失敗し、リテラルの固定が共通の形を引き続き守る。
    expect(condOf('lint_and_static')).toBe(condOf('test'));
  });

  it('routes lint_and_static through the classify_pr lint output', () => {
    // runs-on is where the contributor code this describe's other pins talk
    // about actually executes. classify_pr's pick_runner publishes TWO
    // routings: ubuntu_runner keeps the fork-trust boundary for test and
    // integration_cli, while lint_runner routes every pull request —
    // untrusted forks included — to the fleet (maintainer decision
    // 2026-10-31, shared-pool code-execution risk accepted, extended to
    // integration_no_ak 2026-11-02). A literal pool
    // label array here would bypass the classifier indirection whole (and
    // desync from timeout-minutes, which reads the same output), and reading
    // ubuntu_runner would silently restore the hosted fork lane. Whole-
    // expression match, as no-ak-integration-ci does for test_windows.
    // runs-on は、この describe の他の固定が話題にしている貢献者のコードが実際に実行される場所である。
    // classify_pr の pick_runner は 2 つの振り分けを公開する: ubuntu_runner は test と integration_cli の
    // ためにフォークの信頼境界を保ち、lint_runner は — 信頼されないフォークも含めて — すべての PR を
    // ランナー群へ送る（メンテナーの判断 2026-10-31、共有プールでのコード実行リスクを受容、
    // 2026-11-02 に integration_no_ak にも拡大）。ここにプールのラベル配列をリテラルで書くと分類器による
    // 間接参照を丸ごと迂回し（同じ出力を読む timeout-minutes ともずれる）、ubuntu_runner を読めば
    // ホステッドのフォークレーンが黙って復活する。no-ak-integration-ci が test_windows に対して行っている
    // のと同様に、式全体で一致を確認する。
    expect(String(ci.jobs.lint_and_static['runs-on'])).toBe(
      '${{ fromJSON(needs.classify_pr.outputs.lint_runner || \'["ubuntu-latest"]\') }}',
    );
    // The needs edge is what makes every needs.classify_pr.outputs.* this
    // describe relies on non-empty at runtime. Drop it and the lane silently
    // decouples from the classifier: runs-on falls through the `|| '…'` to
    // hosted runners, skip_ci reads '' so a release-sync PR promised a no-op
    // pass runs the full battery, and `Use trusted CI profile` takes its
    // documented degraded empty→full fallback.
    // needs の依存関係こそが、この describe が頼っているすべての needs.classify_pr.outputs.* を実行時に
    // 空でなくしている。これを消すとレーンは黙って分類器から切り離される: runs-on は `|| '…'` を通って
    // ホステッドランナーになり、skip_ci は '' と読まれるので、何もせず通すと約束したリリース同期の PR が
    // 全テストを実行し、`Use trusted CI profile` は文書化された劣化モードの「空→full」フォールバックを取る。
    expect(
      [].concat(ci.jobs.lint_and_static.needs ?? []),
      'lint_and_static must consume the classifier',
    ).toContain('classify_pr');
  });

  it('keeps test on the opt-in disposable output', () => {
    // The classifier defaults this output to ubuntu_runner, but selects the
    // disposable pool for untrusted forks only when explicitly enabled.
    // 分類器はこの出力を既定で ubuntu_runner と同じにするが、明示的に有効化された場合に限り、
    // 信頼されないフォーク向けに使い捨てプールを選ぶ。
    expect(String(ci.jobs.test['runs-on'])).toBe(
      '${{ fromJSON(needs.classify_pr.outputs.pr_test_runner || \'["ubuntu-latest"]\') }}',
    );
  });

  it('lint_and_static keeps the minimal token its required-check role needs', () => {
    // This block overrides the workflow-level `checks: write` /
    // `statuses: write` grant. The lane runs contributor code (`npm ci`
    // executes the PR's lifecycle scripts) on same-repo PRs, merge_group,
    // dispatch and push; widening this — say by copying `test`'s block when
    // adding a reporter — hands write tokens to that code. `test`'s own
    // wider block is legitimate: dorny/test-reporter needs `checks: write`.
    // The contract guard reads the PR file list; it needs no write access.
    // このブロックはワークフロー全体の `checks: write` / `statuses: write` の付与を上書きする。このレーンは
    // 同一リポジトリの PR・merge_group・dispatch・push で貢献者のコードを実行する（`npm ci` は PR の
    // ライフサイクルスクリプトを実行する）。これを広げると — 例えばレポーターを追加する際に `test` の
    // ブロックをコピーすると — そのコードに書き込みトークンを渡すことになる。`test` 自身のより広い
    // ブロックは正当: dorny/test-reporter には `checks: write` が必要。契約ガードは PR のファイル一覧を
    // 読むだけで、書き込み権限は不要。
    expect(ci.jobs.lint_and_static.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
  });

  it('keeps every shared prelude step identical between test and lint_and_static', () => {
    // The split copied the checkout/node/install prelude into the new job,
    // and copies drift: the first merge after the split brought #10799's
    // trusted-classifier rework, which updated `test`'s copy and left the
    // lint one stale — resolved by hand that time. Field-for-field equality
    // over every same-named step turns the next drift into a red test
    // instead of a review archaeology exercise.
    // Recursive canonicalisation — NOT JSON.stringify's array replacer,
    // which is a property allowlist applied at every nesting level: with it,
    // each step's nested `with:` and `env:` serialised as `{}`, so the guard
    // was blind to drift in Checkout's ref/fetch-depth, setup-node's
    // versions, and — the consequential one — `Use trusted CI profile`'s
    // TRUSTED_CI_PROFILE binding, whose drift to a literal would skip every
    // profile-gated step while reporting green.
    // 分割時に checkout/node/install の前段（prelude）を新しいジョブへコピーしたが、コピーはずれていく:
    // 分割後の最初のマージで #10799 の信頼された分類器の改修が入り、`test` 側のコピーだけを更新して
    // lint 側は古いまま残った — そのときは手で解決した。同名のすべてのステップについてフィールド単位で
    // 等しいことを確認すれば、次のずれはレビューでの考古学ではなく赤いテストになる。
    // 再帰的な正規化を使う — JSON.stringify の配列 replacer ではない。それは入れ子のすべての階層に
    // 適用されるプロパティの許可リストなので、各ステップの入れ子の `with:` と `env:` が `{}` として
    // シリアライズされてしまい、ガードは Checkout の ref/fetch-depth、setup-node のバージョン、そして
    // — 重大なものとして — `Use trusted CI profile` の TRUSTED_CI_PROFILE の束縛のずれが見えなかった。
    // 後者がリテラルにずれると、プロファイルでゲートされたすべてのステップをスキップしつつ緑を報告する。
    // 【補足】canon はオブジェクトのキーを再帰的にソートして、キー順の違いを無視した比較を可能にする。
    const canon = (v) =>
      Array.isArray(v)
        ? v.map(canon)
        : v && typeof v === 'object'
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, canon(v[k])]),
            )
          : v;
    // Exempt the FIELD that must differ, not the whole step: the collector's
    // artifact name is per-job (upload-artifact v4+ rejects duplicates when
    // both jobs fail in one run; ci-disk-pressure.test.mjs asserts the
    // notEqual), but a whole-step exemption left its `uses:` revision — the
    // one action pin in the job — compared by nothing.
    // 異なっていなければならない「フィールド」だけを除外し、ステップ全体は除外しない: 収集ステップの
    // 成果物名はジョブごと（両ジョブが 1 回の実行で失敗した場合、upload-artifact v4 以降は重複を拒否する。
    // ci-disk-pressure.test.mjs が不一致を検証している）だが、ステップ全体を除外すると、その `uses:` の
    // リビジョン — ジョブ内で唯一のアクションの固定 — を何も比較しなくなっていた。
    const byName = (job) =>
      new Map(
        (ci.jobs[job].steps ?? []).map((s) => {
          const { name: _artifactName, ...restWith } = s.with ?? {};
          // Both install without the prepare build: lint needs none, and
          // the test shards unpack the one test_build made. Their `if`s now
          // differ on purpose — a shard's install must not run when the
          // build failed, while lint has no such dependency — so it is
          // stripped here and each side is pinned explicitly below.
          // どちらも prepare ビルドなしでインストールする: lint には不要で、テストのシャードは test_build が
          // 作ったものを展開する。両者の `if` は今は意図的に異なる — ビルドが失敗したらシャードのインストールは
          // 実行してはならないが、lint にはそのような依存が無い — ので、ここでは取り除き、各側を下で明示的に固定する。
          if (job !== 'test_build' && s.name === 'Install dependencies') {
            if (job === 'test') {
              expect(s.env).toEqual({
                QWEN_SKIP_PREPARE: '1',
                QWEN_SKIP_NOTICE_GENERATION: '1',
                // The shards' test step overrides HOME, which would hide the
                // corepack cache install warms here; pin COREPACK_HOME to a
                // fixed path under runner.temp so the warmup hits it (the
                // install body clears that exact path first). lint_and_static
                // routes HOME and COREPACK_HOME together via GITHUB_ENV, so
                // its install needs no step-level override.
                // シャードのテストステップは HOME を上書きするので、ここでインストールが温めた corepack の
                // キャッシュが見えなくなってしまう。COREPACK_HOME を runner.temp 配下の固定パスにして
                // ウォームアップがそれを使うようにする（インストール本体はまさにそのパスを最初に消去する）。
                // lint_and_static は GITHUB_ENV 経由で HOME と COREPACK_HOME を一緒に振り向けるので、
                // そのインストールにはステップ単位の上書きは不要。
                COREPACK_HOME: '${{ runner.temp }}/qwen-ci-corepack',
              });
            } else {
              expect(s.env).toEqual({
                QWEN_SKIP_PREPARE: '1',
                QWEN_SKIP_NOTICE_GENERATION: '1',
              });
            }
            const { env: _installEnv, if: _installIf, ...install } = s;
            return [
              s.name,
              JSON.stringify(canon({ ...install, with: restWith })),
            ];
          }
          return [s.name, JSON.stringify(canon({ ...s, with: restWith }))];
        }),
      );
    const t = byName('test');
    const l = byName('lint_and_static');
    // test_build carries the test shards' whole prelude, up to the install.
    // test_build は、インストールまでのテストシャードの前段をすべて持っている。
    const b = byName('test_build');
    const buildShared = [...b.keys()].filter((n) => t.has(n));
    // The number is the real intersection, not a floor to drift above: with
    // 15 written here while the intersection is 16, renaming one shared step
    // in `test` alone drops it back to 15, the loop stops comparing it, and
    // `test_build`'s copy can change freely. Raise it with the membership.
    // この数値は実際の共通部分の数であり、それを超えてずれてよい下限ではない: 共通部分が 16 なのにここに
    // 15 と書いていると、`test` 側だけで共通ステップを 1 つ改名すると 15 に戻り、ループはそれを比較しなく
    // なって、`test_build` 側のコピーを自由に変えられてしまう。メンバーが増えたら一緒に上げること。
    expect(buildShared.length).toBeGreaterThanOrEqual(16);
    for (const n of buildShared) {
      if (n === 'Install dependencies') continue;
      expect(b.get(n), `step "${n}" drifted between test_build and test`).toBe(
        t.get(n),
      );
    }
    // The one step pair the loop above skips is the only body duplicated
    // verbatim between the two jobs: the sampler, the kill trap and the
    // install command must stay identical, or the shards install differently
    // from how the build installed. Only `env` and `if` may differ, and each
    // difference is stated below instead of hidden by the skip.
    // 上のループがスキップする唯一のステップの組は、2 つのジョブ間でそのまま複製されている唯一の本体:
    // サンプラー、kill の trap、インストールコマンドは同一でなければならず、さもないとシャードはビルド時と
    // 違う方法でインストールすることになる。異なってよいのは `env` と `if` だけで、それぞれの違いはスキップで
    // 隠すのではなく下で明記する。
    const install = (job) =>
      (ci.jobs[job].steps ?? []).find(
        (candidate) => candidate.name === 'Install dependencies',
      );
    const withoutVariants = (job) => {
      const { env: _env, if: _if, ...rest } = install(job);
      return JSON.stringify(canon(rest));
    };
    expect(
      withoutVariants('test_build'),
      'Install dependencies drifted between test_build and test',
    ).toBe(withoutVariants('test'));
    expect(install('test_build').env).toEqual({ QWEN_SKIP_PREPARE: '1' });
    expect(install('test').env).toEqual({
      QWEN_SKIP_PREPARE: '1',
      QWEN_SKIP_NOTICE_GENERATION: '1',
      // The test step's HOME override would hide the corepack cache install
      // warms here; pin COREPACK_HOME to a fixed path under runner.temp so
      // the warmup hits it (the install body clears that exact path first).
      // テストステップの HOME 上書きは、ここでインストールが温めた corepack キャッシュを見えなくしてしまう。
      // COREPACK_HOME を runner.temp 配下の固定パスにしてウォームアップがそれを使うようにする
      // （インストール本体はまさにそのパスを最初に消去する）。
      COREPACK_HOME: '${{ runner.temp }}/qwen-ci-corepack',
    });
    // Observed on the fleet: the pinned cache entry existed with its pnpm
    // binary missing, corepack trusts an existing entry without re-verifying
    // its files, and Install dependencies died instantly with
    // MODULE_NOT_FOUND (main runs 41876940141, 41889761157, 41927887452).
    // What left the entry incomplete is undetermined; _work/_temp survives
    // across jobs on self-hosted runners (the lint job's isolated-HOME step
    // documents the same fact), so such state persists. Every copy of the
    // shared install body must clear the cache before corepack runs, and the
    // guard must match ONLY the shard-owned path: a runner-exported shared
    // COREPACK_HOME (test_build) and lint's run-unique home — already warmed
    // by the hosted pnpm-store step — must never be deletion targets. The
    // execution test below holds the semantics; these pins hold the spelling.
    // ランナー群で観測された事象: 固定したキャッシュエントリは存在するのに pnpm のバイナリが欠けており、
    // corepack は既存のエントリをファイルの再検証なしに信用するため、Install dependencies が
    // MODULE_NOT_FOUND で即座に落ちた（main の実行 41876940141, 41889761157, 41927887452）。何がエントリを
    // 不完全にしたかは不明。セルフホストのランナーでは _work/_temp がジョブをまたいで残る（lint ジョブの
    // 隔離 HOME のステップも同じ事実を記している）ので、そのような状態は持続する。共有インストール本体の
    // すべてのコピーは corepack を実行する前にキャッシュを消去しなければならず、ガードはシャード専用の
    // パスだけに一致しなければならない: ランナーが export した共有の COREPACK_HOME（test_build）と、
    // ホステッドの pnpm-store ステップで既に温められた lint の実行ごとに固有のホームは、決して削除対象に
    // してはならない。下の実行テストが意味を、ここでの固定が綴りを守る。
    for (const job of ['test_build', 'test', 'lint_and_static']) {
      const body = String(install(job).run ?? '');
      expect(
        body,
        `${job} must scope the reset to the shard-owned path`,
      ).toContain(
        'if [ -n "${RUNNER_TEMP:-}" ] && [ "${COREPACK_HOME:-}" = "${RUNNER_TEMP:-}/qwen-ci-corepack" ]; then',
      );
      const reset = body.indexOf('rm -rf -- "${COREPACK_HOME}"');
      expect(
        reset,
        `${job} must reset the pinned corepack cache`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        body.indexOf('corepack pnpm install'),
        `${job} must reset the cache before corepack runs`,
      ).toBeGreaterThan(reset);
    }
    // The test step must keep sharing the cache install warms: a drifted
    // COREPACK_HOME sends the vitest globalSetup warmup back to the cold
    // npmjs download whose ETIMEDOUT flake #16328 removed.
    // テストステップはインストールが温めたキャッシュを共有し続けなければならない: COREPACK_HOME がずれると、
    // vitest の globalSetup のウォームアップが、#16328 で取り除いた ETIMEDOUT で不安定になる冷えた状態の
    // npmjs からのダウンロードに戻ってしまう。
    expect(
      ci.jobs.test.steps.find(
        (s) => s.name === 'Run tests and generate reports',
      ).env.COREPACK_HOME,
    ).toBe(install('test').env.COREPACK_HOME);
    const namesIn = (job) => (ci.jobs[job].steps ?? []).map((x) => x.name);
    // Values alone are order-blind, and order is load-bearing here: `steps`
    // exposes only steps that already ran, and a missing property reads as
    // ''. Moving `Use trusted CI profile` below its consumers changes no
    // serialized value while every `ci_profile == 'full'` gate reads '' and
    // the lane completes green having built and uploaded nothing.
    // 値だけでは順序が見えないが、ここでは順序が重要: `steps` は既に実行されたステップしか公開せず、
    // 存在しないプロパティは '' と読まれる。`Use trusted CI profile` をその利用者より下に移しても
    // シリアライズされた値は変わらないが、すべての `ci_profile == 'full'` ゲートが '' を読み、レーンは
    // 何もビルドもアップロードもせずに緑で完了してしまう。
    const buildSharedSet = new Set(buildShared);
    expect(
      namesIn('test_build').filter((n) => t.has(n)),
      'shared prelude reordered between test_build and test',
    ).toEqual(namesIn('test').filter((n) => buildSharedSet.has(n)));
    // The serializer is the guard's eyes: both sides of every comparison below
    // flow through it, so a regression that drops nested fields compares `{}`
    // to `{}` and the drift loop reports green — the exact array-replacer blind
    // spot the recursion above replaced. Pin a known nested key on the
    // serialized OUTPUT rather than on canon alone, because the regression that
    // matters is a call site swapped back to an allowlist, which a canon-only
    // fixture cannot see.
    // シリアライザーはガードの目である: 下のすべての比較の両側がそれを通るので、入れ子のフィールドを
    // 落とす退行があると `{}` と `{}` を比較してずれ検出のループは緑を報告する — 上の再帰が置き換えた
    // 配列 replacer の盲点そのもの。canon 単体ではなくシリアライズした「出力」に既知の入れ子キーを固定する。
    // 問題になる退行は呼び出し箇所が許可リスト方式に戻されることで、canon だけのテストデータでは
    // それが見えないから。
    expect(t.get('Checkout')).toContain('"fetch-depth":1');
    const shared = [...t.keys()].filter((n) => l.has(n));
    // The prelude is what is duplicated; if this floor ever drops, steps
    // were renamed apart and the guard is no longer guarding anything. 13 and
    // not 12: the collector is deliberately in both jobs, so it is in the
    // intersection, and a floor below the real count lets any one shared step
    // be deleted out of either job without turning this red.
    // 複製されているのは前段（prelude）。この下限が下がったら、ステップの名前が別々に変えられ、ガードは
    // もう何も守っていない。12 ではなく 13: 収集ステップは意図的に両方のジョブにあるので共通部分に含まれ、
    // 実際の数より低い下限だと、共通ステップのどれか 1 つをどちらかのジョブから消してもここが赤にならない。
    expect(shared.length).toBeGreaterThanOrEqual(13);
    // One deliberate divergence: lint maps java_only to its full payload
    // and adds the scripts/tests lane, where every other job skips. The
    // step must equal test's in everything else.
    // 意図的な相違が 1 つある: lint は java_only を自分のフル処理に対応付け、他のすべてのジョブが
    // スキップするところで scripts/tests のレーンを追加する。それ以外の点ではステップは test のものと
    // 等しくなければならない。
    const profileStep = 'Use trusted CI profile';
    const stepOf = (job, name) =>
      (ci.jobs[job].steps ?? []).find((x) => x.name === name);
    const lintProfile = stepOf('lint_and_static', profileStep);
    const testProfile = stepOf('test', profileStep);
    const { run: lintRun, ...lintRest } = lintProfile;
    const { run: testRun, ...testRest } = testProfile;
    expect(lintRest).toEqual(testRest);
    expect(lintRun).toContain(
      'java_only)\n    profile=full\n    scripts_unit=true',
    );
    expect(testRun).toContain('docs_only|github_ci_only|java_only|full) ;;');
    // Strip lint's java_only additions; what is left is test's step.
    // lint の java_only 用の追加分を取り除く。残ったものは test のステップそのものになるはず。
    const lintBase = lintRun
      .replace('scripts_unit=false\n', '')
      .replace(/\n {2}# A change confined[\s\S]*?java_only\)\n[\s\S]*?;;/, '')
      .replace(
        'docs_only|github_ci_only|full',
        'docs_only|github_ci_only|java_only|full',
      )
      .replace(
        'echo "scripts_unit=${scripts_unit}" >> "${GITHUB_OUTPUT}"\n',
        '',
      );
    expect(lintBase).toBe(testRun);
    // The lint prelude installs on docs_only and github_ci_only as well as
    // full so the Prettier lane can run there (#16872, #16899); test's prelude
    // stays full-gated because a docs_only or github_ci_only change runs no
    // test payload. The `if` is the only field that diverges for these steps —
    // pin the divergence exactly below and compare everything else here.
    // Install dependencies already strips `if` in byName (its build guard
    // differs too), so it is not in this list.
    // lint の前段は full に加えて docs_only と github_ci_only でもインストールを行い、そこで Prettier の
    // レーンを実行できるようにしている（#16872, #16899）。test の前段は full だけにゲートされたまま:
    // docs_only や github_ci_only の変更ではテストを何も実行しないから。これらのステップで異なるのは `if`
    // だけ — 下でその相違を正確に固定し、それ以外はここで比較する。Install dependencies は byName で既に
    // `if` を取り除いている（ビルドのガードも異なるため）ので、この一覧には含めない。
    const PRELUDE_IF_DIVERGENCE = [
      'Set up Node.js 22.x (hosted)',
      'Cache pnpm store (hosted)',
      'Use pre-installed Node.js (self-hosted)',
      'Configure persistent npm cache (self-hosted)',
      'Configure npm for rate limiting',
      'Disk floor gate (self-hosted)',
      'Report npm cache usage (self-hosted)',
    ];
    for (const n of shared) {
      if (n === profileStep) continue;
      if (PRELUDE_IF_DIVERGENCE.includes(n)) continue;
      expect(l.get(n), `step "${n}" drifted between the two jobs`).toBe(
        t.get(n),
      );
    }
    for (const n of PRELUDE_IF_DIVERGENCE) {
      const testStep = stepOf('test', n);
      const lintStep = stepOf('lint_and_static', n);
      const { if: _testIf, ...testRest } = testStep;
      const { if: _lintIf, ...lintRest } = lintStep;
      expect(canon(lintRest), `${n} drifted beyond its gate`).toEqual(
        canon(testRest),
      );
      expect(
        String(testStep.if),
        `${n}: test prelude must stay full-gated`,
      ).toContain("steps.ci_profile.outputs.ci_profile == 'full'");
      expect(String(lintStep.if), `${n}: lint gate widened off contract`).toBe(
        String(testStep.if).replace(
          "steps.ci_profile.outputs.ci_profile == 'full'",
          "(steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'docs_only' || steps.ci_profile.outputs.ci_profile == 'github_ci_only')",
        ),
      );
    }
    // The exemption above is only for the field that must differ: the shard
    // install carries the build guard, and the lint install must not.
    // 上の除外は異なっていなければならないフィールドのためだけのもの: シャードのインストールはビルドの
    // ガードを持ち、lint のインストールは持ってはならない。
    expect(String(install('test')?.if ?? '')).toContain(
      "needs.test_build.result == 'success'",
    );
    expect(String(install('lint_and_static')?.if ?? '')).not.toContain(
      'needs.test_build',
    );
    // Positive pin on the widening this lane depends on: byName strips the
    // install `if` (the build guard differs) and PRELUDE_IF_DIVERGENCE excludes
    // Install, so without this assertion deleting the `|| docs_only` or
    // `|| github_ci_only` arm here would pass every suite while silently
    // dropping the install that provides Prettier on those profiles
    // (#16872, #16899).
    // このレーンが依存している拡大部分を肯定的に固定する: byName はインストールの `if` を取り除き（ビルドの
    // ガードが異なるため）、PRELUDE_IF_DIVERGENCE は Install を除外しているので、このアサーションが無いと、
    // ここの `|| docs_only` や `|| github_ci_only` の分岐を消しても全スイートが通り、それらのプロファイルで
    // Prettier を提供するインストールが黙って落ちてしまう（#16872, #16899）。
    expect(String(install('lint_and_static')?.if ?? '')).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'docs_only' || steps.ci_profile.outputs.ci_profile == 'github_ci_only') }}",
    );
    // Name-keyed maps are order-blind, and order is load-bearing here: the
    // `steps` context only exposes steps that have already run, and a
    // nonexistent property reads as '' — so if `Use trusted CI profile`
    // (id: ci_profile) ever lands below its consumers, every
    // `ci_profile == 'full'` gate evaluates '' == 'full' and the lane
    // completes green having executed nothing.
    // 名前をキーにしたマップは順序が見えないが、ここでは順序が重要: `steps` コンテキストは既に実行された
    // ステップしか公開せず、存在しないプロパティは '' と読まれる — そのため `Use trusted CI profile`
    // （id: ci_profile）がその利用者より下に来ると、すべての `ci_profile == 'full'` ゲートが '' == 'full' と
    // 評価され、レーンは何も実行せずに緑で完了する。
    const sharedSet = new Set(shared);
    expect(
      namesIn('lint_and_static').filter((n) => sharedSet.has(n)),
      'shared prelude reordered between the two jobs',
    ).toEqual(namesIn('test').filter((n) => sharedSet.has(n)));
    const lintNames = namesIn('lint_and_static');
    expect(ci.jobs.lint_and_static.env?.QWEN_SKIP_PREPARE).toBeUndefined();
    expect(
      ci.jobs.lint_and_static.env?.QWEN_SKIP_NOTICE_GENERATION,
    ).toBeUndefined();
    expect(
      lintNames.indexOf('Check serve fast-path bundle closure'),
    ).toBeLessThan(lintNames.indexOf('Run i18n check'));
    expect(lintNames.indexOf('Use trusted CI profile')).toBeLessThan(
      lintNames.indexOf('Install dependencies'),
    );
    // The incremental opt-in is two pieces — the job-level LINT_BASE_SHA
    // binding and the history fetch — and neither was pinned: dropping the
    // env, deleting the step or reordering it left every suite green while
    // each PR quietly paid for the whole-repository scan this feature exists
    // to remove (full scanning IS the designed fallback).
    // インクリメンタル（差分）lint の有効化は 2 つの部品 — ジョブ単位の LINT_BASE_SHA の束縛と履歴の
    // 取得 — から成るが、どちらも固定されていなかった: env を消しても、ステップを削除・並べ替えても全スイートは
    // 緑のままで、各 PR はこの機能が取り除くために存在するリポジトリ全体のスキャンのコストを黙って払っていた
    // （全体スキャンこそが設計上のフォールバックなので失敗しない）。
    expect(String(ci.jobs.lint_and_static.env?.LINT_BASE_SHA)).toContain(
      'github.event.pull_request.base.sha',
    );
    const lintStep = (name) => {
      const index = lintNames.indexOf(name);
      expect(index, `step "${name}" is missing`).toBeGreaterThan(-1);
      return index;
    };
    // Both steps above refetch shallow history, and a depth-1 fetch of the
    // base ref grafts the very commit LINT_BASE_SHA names: `merge-base` then
    // has no ancestry to walk and lint-scope falls back to a full scan.
    // 上の 2 つのステップはどちらも浅い履歴を取り直し、ベース ref の深さ 1 の取得は LINT_BASE_SHA が
    // 指すまさにそのコミットを接ぎ木（graft）してしまう: すると `merge-base` は辿る祖先を持たず、
    // lint-scope は全体スキャンにフォールバックする。
    for (const refetch of [
      'Check the API contract version advances',
      'Report test growth',
    ]) {
      expect(
        lintStep('Fetch incremental lint history'),
        `"Fetch incremental lint history" must stay below "${refetch}"`,
      ).toBeGreaterThan(lintStep(refetch));
    }
    expect(lintStep('Fetch incremental lint history')).toBeLessThan(
      lintStep('Install linters'),
    );
    // Blobless is load-bearing, not an optimization: the job may already hold
    // a blobless merge base from `Report test growth`, and a plain fetch then
    // dies with `fatal: missing blob object` — silently, because this step is
    // continue-on-error — leaving every lane on the full scan.
    // blobless（--filter=blob:none）は最適化ではなく必須: ジョブは `Report test growth` から blobless の
    // マージベースを既に持っている可能性があり、そこで普通の取得をすると `fatal: missing blob object` で
    // 落ちる — このステップは continue-on-error なので黙って — そしてすべてのレーンが全体スキャンになる。
    const fetchStep = (ci.jobs.lint_and_static.steps ?? []).find(
      (s) => s.name === 'Fetch incremental lint history',
    );
    // Whole literal, not a `pull_request` substring: appending
    // `&& ... != 'docs_only'` keeps that token in place while dropping the
    // fetch on docs-only PRs, which run Prettier and so need the incremental
    // history too. Benign next to the freshness guard — continue-on-error
    // fails closed to a full scan — but it silently gives back the cost this
    // step exists to remove (#16918). No profile arm, for the same reason the
    // freshness guard carries none: every profile runs a lint lane, and on a
    // skip_ci PR the profile output is empty rather than a profile name.
    // `pull_request` という部分文字列ではなくリテラル全体で比較する: `&& ... != 'docs_only'` を付け足しても
    // そのトークンは残るが、ドキュメントだけの PR では取得が落ちる。そうした PR も Prettier を実行するので
    // 差分用の履歴が必要。鮮度ガードに比べれば無害 — continue-on-error は全体スキャンに安全側で倒れる —
    // だが、このステップが取り除くために存在するコストを黙って戻してしまう（#16918）。プロファイルの分岐を
    // 持たないのは鮮度ガードがそれを持たないのと同じ理由: どのプロファイルも lint レーンを実行し、skip_ci の
    // PR ではプロファイルの出力はプロファイル名ではなく空になるから。
    expect(String(fetchStep?.if)).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' }}",
    );
    // Comments stripped: the rationale above the command names the flag too,
    // and a pin satisfied by prose would go green with the flag deleted.
    // コメントは取り除く: コマンドの上の説明文もフラグ名を含んでいるので、説明文で満たされる固定だと
    // フラグを消しても緑になってしまう。
    const fetchCode = String(fetchStep?.run)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(fetchCode).toContain(
      'fetch --no-tags --depth=100 --filter=blob:none',
    );
    expect(fetchCode).toContain(
      'git config --unset remote.origin.partialclonefilter',
    );
    // A fixed window is not enough: main moves 50-100 commits a day, so a
    // 100-commit depth expires in about a day and every longer-lived PR paid
    // for a full scan. The deepen retry is what keeps them incremental.
    // 固定の範囲では不十分: main は 1 日に 50〜100 コミット進むので、100 コミットの深さは約 1 日で期限切れに
    // なり、それより長く生きる PR はすべて全体スキャンのコストを払っていた。deepen による再試行が、それらを
    // 差分のままに保つ。
    expect(fetchCode).toContain('--deepen=');
    // Pin the mechanism, not the flag: each of these can be deleted while a
    // bare `--deepen=` substring survives.
    // フラグではなく仕組みを固定する: 以下のどれも、素の `--deepen=` という部分文字列を残したまま削除できてしまう。
    expect(fetchCode).toContain(
      'fetch --no-tags --deepen=300 --filter=blob:none',
    );
    expect(fetchCode).toContain('git merge-base --all "${LINT_BASE_SHA}" HEAD');
    expect(fetchCode).toContain('history_usable || state=$?');
    expect(fetchCode).toContain("reason='deepen fetch aborted'; break;");
    expect(fetchCode).toContain(
      'git rev-list "${merge_base}..HEAD" "${merge_base}..${LINT_BASE_SHA}"',
    );
    expect(fetchCode).toContain('grep -qxF -f "${shallow}" <<< "${above}"');
    expect(fetchCode).toMatch(/for _attempt in 1 2 3/);
    expect(fetchCode).toContain('Incremental lint history:');
  });

  it.skipIf(process.platform === 'win32')(
    'executes the shared corepack reset only against the shard-owned path',
    () => {
      // Semantic witness for the reset guard. The string pins above hold its
      // spelling, but a guard that never executes satisfies every one of
      // them (the verify-pr round on 01d2b116 survived exactly that mutant),
      // so run the shipped fragment — sliced from the real install body, not
      // a copy — and watch what it deletes. The environment is built from
      // scratch: this suite also runs inside CI shards that export their own
      // COREPACK_HOME and RUNNER_TEMP, and inheriting those would point the
      // cleanup at the running job's own directories.
      // リセットガードの意味を確かめる証人テスト。上の文字列の固定は綴りを守るが、決して実行されない
      // ガードもそれらすべてを満たしてしまう（01d2b116 での verify-pr のラウンドではまさにその変異体が
      // 生き残った）。そこで出荷される断片を — コピーではなく本物のインストール本体から切り出して —
      // 実行し、何が削除されるかを観察する。環境変数はゼロから組み立てる: このスイートは独自の
      // COREPACK_HOME と RUNNER_TEMP を export した CI シャード内でも動くので、それらを継承すると、
      // 実行中のジョブ自身のディレクトリを掃除対象にしてしまう。
      // 【補足】cells の各ケース: シャード専用キャッシュだけは消え、共有キャッシュ・lint の実行固有ホーム・
      // 変数未設定時の既定キャッシュ・空文字の場合は残ること。無関係な bystander ファイルも残ること。
      const step = ci.jobs.test.steps.find(
        (s) => s.name === 'Install dependencies',
      );
      const body = String(step.run ?? '');
      const start = body.indexOf('if [ -n "${RUNNER_TEMP:-}" ]');
      const end = body.indexOf('corepack pnpm install');
      expect(
        start,
        'reset guard is missing from the install body',
      ).toBeGreaterThanOrEqual(0);
      expect(end, 'reset must sit before the corepack install').toBeGreaterThan(
        start,
      );
      const fragment = body.slice(start, end);
      const cells = [
        {
          name: 'shard-owned cache is cleared',
          home: (temp) => join(temp, 'qwen-ci-corepack'),
          cleared: true,
        },
        {
          name: 'runner-exported shared cache survives',
          home: (_temp, root) => join(root, 'shared-corepack'),
          cleared: false,
        },
        {
          name: 'lint run-unique warmed home survives',
          home: (temp) =>
            join(temp, 'qwen-lint-home-42-1', '.cache', 'node', 'corepack'),
          cleared: false,
        },
        {
          name: 'unset variable leaves the default cache alone',
          home: null,
          cleared: false,
        },
        {
          name: 'empty variable is not a deletion target',
          home: () => '',
          cleared: false,
        },
      ];
      for (const cell of cells) {
        const root = mkdtempSync(join(tmpdir(), 'corepack-reset-'));
        try {
          const temp = join(root, 'temp');
          const home = join(root, 'home');
          mkdirSync(temp, { recursive: true });
          mkdirSync(home, { recursive: true });
          // With no COREPACK_HOME the default cache is the deletion target
          // a naive guard would reach; give every cell a marker to watch.
          // COREPACK_HOME が無い場合、素朴なガードが到達してしまう削除対象は既定のキャッシュ。
          // すべてのケースに、観察用のマーカーファイルを置く。
          const target =
            cell.home === null
              ? join(home, '.cache', 'node', 'corepack')
              : cell.home(temp, root);
          const marker = join(target, 'v1', 'pnpm', '11.24.0', '.corepack');
          if (target) {
            mkdirSync(join(target, 'v1', 'pnpm', '11.24.0'), {
              recursive: true,
            });
            writeFileSync(marker, '{}');
          }
          const bystander = join(root, 'bystander');
          mkdirSync(bystander, { recursive: true });
          writeFileSync(join(bystander, 'sentinel'), 'keep');
          const env = {
            PATH: process.env.PATH,
            HOME: home,
            RUNNER_TEMP: temp,
          };
          if (cell.home !== null) env.COREPACK_HOME = target;
          execFileSync(
            'bash',
            ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', fragment],
            { env, cwd: root },
          );
          if (cell.cleared) {
            expect(existsSync(target), cell.name).toBe(false);
          } else if (target) {
            expect(existsSync(marker), cell.name).toBe(true);
          }
          expect(existsSync(join(bystander, 'sentinel')), cell.name).toBe(true);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );

  // 【補足】「Fetch incremental lint history」ステップを、git を偽のシェル関数（gitShim）に差し替えて実行し、
  // deepen（履歴を深く取り直す）の再試行ロジックを検証する表。列の意味:
  //   [ラベル, 何回目の deepen で失敗させるか(0=失敗しない), 何回成功後に浅いクローンでなくなるか,
  //    何回成功後にマージベースが曖昧（複数）になるか, 期待する試行回数, 成功した deepen 回数, 警告理由]
  // 理由がある場合は ::warning:: とジョブサマリーに同じ文言が出ること、無い場合は何も出ないことを確認する。
  it.each([
    ['first fetch aborts', 1, 99, 99, 1, 0, 'deepen fetch aborted'],
    ['third fetch aborts', 3, 99, 99, 3, 2, 'deepen fetch aborted'],
    ['cap exhausted', 0, 99, 99, 3, 3, 'deepen cap reached'],
    ['initially ambiguous', 0, 99, 0, 0, 0, 'ambiguous merge base'],
    ['ambiguous after final deepen', 0, 99, 3, 3, 3, 'ambiguous merge base'],
    ['already usable', 0, 0, 99, 0, 0, null],
    ['shallow boundary recovered', 0, 1, 99, 1, 1, null],
  ])(
    'reports incremental history: %s',
    (
      _label,
      abortAt,
      readyAfter,
      ambiguousAfter,
      attempts,
      deepens,
      reason,
    ) => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-lint-history-'));
      try {
        const summary = join(dir, 'summary');
        const shallow = join(dir, 'shallow');
        writeFileSync(summary, '');
        writeFileSync(shallow, `${'e'.repeat(40)}\n`);
        const run = ci.jobs.lint_and_static.steps.find(
          (step) => step.name === 'Fetch incremental lint history',
        ).run;
        const gitShim = String.raw`
          attempts=0
          successes=0
          git() {
            case "$*" in
              *'fetch --no-tags --depth=100'*) return 0 ;;
              *'fetch --no-tags --deepen=300'*)
                attempts=$((attempts + 1))
                [ "$attempts" -ne "$ABORT_AT" ] || return 1
                successes=$((successes + 1)) ;;
              'merge-base --all '*)
                printf '%s\n' "$MERGE_BASE"
                if [ "$successes" -ge "$AMBIGUOUS_AFTER" ]; then
                  printf '%s\n' "$LINT_BASE_SHA"
                fi ;;
              'rev-parse --is-shallow-repository')
                if [ "$successes" -ge "$READY_AFTER" ]; then
                  echo false
                else
                  echo true
                fi ;;
              'rev-parse --git-path shallow') echo "$SHALLOW_PATH" ;;
              'rev-list --count '*) echo "$((100 + 300 * successes))" ;;
              'rev-list '*) printf '%s\n' "$BOUNDARY" ;;
              'config --unset remote.origin.partialclonefilter') return 0 ;;
              *) echo "unexpected git command: $*" >&2; return 97 ;;
            esac
          }
        `;
        const output = execFileSync(
          'bash',
          [
            '--noprofile',
            '--norc',
            '-e',
            '-o',
            'pipefail',
            '-c',
            `${gitShim}\n${run}\nprintf 'attempts=%s\\n' "$attempts"`,
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              LINT_BASE_SHA: 'a'.repeat(40),
              LINT_HEAD_SHA: 'b'.repeat(40),
              MERGE_BASE: 'c'.repeat(40),
              BOUNDARY: 'e'.repeat(40),
              SHALLOW_PATH: shallow,
              GITHUB_STEP_SUMMARY: summary,
              ABORT_AT: String(abortAt),
              READY_AFTER: String(readyAfter),
              AMBIGUOUS_AFTER: String(ambiguousAfter),
            },
          },
        );
        expect(output).toContain(`attempts=${attempts}\n`);
        if (reason) {
          const message = `Incremental lint history: ${deepens} deepen(s), base depth ${100 + 300 * deepens} — ${reason}`;
          expect(output).toContain(`::warning::${message}\n`);
          expect(readFileSync(summary, 'utf8')).toBe(`- ${message}\n`);
        } else {
          expect(output).not.toContain('::warning::');
          expect(readFileSync(summary, 'utf8')).toBe('');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("pins the disk-pressure collector's upload-artifact revision", () => {
    // The equality loop above compares the two jobs to EACH OTHER, so it is
    // structurally blind to both collectors moving together — exempting only
    // `with.name` put `uses:` back in scope for the one-sided case, but a
    // coordinated re-pin leaves both serializations equal and reports green.
    // The SHA-format regex on `Upload Test Results Artifact` is not a witness
    // either: it accepts any 40-hex revision, on a different step. Pin the
    // literal revision, resolved per job rather than through a single
    // name-keyed map, because the step carries the SAME name in both jobs.
    // 上の等価性のループは 2 つのジョブを「互いに」比較するので、両方の収集ステップが一緒に動くことには
    // 構造的に気付けない — `with.name` だけを除外したことで片側だけの変更については `uses:` が再び比較対象に
    // なったが、両方を揃えて固定し直すと両方のシリアライズ結果が等しいままで緑を報告する。
    // `Upload Test Results Artifact` に対する SHA 形式の正規表現も証人にはならない: それは任意の 40 桁 16 進の
    // リビジョンを受け入れ、しかも別のステップに対するもの。リテラルのリビジョンを固定し、名前をキーにした
    // 1 つのマップではなくジョブごとに解決する。ステップは両ジョブで「同じ」名前を持つから。
    const PIN =
      'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a';
    for (const job of ['test', 'lint_and_static']) {
      const collector = (ci.jobs[job].steps ?? []).find(
        (s) => s.name === 'Upload disk-pressure samples',
      );
      expect(
        collector?.uses,
        `${job}: 'Upload disk-pressure samples' must stay on ${PIN}`,
      ).toBe(PIN);
      // Same coordinated-edit blindness, second field: no suite pins the
      // sample window. Literal 14, not a shared constant — the JUnit
      // `Upload Test Results Artifact` step deliberately retains 7.
      // 揃えて編集されると見えないのは 2 つ目のフィールドも同じ: どのスイートもサンプルの保持期間を
      // 固定していない。共有定数ではなくリテラルの 14 — JUnit の `Upload Test Results Artifact` ステップは
      // 意図的に 7 日にしている。
      expect(
        collector?.with?.['retention-days'],
        `${job}: disk-pressure samples must stay retained for 14 days`,
      ).toBe(14);
    }
  });

  it('keeps the moved lint/static payload present, gated, and out of test', () => {
    // The shared-prelude equality above only sees the name INTERSECTION; the
    // twenty moved steps — the payload this job exists to run — were pinned
    // by nothing: deleting `Run Prettier`, flipping its gate to
    // `docs_only`, or re-adding a copy to `test` all left every suite
    // green. A required check that silently stops running ESLint or the
    // lockfile audit still reports green on every PR; pin the payload by
    // name, order and gate. Run Prettier is the payload's own divergence
    // (PRETTIER_GATE below), and two steps outside the payload deliberately
    // carry different gates and are asserted as such below — do not
    // "normalise" them: the size gate must run on github_ci_only PRs (a PR
    // touching only the whitelisted helper/workflow files is exactly the one
    // most likely to breach the 500 KB workflow limit), and the helper-checks
    // step IS the github_ci_only fast path.
    // 上の共通前段の等価性は名前の「共通部分」しか見ない。移動した 20 個のステップ — このジョブが実行する
    // ために存在する本体（payload）— は何にも固定されていなかった: `Run Prettier` を削除しても、その
    // ゲートを `docs_only` に反転しても、コピーを `test` に戻しても、全スイートは緑のままだった。ESLint や
    // ロックファイル監査を黙って実行しなくなった必須チェックも、すべての PR で緑を報告する。本体を名前・
    // 順序・ゲートで固定する。Run Prettier は本体の中での相違点（下の PRETTIER_GATE）で、本体外の 2 つの
    // ステップは意図的に異なるゲートを持ち、下でそのとおりに検証している — それらを「正規化」しないこと:
    // サイズのゲートは github_ci_only の PR でも実行しなければならず（許可リストにあるヘルパー/ワークフロー
    // ファイルだけを触る PR こそ、500 KB のワークフロー上限を超える可能性が最も高い）、ヘルパーチェックの
    // ステップは github_ci_only の高速経路そのものである。
    const FULL_PAYLOAD = [
      'Audit critical runtime dependencies',
      'Check lockfile',
      'Check desktop workspace isolation',
      'Check TUI dependency direction',
      'Install linters',
      'Run ESLint',
      'Run actionlint',
      'Run shellcheck',
      'Run yamllint',
      'Run Prettier',
      'Run sensitive keyword linter',
      'Run i18n check',
      'Generate Web Shell and VS Code companion notices',
      'Check Web Shell and VS Code companion notices are up-to-date',
      'Run .github/scripts helper tests',
    ];
    const steps = ci.jobs.lint_and_static.steps ?? [];
    const stepByName = new Map(steps.map((x) => [x.name, x]));
    // The two checks that read the built tree moved to test_build, which
    // builds it anyway; Lint & Static used to build and bundle the CLI a
    // second time for them. They stay full-gated and required through
    // `Test (ubuntu-latest, Node 22.x)`.
    // ビルド済みツリーを読む 2 つのチェックは、どのみちそれをビルドする test_build に移った。以前は
    // Lint & Static がそれらのために CLI をもう一度ビルド・バンドルしていた。それらは full でゲートされ、
    // `Test (ubuntu-latest, Node 22.x)` を通じて必須のまま。
    const buildSteps = new Map(
      (ci.jobs.test_build.steps ?? []).map((x) => [x.name, x]),
    );
    for (const [name, command] of [
      [
        'Check serve fast-path bundle closure',
        'node scripts/check-serve-fast-path-bundle.js',
      ],
      [
        'Check core subpath exports resolve',
        'npm run check:core-subpath-exports',
      ],
      // The generator imports core's dist.
      // 生成スクリプトは core の dist を import する。
      ['Generate settings schema', 'npm run generate:settings-schema'],
      [
        'Check settings schema is up-to-date',
        'git status --porcelain packages/vscode-ide-companion/schemas/settings.schema.json',
      ],
    ]) {
      expect(stepByName.has(name), name).toBe(false);
      expect(buildSteps.get(name)?.run, name).toContain(command);
      expect(buildSteps.get(name)?.if, name).toContain("ci_profile == 'full'");
    }
    expect(buildSteps.get('Build').env?.DEV).toBe('true');
    const buildOrder = [...buildSteps.keys()];
    expect(buildOrder.indexOf('Check serve fast-path bundle closure')).toBe(
      buildOrder.indexOf('Build') + 1,
    );
    // A java_only change runs scripts/tests here instead of in the shards.
    // java_only の変更では、シャードではなくここで scripts/tests を実行する。
    const javaSuites = stepByName.get(
      'Run scripts/tests for a Java-only change',
    );
    expect(javaSuites.if).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.scripts_unit == 'true' }}",
    );
    expect(javaSuites.run).toContain(
      "git grep -l -E 'managed-agent-server/|sdk-java/' -- 'scripts/tests/*.test.*'",
    );
    expect(javaSuites.run).toContain(
      'npm run test:scripts:unit -- "${suites[@]}"',
    );
    const testNames = new Set((ci.jobs.test.steps ?? []).map((x) => x.name));
    const prelude = new Set((ci.jobs.test.steps ?? []).map((x) => x.name));
    // Order and completeness in one shot: the full-gated steps that are not
    // part of the shared prelude must be exactly this list, in this order.
    // 順序と網羅性を一度に確認する: full でゲートされ、共通前段に含まれないステップは、ちょうどこの一覧で、
    // この順序でなければならない。
    expect(
      steps
        .filter(
          (x) =>
            String(x.if ?? '').includes("ci_profile == 'full'") &&
            !prelude.has(x.name),
        )
        .map((x) => x.name),
    ).toEqual(FULL_PAYLOAD);
    const generateNotices = stepByName.get(
      'Generate Web Shell and VS Code companion notices',
    ).run;
    expect(generateNotices).toContain(
      'npm run generate:notices --workspace=@qwen-code/web-shell',
    );
    expect(generateNotices).toContain(
      'npm run generate:notices --workspace=qwen-code-vscode-ide-companion',
    );
    expect(
      stepByName.get(
        'Check Web Shell and VS Code companion notices are up-to-date',
      ).run,
    ).toContain(
      'git status --porcelain packages/vscode-ide-companion/NOTICES.txt packages/web-shell/NOTICES.txt',
    );
    const checkNotices = stepByName.get(
      'Check Web Shell and VS Code companion notices are up-to-date',
    );
    expect(checkNotices['continue-on-error']).toBeUndefined();
    expect(checkNotices.run).toContain(
      'if [[ -n $(git status --porcelain packages/vscode-ide-companion/NOTICES.txt packages/web-shell/NOTICES.txt) ]]; then',
    );
    expect(checkNotices.run).toContain('exit 1');
    // Name, order and gate were pinned, but only the two notices steps had a
    // command body pinned: emptying `Run ESLint`'s `run:` or repointing it at
    // `true` left every suite green while the required check stopped running
    // the tool it is named for. Pin the load-bearing substring of each body —
    // NOT whitespace-exact text, so reformatting one of the multi-line blocks
    // stays benign. Totality is asserted below, not left to a missing key:
    // `toContain` coerces `undefined` to the literal string "undefined", so a
    // body containing that word would pass with its command unpinned.
    // 名前・順序・ゲートは固定されていたが、コマンド本体が固定されていたのは通知（notices）の 2 ステップ
    // だけだった: `Run ESLint` の `run:` を空にしたり `true` に向け直したりしても全スイートは緑のままで、
    // 必須チェックはその名前の由来であるツールを実行しなくなっていた。各本体の要となる部分文字列を固定する
    // — 空白まで厳密なテキストではないので、複数行ブロックの整形を変えても問題ない。全件そろっていることは
    // キーの欠落に任せず下で検証する: `toContain` は `undefined` を文字列 "undefined" に変換するので、
    // その単語を含む本体だとコマンドが固定されないまま通ってしまう。
    const LOAD_BEARING_RUN = {
      'Audit critical runtime dependencies': 'npm run audit:runtime:critical',
      'Check lockfile': 'npm run check:lockfile',
      'Check desktop workspace isolation': 'npm run check:desktop-isolation',
      'Check TUI dependency direction': 'npm run check:tui-dep-direction',
      'Install linters': 'node scripts/lint.js --setup',
      'Run ESLint': 'node scripts/lint.js --eslint',
      'Run actionlint': 'node scripts/lint.js --actionlint',
      'Run shellcheck': 'node scripts/lint.js --shellcheck',
      'Run yamllint': 'node scripts/lint.js --yamllint',
      'Run Prettier': 'node scripts/lint.js --prettier',
      'Run sensitive keyword linter':
        'node scripts/lint.js --sensitive-keywords',
      'Run i18n check': 'npm run check-i18n',
      'Generate Web Shell and VS Code companion notices':
        'npm run generate:notices --workspace=@qwen-code/web-shell',
      'Check Web Shell and VS Code companion notices are up-to-date':
        'git status --porcelain packages/vscode-ide-companion/NOTICES.txt',
      'Run .github/scripts helper tests':
        'node --test --test-concurrency=1 ${{ env.HELPER_TESTS }}',
    };
    expect(
      Object.keys(LOAD_BEARING_RUN).sort(),
      'LOAD_BEARING_RUN drifted from FULL_PAYLOAD',
    ).toEqual([...FULL_PAYLOAD].sort());
    // Whole literal, not the `ci_profile == 'full'` substring filtered above:
    // an appended `&&` clause still matches that substring while dropping the
    // step from the unattended post-merge lane. Thirteen gates are identical;
    // Run Prettier also runs on docs_only and github_ci_only, because the
    // post-merge push lint checks every file with the lockfile's Prettier and
    // a profile that skips this lane lets a formatting-only break merge green
    // and redden main (#16872, #16899). Run ESLint also runs on
    // github_ci_only, for the same reason on the same whitelist: ESLint's
    // scope covers `.github/scripts/**/*.{js,mjs,cjs}`, so a PR touching only
    // a whitelisted helper used to pass this required check and redden the
    // next main push (#16958 item 3). It does NOT take docs_only — a
    // documentation-only change contains nothing ESLint opens. Both widened
    // gates still contain the `ci_profile == 'full'` substring, so both stay
    // in FULL_PAYLOAD above; only the literals differ.
    // 上でフィルタに使った `ci_profile == 'full'` の部分文字列ではなく、リテラル全体で比較する: `&&` 節を
    // 付け足してもその部分文字列には一致し続けるが、無人で動くマージ後のレーンからステップが落ちる。
    // 13 個のゲートは同一。Run Prettier は docs_only と github_ci_only でも実行する。マージ後の push の lint は
    // ロックファイルの Prettier ですべてのファイルを検査するので、このレーンをスキップするプロファイルが
    // あると、整形だけの崩れが緑でマージされて main を赤くするから（#16872, #16899）。Run ESLint も同じ理由・
    // 同じ許可リストで github_ci_only で実行する: ESLint の範囲は `.github/scripts/**/*.{js,mjs,cjs}` を含むので、
    // 許可リストのヘルパーだけを触る PR が以前はこの必須チェックを通過し、次の main への push を赤くしていた
    // （#16958 の項目 3）。docs_only では実行「しない」— ドキュメントだけの変更には ESLint が開くファイルが無い。
    // 拡大した 2 つのゲートはどちらも `ci_profile == 'full'` の部分文字列を含むので、上の FULL_PAYLOAD に
    // 残る。異なるのはリテラルだけ。
    const FULL_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile == 'full' }}";
    const PRETTIER_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'docs_only' || steps.ci_profile.outputs.ci_profile == 'github_ci_only') }}";
    const ESLINT_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'github_ci_only') }}";
    const WIDENED_GATES = {
      'Run Prettier': PRETTIER_GATE,
      'Run ESLint': ESLINT_GATE,
    };
    for (const n of FULL_PAYLOAD) {
      const step = stepByName.get(n);
      expect(testNames.has(n), `${n} leaked back into test`).toBe(false);
      expect(String(step.if), `${n} gate drifted`).toBe(
        WIDENED_GATES[n] ?? FULL_GATE,
      );
      expect(
        String(step.run ?? ''),
        `${n} no longer runs its load-bearing command`,
      ).toContain(LOAD_BEARING_RUN[n]);
      // Containment says the command is present, not that its failure reaches
      // the job. The body guard is `|| true`/`|| :`, not a bare `||`: the
      // helper-tests retry legitimately uses `|| {`. Both stay inside this
      // loop — two non-payload steps set continue-on-error on purpose.
      // 含まれていることはコマンドが存在することを示すだけで、その失敗がジョブに届くことは示さない。
      // 本体のガードは素の `||` ではなく `|| true`/`|| :`: ヘルパーテストの再試行は正当に `|| {` を使う。
      // どちらもこのループの中に置く — 本体外の 2 つのステップは意図的に continue-on-error を設定している。
      expect(
        step['continue-on-error'],
        `${n} must not swallow its own failure`,
      ).toBeUndefined();
      expect(
        String(step.run ?? ''),
        `${n} swallows its exit status`,
      ).not.toMatch(/\|\|\s*(true|:)/);
    }
    expect(
      String(buildSteps.get('Check settings schema is up-to-date').run),
      'settings-schema gate lost its exit 1',
    ).toContain('exit 1');
    // The two deliberately-different gates, pinned as they are.
    // 意図的に異なる 2 つのゲートを、現状のまま固定する。
    expect(String(stepByName.get('Check workflow file size').if)).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' }}",
    );
    expect(String(stepByName.get('GitHub CI helper checks').if)).toContain(
      "ci_profile == 'github_ci_only'",
    );
    expect(testNames.has('Check workflow file size')).toBe(false);
    expect(testNames.has('GitHub CI helper checks')).toBe(false);
  });

  it('classify_pr admits push in its event allowlist', () => {
    // `test` reads `needs.classify_pr.outputs.ubuntu_runner`. If classify_pr
    // stops accepting push, `test` still runs but that output is empty and
    // `fromJSON(... || '["ubuntu-latest"]')` silently demotes every
    // post-merge run to a scarce hosted runner.
    // Whole-literal, not a substring: `||`→`&&` anywhere in this allowlist
    // keeps every token in place while skipping classify_pr on a push. `test`
    // would still run (its own gate is `!cancelled()`-shaped), but with
    // `ubuntu_runner` empty it falls back through
    // `fromJSON(... || '["ubuntu-latest"]')` — every post-merge run silently
    // demoted to a scarce hosted runner, and `skip_ci`/`ci_profile` empty.
    // `test` は `needs.classify_pr.outputs.ubuntu_runner` を読む。classify_pr が push を受け付けなくなると、
    // `test` は実行されるがその出力は空になり、`fromJSON(... || '["ubuntu-latest"]')` によって、
    // マージ後のすべての実行が数の少ないホステッドランナーに黙って格下げされる。
    // 部分文字列ではなくリテラル全体で比較する: この許可リストのどこかで `||`→`&&` にしても、すべての
    // トークンはそのまま残り、push では classify_pr がスキップされる。`test` は実行される（自身のゲートは
    // `!cancelled()` の形）が、`ubuntu_runner` が空なので `fromJSON(... || '["ubuntu-latest"]')` に
    // フォールバックする — マージ後のすべての実行が数の少ないホステッドランナーに黙って格下げされ、
    // `skip_ci`/`ci_profile` も空になる。
    expect(condOf('classify_pr')).toBe(
      "${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' || github.event_name == 'workflow_dispatch' || github.event_name == 'push' }}",
    );
  });

  it('test accepts push while still excluding the nightly', () => {
    // The allowlist rewrite this guard exists to foreclose — `!cancelled()
    // && event != 'schedule' && (event == 'pull_request' || event ==
    // 'merge_group' || event == 'workflow_dispatch')` — contains no
    // `!= 'push'`, so it passes any exclusion-shaped check; the exclusivity
    // helper's positive half catches it instead (test is in PUSH_JOBS, so it
    // must reach push). The literal pin below covers what the evaluator
    // cannot: `!cancelled()` is substituted to a constant, so a gate that
    // loses that clause evaluates identically on every event and only the
    // whole-literal pin catches the change.
    // このガードが封じるために存在する許可リスト形式への書き換え — `!cancelled() && event != 'schedule' &&
    // (event == 'pull_request' || event == 'merge_group' || event == 'workflow_dispatch')` — には
    // `!= 'push'` が含まれないので、除外形式のチェックはどれも通ってしまう。代わりに排他性ヘルパーの
    // 肯定側がそれを捕まえる（test は PUSH_JOBS にあるので push に到達しなければならない）。下のリテラルの
    // 固定は評価器ではカバーできない部分を補う: `!cancelled()` は定数に置換されるので、その節を失った
    // ゲートはどのイベントでも同じ評価になり、変化を捕まえられるのはリテラル全体の固定だけ。
    expect(condOf('test')).toBe(
      "${{ !cancelled() && github.event_name != 'schedule' }}",
    );
  });

  it('keeps a post-merge run to exactly its expected jobs', () => {
    // The mirror of the nightly assertion, through the same helper: a `push:`
    // trigger fires the whole workflow, so every other job must exclude push
    // outright or gate on an allowlist that cannot contain it. Otherwise a
    // merge quietly becomes a full CI run — desktop_shell's cargo build
    // included.
    // 夜間実行のアサーションと対になるもので、同じヘルパーを使う: `push:` トリガーはワークフロー全体を
    // 起動するので、他のすべてのジョブは push を明示的に除外するか、それを含み得ない許可リストで
    // ゲートしなければならない。そうしないと、マージがこっそりフル CI の実行になる — desktop_shell の
    // cargo ビルドも含めて。
    assertEventReachesOnly('push', PUSH_JOBS);
  });

  it('checks out the commit the push reported, not the branch tip', () => {
    // `github.ref` resolves `refs/heads/main` at fetch time — a moving tip —
    // while the check run attaches to `github.sha`. Without a push arm the
    // lane can validate a tree it does not report on, and nothing detects it:
    // `Verify checkout includes expected head commit` is gated to
    // pull_request / merge_group, and its `merge-base --is-ancestor` check
    // passes for a newer tip regardless. Order matters as much as presence —
    // the arm has to sit before the `github.ref` fallback to ever be reached.
    // `github.ref` は取得時点で `refs/heads/main` に解決される — 動き続ける先端（tip）— 一方、チェックの
    // 実行結果は `github.sha` に紐付く。push の分岐が無いと、レーンは報告対象と違うツリーを検証し得るが、
    // それを検出するものは何も無い: `Verify checkout includes expected head commit` は pull_request /
    // merge_group にゲートされており、その `merge-base --is-ancestor` のチェックはより新しい先端なら
    // どのみち通る。存在と同じくらい順序も重要 — この分岐は `github.ref` へのフォールバックより前に
    // 置かなければ決して到達しない。
    for (const job of ['test', 'lint_and_static']) {
      const checkout = (ci.jobs[job].steps ?? []).find((s) =>
        String(s.uses ?? '').startsWith('actions/checkout'),
      );
      expect(checkout, job).toBeDefined();
      expect(String(checkout.with?.ref ?? ''), job).toBe(
        "${{ github.event.inputs.branch_ref || (github.event_name == 'pull_request' && github.event.pull_request.head.sha) || (github.event_name == 'merge_group' && github.event.merge_group.head_sha) || (github.event_name == 'push' && github.sha) || github.ref }}",
      );
    }
  });

  it('pins the two PR-only lanes to their whole checkout ref', () => {
    // Same order contract as above, for the two lanes that carry no push arm
    // and so cannot join that loop. Whole literal, not a substring: moving
    // `|| github.ref` ahead of the pull-request arm keeps every token in
    // place — `toContain(head.sha)` and `not.toContain('refs/pull/')` both
    // stay green — while the lane silently checks out the asynchronously
    // rebuilt merge ref this PR exists to avoid, and the ancestor guard still
    // passes because a newer merge tree contains the expected head.
    // 上と同じ順序の契約を、push の分岐を持たず、したがってあのループに加われない 2 つのレーンに適用する。
    // 部分文字列ではなくリテラル全体: `|| github.ref` を PR の分岐より前に移しても、すべてのトークンは
    // そのまま — `toContain(head.sha)` も `not.toContain('refs/pull/')` も緑のまま — なのに、レーンは
    // この PR が避けるために存在する、非同期に再構築されるマージ ref を黙ってチェックアウトし、より新しい
    // マージツリーは期待する先頭コミットを含むので祖先ガードも通ってしまう。
    const expectedRefs = {
      web_shell_e2e_smoke:
        "${{ github.event.inputs.branch_ref || (github.event_name == 'pull_request' && github.event.pull_request.head.sha) || github.ref }}",
      integration_no_ak:
        "${{ (github.event_name == 'pull_request' && github.event.pull_request.head.sha) || (github.event_name == 'merge_group' && github.event.merge_group.head_sha) || github.ref }}",
    };
    for (const [job, ref] of Object.entries(expectedRefs)) {
      const checkout = (ci.jobs[job].steps ?? []).find((s) =>
        String(s.uses ?? '').startsWith('actions/checkout'),
      );
      expect(checkout, job).toBeDefined();
      expect(String(checkout.with?.ref ?? ''), job).toBe(ref);
    }
  });

  it('collects and uploads coverage only from the post-merge run', () => {
    // Coverage is switched on by QWEN_CI_COVERAGE, which the unit-test step
    // sets only for push (main): pull-request runs had no reader for the
    // reports and paid about a fifth of the suite's wall time collecting
    // them. The upload gate must agree with the switch, or a PR run uploads
    // an empty artifact and a push run collects reports nobody keeps.
    // カバレッジは QWEN_CI_COVERAGE で有効になり、ユニットテストのステップはそれを push（main）のときだけ
    // 設定する: PR の実行にはレポートを読む人がおらず、その収集にスイートの実時間の約 5 分の 1 を払っていた。
    // アップロードのゲートはこのスイッチと一致しなければならない。さもないと PR の実行は空の成果物を
    // アップロードし、push の実行は誰も保存しないレポートを収集する。
    const run = stepOf('test', 'Run tests and generate reports');
    expect(run).toBeDefined();
    expect(String(run.env?.QWEN_CI_COVERAGE)).toBe(
      "${{ github.event_name == 'push' && '1' || '' }}",
    );
    const step = stepOf('test', 'Upload coverage reports');
    expect(step).toBeDefined();
    expect(String(step.if)).toBe(
      "${{ always() && needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile == 'full' && github.event_name == 'push' }}",
    );
    // The pull-request coverage comment was the artifact's only reader; with
    // no PR-side reports it has nothing to post and must stay gone.
    // PR へのカバレッジコメントがこの成果物の唯一の読み手だった。PR 側のレポートが無いので投稿する
    // ものが無く、このジョブは削除されたままでなければならない。
    expect(ci.jobs.post_coverage_comment).toBeUndefined();
  });

  // 【補足】concurrency グループ（同じグループの実行は同時に 1 つ）の式を固定する。main への push は
  // コミット SHA ごとに別グループにし、cancel-in-progress を main と release/ ブランチでは false にして、
  // マージ後の検証が後続の push で取り消されないようにする。
  it('scopes the concurrency group and keeps main uncancellable', () => {
    expect(String(ci.concurrency.group).trim()).toBe(
      "${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.head.repo.full_name || github.repository }}-${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && github.sha || github.head_ref || github.ref }}",
    );
    expect(String(ci.concurrency['cancel-in-progress']).trim()).toBe(
      "${{ github.ref != 'refs/heads/main' && !startsWith(github.ref, 'refs/heads/release/') }}",
    );
  });

  // 【補足】concurrency グループ式を実際に評価する表: [イベント, ref, head_ref, SHA ごとのグループか]。
  // main への push だけが SHA ごとに分かれ、他のイベントは従来どおり ref（または head_ref）単位であること。
  // ci.yml に加え、push/schedule/dispatch では e2e.yml のグループ式も同様に検証する。
  // フォーク元リポジトリ・SHA・再実行回数を変えても期待どおりのグループ名になることを総当たりで確認する。
  it.each([
    ['push', 'refs/heads/main', '', true],
    ['push', 'refs/heads/feat/e2e/example', '', false],
    ['push', 'refs/heads/release/example', '', false],
    ['schedule', 'refs/heads/main', '', false],
    ['workflow_dispatch', 'refs/heads/main', '', false],
    ['workflow_dispatch', 'refs/heads/release/example', '', false],
    ['pull_request', 'refs/pull/1/merge', 'feature', false],
    ['merge_group', 'refs/heads/gh-readonly-queue/main/pr-1', '', false],
  ])(
    'groups %s on %s without changing other events',
    (event, ref, headRef, perSha) => {
      const workflows = [ci];
      if (['push', 'schedule', 'workflow_dispatch'].includes(event)) {
        workflows.push(
          parse(readFileSync('.github/workflows/e2e.yml', 'utf8')),
        );
      }
      for (const workflow of workflows) {
        for (const sourceRepo of event === 'pull_request'
          ? ['one/fork', 'two/fork']
          : ['']) {
          for (const sha of ['a'.repeat(40), 'b'.repeat(40)]) {
            for (const attempt of [1, 2]) {
              const github = {
                workflow: workflow.name,
                repository: 'QwenLM/qwen-code',
                event_name: event,
                event: {
                  pull_request: { head: { repo: { full_name: sourceRepo } } },
                },
                ref,
                ref_name: ref.replace('refs/heads/', ''),
                head_ref: headRef,
                sha,
                run_id: attempt,
                run_attempt: attempt,
              };
              // Evaluate the actual YAML's string/boolean expressions. Exact
              // expression pins above and in e2e-workflow constrain this subset.
              // 実際の YAML の文字列/真偽値の式を評価する。上と e2e-workflow のテストにある式の厳密な固定が、
              // ここで扱える範囲（JS として評価できる部分集合）に式を制限している。
              const group = workflow.concurrency.group
                .trim()
                .replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
                  new Function('github', `return (${expression});`)(github),
                );
              const isCi = workflow === ci;
              const repoPart = isCi
                ? `${sourceRepo || github.repository}-`
                : '';
              const refPart = headRef || (isCi ? ref : github.ref_name);
              expect(group).toBe(
                `${workflow.name}-${event}-${repoPart}${perSha ? sha : refPart}`,
              );
            }
          }
        }
      }
    },
  );
});

// 【補足】PR トリガー停止に伴って引退したプラットフォーム感度の分類ジョブ（classify_platform）の扱いを確認する。
describe('platform lanes — the retired sensitivity classifier', () => {
  it('is gone from the workflow, whole', () => {
    // Off with the pull-request trigger it fed: nothing consumes its output,
    // so a surviving job would spend a hosted runner per pull request on a
    // classification no gate reads — and a surviving reference would consult
    // a job that no longer exists. Deleted means deleted everywhere.
    // それが出力を供給していた PR トリガーと一緒に停止した: その出力を使うものは何も無いので、ジョブが
    // 残っていると、どのゲートも読まない分類のために PR ごとにホステッドランナーを消費する — そして参照が
    // 残っていると、もう存在しないジョブを参照することになる。削除とは、どこからも削除することを意味する。
    expect(ci.jobs.classify_platform).toBeUndefined();
    expect(JSON.stringify(ci)).not.toContain('classify_platform');
  });

  it('keeps its classifier script tested for the restoration', () => {
    // The script layer stayed in place precisely so restoring the
    // pull-request trigger is a revert. A classifier that rotted untested in
    // the meantime would make that revert a regression instead.
    // スクリプト層はまさに、PR トリガーの復元が revert で済むように残してある。その間にテストされずに
    // 劣化した分類器があると、その revert は逆に退行になってしまう。
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/ci/classify-platform-sensitivity.test.mjs',
    );
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/ci/classify-pr-profile.test.mjs',
    );
  });
});

// 【補足】.github/scripts のヘルパースクリプト群のテスト（node --test で実行）を、どのレーンで・どの順序で・
// どの設定で実行するかを検証する describe。HELPER_TESTS は全スイート、HELPER_TESTS_DEP_FREE は
// npm パッケージに依存しない（依存関係インストール前に実行できる）スイートの一覧。
describe('GitHub helper tests', () => {
  it('includes the precheck production and real-workflow suites on both lanes', () => {
    for (const suite of [
      '.github/scripts/pr-safety-precheck.test.mjs',
      '.github/scripts/pr-safety-precheck.workflow.test.mjs',
    ]) {
      expect(ci.env.HELPER_TESTS).toContain(suite);
      expect(ci.env.HELPER_TESTS_DEP_FREE).toContain(suite);
    }
  });

  it('includes the disk-pressure contract suite', () => {
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/ci-disk-pressure.test.mjs',
    );
  });

  it('includes the host-load gate suite on both helper lanes', () => {
    // The gate is node-builtin-only, so the fast lane can run it too: it
    // decides whether a shard runs at all, and a gate that rotted untested
    // would refuse healthy hosts or admit the contended ones silently.
    // このゲートは Node 組み込みモジュールだけを使うので、高速レーンでも実行できる: それはシャードを
    // そもそも実行するかを決めるもので、テストされずに劣化したゲートは、健全なホストを拒否したり、
    // 混雑したホストを黙って受け入れたりする。
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/check-host-load.test.mjs',
    );
    expect(ci.env.HELPER_TESTS_DEP_FREE).toContain(
      '.github/scripts/check-host-load.test.mjs',
    );
  });

  it('includes the isolated-netns wrapper suite on both helper lanes', () => {
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/ci/run-in-isolated-netns.test.mjs',
    );
    expect(ci.env.HELPER_TESTS_DEP_FREE).toContain(
      '.github/scripts/ci/run-in-isolated-netns.test.mjs',
    );
  });

  // 【補足】ヘルパーテストの `node --test` 呼び出しはすべて --test-concurrency=1（直列実行）であること。
  // 【推測】ヘルパーテストは実プロセスや一時ファイルを使うため、並列実行による干渉を避ける目的。
  it('runs every invocation serially', () => {
    const helperSteps = Object.values(ci.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => String(step.run ?? '').includes('env.HELPER_TESTS'));
    expect(helperSteps).not.toHaveLength(0);
    for (const step of helperSteps) {
      // Split at each `node --test` occurrence, not per line: a second
      // invocation on the SAME line still gets its own segment.
      // 行単位ではなく `node --test` の出現ごとに分割する: 同じ行にある 2 つ目の呼び出しも、
      // 独立した区間として扱われる。
      const invocations = String(step.run)
        .split(/(?=node --test)/)
        .filter((segment) => segment.startsWith('node --test'));
      expect(invocations, step.name).not.toHaveLength(0);
      for (const invocation of invocations) {
        expect(invocation, step.name).toContain('--test-concurrency=1');
      }
    }
  });

  it('routes the battery tmpdir off the host /tmp tmpfs', () => {
    // #15965: e2e-build.test.mjs mkdtemps thousands of chunk files via
    // os.tmpdir(); on the ECS pool that defaulted to the shared /tmp tmpfs,
    // whose ~1M inode quota filled up and failed the lane with ENOSPC while
    // 202G of capacity stayed free. RUNNER_TEMP sits on the roomy data disk,
    // same routing the unit lanes already use (#10035).
    // #15965: e2e-build.test.mjs は os.tmpdir() 経由で何千ものチャンクファイルを mkdtemp する。ECS プールでは
    // それが既定で共有の /tmp tmpfs になっており、約 100 万の inode の上限が埋まって、容量は 202G 空いて
    // いるのに ENOSPC でレーンが失敗した。RUNNER_TEMP は広いデータディスク上にあり、ユニットテストの
    // レーンが既に使っているのと同じ振り向け方（#10035）。
    const step = (ci.jobs.lint_and_static.steps ?? []).find(
      (candidate) => candidate.name === 'Run .github/scripts helper tests',
    );
    expect(step, 'helper-tests step missing').toBeDefined();
    // Comments stripped: the rationale above the export names it too, so a pin
    // satisfied by prose would stay green with the routing commented out.
    // コメントは取り除く: export の上の説明文もそれを名指ししているので、説明文で満たされる固定だと、
    // 振り向けをコメントアウトしても緑のままになってしまう。
    const run = String(step.run)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(run).toContain('export TMPDIR="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"');
    expect(run.indexOf('export TMPDIR')).toBeLessThan(
      run.indexOf('node --test'),
    );
    // The routed dir is private to the run and reaped on exit: RUNNER_TEMP
    // itself is shared with every other job on the host.
    // 振り向けたディレクトリはその実行専用で、終了時に削除される: RUNNER_TEMP そのものはホスト上の
    // 他のすべてのジョブと共有されているため。
    expect(run).toContain('mktemp -d "${TMPDIR}/helper-tests-XXXXXX"');
    expect(run).toContain('trap \'rm -rf "$HELPER_TMPDIR"\' EXIT');
  });

  it('retries the full-profile battery once against pool contention', () => {
    // #12772: the battery spawns real subprocess loops on the shared ECS
    // pool, and a push to main has no flaky-rerun patrol — one host hiccup
    // failed the lane on a CSS-only commit. The unit lane got VITEST_RETRY
    // for the same fleet condition (#10868); this lane retries inline. The
    // github_ci_only fast lane stays single-attempt: it runs only on PRs, so
    // a red check is visible to its author and manually re-runnable. (The
    // flaky-rerun patrol is PR-scoped but best-effort — do not rely on it.)
    // #12772: このテスト群は共有 ECS プール上で実際のサブプロセスのループを起動し、main への push には
    // 不安定テストの再実行パトロールが無い — ホストの一時的な不調 1 回で、CSS だけのコミットでもレーンが
    // 失敗した。ユニットテストのレーンは同じランナー群の状態のために VITEST_RETRY を得た（#10868）。この
    // レーンはインラインで再試行する。github_ci_only の高速レーンは 1 回の試行のまま: それは PR でしか
    // 動かないので、赤いチェックは作者に見え、手動で再実行できる。（不安定テストの再実行パトロールは PR に
    // 限定されたベストエフォートなので、それに頼らないこと。）
    const step = (ci.jobs.lint_and_static.steps ?? []).find(
      (candidate) => candidate.name === 'Run .github/scripts helper tests',
    );
    expect(step, 'helper-tests step missing').toBeDefined();
    const invocations =
      String(step.run).match(/node --test --test-concurrency=1/g) ?? [];
    expect(invocations).toHaveLength(2);
    expect(String(step.run)).toContain('||');
    // The retry re-runs the SAME battery, not a cheaper subset.
    // 再試行は安価な部分集合ではなく、「同じ」テスト群を再実行する。
    expect(String(step.run)).not.toContain('HELPER_TESTS_DEP_FREE');
    // The retry's exit status decides the step: nothing swallows it.
    // 再試行の終了ステータスがステップの成否を決める: それを握りつぶすものは無い。
    expect(String(step.run)).not.toMatch(/\|\|\s*(true|:)/);
    expect(String(step.run).trimEnd().endsWith('}')).toBe(true);
    expect(step['continue-on-error']).toBeUndefined();
    // The warning fires only when the retry absorbed the flake, and names
    // the attempt-1 failures (the datum #12772 asked for).
    // 警告は再試行が不安定さを吸収した場合にだけ出し、1 回目の試行での失敗を名指しする
    // （#12772 が求めたデータ）。
    expect(String(step.run)).toMatch(/&&\s+echo "::warning::/);
    expect(String(step.run)).toMatch(
      /tee "\$\{RUNNER_TEMP\}\/helper-attempt1\.log"/,
    );
    expect(String(step.run)).toMatch(/::warning::.*\$\(/);
  });

  it('runs the dependency-free helper checks before the install prelude', () => {
    // The fast lane exists to give a github_ci_only PR actionlint/yamllint and
    // helper-test feedback without dependencies. #16899 widened the install
    // prelude to that profile too (it supplies the lockfile's Prettier), so a
    // helper step placed after the install inherits the failure mode it was
    // meant to survive: a broken install skips the checks entirely. Pin the
    // order, not just the presence — a step that exists but runs too late
    // reports nothing when it matters most.
    // 高速レーンは、github_ci_only の PR に依存関係なしで actionlint/yamllint とヘルパーテストの結果を
    // 返すために存在する。#16899 でインストールの前段がそのプロファイルにも広がった（ロックファイルの
    // Prettier を提供するため）ので、インストールの後に置いたヘルパーのステップは、本来生き延びるはずの
    // 失敗モードを引き継いでしまう: インストールが壊れるとチェックが丸ごとスキップされる。存在だけでなく
    // 順序を固定する — 存在しても遅すぎるステップは、最も重要なときに何も報告しない。
    const steps = ci.jobs.lint_and_static.steps ?? [];
    const indexOf = (name) => steps.findIndex((step) => step.name === name);
    const helper = indexOf('GitHub CI helper checks');
    const install = indexOf('Install dependencies');
    const cacheReport = indexOf('Report npm cache usage (self-hosted)');
    expect(helper, 'GitHub CI helper checks is missing').toBeGreaterThan(-1);
    expect(install, 'Install dependencies is missing').toBeGreaterThan(-1);
    expect(cacheReport, 'npm cache report is missing').toBeGreaterThan(-1);
    expect(
      helper,
      'helper checks must run before Install dependencies',
    ).toBeLessThan(install);
    expect(
      helper,
      'helper checks must run before the npm cache report',
    ).toBeLessThan(cacheReport);
  });

  it('keeps the dependency-free fast lane off npm-package suites', () => {
    // The github_ci_only helper step stays dependency-free by contract: the
    // setup-node and install steps are gated on all three profiles (full,
    // docs_only, github_ci_only) to provide the lockfile's Prettier, but the
    // fast lane consumes nothing from that install, so every
    // suite it lists must import node: builtins only. These 11 suites import
    // the `yaml` npm package; letting the fast lane run the full list made an
    // ECS-updater-only fork PR fail closed with ERR_MODULE_NOT_FOUND on a
    // fresh hosted runner (#10548 review R6-1). The full-profile helper step
    // still runs every suite after `npm ci`, and a push to main always
    // classifies `full`, so what the fast lane skips is re-checked there.
    // github_ci_only のヘルパーステップは契約上、依存関係なしのまま: setup-node とインストールのステップは
    // ロックファイルの Prettier を提供するために 3 つのプロファイル（full, docs_only, github_ci_only）すべてで
    // ゲートされているが、高速レーンはそのインストールから何も使わないので、一覧にあるすべてのスイートは
    // node: の組み込みモジュールだけを import しなければならない。これら 11 個のスイートは `yaml` の npm
    // パッケージを import する。高速レーンに全一覧を実行させたところ、ECS の更新処理だけを変えたフォーク PR が
    // まっさらなホステッドランナー上で ERR_MODULE_NOT_FOUND により安全側で失敗した（#10548 のレビュー R6-1）。
    // full プロファイルのヘルパーステップは `npm ci` の後に引き続き全スイートを実行し、main への push は
    // 常に `full` に分類されるので、高速レーンがスキップしたものはそこで再検査される。
    const depFree = String(ci.env.HELPER_TESTS_DEP_FREE).trim();
    const fullSuites = String(ci.env.HELPER_TESTS).trim().split(/\s+/);
    expect(depFree).not.toBe('');
    expect(depFree).not.toBe('undefined');
    const depFreeSuites = depFree.split(/\s+/);
    for (const suite of depFreeSuites) {
      expect(fullSuites, suite).toContain(suite);
    }
    const yamlSuites = [
      '.github/scripts/classify-release-notes.test.mjs',
      '.github/scripts/resolve-sandbox-image.test.mjs',
      '.github/scripts/web-shell-visuals-publish.test.mjs',
      '.github/scripts/qwen-triage-workflow.test.mjs',
      '.github/scripts/assign-issue-owner.test.mjs',
      '.github/scripts/auto-minimize-spam.test.mjs',
      '.github/scripts/ci-runner-routing.test.mjs',
      '.github/scripts/assign-pr-owner.test.mjs',
      '.github/scripts/ci-disk-pressure.test.mjs',
      '.github/scripts/e2e-build.test.mjs',
      '.github/scripts/ecs-runner/review-scratch-cleanup.test.mjs',
    ];
    for (const suite of yamlSuites) {
      expect(depFreeSuites, suite).not.toContain(suite);
      expect(fullSuites, suite).toContain(suite);
    }
    // The fast lane must consume the dep-free list, not the full one. Select
    // it by its GATE, never by the list it already consumes: a step that
    // regressed back to env.HELPER_TESTS would drop out of a content-based
    // filter, and the hole the filter exists to catch would report green
    // (#10548 review R6-1 — the first version of this assertion filtered on
    // `HELPER_TESTS_DEP_FREE` and so pinned the incomplete fix in place while
    // the sibling `lint_and_static` step still ran the full list with nothing
    // installed).
    // 高速レーンは全一覧ではなく依存なしの一覧を使わなければならない。ステップは既に使っている一覧ではなく、
    // その「ゲート」で選ぶこと: env.HELPER_TESTS に戻ってしまったステップは内容ベースのフィルタからは
    // 外れ、フィルタが捕まえるために存在する穴が緑として報告されてしまう（#10548 のレビュー R6-1 —
    // このアサーションの最初の版は `HELPER_TESTS_DEP_FREE` でフィルタしていたため、不完全な修正をそのまま
    // 固定し、兄弟の `lint_and_static` のステップは何もインストールされていないのに全一覧を実行し続けていた）。
    const fastLaneSteps = Object.entries(ci.jobs)
      .flatMap(([jobName, job]) =>
        (job.steps ?? []).map((step) => ({ jobName, step })),
      )
      .filter(
        ({ step }) =>
          String(step.if ?? '').includes("ci_profile == 'github_ci_only'") &&
          String(step.run ?? '').includes('node --test'),
      );
    // The fast lane has two steps of its own now, with different contracts.
    // Before the install it runs the dependency-free battery and nothing else;
    // after the install it may run suites that import npm packages, but must
    // name them rather than fall back to the whole list.
    // 高速レーンには今や独自のステップが 2 つあり、契約が異なる。インストール前は依存なしのテスト群だけを
    // 実行する。インストール後は npm パッケージを import するスイートを実行してよいが、全一覧に
    // フォールバックせず、それらを名指ししなければならない。
    const depFreeSteps = fastLaneSteps.filter(({ step }) =>
      String(step.run).includes('env.HELPER_TESTS_DEP_FREE'),
    );
    const installedSteps = fastLaneSteps.filter(
      ({ step }) => !String(step.run).includes('env.HELPER_TESTS_DEP_FREE'),
    );
    // One job owns the fast lane's pre-install battery; a second copy is
    // duplicated lint bootstrap and, when it shares the name, a byte-identity
    // break against the shared prelude guard above.
    // 高速レーンのインストール前テスト群を持つジョブは 1 つ。2 つ目のコピーは lint の起動処理の重複であり、
    // 同じ名前を持つ場合は上の共通前段ガードに対するバイト単位の同一性を壊す。
    expect(depFreeSteps).toHaveLength(1);
    for (const { jobName, step } of depFreeSteps) {
      const where = `${jobName}/${step.name}`;
      expect(String(step.run), where).toContain('env.HELPER_TESTS_DEP_FREE');
      // Strip the dep-free name first: `env.HELPER_TESTS` is a substring of
      // `env.HELPER_TESTS_DEP_FREE`, so an unstripped check is vacuous.
      // 先に依存なし一覧の名前を取り除く: `env.HELPER_TESTS` は `env.HELPER_TESTS_DEP_FREE` の部分文字列
      // なので、取り除かずにチェックしても無意味になる。
      expect(
        String(step.run).replaceAll('HELPER_TESTS_DEP_FREE', ''),
        where,
      ).not.toContain('env.HELPER_TESTS');
    }
    // The post-install additions name their suites. `check-lint-gate-freshness`
    // is one of them: it parses ci.yml with `yaml`, so it cannot run on the
    // dependency-free path, and the profile that most often selects this lane
    // is exactly the one a PR editing that script receives.
    // インストール後に追加されるものはスイートを名指しする。`check-lint-gate-freshness` はその 1 つ: それは
    // `yaml` で ci.yml をパースするので依存なしの経路では実行できず、しかもこのレーンを最もよく選ぶ
    // プロファイルは、まさにそのスクリプトを編集する PR が受け取るものである。
    expect(installedSteps).toHaveLength(1);
    for (const { jobName, step } of installedSteps) {
      const where = `${jobName}/${step.name}`;
      expect(String(step.run), where).toContain(
        '.github/scripts/check-lint-gate-freshness.test.mjs',
      );
      expect(String(step.run), where).not.toContain('HELPER_TESTS_DEP_FREE');
      expect(String(step.run), where).not.toContain('env.HELPER_TESTS');
      const job = ci.jobs[jobName];
      const names = job.steps.map((candidate) => candidate.name);
      expect(
        names.indexOf(step.name),
        `${where}: the suite needs the install, so it must run after it`,
      ).toBeGreaterThan(names.indexOf('Install dependencies'));
    }
  });
});

// 【補足】夜間実行の失敗が通知される（Issue が起票される）配線を検証する describe。
// main-ci-failure-issue.yml は workflow_run イベントで ci.yml の完了を監視している。
describe('platform lanes — a failing nightly is visible', () => {
  it('files an issue when the scheduled CI run fails on main', () => {
    // A nightly nobody is told about is the same silence the merge-queue gate
    // produced: the run goes red on a branch nobody watches and the lane is
    // effectively off again.
    // 誰にも知らされない夜間実行は、merge queue のゲートが生んだのと同じ沈黙である: 誰も見ていない
    // ブランチで実行が赤くなり、レーンは事実上また止まっている。
    const wr = (failureIssue[true] ?? failureIssue['on']).workflow_run;
    expect(wr.workflows).toContain('Qwen Code CI');
    // Both sides of the binding: `workflow_run.workflows` matches the watched
    // workflow's `name:`, so renaming ci.yml silently unhooks the watcher and
    // the nightly goes back to failing where nobody is told.
    // 結び付きの両側を確認する: `workflow_run.workflows` は監視対象ワークフローの `name:` と照合されるので、
    // ci.yml の名前を変えると監視が黙って外れ、夜間実行は再び誰にも知らされずに失敗するようになる。
    expect(ci.name).toBe('Qwen Code CI');
    // `workflow_run.workflows` matches the watched workflow's `name:` key:
    // pin the coupling itself, so renaming ci.yml's name fails here instead
    // of silently stopping the nightly's workflow_run events.
    // `workflow_run.workflows` は監視対象ワークフローの `name:` キーと照合される: 結び付きそのものを固定し、
    // ci.yml の name を変えたら、夜間実行の workflow_run イベントが黙って止まるのではなくここで失敗するようにする。
    expect(wr.workflows).toContain(ci.name);
    const cond = String(failureIssue.jobs.analyze.if);
    expect(cond).toContain("workflow_run.event == 'schedule'");
    expect(cond).toContain("workflow_run.head_branch == 'main'");
    // The gate admits failure and timeout-backed cancelled runs (#16272); the
    // live step discriminates a real timeout from a concurrency supersede.
    // ゲートは failure と、タイムアウトによる cancelled の実行を受け入れる（#16272）。本物のタイムアウトと
    // concurrency による置き換え（後続の実行に取り消された場合）の区別は、実行時のステップが行う。
    expect(cond).toContain(
      'contains(fromJSON(\'["failure","cancelled"]\'), github.event.workflow_run.conclusion)',
    );
  });
});

// 【補足】「Install dependencies」ステップのコマンド部分を、偽の corepack と偽の pnpm を使って実際に実行し、
// corepack キャッシュの扱いを検証する describe。
//   - 実行専用（run-local, RUNNER_TEMP/qwen-ci-corepack）のキャッシュは、壊れていても健全でも毎回作り直す
//     （以前の実行の残骸を信用しない）。作り直し後に pnpm が用意できなければインストールは失敗する
//   - 共有キャッシュには手を触れない（壊れていれば失敗し、健全ならそのまま使い、書き換えない）
// trace.jsonl に偽コマンドの呼び出し順を記録し、期待する順序（corepack → hydrate → pnpm install）と比較する。
describe('run-local pnpm cache startup', () => {
  const install = ci.jobs.test.steps.find(
    (step) => step.name === 'Install dependencies',
  );
  const version = JSON.parse(
    readFileSync('package.json', 'utf8'),
  ).packageManager.match(/^pnpm@([^+]+)/)[1];
  // Exercise installation without the unrelated Linux disk sampler.
  // 無関係な Linux のディスク使用量サンプラーを除いて、インストール処理だけを動かす。
  // 【補足】trap 行で分割し、その後ろ（実際のインストールコマンド列）だけを取り出している。
  const [, commandChain] = install.run.split(/\ntrap [^\n]*\n/);

  for (const scenario of [
    {
      name: 'recreates a broken run-local cache before installing',
      local: true,
      healthy: false,
      succeeds: true,
    },
    {
      name: 'recreates a healthy run-local cache before installing',
      local: true,
      healthy: true,
      succeeds: true,
    },
    {
      name: 'fails installation when the fresh package manager is unavailable',
      local: true,
      healthy: false,
      bootstrapFails: true,
      succeeds: false,
    },
    {
      name: 'leaves a broken shared cache untouched',
      local: false,
      healthy: false,
      succeeds: false,
    },
    {
      name: 'installs from a healthy shared cache without rewriting it',
      local: false,
      healthy: true,
      succeeds: true,
    },
  ]) {
    it(scenario.name, () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'pnpm-startup-')));
      const runnerTemp = join(root, 'runner-temp');
      const home = scenario.local
        ? `${runnerTemp}/qwen-ci-corepack`
        : join(root, 'shared-corepack');
      const cache = join(home, 'v1', 'pnpm', version);
      const entry = join(cache, 'bin', 'pnpm.mjs');
      const bin = join(root, 'bin');
      const seed = join(root, 'pnpm.mjs');
      const marker = join(root, 'installed');
      const trace = join(root, 'trace.jsonl');
      const oldEntryMarker = join(root, 'old-entry-ran');
      const sentinel = join(root, 'bystander');
      const cacheNeighbor = join(home, 'v1', 'pnpm', 'other-version');
      try {
        mkdirSync(join(cache, 'bin'), { recursive: true });
        mkdirSync(runnerTemp, { recursive: true });
        // 【補足】seed は偽 pnpm の本体（--version と install だけに応答し、呼び出しを trace に記録）。
        // healthy の場合はキャッシュに「古い」エントリを置き、それが実行されたら old-entry-ran を作る。
        // 偽 corepack は COREPACK_HOME が一時ディレクトリ配下であることを確認（安全策）したうえで、
        // キャッシュが無ければ seed をコピーして hydrate（キャッシュ生成）し、pnpm を起動する。
        mkdirSync(bin);
        writeFileSync(
          join(cache, '.corepack'),
          '{"bin":{"pnpm":"bin/pnpm.mjs"}}',
        );
        writeFileSync(sentinel, 'keep');
        writeFileSync(cacheNeighbor, 'old-cache');
        writeFileSync(
          seed,
          String.raw`
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ stage: 'pnpm', args }) + '\n');
if (args.length === 1 && args[0] === '--version') {
  console.log(process.env.FIXTURE_PINNED_VERSION);
} else if (JSON.stringify(args) === JSON.stringify(['install', '--frozen-lockfile', '--prefer-offline', '--reporter=append-only'])) {
  writeFileSync(process.env.FIXTURE_INSTALL_MARKER, 'installed');
} else {
  process.exit(2);
}
`,
        );
        if (scenario.healthy) {
          writeFileSync(
            entry,
            `${readFileSync(seed, 'utf8')}\nwriteFileSync(process.env.FIXTURE_OLD_ENTRY_MARKER, 'ran');\n`,
          );
        }
        writeFileSync(
          join(bin, 'corepack'),
          String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = fs.realpathSync(process.env.FIXTURE_ROOT);
const configuredHome = path.resolve(process.env.COREPACK_HOME);
const parent = fs.realpathSync(path.dirname(configuredHome));
if (parent !== root && !parent.startsWith(root + path.sep)) throw new Error('Not a private fixture parent');
fs.mkdirSync(configuredHome, { recursive: true });
const home = fs.realpathSync(configuredHome);
if (!home.startsWith(root + path.sep)) throw new Error('Not a private fixture');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ stage: 'corepack', args }) + '\n');
if (args[0] !== 'pnpm') throw new Error('Unexpected package manager');
const cache = path.join(home, 'v1', 'pnpm', process.env.FIXTURE_PINNED_VERSION);
const entry = path.join(cache, 'bin', 'pnpm.mjs');
if (!fs.existsSync(cache)) {
  fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ stage: 'hydrate' }) + '\n');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(path.join(cache, '.corepack'), '{"bin":{"pnpm":"bin/pnpm.mjs"}}');
  if (process.env.FIXTURE_BOOTSTRAP_FAILS !== '1') fs.copyFileSync(process.env.FIXTURE_SEED, entry);
}
const result = spawnSync(process.execPath, [entry, ...args.slice(1)], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
        );
        chmodSync(join(bin, 'corepack'), 0o755);
        writeFileSync(
          join(bin, 'corepack.cmd'),
          `@"${process.execPath}" "%~dp0corepack" %*\r\n`,
        );
        const before = statSync(cache).ino;
        const run = () =>
          execFileSync('bash', ['-e', '-o', 'pipefail', '-c', commandChain], {
            cwd: process.cwd(),
            env: {
              ...process.env,
              PATH: `${bin}${delimiter}${process.env.PATH}`,
              COREPACK_ENABLE_NETWORK: '0',
              COREPACK_HOME: home,
              RUNNER_TEMP: runnerTemp,
              FIXTURE_ROOT: root,
              FIXTURE_TRACE: trace,
              FIXTURE_OLD_ENTRY_MARKER: oldEntryMarker,
              FIXTURE_PINNED_VERSION: version,
              FIXTURE_INSTALL_MARKER: marker,
              FIXTURE_SEED: seed,
              FIXTURE_BOOTSTRAP_FAILS: scenario.bootstrapFails ? '1' : '0',
            },
            stdio: 'pipe',
          });
        expect(commandChain).toBeTruthy();
        if (scenario.succeeds) expect(run).not.toThrow();
        else expect(run).toThrow();
        expect(existsSync(marker)).toBe(scenario.succeeds);
        expect(readFileSync(sentinel, 'utf8')).toBe('keep');
        expect(existsSync(cacheNeighbor)).toBe(!scenario.local);
        expect(existsSync(oldEntryMarker)).toBe(
          !scenario.local && scenario.healthy,
        );
        const installArgs = [
          'install',
          '--frozen-lockfile',
          '--prefer-offline',
          '--reporter=append-only',
        ];
        const events = readFileSync(trace, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(events).toEqual([
          { stage: 'corepack', args: ['pnpm', ...installArgs] },
          ...(scenario.local ? [{ stage: 'hydrate' }] : []),
          ...(scenario.succeeds ? [{ stage: 'pnpm', args: installArgs }] : []),
        ]);
        if (!scenario.local) {
          expect(statSync(cache).ino).toBe(before);
          expect(readFileSync(join(cache, '.corepack'), 'utf8')).toBe(
            '{"bin":{"pnpm":"bin/pnpm.mjs"}}',
          );
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
