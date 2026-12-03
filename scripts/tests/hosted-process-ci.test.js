/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CI 定義（.github/workflows/ci.yml と sdk-java.yml）、package.json の
// npm スクリプト、managed-agent-server の Maven POM（verification/pom.xml）、Hosted*IT の Java
// テストソースを「テキストとして」読み込み、Hosted（ホスト型ハーネス）関連の CI ゲートの形を固定
// （pin）するメタテスト。実際の E2E/結合テストは実行しない。
// 目的は、ワークフローや POM の何気ない変更（ステップ名の変更、if 条件の追加、continue-on-error、
// タイムアウト値の変更など）で、重要なテストが「黙って実行されなくなる」「途中で強制終了される」
// 事故を、PR の段階でこのテストを赤くして検出すること。
// AGENTS.md の方針どおり、.github/workflows/*.yml を変更したらこのファイルも更新が必要になる。
// 主な関連ファイル: .github/scripts/ci/classify-profile.mjs（変更ファイルから CI プロファイルを判定）、
// scripts/check-failsafe-reports.js、scripts/run-managed-agent-server-e2e.ts。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { classifyChangedFiles } from '../../.github/scripts/ci/classify-profile.mjs';

// 【補足】read はリポジトリルート相対パスのファイルを文字列で読む。import.meta.url は ESM で
// 「このモジュール自身の URL」を表し（CommonJS の __dirname 相当）、そこから ../../ でルートへ戻る。
// ci / java は YAML をパースした JS オブジェクト（jobs.<id>.steps[] などをプロパティで辿れる）。
// windowsRun は Windows ジョブで期待する run コマンドの全文。JSON レポートを出力し、
// 1 件も実行されなかった・1 件でも失敗した場合に node -e で明示的に失敗させる。
const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const ci = parse(read('.github/workflows/ci.yml'));
const java = parse(read('.github/workflows/sdk-java.yml'));
const pkg = JSON.parse(read('package.json'));
const focused = 'test:integration:hosted:sandbox:none';
const windowsRun = [
  `npm run ${focused} -- --reporter=default --reporter=json --outputFile.json=hosted-process-suite.json`,
  `node -e "const r = require('./integration-tests/hosted-process-suite.json'); if (r.numTotalTests === 0 || r.numPassedTests !== r.numTotalTests) { console.error('::error::' + r.numPassedTests + ' of ' + r.numTotalTests + ' Hosted cases passed; Windows must run every case'); process.exit(1); }"`,
].join('\n');

// One row per deterministic E2E arm the Hosted failover job runs: step name,
// npm script, and the runner flags that make the row a different arm. The
// failover arms plus the /loop skill model-turn and scheduled-fire arms,
// which share the same packaged-stack prerequisites.
//
// 日本語
// Hosted failover ジョブが実行する決定的（deterministic）な E2E の「アーム（arm=実行パターン）」を
// 1 行 1 件で並べた表。各行は [ステップ名, npm スクリプト名, そのアームを他と区別するランナーのフラグ]。
// failover 系アームに加え、同じパッケージ済みスタック（bundle 済み CLI + jar）の前提条件を共有する
// /loop スキルのモデルターン・スケジュール発火アームも含む。
// 【補足】この表は下の it.each(failoverArms) や「ジョブ内の全 E2E ステップがこの表に載っていること」
// の検証で使われる。ワークフローにアームを追加したら、ここにも行を足さないとテストが赤くなる。
// '--g3-verify allow' のように値付きのフラグは、フラグ名＋値で行を区別する。
const failoverArms = [
  [
    'Run in-flight owner failover E2E',
    'test:e2e:managed-inflight-failover',
    ['--inflight-failover'],
  ],
  [
    'Run continuation owner failover E2E',
    'test:e2e:managed-continuation-failover',
    ['--continuation-failover'],
  ],
  [
    'Run session owner failover E2E',
    'test:e2e:managed-session-failover',
    ['--session-failover'],
  ],
  [
    'Run long-answer persistence E2E',
    'test:e2e:managed-big-output',
    ['--big-output'],
  ],
  [
    'Run /loop skill model-turn E2E',
    'test:e2e:managed-loop-skill',
    ['--loop-skill'],
  ],
  [
    'Run /loop scheduled-fire E2E',
    'test:e2e:managed-loop-fire',
    ['--loop-fire'],
  ],
  [
    'Run Harness-restart session failover E2E',
    'test:e2e:managed-harness-restart-failover',
    ['--session-failover', '--harness-only'],
  ],
  [
    'Run Harness-restart in-flight failover E2E',
    'test:e2e:managed-harness-restart-inflight-failover',
    ['--inflight-failover', '--harness-only'],
  ],
  [
    'Run Harness-restart continuation failover E2E',
    'test:e2e:managed-harness-restart-continuation-failover',
    ['--continuation-failover', '--harness-only'],
  ],
  [
    'Run frozen former-owner fencing E2E',
    'test:e2e:managed-continuation-frozen-owner-failover',
    ['--continuation-failover', '--freeze'],
  ],
  [
    'Run Harness-restart approval Allow recovery E2E',
    'test:e2e:managed-harness-restart-approval-allow',
    ['--continuation-failover', '--harness-only', '--g3-verify allow'],
  ],
  [
    'Run Harness-restart approval Deny recovery E2E',
    'test:e2e:managed-harness-restart-approval-deny',
    ['--continuation-failover', '--harness-only', '--g3-verify deny'],
  ],
  [
    'Run Harness-restart approval Cancel recovery E2E',
    'test:e2e:managed-harness-restart-approval-cancel',
    ['--continuation-failover', '--harness-only', '--g3-verify cancel'],
  ],
  [
    'Run Harness-restart approval expiry recovery E2E',
    'test:e2e:managed-harness-restart-approval-expiry',
    ['--continuation-failover', '--harness-only', '--g3-verify expiry'],
  ],
  [
    'Run approval post-decision crash E2E',
    'test:e2e:managed-harness-restart-approval-after-decision',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'after-decision',
    ],
  ],
  [
    'Run approval partial-prepare crash E2E',
    'test:e2e:managed-harness-restart-approval-after-prepare',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'after-prepare',
    ],
  ],
  [
    'Run approval result-commit crash E2E',
    'test:e2e:managed-harness-restart-approval-after-result',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'after-result',
    ],
  ],
  [
    'Run finished-before-commit crash E2E',
    'test:e2e:managed-harness-restart-approval-finished-before-commit',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'finished-before-commit',
    ],
  ],
  [
    'Run sibling-approval crash E2E',
    'test:e2e:managed-harness-restart-approval-sibling-approval',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'sibling-approval',
    ],
  ],
  [
    'Run rewritten-command Hook recovery E2E',
    'test:e2e:managed-harness-restart-approval-command-rewrite',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'command-rewrite',
    ],
  ],
  [
    'Run after-earlier-tools crash E2E',
    'test:e2e:managed-harness-restart-approval-after-earlier-tools',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'after-earlier-tools',
    ],
  ],
  [
    'Run approval decision reply-loss E2E',
    'test:e2e:managed-harness-restart-approval-decision-reply-lost',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'decision-reply-lost',
    ],
  ],
  [
    'Run Turn admission reply-loss E2E',
    'test:e2e:managed-harness-restart-approval-admission-reply-lost',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'admission-reply-lost',
    ],
  ],
  [
    'Run takeover load reply-loss E2E',
    'test:e2e:managed-harness-restart-approval-load-reply-lost',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'load-reply-lost',
    ],
  ],
  [
    'Run committed terminal reply-loss E2E',
    'test:e2e:managed-harness-restart-approval-terminal-reply-lost',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'terminal-reply-lost',
    ],
  ],
  [
    'Run missing terminal write E2E',
    'test:e2e:managed-harness-restart-approval-terminal-write-failed',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'terminal-write-failed',
    ],
  ],
  [
    'Run refused cleanup release E2E',
    'test:e2e:managed-harness-restart-approval-cleanup-failed',
    [
      '--continuation-failover',
      '--harness-only',
      '--g3-verify',
      'allow',
      '--g3-fault',
      'cleanup-failed',
    ],
  ],
  [
    'Run Harness-restart continuation closeout E2E',
    'test:e2e:managed-harness-restart-continuation-closeout',
    ['--continuation-failover', '--harness-only', '--g3-verify continuation'],
  ],
  [
    'Run Harness-restart model-round failover E2E',
    'test:e2e:managed-harness-restart-model-round-failover',
    ['--model-round-failover', '--harness-only'],
  ],
  [
    'Run frozen former control-plane fencing E2E',
    'test:e2e:managed-frozen-control-plane-failover',
    ['--model-round-failover', '--frozen-control-plane'],
  ],
];

describe('Hosted real-process gates', () => {
  // 【補足】ci.yml の integration_no_ak ジョブ（API キー不要の結合テスト）が、PR と merge queue で
  // 実行され、test_build ジョブが作ったビルド済みツリーを使い、失敗を握りつぶさず、
  // Hosted ハーネスのプロセステストを含むことを確認する。さらに Hosted 関連ファイルの変更が
  // 必ず 'full' プロファイル（全テスト実行）に分類されることも確認する。
  it('runs the packaged suite on relevant PRs without credentials or optional prerequisites', () => {
    const job = ci.jobs.integration_no_ak;
    expect(ci.on).toHaveProperty('pull_request');
    expect(job.if).toContain("github.event_name == 'pull_request'");
    expect(job.if).toContain("github.event_name == 'merge_group'");
    const install = job.steps.find(
      (step) => step.name === 'Install Dependencies',
    );
    expect(install.run).toContain('corepack pnpm install --frozen-lockfile');
    // The packaged CLI comes from test_build's tree, built and bundled once
    // for every lane, not from `prepare` during this job's install.
    // パッケージ済み CLI は、test_build ジョブが全レーン向けに 1 回だけビルド・バンドルしたツリーから
    // 取得する。このジョブの install 中の `prepare` スクリプトでビルドするのではない
    // （そのため QWEN_SKIP_PREPARE=1 で prepare を止めている）。
    expect(install.env?.QWEN_SKIP_PREPARE).toBe('1');
    expect(job.needs).toContain('test_build');
    const download = job.steps.find(
      (step) => step.name === 'Download the built tree',
    );
    expect(download.with.name).toBe('unit-test-tree');
    expect(
      job.steps.find((step) => step.name === 'Unpack the built tree').run,
    ).toContain('unit-test-tree.tgz');
    expect(
      ci.jobs.test_build.steps.find((step) => step.name === 'Build').run,
    ).toBe('node scripts/ci-build-cache.mjs build .qwen-build-cache');
    const buildCache = read('scripts/ci-build-cache.mjs');
    expect(buildCache).toContain("run('npm run build')");
    expect(buildCache).toContain("run('npm run bundle')");
    const run = job.steps.find(
      (step) => step.name === 'Run required no-AK integration gate',
    );
    expect(run.if).toContain("ci_profile == 'full'");
    expect(run.run).toContain('npm run test:integration:no-ak:sandbox:none');
    expect(run['continue-on-error']).toBeUndefined();
    expect(run.run).not.toContain('|| true');
    expect(pkg.scripts['test:integration:no-ak:sandbox:none']).toContain(
      './cli/hosted-harness-process.test.ts',
    );
    expect(pkg.scripts[focused]).toBe(
      'cross-env QWEN_SANDBOX=false vitest run --root ./integration-tests --config ./vitest.hosted.config.ts',
    );
    expect(read('integration-tests/vitest.hosted.config.ts')).not.toContain(
      'testNamePattern',
    );
    // Any unlisted path classifies as full, so the check means something only
    // for paths that exist: none of them may take a PR out of the full profile.
    // 一覧にないパスはすべて full に分類されるので、この検証は「実在するパス」に対してのみ意味を持つ
    // （そのため existsSync で存在も確認している）。これらのどれを変更した PR も full プロファイルから
    // 外れてはならない。設計ドキュメントだけの変更は docs_only になることも併せて確認している。
    expect(
      classifyChangedFiles([
        'docs/design/2026-09-26-hosted-no-tool-process-gate.md',
      ]),
    ).toBe('docs_only');
    for (const file of [
      'integration-tests/cli/hosted-harness-process.test.ts',
      'integration-tests/helpers/hosted-harness-process.ts',
      'integration-tests/helpers/hosted-session-store.ts',
      'packages/cli/src/serve/hosted-harness-model.ts',
      '.github/workflows/ci.yml',
    ]) {
      expect(existsSync(new URL(`../../${file}`, import.meta.url)), file).toBe(
        true,
      );
      expect(classifyChangedFiles([file]), file).toBe('full');
    }
  });

  it('keeps the portable smoke filter matched to real cases', () => {
    // vitest exits 0 when -t matches nothing, so renaming these titles would
    // turn the macOS smoke into a silent no-op.
    // vitest は -t（テスト名フィルタ）に何も一致しなくても終了コード 0 で終わる。そのため、
    // これらのテストタイトルを改名すると、macOS のスモークテストが黙って何もしなくなる。
    // 【補足】ここでは 'portable startup:' で始まる it が 2 件あることを正規表現で数えて固定している。
    const source = read('integration-tests/cli/hosted-harness-process.test.ts');
    expect(source.match(/\bit\(\s*'portable startup:/g)).toHaveLength(2);
    // The Windows lane runs every case, so none may skip itself, by a
    // modifier or an options object.
    // Windows レーンは全ケースを実行するので、どのケースも自分自身をスキップしてはならない
    // （.skip/.only 等の修飾子でも、{ skip: true } のようなオプションオブジェクトでも）。
    expect(source).not.toMatch(
      /\.(skip|skipIf|runIf|todo|only)\b|\b(skip|todo|only)\s*:/,
    );
  });

  // 【補足】macOS（スモークのみ）と Windows（全ケース）の各ジョブで、Hosted プロセステストの
  // ステップが「指定ステップより後」にあり、if 条件・run コマンド・タイムアウトが期待どおりで、
  // continue-on-error で失敗が吸収されていないことを確認する。
  // it.each にオブジェクト配列を渡すと、テスト名の $name にプロパティ値が埋め込まれる。
  it.each([
    {
      name: 'test_macos_shards',
      step: 'Hosted portable process smoke',
      after: /Install dependencies/i,
      condition:
        "${{ needs.classify_pr.outputs.skip_ci != 'true' && matrix.group == 'scripts' }}",
      run: `npm run ${focused} -- -t 'portable startup'`,
      minutes: 5,
    },
    {
      // After the unit tests, so that a Hosted failure cannot skip them, and
      // failing unless every collected case passed.
      // 単体テストの後に置く（Hosted の失敗で単体テストがスキップされないように）。また、
      // 収集した全ケースが合格しない限り失敗させる。
      name: 'test_windows',
      step: 'Hosted process suite',
      after: /^Run tests and generate reports$/,
      condition:
        "${{ !cancelled() && steps.install.outcome == 'success' && needs.classify_pr.outputs.skip_ci != 'true' }}",
      run: windowsRun,
      minutes: 10,
    },
  ])(
    'runs the Hosted process cases on $name',
    ({ name, step: stepName, after, condition, run, minutes }) => {
      const steps = ci.jobs[name].steps;
      const index = steps.findIndex((step) => step.name === stepName);
      expect(index).toBeGreaterThan(
        steps.findIndex((step) => after.test(step.name ?? '')),
      );
      expect(steps[index].if).toBe(condition);
      expect(steps[index].run).toBe(run);
      expect(steps[index]['timeout-minutes']).toBe(minutes);
      expect(steps[index]['continue-on-error']).toBeUndefined();
    },
  );

  it.each(['test_windows', 'test_macos_shards'])(
    'gates the %s suite on a successful install',
    (name) => {
      // An unknown step id reads as '' and silently disables the condition
      // above, so the suite would never run again.
      // 存在しないステップ id を参照すると '' と評価され、上の if 条件
      // （steps.install.outcome == 'success'）が黙って常に偽になり、スイートが二度と実行されなくなる。
      // そのため install ステップの id が 'install' であることを固定する。
      expect(
        ci.jobs[name].steps.find((step) => step.name === 'Install dependencies')
          .id,
      ).toBe('install');
    },
  );

  // 【補足】このファイルで最大のテスト。sdk-java.yml の hosted-harness-mysql ジョブと
  // mysql-integration ジョブ、そして verification/pom.xml の Maven プロファイルを突き合わせ、主に次を確認する:
  //   1. Hosted 用 MySQL はジョブ専用の docker コンテナ（tmpfs、native AIO 無効）で起動し、
  //      DB 名・パスワード・ポートが Verify ステップの接続設定と一致する
  //   2. Hosted*IT（Hosted で始まる結合テストクラス）は Hosted レーンでのみ、それ以外は
  //      mysql-integration レーンでのみ実行され、どちらもテスト選択を勝手に絞っていない
  //   3. failsafe（Maven の結合テスト用プラグイン）の fork 設定・分離設定が期待どおり
  //   4. 各ジョブの直後に failsafe レポートと実ソースの突き合わせ（check-failsafe-reports.js）がある
  //   5. 証跡（レポート・ケースごとのエビデンス）のアップロードパスが、書き込み側と一致している
  it('keeps Hosted MySQL separate from the non-Hosted MySQL slice and fails on missing tests', () => {
    const job = java.jobs['hosted-harness-mysql'];
    expect(job.services).toBeUndefined();
    expect(job.if).toBe("${{ inputs.tier != 'fast' }}");
    expect(job.env.MYSQL_CONTAINER).toBe(
      'qwen-code-hosted-mysql-${{ github.run_id }}-${{ github.run_attempt }}',
    );
    const mysql = job.steps.find(
      (step) => step.name === 'Start MySQL without native AIO',
    );
    expect(mysql.run).toContain(
      'mysql:8.4.6 --innodb-use-native-aio=0 --skip-log-bin',
    );
    expect(mysql.run).toContain('type=tmpfs,destination=/var/lib/mysql');
    expect(mysql.run).toContain("--publish '127.0.0.1::3306'");
    // The container fixture and the gates must agree: a renamed database or
    // a changed root password otherwise stays green here and fails on the
    // pool twenty minutes into the Verify step.
    // コンテナの初期設定と各ゲートの接続設定は一致していなければならない。でないと、
    // DB 名の変更や root パスワードの変更がこのテストでは緑のまま通り、pool ランナー上で
    // Verify ステップ開始から 20 分後に初めて失敗する（そのため両側の値をここで固定する）。
    expect(mysql.run).toContain("--env MYSQL_ROOT_PASSWORD='hosted-fixture'");
    expect(mysql.run).toContain("--env MYSQL_DATABASE='hosted_harness_test'");
    const verify = job.steps.find(
      (step) => step.name === 'Verify Hosted Java, Spring and MySQL processes',
    );
    expect(verify.run).toContain('/hosted_harness_test?');
    expect(verify.run).toContain('-Dmysql.password=hosted-fixture');
    expect(verify.run).toContain('127.0.0.1:${MYSQL_PORT}');
    expect(mysql.run).toContain(
      'echo "MYSQL_PORT=${MYSQL_PORT}" >> "${GITHUB_ENV}"',
    );
    expect(job.steps.at(-1).name).toBe('Remove the MySQL container');
    // Hosted*IT executes only in the separate Hosted lane.
    // Hosted*IT は独立した Hosted レーンでのみ実行される（非 Hosted レーンは matrix を持たない）。
    const nonHostedLane = java.jobs['mysql-integration'];
    expect(nonHostedLane.strategy).toBeUndefined();
    expect(
      nonHostedLane.steps.find(
        (step) => step.name === 'Start the database without native AIO',
      ).run,
    ).toContain('mysql:8.4.6 --innodb-use-native-aio=0 --skip-log-bin');
    // Keep daily coverage and run the same suite before Java publication.
    // 毎日のスケジュール実行で網羅性を保ち、Java SDK の公開前にも（workflow_call 経由で）同じスイートを実行する。
    expect(Object.keys(java.on).sort()).toEqual([
      'schedule',
      'workflow_call',
      'workflow_dispatch',
    ]);
    const run = job.steps.find(
      (step) => step.name === 'Verify Hosted Java, Spring and MySQL processes',
    );
    expect(run.run).toContain('-Phosted-harness-mysql');
    expect(run.run).toContain('-Dnode.executable="$(command -v node)"');
    // The profile's include selects the tests; -Dit.test would override it.
    // 実行するテストはプロファイルの include で選ぶ。-Dit.test を付けるとそれを上書きしてしまう。
    expect(run.run).not.toContain('-Dit.test');
    expect(run.run).toContain(
      '-Dqwen.cli.entry="${GITHUB_WORKSPACE}/dist/cli.js"',
    );
    expect(run.run).toContain('clean verify checkstyle:check');
    expect(run.run).not.toContain('skip');
    expect(run['continue-on-error']).toBeUndefined();
    // The relay-header filter otherwise surfaces only as an intermittent
    // socket-reuse failure in the Maven gate below, so the direct check must
    // keep running first.
    // リレーヘッダーのフィルタが壊れていると、下の Maven ゲートでは「時々起きるソケット再利用の失敗」
    // としてしか表面化しない（原因が分かりにくい）。そのため直接のチェックを先に必ず実行し続ける。
    const relay = job.steps.findIndex(
      (step) => step.name === 'Check Hosted proxy header relay',
    );
    expect(relay).toBeGreaterThan(-1);
    expect(job.steps[relay].run).toBe(
      'cd integration-tests\n' +
        'npx vitest run helpers/hosted-relay-headers.test.ts',
    );
    expect(job.steps[relay]['continue-on-error']).toBeUndefined();
    expect(job.steps[relay].if).toBeUndefined();
    expect(job.steps[relay].shell).toBeUndefined();
    expect(job.steps[relay]['working-directory']).toBeUndefined();
    expect(relay).toBeLessThan(job.steps.indexOf(run));
    const pom = read(
      'packages/managed-agent-server/verification/pom.xml',
    ).replace(/<!--[\s\S]*?-->/g, '');
    // The report check sees a test selection only when Maven passes it as a
    // user property. Set in the workflow (MAVEN_OPTS included) or in a POM,
    // it would narrow the run unrecorded.
    // レポートのチェック（check-failsafe-reports.js）がテスト選択を認識できるのは、Maven が
    // それをユーザープロパティとして渡したときだけ。ワークフロー（MAVEN_OPTS を含む）や POM に
    // 書かれると、記録されないまま実行対象が絞られてしまう。そのため、それらの記述自体を禁止する。
    // 【補足】POM は先に XML コメント（<!-- -->）を除去してから検査している。
    const selection = /it\.test|includesFile|excludesFile|<test>/;
    expect(read('.github/workflows/sdk-java.yml')).not.toMatch(selection);
    const multiNode = pom
      .split('<id>event-transport-multi-node-gates</id>')[1]
      .split('</profile>')[0];
    // The opt-in profile has its own report check for the exact GC method.
    // 例外: オプトインの multi-node プロファイルだけは、特定の GC メソッド用に独自のレポートチェックを
    // 持つため includesFile を使ってよい（その 1 箇所を取り除いてから検査する）。
    const multiNodeSelector =
      '<includesFile>${project.basedir}/src/test/event-transport-multi-node-includes.txt</includesFile>';
    expect(
      pom.replace(multiNode, multiNode.replace(multiNodeSelector, '')),
    ).not.toMatch(selection);
    const [nonHosted, hosted] = pom.split('<id>hosted-harness-mysql</id>');
    expect(nonHosted).toContain('<id>mysql-integration</id>');
    expect(nonHosted).toContain('<exclude>**/Hosted*IT.java</exclude>');
    expect(hosted).toContain('<include>**/Hosted*IT.java</include>');
    expect(hosted).toContain('<failIfNoTests>true</failIfNoTests>');
    const isolationProfile = hosted.split('</profile>')[0];
    // Scope the parameter assertions to the failsafe plugin itself: a
    // <properties> block hoisted above the plugin would keep the profile
    // slice matching while never reaching the fork.
    // パラメータの検証範囲は failsafe プラグインの定義そのものに限定する。プラグインより上に
    // <properties> ブロックが移動されると、プロファイル全体の文字列としては一致し続けるのに、
    // 実際のテスト fork（子 JVM）には設定が届かない、ということが起こり得るため。
    const failsafeStart = isolationProfile.indexOf(
      '<artifactId>maven-failsafe-plugin</artifactId>',
    );
    expect(failsafeStart).toBeGreaterThan(-1);
    const failsafeEnd = isolationProfile.indexOf('</plugin>', failsafeStart);
    expect(failsafeEnd).toBeGreaterThan(failsafeStart);
    const failsafeBlock = isolationProfile.slice(failsafeStart, failsafeEnd);
    expect(failsafeBlock).toContain('<forkCount>1</forkCount>');
    expect(failsafeBlock).toContain(
      'junit.jupiter.extensions.autodetection.enabled = true',
    );
    expect(failsafeBlock).toContain(
      'junit.jupiter.execution.parallel.enabled = false',
    );
    expect(failsafeBlock).toContain('qwen.hosted.mysql.isolation = true');
    expect(pom.match(/qwen\.hosted\.mysql\.isolation = true/g)).toHaveLength(1);
    expect(
      read(
        'packages/managed-agent-server/verification/src/test/resources/META-INF/services/org.junit.jupiter.api.extension.Extension',
      ).trim(),
    ).toBe('com.alibaba.qwen.code.managedagent.HostedMySqlIsolationExtension');
    // The non-Hosted MySQL job must not narrow its selection either, or an IT outside
    // the Hosted family would silently run nowhere.
    // 非 Hosted の MySQL ジョブも実行対象を絞ってはならない。絞ると、Hosted 系以外の IT が
    // どこでも実行されないまま気付かれなくなる。
    const mysqlRun = java.jobs['mysql-integration'].steps.find(
      (step) =>
        step.name ===
        'Install and verify Managed Agent dependencies, tests, Checkstyle, and MySQL integration',
    );
    expect(mysqlRun.run).toContain('-Pmysql-integration');
    expect(mysqlRun.run).not.toContain('-Dit.test');
    // The H2 unit suite belongs to the non-Hosted profile: the Hosted job's
    // three Maven steps would each repeat it. Both engine legs run it, so this
    // lane pays that suite twice — the accepted cost of keeping MariaDB covered.
    // H2（インメモリ DB）を使う単体テストスイートは非 Hosted プロファイルの担当。Hosted ジョブの
    // 3 つの Maven ステップで実行するとそれぞれで繰り返してしまうので、Hosted 側の各プロファイルは
    // surefire（単体テスト用プラグイン）を skipTests にする。非 Hosted レーンは 2 つの DB エンジン
    // （MySQL と MariaDB）の両方で実行するので単体テストを 2 回払うが、MariaDB の網羅のための許容コスト。
    // 【補足】後半では mysql-integration プロファイルの fork 数・fork 番号を
    // MySqlForkRoutingListener（fork ごとに DB を振り分ける仕組み）へ渡す設定も固定している。
    const profile = (id) =>
      pom.split(`<id>${id}</id>`)[1].split('</profile>')[0];
    const skipsUnits =
      /<artifactId>maven-surefire-plugin<\/artifactId>\s*<configuration>\s*<skipTests>true<\/skipTests>\s*<\/configuration>/;
    for (const id of [
      'hosted-harness-mysql',
      'hosted-harness-gates',
      'o4-mysql-gates',
    ]) {
      expect(profile(id), id).toMatch(skipsUnits);
    }
    expect(profile('mysql-integration')).not.toContain('maven-surefire-plugin');
    const mysqlProfile = profile('mysql-integration');
    expect(mysqlProfile).toContain(
      '<mysql.integration.forks>1</mysql.integration.forks>',
    );
    const mysqlFailsafe = mysqlProfile
      .split('<artifactId>maven-failsafe-plugin</artifactId>')[1]
      .split('</plugin>')[0];
    expect(mysqlFailsafe).toContain(
      '<forkCount>${mysql.integration.forks}</forkCount>',
    );
    expect(mysqlFailsafe).toContain('<reuseForks>true</reuseForks>');
    expect(mysqlFailsafe).toContain(
      'junit.jupiter.execution.parallel.enabled = false',
    );
    const routingProperties = mysqlFailsafe
      .split('<systemPropertyVariables>')[1]
      .split('</systemPropertyVariables>')[0];
    expect(routingProperties).toContain(
      '<qwen.mysql.forkCount>${mysql.integration.forks}</qwen.mysql.forkCount>',
    );
    expect(routingProperties).toContain(
      '<qwen.mysql.forkNumber>0${surefire.forkNumber}</qwen.mysql.forkNumber>',
    );
    expect(pom.match(/<qwen\.mysql\.forkCount>/g)).toHaveLength(1);
    expect(pom.match(/<qwen\.mysql\.forkNumber>/g)).toHaveLength(1);
    expect(
      read(
        'packages/managed-agent-server/verification/src/test/resources/META-INF/services/org.junit.platform.launcher.LauncherSessionListener',
      ).trim(),
    ).toBe('com.alibaba.qwen.code.managedagent.MySqlForkRoutingListener');
    expect(mysqlRun.run).not.toMatch(/-DforkCount\b/);
    // The step stages the SDK with -DskipTests before the MySQL run; only
    // the integration command itself must keep its tests.
    // このステップは MySQL 実行の前に -DskipTests で SDK をインストール（ステージ）する。
    // テストを残さなければならないのは結合テストのコマンド部分だけなので、そこから後ろだけを検査する。
    const mysqlVerify = mysqlRun.run.slice(
      mysqlRun.run.indexOf('-Pmysql-integration'),
    );
    expect(mysqlVerify).not.toMatch(/-D(skipTests|maven\.test\.skip)/);
    // Those checks read only the command lines, so each job also compares
    // the reports of its run with the source tree, right after its last
    // integration-test step.
    // ここまでの検査はコマンドラインしか見ていない。そのため各ジョブは、最後の結合テストステップの
    // 直後に、実行結果のレポートとソースツリー（存在するテストクラス）を照合するステップも持つ。
    for (const [name, after, check] of [
      [
        'mysql-integration',
        mysqlRun.name,
        'non-hosted packages/managed-agent-server',
      ],
      [
        'hosted-harness-mysql',
        run.name,
        'hosted packages/managed-agent-server',
      ],
    ]) {
      const steps = java.jobs[name].steps;
      const index = steps.findIndex((step) => step.name === after) + 1;
      expect(steps[index].run, name).toBe(
        `node scripts/check-failsafe-reports.js ${check}`,
      );
      expect(steps[index].if, name).toBeUndefined();
      expect(steps[index]['continue-on-error'], name).toBeUndefined();
    }
    // Keep the existing integration tests in their families: a renamed Hosted
    // test would move to non-Hosted MySQL, a renamed non-Hosted test to the Hosted job.
    // 既存の結合テストを正しいファミリーに留める。Hosted のテストを改名すると非 Hosted の MySQL ジョブへ、
    // 非 Hosted のテストを改名すると Hosted ジョブへ移ってしまう（ファイル名の Hosted 接頭辞で振り分けるため）。
    const its = readdirSync(
      new URL(
        '../../packages/managed-agent-server/verification/src/test/java/',
        import.meta.url,
      ),
      { recursive: true },
    )
      .map((file) => path.basename(String(file)))
      .filter((file) => file.endsWith('IT.java'));
    expect(its.filter((file) => /^Hosted.*IT\.java$/.test(file))).toContain(
      'HostedHarnessMySqlIT.java',
    );
    expect(its.filter((file) => !/^Hosted.*IT\.java$/.test(file))).toContain(
      'ManagedAgentMySqlIT.java',
    );
    expect(its.filter((file) => !/^Hosted.*IT\.java$/.test(file))).toContain(
      'JdbcRuntimeBrokerMySqlIT.java',
    );
    const upload = job.steps.find(
      (step) => step.name === 'Upload Hosted process reports',
    );
    expect(upload.if).toBe('always()');
    expect(upload.with.path).toContain('failsafe-reports');
    // The admission and O4 steps both run `clean verify` on the module, so
    // an upload below either ships an empty artifact with only a warning.
    // admission ステップと O4 ステップはどちらもモジュールに `clean verify` を実行し target/ を消す。
    // アップロードがそれらより後にあると、警告が出るだけで空のアーティファクトが送られてしまう。
    for (const name of [
      'Verify Hosted admission gates',
      'Verify O4 filesystem process and capacity gates',
    ]) {
      const cleaning = job.steps.findIndex((step) => step.name === name);
      expect(job.steps[cleaning].run, name).toContain('clean verify');
      expect(job.steps.indexOf(upload), name).toBeLessThan(cleaning);
    }
    // The FG7 lane moved its per-case evidence out of @TempDir into this
    // module-relative directory precisely so an artifact can carry it; the
    // writer and the upload path must not drift.
    // FG7 レーンは、アーティファクトとして持ち出せるように、ケースごとの証跡を @TempDir から
    // このモジュール相対ディレクトリへ移した。書き込み側とアップロードのパスがずれてはならない。
    // 【補足】FG7〜FG13 は Hosted の故障注入ゲート群の通し番号【推測】。以下同様に各ディレクトリを固定する。
    expect(upload.with.path).toContain(
      'packages/managed-agent-server/verification/target/fg7-cases/',
    );
    // FG8 follows the same precedent: its per-case evidence lives in
    // target/fg8-cases/.
    // FG8 も同じ前例に従い、ケースごとの証跡を target/fg8-cases/ に置く。
    expect(upload.with.path).toContain(
      'packages/managed-agent-server/verification/target/fg8-cases/',
    );
    // FG9's session-relay fault gates keep theirs in target/fg9-cases/.
    // FG9 のセッションリレー故障ゲートは target/fg9-cases/ に証跡を置く。
    expect(upload.with.path).toContain(
      'packages/managed-agent-server/verification/target/fg9-cases/',
    );
    // FG10 follows the same precedent: its per-case evidence lives in
    // target/fg10-cases/.
    // FG10 も同じ前例に従い、ケースごとの証跡を target/fg10-cases/ に置く。
    expect(upload.with.path).toContain(
      'packages/managed-agent-server/verification/target/fg10-cases/',
    );
    // FG11a's automation lost-reply evidence lives in target/fg11-cases/.
    // FG11a（自動化の応答消失）の証跡は target/fg11-cases/ にある。
    expect(upload.with.path).toContain(
      'packages/managed-agent-server/verification/target/fg11-cases/',
    );
    // FG12a's MCP reply-loss evidence lives in target/fg12-cases/.
    // FG12a（MCP の応答消失）の証跡は target/fg12-cases/ にある。
    expect(upload.with.path).toContain(
      'packages/managed-agent-server/verification/target/fg12-cases/',
    );
    // FG13e's Hook stream-gap evidence lives in target/fg13-cases/.
    // FG13e（Hook のストリーム欠落）の証跡は target/fg13-cases/ にある。
    expect(upload.with.path).toContain(
      'packages/managed-agent-server/verification/target/fg13-cases/',
    );
    // The writer side of the same path: the Java literal must stay under
    // the directory the step uploads, or the artifact is silently empty.
    // 同じパスの書き込み側の確認。Java ソース中の文字列リテラルが、ステップがアップロードする
    // ディレクトリの配下に留まっていないと、アーティファクトが黙って空になる。
    expect(read(hostedTestPath('HostedHookStreamGapIT'))).toContain(
      '"target/fg13-cases"',
    );
    // The runner writes the Step 3 gate evidence under .qwen/, a hidden
    // path that upload-artifact drops silently without the flag. The arms
    // that write it run in the failover job, so the upload lives there.
    // ランナー（run-managed-agent-server-e2e.ts）は Step 3 ゲートの証跡を .qwen/ 配下に書く。
    // これは隠しパスなので、upload-artifact は include-hidden-files フラグなしでは黙って除外する。
    // それを書くアームは failover ジョブで動くので、アップロードもそちらのジョブにある。
    const evidence = java.jobs['hosted-failover-e2e'].steps.find(
      (step) => step.name === 'Upload G3 Step 3 gate evidence',
    );
    expect(evidence.if).toBe('always()');
    expect(evidence.with.path).toBe(
      '.qwen/investigations/g3-step3-implementation/',
    );
    expect(evidence.with['include-hidden-files']).toBe(true);
    expect(upload.with.path).not.toContain('.qwen/');
    // The writer side of the same path: the runner's default report
    // directory must stay under what the step uploads, or the artifact
    // goes empty with only a warning.
    // 同じパスの書き込み側の確認。ランナーの既定のレポート出力先がアップロード対象の配下に
    // 留まっていないと、警告だけ出てアーティファクトが空になる。
    expect(read('scripts/run-managed-agent-server-e2e.ts')).toContain(
      `\`${evidence.with.path}packaged-\${verificationMode}-`,
    );
  });

  // 【補足】cgroup v2（Linux のプロセスグループ単位の資源管理・一括 kill の仕組み）の委譲。
  // FG8 の monitor/run ゲートは Hook プロセスを cgroup に入れて管理するため、ジョブごとの
  // cgroup ルートを事前に作成・委譲し、Verify のシェル自体をその中で起動する必要がある。
  // そのステップの存在・順序・パスの一致を固定する。
  it('pins the cgroup v2 delegation the FG8 monitor/run gates need', () => {
    const job = java.jobs['hosted-harness-mysql'];
    const delegate = job.steps.find(
      (step) => step.name === 'Delegate a cgroup v2 root for the process gates',
    );
    const verify = job.steps.find(
      (step) => step.name === 'Verify Hosted Java, Spring and MySQL processes',
    );
    expect(delegate, 'the cgroup delegation step').toBeDefined();
    // Without the root the gates refuse admission and burn their full
    // driver budget before red — so the delegation must land first.
    // ルートがないとゲートは受け入れ（admission）を拒否し、赤になるまでにドライバーの持ち時間を
    // 使い切ってしまう。そのため委譲ステップは必ず Verify より先に実行する。
    expect(job.steps.indexOf(delegate)).toBeLessThan(job.steps.indexOf(verify));
    expect(job.env.QWEN_MANAGED_HOOK_CGROUP_ROOT).toBe(
      '/sys/fs/cgroup/fg8-${{ github.run_id }}-${{ github.run_attempt }}',
    );
    // Create/export coupling: a path rename on only one side fails the gates
    // as a missing root, never as a red pin.
    // 作成側とエクスポート（環境変数）側の結合。片方だけパスを改名すると、ゲートは「ルートがない」
    // として失敗し、このような固定テストの赤としては現れない。そのため両方をここで確認する。
    expect(delegate.run).toContain(
      'mkdir -p "${QWEN_MANAGED_HOOK_CGROUP_ROOT}"',
    );
    expect(delegate.run).toContain(
      'test -f "${QWEN_MANAGED_HOOK_CGROUP_ROOT}/cgroup.kill"',
    );
    // The Verify shell must be born inside the subtree: a process outside
    // it cannot migrate into fg8 — the common ancestor's cgroup.procs is
    // root-owned (kernel delegation containment).
    // Verify のシェルはこのサブツリーの中で生まれなければならない。サブツリー外のプロセスは
    // fg8 へ移動できない。共通の祖先の cgroup.procs が root 所有だからである
    // （カーネルの委譲の封じ込め規則）。そのため sudo tee で自分を cgroup.procs に書き込む。
    expect(verify.run).toContain(
      'sudo tee "${QWEN_MANAGED_HOOK_CGROUP_ROOT}/cgroup.procs"',
    );
    // The delegation step smoke-tests admission with a real child joining a
    // unit — cgroup.kill existing alone proves nothing about migration.
    // 委譲ステップは、実際の子プロセスをユニット（smoke）に参加させて受け入れをスモークテストする。
    // cgroup.kill が存在するだけでは、プロセスの移動が可能かどうかは何も証明されない。
    expect(delegate.run).toContain(
      '${QWEN_MANAGED_HOOK_CGROUP_ROOT}/smoke/cgroup.procs',
    );
  });

  // 【補足】failover ジョブの rewritten-command アーム（Hook がコマンドを書き換える復旧 E2E）でも同様に、
  // 専用の cgroup ルートを先に委譲し、アームのシェル（echo $$ で自身の PID）をそこへ入れてから
  // 実スタックを起動することを確認する。委譲ステップの if はアームと同一でなければならない。
  it('delegates and enters the rewritten-command arm cgroup before its real stack starts', () => {
    const job = java.jobs['hosted-failover-e2e'];
    const delegate = job.steps.find(
      (step) =>
        step.name ===
        'Delegate a cgroup v2 root for rewritten-command recovery',
    );
    const arm = job.steps.find(
      (step) => step.name === 'Run rewritten-command Hook recovery E2E',
    );
    expect(delegate, 'the rewritten-command cgroup delegation').toBeDefined();
    expect(arm, 'the rewritten-command arm').toBeDefined();
    expect(job.steps.indexOf(delegate)).toBeLessThan(job.steps.indexOf(arm));
    expect(delegate.if).toBe(arm.if);
    expect(job.env.QWEN_E2E_EXTENSION_CGROUP_ROOT).toBe(
      '/sys/fs/cgroup/a3-command-rewrite-${{ github.run_id }}-${{ github.run_attempt }}',
    );
    expect(delegate.run).toContain(
      'mkdir -p "${QWEN_E2E_EXTENSION_CGROUP_ROOT}"',
    );
    expect(delegate.run).toContain(
      'test -f "${QWEN_E2E_EXTENSION_CGROUP_ROOT}/cgroup.kill"',
    );
    expect(delegate.run).toContain(
      '${QWEN_E2E_EXTENSION_CGROUP_ROOT}/smoke/cgroup.procs',
    );
    expect(arm.run).toContain(
      'echo $$ | sudo tee "${QWEN_E2E_EXTENSION_CGROUP_ROOT}/cgroup.procs"',
    );
  });

  // 【補足】QWEN_MANAGED_HOOK_CGROUP_ROOT を使う Hosted IT クラスはすべて、自分が割り当てた
  // cgroup サブツリーを Files.walk(...) で走査して掃除するコードを持つことを確認する
  // （javaCode() でコメント・文字列を除いた実コードに対して検査する）。
  it('sweeps every Hook cgroup subtree a Hosted IT allocates', () => {
    const owners = hostedTestClasses().filter(({ file }) =>
      read(file).includes('QWEN_MANAGED_HOOK_CGROUP_ROOT'),
    );
    expect(owners.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['HostedExtensionsIT', 'HostedHookStreamGapIT']),
    );
    for (const { name, file } of owners) {
      const source = javaCode(read(file));
      expect(source, name).toContain('Files.walk(');
      expect(source, name).toContain('hookRoot');
    }
  });

  it.each([
    // Step ceilings today (216 + 20 + 50 + 20): Verify, the Broker fault
    // gates, admission and O4. The failover arms moved to their own job.
    // The MySQL job's ceiling carries 33 minutes of setup allowance, above
    // the 13-minute floor: a Verify that timed out used to skip admission,
    // and now that path too can fill all four ceilings, so a slow setup
    // must still leave the O4 gates time to run.
    // 現在のステップ上限（216 + 20 + 50 + 20 分）: Verify、Broker 故障ゲート、admission、O4。
    // failover アームは別ジョブへ移った。MySQL ジョブの上限には 13 分の下限を超える 33 分の
    // セットアップ余裕を含める。以前は Verify がタイムアウトすると admission がスキップされたが、
    // 今はその経路でも 4 つの上限すべてを使い切り得るので、セットアップが遅くても O4 ゲートの
    // 実行時間を残せるようにしている。
    // 【補足】行の形式は [ジョブ名, ステップ上限の合計(分), ジョブ上限(分), 余裕(分)]。
    ['hosted-harness-mysql', 306, 339, 33],
    // Thirty deterministic E2E arms at 10 each plus the capped
    // rewritten-command cgroup delegation at 10 plus the PR-watch
    // bound-session rig at 10; the capped MySQL tool staging at 10; the
    // allowance is ~13 minutes of setup plus 2.
    // 決定的 E2E アーム 30 本 × 各 10 分、上限付きの rewritten-command cgroup 委譲 10 分、
    // PR-watch のセッション束縛リグ 10 分、上限付きの MySQL ツール配置 10 分（合計 330 分）。
    // 余裕は約 13 分のセットアップ + 2 分。
    ['hosted-failover-e2e', 330, 345, 15],
  ])(
    'keeps the %s job ceiling above its summed step ceilings',
    (name, steps, ceiling, allowance) => {
      const job = java.jobs[name];
      const summed = job.steps.reduce(
        (total, step) => total + (step['timeout-minutes'] ?? 0),
        0,
      );
      // The uncapped setup steps need their own allowance of at least ~13
      // minutes, so the enforced floor moves with that estimate, not the
      // older 10. A ceiling may grant more (the MySQL job does, for the
      // red-verify worst case).
      // 上限のないセットアップ系ステップには少なくとも約 13 分の余裕が必要なので、強制する下限は
      // 以前の 10 分ではなくこの見積もりに合わせる。上限をそれ以上与えるのは構わない
      // （MySQL ジョブは Verify が赤になる最悪ケースのために多めに与えている）。
      // 【補足】ジョブ全体の timeout-minutes がステップ上限の合計より小さいと、個々のステップが
      // 上限に達する前にジョブごと強制終了され、どのテストが原因か分からなくなる。
      expect(summed).toBe(steps);
      expect(job['timeout-minutes']).toBeGreaterThanOrEqual(summed + 13);
      expect(job['timeout-minutes']).toBe(ceiling);
      // Raising a step ceiling must re-derive the allowance rather than
      // quietly spend it.
      // ステップ上限を引き上げたら、余裕を黙って食いつぶすのではなく、余裕を計算し直すことを強制する。
      expect(ceiling - steps).toBe(allowance);
    },
  );

  it('runs the failover arms in their own job, apart from the Hosted MySQL verify', () => {
    const hosted = java.jobs['hosted-harness-mysql'];
    const job = java.jobs['hosted-failover-e2e'];
    // A failing integration test in the Hosted MySQL job must not skip an
    // arm, so no arm, MySQL binaries install or runner-only env stays there,
    // and the failover job neither waits for it nor shares its services.
    // Hosted MySQL ジョブの結合テストが 1 つ失敗しても、アームがスキップされてはならない。
    // そのため、アーム・MySQL バイナリのインストール・ランナー専用の環境変数は MySQL ジョブ側に
    // 置かず、failover ジョブはそのジョブを待たず（needs なし）、サービスも共有しない。
    expect(
      hosted.steps.filter((step) => / E2E$/.test(step.name ?? '')),
    ).toEqual([]);
    expect(hosted.env?.QWEN_E2E_REGISTER_STORAGE).toBeUndefined();
    expect(job.needs).toBeUndefined();
    // Its only condition is the fast-tier skip the Hosted MySQL job has.
    // ジョブの条件は、Hosted MySQL ジョブと同じ「fast tier ならスキップ」だけ。
    expect(job.if).toBe("${{ inputs.tier != 'fast' }}");
    expect(job.services).toBeUndefined();
    expect(job.env.QWEN_E2E_REGISTER_STORAGE).toBe('1');
    // Every arm the job runs has a row above, so none runs unpinned. The
    // PR-watch bound-session rig is not one of the failover arm rows; it is
    // pinned by its own case below.
    // ジョブが実行するすべてのアームは上の表に行を持つので、固定されずに動くアームはない。
    // PR-watch のセッション束縛リグは failover アームの表には含めず、下の専用テストで固定する。
    expect(
      job.steps
        .filter(
          (step) =>
            /^Run .* E2E$/.test(step.name ?? '') &&
            step.name !== 'Run managed PR-watch bound-session E2E',
        )
        .map((step) => step.name)
        .sort(),
    ).toEqual(failoverArms.map(([name]) => name).sort());
    // The arms run the bundle and the packaged jar the job builds itself.
    // アームは、このジョブ自身がビルドした bundle（CLI）とパッケージ済み jar を使って動く。
    // 【補足】順序: 依存インストール+bundle → Java SDK のインストール → managed-agent-server の package →
    // MySQL バイナリのインストール。どれも if や continue-on-error を持たず、最後のステップの id
    // 'failover_prerequisites' を各アームの if 条件が参照する。
    const index = (pattern) =>
      job.steps.findIndex((step) => pattern.test(step.run ?? ''));
    const bundle = index(/corepack pnpm install --frozen-lockfile/);
    const sdk = index(/-f packages\/sdk-java\/qwencode\/pom\.xml .* install$/);
    const pack = index(
      /-f packages\/managed-agent-server\/pom\.xml\s+-DskipTests package$/,
    );
    const install = job.steps.findIndex(
      (step) => step.name === 'Install MySQL binaries for the failover E2E',
    );
    expect(bundle).toBeGreaterThan(-1);
    expect(job.steps[bundle].run).not.toContain('--ignore-scripts');
    expect(sdk).toBeGreaterThan(bundle);
    expect(pack).toBeGreaterThan(sdk);
    expect(install).toBeGreaterThan(pack);
    for (const step of [bundle, sdk, pack, install]) {
      expect(job.steps[step].if).toBeUndefined();
      expect(job.steps[step]['continue-on-error']).toBeUndefined();
    }
    expect(job.steps[install].id).toBe('failover_prerequisites');
  });

  // 【補足】表の各行の npm スクリプトのコマンドとステップ名がすべて互いに異なる
  // （同じアームを 2 回実行していない）ことを Set のサイズで確認する。
  it('runs every failover arm with its own runner arguments', () => {
    const commands = failoverArms.map(([, script]) => pkg.scripts[script]);
    expect(new Set(commands).size).toBe(failoverArms.length);
    expect(new Set(failoverArms.map(([name]) => name)).size).toBe(
      failoverArms.length,
    );
  });

  it('pins the PR-watch bound-session rig into the Hosted failover job', () => {
    // A rename of the rig, the npm script, or the workflow step must turn
    // this red, so the adapter<->control-plane witness cannot silently
    // disappear from CI.
    // リグのスクリプト・npm スクリプト・ワークフローステップのいずれかを改名したら、このテストが
    // 赤になるようにする。アダプター⇔コントロールプレーン間の連携を確かめる証人（witness）テストが
    // 黙って CI から消えないようにするため。
    const script = 'test:e2e:managed-pr-watch';
    expect(pkg.scripts[script]).toBe(
      'node scripts/run-managed-pr-watch-e2e.mjs',
    );
    expect(
      existsSync(
        new URL('../../scripts/run-managed-pr-watch-e2e.mjs', import.meta.url),
      ),
    ).toBe(true);
    const job = java.jobs['hosted-failover-e2e'];
    const step = job.steps.find(
      (s) => s.name === 'Run managed PR-watch bound-session E2E',
    );
    expect(step).toBeDefined();
    expect(step.run).toContain(`npm run ${script}`);
    expect(step['timeout-minutes']).toBe(10);
    expect(step['continue-on-error']).toBeUndefined();
    // It runs beside the other arms, after the failover prerequisites and
    // under the same bound, so a rig flake cannot skip the remaining setup
    // and arms, and a failed install does not run it against a missing dist.
    // 他のアームと並んで、failover の前提条件より後に同じ条件で実行する。こうすることで、
    // リグが不安定に失敗しても残りのセットアップやアームをスキップさせず、また install が
    // 失敗したときに存在しない dist に対して実行することもない。
    const install = job.steps.findIndex(
      (s) => s.name === 'Install MySQL binaries for the failover E2E',
    );
    expect(install).toBeGreaterThan(-1);
    expect(job.steps.indexOf(step)).toBeGreaterThan(install);
    expect(step.if).toBe(
      "${{ !cancelled() && steps.failover_prerequisites.outcome == 'success' }}",
    );
  });

  // 【補足】failoverArms の行ごとに、ワークフローのステップが存在し、MySQL インストールより後にあり、
  // 正しい npm スクリプトを 10 分上限・所定の if 条件で実行し、そのスクリプトが自分のフラグを持ち
  // 他のモードフラグを持たないことを確認する。it.each に配列の配列を渡すと、各要素が引数に展開される。
  it.each(failoverArms)(
    'pins the %s arm into the Hosted failover job',
    (stepName, script, flags) => {
      const job = java.jobs['hosted-failover-e2e'];
      const install = job.steps.find(
        (step) => step.name === 'Install MySQL binaries for the failover E2E',
      );
      const step = job.steps.find((s) => s.name === stepName);
      expect(step, stepName).toBeDefined();
      expect(install, 'the MySQL binaries install step').toBeDefined();
      expect(
        job.steps.indexOf(step),
        `${stepName} must run after the MySQL binaries install`,
      ).toBeGreaterThan(job.steps.indexOf(install));
      expect(step.run).toContain(`npm run ${script}`);
      expect(step['timeout-minutes'], stepName).toBe(10);
      // An earlier arm's failure must not skip this one; a failed setup
      // step still does, through the install step's outcome.
      // 前のアームが失敗してもこのアームはスキップされてはならない（!cancelled() を使い success() に
      // 依存しない）。一方、セットアップが失敗した場合は install ステップの outcome を通じてスキップされる。
      expect(step.if, stepName).toBe(
        "${{ !cancelled() && steps.failover_prerequisites.outcome == 'success' }}",
      );
      expect(step['continue-on-error'], stepName).toBeUndefined();
      // A renamed or deleted npm script would leave the step failing for
      // the wrong reason; pin that it drives the failover runner — with
      // the flags that make each row a different arm.
      // npm スクリプトが改名・削除されると、ステップは的外れな理由で失敗する。そこで、そのスクリプトが
      // failover ランナー（run-managed-agent-server-e2e）を、各行を別アームにするフラグ付きで
      // 起動していることを固定する。
      expect(pkg.scripts[script], script).toContain(
        'run-managed-agent-server-e2e',
      );
      for (const flag of flags) {
        expect(pkg.scripts[script], `${script} carries ${flag}`).toContain(
          flag,
        );
      }
      // Each row must also be the only row with its mode flag, or two CI
      // steps silently run the same arm. A valued flag ('--g3-verify allow')
      // carries the flag name, and its value tells the rows apart.
      // 各行は、自分のモードフラグを持つ唯一の行でなければならない。そうでないと 2 つの CI ステップが
      // 黙って同じアームを実行してしまう。値付きフラグ（'--g3-verify allow'）は先頭のフラグ名で比較し、
      // 行同士は値で区別する。
      // 【補足】下のループは「この行が持たないモードフラグを、スクリプトも含んでいない」ことを確認する。
      for (const flag of [
        '--session-failover',
        '--inflight-failover',
        '--continuation-failover',
        '--model-round-failover',
        '--harness-only',
        '--freeze',
        '--frozen-control-plane',
        '--g3-verify',
        '--big-output',
        '--loop-skill',
        '--loop-fire',
      ]) {
        if (!flags.some((entry) => entry.split(' ')[0] === flag)) {
          expect(pkg.scripts[script], `${script} omits ${flag}`).not.toContain(
            flag,
          );
        }
      }
    },
  );

  it.each([
    ['Verify Hosted Java, Spring and MySQL processes', 'hosted-harness-mysql'],
    ['Verify O4 filesystem process and capacity gates', 'o4-mysql-gates'],
    ['Run Runtime Broker fault gates', 'fault-gates'],
    ['Verify Hosted admission gates', 'hosted-harness-gates'],
  ])(
    'keeps the %s step ceiling above its fork timeout',
    // 【補足】各 Maven ステップのタイムアウト（分）が、そのプロファイルの failsafe fork タイムアウト
    // （forkedProcessTimeoutInSeconds、POM から正規表現で抽出）+ 600 秒以上あることを確認する。
    // ステップがジョブランナーに殺されると失敗の詳細が残らないため、必ず fork 側が先に時間切れになるようにする。
    (stepName, profile) => {
      const run = java.jobs['hosted-harness-mysql'].steps.find(
        (step) => step.name === stepName,
      );
      // Tie the asserted ceiling to the profile the step actually runs: a
      // re-pointed -P flag must not leave the row reading the old profile.
      // 検証する上限を、ステップが実際に実行するプロファイルに結び付ける。-P フラグの向き先を
      // 変えたのに、この行が古いプロファイルを読み続ける、ということがないようにする。
      expect(run.run).toContain(`-P${profile}`);
      const forkSeconds = Number(
        read('packages/managed-agent-server/verification/pom.xml')
          .split(`<id>${profile}</id>`)[1]
          .match(/<forkedProcessTimeoutInSeconds>(\d+)</)[1],
      );
      // A step killed before its fork leaves no per-test failure lines, so
      // the main-CI failure analyzer can only file an undiagnosable
      // per-commit issue (#13503 for the Hosted verify step, #13684 for the
      // O4 gates). Reserve 600 s beyond the fork for compilation and report
      // teardown, plus spotbugs/checkstyle on the verify steps, so a step
      // trim or fork bump reddens this row.
      // fork より先にステップが殺されると、テストごとの失敗行が何も残らない。すると main CI の失敗解析器は
      // 診断不能なコミット単位の issue しか作れない（Hosted verify ステップでは #13503、O4 ゲートでは
      // #13684）。そこで fork の時間に加え、コンパイルとレポートの後処理（verify ステップでは
      // spotbugs/checkstyle も）のために 600 秒を確保し、ステップ上限の削減や fork の引き上げで
      // この行が赤くなるようにする。
      expect(run['timeout-minutes'] * 60).toBeGreaterThanOrEqual(
        forkSeconds + 600,
      );
      // The hosted fork bumps were deliberate (FG7a,b,d–f plus the FG7c
      // crash class, ~150 s of wall clock at 2x headroom; then the L4
      // recovery class's four real-process cuts, ~300 s more the FG7
      // sizing never covered — #14125's per-commit kill; the FG8
      // monitor/run letters grew to five letters / twenty-one cases in
      // #14334, whose lane (run 38848525079 at fee23d2d3c) saw four
      // letters finish by ~700 s into the fork while the old 1800 s
      // budget killed the fork before the last letter reported, so the
      // fork doubles to 3600 in the same diff; the FG9 session/relay
      // letters, ~170 s measured locally for slice 1 and ~314 s for the
      // class with slice 2, fit inside that same lane-measured envelope;
      // and FG9 slice 3's store-failure and crash letters bring the class
      // to ~557 s, which with FG8c and FG10a inside the healthy allowance
      // no longer leaves one 600 s ceiling room in 3600, so the fork moves
      // to 3990 and the Verify step to 80 minutes; the FG10b/FG10f
      // workflow relay letters add ~82 s, so the fork moves to 4155 and
      // the Verify step to 85 minutes; their slice 2 (FG10c/FG10e) brings
      // the class to ~182 s, so the fork moves to 4353 and the Verify step
      // to 90 minutes; slice 3 (FG10d) brings it to ~247 s, so the fork
      // moves to 4484, still inside those 90 minutes; the FG12a MCP
      // reply-loss letter adds ~15 s, so the fork moves to 4499; the FG12c
      // restart matrix (five cases) adds ~49 s and the FG13c Hook
      // owner-restart cells add 300 s, so the fork moves to 4848 and the
      // Verify step stays at 95 minutes; the FG13d cancel/timeout cells add
      // two cases budgeted at 200 s, so the fork moves to 5048; the FG11a
      // automation lost-reply letter adds ~170 s, so the fork moves to 5218
      // and the Verify step to 100 minutes; the FG13d worker-stop cancel
      // cell adds 150 s, so the fork moves to 5368; FG11b's store faults add
      // ~130 s, so the fork moves to 5498 and the Verify step to 105
      // minutes; FG11b slice 2's Harness-side store faults add ~145 s, so
      // the fork moves to 5643, still inside those 105 minutes; the
      // event-stream liveness gates add ~440 s, so the fork moves to 6083;
      // the FG13d dropped-reply cancel cell adds 150 s, so the fork moves to
      // 6233; the FG12b store-failure class adds ~120 s (49.6 s measured
      // locally on JDK 21 + MySQL 8.0.46), so the fork moves to 6353 and the
      // Verify step to 116 minutes; the FG12f stream-gap class adds ~242 s
      // (121.1 s measured on the merged base), so the fork moves to 6585;
      // the FG13a execute lost-reply cell adds 150 s, so the fork moves to
      // 6735; the FG13a status lost-reply cell adds 150 s, so the fork moves
      // to 6885 and the Verify step to 125 minutes; the FG11c Harness-crash
      // method (144.8 s measured, 550 s budgeted) moves the fork to 7435;
      // the FG13d DELETE-drain cell adds 150 s, so the fork moves to 7585;
      // the FG11c Spring-crash class (262.0 s measured, ~524 s budgeted at
      // 2x) moves the fork to 8109; the FG13a catalog lost-reply cell adds
      // 150 s, so the fork moves to 8259 and the Verify step to 148 minutes;
      // the FG13a HTTP lost-reply cell adds 150 s, so the fork moves to 8409
      // and the Verify step to 151 minutes; the FG13f deny lost-reply cell
      // adds 150 s, so the fork moves to 8559 and the Verify step to 153
      // minutes; the FG11d disabled-span cell adds 336 s, so the fork moves
      // to 8895 and the Verify step to 159 minutes; the FG13f failClosed
      // lost-reply cell adds 150 s, so the fork moves to 9045 and the Verify
      // step to 161 minutes; the FG12d refused-release cell adds 6 s, so the
      // fork moves to 9051 and the Verify step stays 161 minutes; cleanup
      // retention adds 60 s, moving the fork to 9111 and the Verify step to
      // 162 minutes; the FG13b Hook intent store-rejection cell adds 150 s,
      // so the fork moves to 9261 and the Verify step to 165 minutes; the
      // FG13b Hook dispatch store-rejection cell adds 150 s, so the fork
      // moves to 9411 and the Verify step to 167 minutes; the FG11f publication
      // cell adds 82 s (2x its measured 41.1 s), so the fork moves to 9493 and
      // the step to 169 minutes; FG12f result and catalog delivery add 30 s,
      // and the FG11f refusing arms add 242 s, moving the fork to 9765 and
      // the step to 173 minutes. Hook result and plan-result store rejection
      // add 300 s, moving the fork to 10065 and the step to 178 minutes.
      // The FG11d cancel cell adds 15 s, moving the fork to 10080 and
      // the step to 179 minutes. The FG12f delivery allowance adds 20 s,
      // moving the fork to 10100. The FG11d retire-at-intent cell adds 18 s,
      // moving the fork to 10118. Cleanup adds 60 s, moving the fork to
      // 10178 and the step to 180 minutes. The FG13e Hook stream-gap cell
      // adds 150 s, moving the fork to 10328 and the step to 183 minutes;
      // the FG11d close-queued cell adds 134 s (2x its measured 67.2 s),
      // moving the fork to 10462 and the step to 185 minutes. The FG11d
      // close-in-flight refusal cell adds 9 s (2x its measured 4.5 s), so the
      // fork moves to 10471 and the step stays 185 minutes; the FG13f
      // MessageDisplay reload cell adds 150 s, moving the fork to 10621 and
      // the step to 188 minutes; the FG12d cancel-before-dispatch cell adds
      // 18 s (2x its measured 9.1 s), so the fork moves to 10639; the FG11d
      // retry-reuse cell adds 11 s (2x its measured 5.3 s), moving the fork to
      // 10650 and the step stays 188 minutes; the FG12d Spring-restart
      // owner-release cell adds 24 s (2x its measured 11.9 s), moving the fork
      // to 10674; the FG11d settled-outcome cell adds 9 s (2x its measured
      // 4.5 s), moving the fork to 10683; the FG13a result store ack-loss
      // cell adds 150 s, moving the fork to 10833 and the step to 191
      // minutes; the FG13a dispatch ack-loss cell adds 150 s, moving the fork
      // to 10983 and the step to 194 minutes; the FG13a registration-settle
      // ack-loss cell adds 150 s, moving the fork to 11133 and the step to
      // 196 minutes; the FG11e stream cells add 42 s (2x their measured
      // 14.1 s and 6.1 s), moving the fork to 11175; the FG11d cancel-retry cell adds 12 s (2x its
      // measured 5.8 s), moving the fork to 11187; the FG11d second-fire refusal
      // cell adds 25 s (2x its measured 12.3 s), moving the fork to 11212; the FG11d
      // cancel-isolation cell adds 11 s (2x its measured 5.1 s), moving the fork to
      // 11223 and the step to 198 minutes; the FG11d queue-one cell adds 13 s
      // (2x its measured 6.5 s), moving the fork to 11236 and leaving the step at
      // 198 minutes; the FG12e Runtime connection replacement cell adds 28 s
      // (2x its measured 13.8 s), moving the fork to 11264 and leaving the step
      // at 198 minutes). The pool fixture provisionally adds 180 s (its
      // 120 s method ceiling plus 60 s for process/context cleanup), moving
      // the fork to 11444; the FG9e cursor-expired-resync case adds 60 s
      // (21–23 s measured), moving the fork to 11504 and the step to 202
      // minutes; the FG12d two-server release cell adds 32 s (2x its
      // measured 16.2 s), moving the fork to 11536 and the step to 203
      // minutes; the FG12d detach-unknown cell adds 55 s (2x its measured
      // 27.4 s), moving the fork to 11591 and the step to 204 minutes; the
      // FG12d stopped-worker close cell adds 67 s (2x its measured 33.1 s),
      // moving the fork to 11658 and the step to 205 minutes; the client-files
      // relay joint fixture adds 204 s (2x its measured 101.6 s), moving the
      // fork to 11862 and the step to 209 minutes. The Action parking slice
      // cases add a provisional 420 s, moving the fork to 12282 and the
      // step to 216 minutes until
      // CI measures it: the relational check above tolerates anything up to
      // step*60, so the value is pinned literally here — an unnoticed raise
      // has no other red to land on.
      //
      // 日本語（要約訳）
      // Hosted の fork タイムアウトの引き上げはすべて意図的なもので、上の英語コメントはその履歴である。
      // 新しい故障注入ケース（FG7〜FG13 の各 letter/cell、L4 復旧クラス、イベントストリームの生存確認、
      // pool フィクスチャ、client-files リレーなど）を追加するたびに、計測した実行時間の約 2 倍
      // （未計測なら暫定値）を fork に加算し、必要なら Verify ステップの上限（分）も引き上げてきた。
      // 例: FG8 の拡張時、旧 1800 秒の予算では最後の letter が報告する前に fork が殺されたため 3600 秒に倍増した。
      // 最終的に Action parking スライスのケースで暫定 420 秒を加え、fork は 12282 秒、ステップは
      // 216 分になった（CI で計測されるまでの暫定値）。上の関係式チェックは step*60 までの値を
      // 何でも許してしまうので、ここでは値をリテラルで固定する。そうしないと、気付かれない
      // 引き上げが赤になる場所が他にない。
      // 【補足】ケースを追加して fork 秒数を変えるときは、このリテラルと履歴コメント、POM、
      // 下の hostedForkHealthySeconds を同じ diff で一緒に更新する運用になっている。
      if (profile === 'hosted-harness-mysql') {
        expect(forkSeconds).toBe(12282);
      }
    },
  );

  it.each([
    // Without a condition a red Hosted verify skipped them on 10 of the 14
    // nights to 10-27, though they need neither its build nor MySQL.
    // 条件（if）がなかった頃は、Hosted verify が赤になると 10-27 までの 14 夜のうち 10 夜で
    // これがスキップされた。このステップは verify のビルドも MySQL も必要としないのに、である。
    'Run Runtime Broker fault gates',
    // The same held for these, which rebuild the module and need the MySQL
    // service but not the verify's database.
    // こちらも同様。モジュールを再ビルドし MySQL サービスは必要とするが、verify の DB は使わない。
    'Verify Hosted admission gates',
    // O4 has carried the condition since it was added, with nothing
    // pinning it.
    // O4 は追加当初からこの条件を持っていたが、それを固定するテストがなかった。
    'Verify O4 filesystem process and capacity gates',
  ])('runs the %s step even when the Hosted verify fails', (name) => {
    // 【補足】これらのゲートの if が「キャンセルされていない かつ 依存インストール（managed_dependencies）
    // が成功」であることを確認する。GitHub Actions では if を書かないと暗黙に success() が付き、
    // それより前のステップ（Hosted verify）が失敗するとスキップされてしまうため。
    // 後半では、インストールステップより前のセットアップステップが失敗を吸収したり勝手にスキップしたり
    // しないこと、ステップの並び順（bundle → install → gates、install → verify）も確認する。
    const steps = java.jobs['hosted-harness-mysql'].steps;
    const gates = steps.find((step) => step.name === name);
    expect(gates, name).toBeDefined();
    expect(gates.if).toBe(
      "${{ !cancelled() && steps.managed_dependencies.outcome == 'success' }}",
    );
    expect(gates['continue-on-error'], name).toBeUndefined();
    // An unknown step id reads as '' and would skip the gates on every run.
    // 存在しないステップ id は '' と評価され、毎回ゲートをスキップさせてしまう。
    const install = steps.find((step) => step.id === 'managed_dependencies');
    expect(install, 'the managed_dependencies step').toBeDefined();
    expect(install.name).toBe('Install Managed Agent dependencies');
    expect(install.run).toContain('-f packages/sdk-java/qwencode/pom.xml');
    // The install step runs only when no step before it failed, and a step
    // skipped by its own `if:`, or one whose failure `continue-on-error`
    // absorbs, fails nothing: either on the bundle step would leave the
    // fault and admission gates spawning a missing dist/cli.js. Only the
    // runner-specific preparation steps can have an if: condition.
    // Name the offenders in the message: vitest's failure headline
    // abbreviates an array whose string runs long to `[ Array(1) ]`, and
    // the install step's own name is long enough to trip that.
    // install ステップは、それより前のステップが 1 つも失敗していないときだけ実行される。しかし、
    // 自分の `if:` でスキップされたステップや、`continue-on-error` で失敗が吸収されたステップは
    // 「失敗」に数えられない。bundle ステップがそのどちらかだと、故障ゲートや admission ゲートが
    // 存在しない dist/cli.js を起動することになる。`if:` を持ってよいのはランナー固有の準備ステップだけ。
    // 失敗メッセージには違反したステップ名を入れる。vitest の失敗見出しは、長い文字列を含む配列を
    // `[ Array(1) ]` と省略してしまい、install ステップの名前はそれを引き起こすほど長いため。
    const setup = steps.slice(0, steps.indexOf(install) + 1);
    // The setup guard's two halves: no step whose failure would be absorbed
    // may carry continue-on-error, and only the named runner-preparation
    // steps may be skipped by their own `if:`.
    // セットアップ保護の 2 つの条件: 失敗が吸収されてしまうステップに continue-on-error を
    // 付けないこと、そして自分の `if:` でスキップされてよいのは名前を列挙したランナー準備ステップだけであること。
    expect(setup.filter((step) => 'continue-on-error' in step)).toEqual([]);
    const runnerSetup = new Set([
      'Restore workspace ownership',
      'Clean stale .qwen before checkout',
      'Recreate runner Git metadata',
      'Disk floor gate (self-hosted)',
      'Restore runner-local Java tool cache',
      'Point Maven at the pool mirror',
      'Set up Maven (self-hosted)',
      'Set up Node.js 22 (hosted)',
      'Use pre-installed Node.js (self-hosted)',
      'Seed the job-local Maven repository (self-hosted)',
    ]);
    const conditioned = setup
      .filter((step) => 'if' in step && !runnerSetup.has(step.name))
      .map((step) => step.name ?? step.id ?? step.uses);
    expect(
      conditioned,
      `setup steps with unexpected if: ${conditioned.join(', ')}`,
    ).toEqual([]);
    const bundle = steps.findIndex(
      (step) => step.name === 'Install, build and bundle CLI',
    );
    expect(bundle).toBeGreaterThan(-1);
    expect(bundle).toBeLessThan(steps.indexOf(install));
    expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(gates));
    // After the verify, a red verify would skip the install, and with it
    // the gates, on exactly the nights this condition is for.
    // install が verify より後にあると、verify が赤の夜に install が、ひいてはゲートがスキップされる。
    // それはまさにこの条件で救いたい夜である。
    const verify = steps.findIndex(
      (step) => step.name === 'Verify Hosted Java, Spring and MySQL processes',
    );
    expect(verify).toBeGreaterThan(-1);
    expect(steps.indexOf(install)).toBeLessThan(verify);
  });

  // 【補足】Hosted verify より後ろのステップが、verify 自身の 2 つのチェックを除き、verify が
  // 赤でも実行される条件を持つことを確認する（下の長いコメント参照）。
  it('keeps the steps after the Hosted verify off its outcome, bar its own checks', () => {
    const steps = java.jobs['hosted-harness-mysql'].steps;
    const verify = steps.findIndex(
      (step) => step.name === 'Verify Hosted Java, Spring and MySQL processes',
    );
    expect(verify, 'the Hosted verify step').toBeGreaterThan(-1);
    const after = steps.slice(verify + 1);
    const label = (step) => step.name ?? step.id ?? step.uses;
    // A step with no `if:`, or one without a status function (GitHub
    // prefixes it with `success() &&`), runs only on a green job, so a red
    // verify skips it, as it skipped the admission gates on all 13 red
    // nights from 10-14 to 10-30. Exactly the two checks that need the verify's output (its
    // failsafe reports, its latency baseline) must do that. Every other
    // step, however it runs (Maven, a script, an action), takes one of
    // these spellings: `always()`, or `${{ … }}` around `always()`,
    // `!cancelled()` or `failure()`, optionally narrowed by one step's
    // outcome. A condition that still reads the job status (`success()`,
    // `job.status`, a negated `failure()`) can't pass, and the narrowing
    // step's outcome must not depend on the verify: it runs before the
    // verify, or after it under one of these conditions other than
    // `failure()`. Static checks can't see what that step reads, only when
    // it runs. None carries continue-on-error.
    //
    // 日本語
    // `if:` のないステップや、ステータス関数を含まない条件のステップ（GitHub が先頭に
    // `success() &&` を付ける）は、ジョブが緑のときしか実行されない。そのため verify が赤だと
    // スキップされる。実際 10-14〜10-30 の赤の 13 夜すべてで admission ゲートがスキップされた。
    // そう振る舞ってよいのは、verify の出力（failsafe レポート、レイテンシのベースライン）を
    // 必要とする 2 つのチェックだけ。それ以外のステップは、実行方法（Maven・スクリプト・アクション）
    // にかかわらず次の書き方のいずれかを取る: `always()`、または `${{ … }}` で囲んだ `always()` /
    // `!cancelled()` / `failure()` に、任意で 1 つのステップの outcome による絞り込みを足したもの。
    // ジョブの状態を読む条件（`success()`、`job.status`、否定した `failure()`）は通らない。
    // また絞り込みに使うステップの outcome は verify に依存してはならない。つまりそのステップは
    // verify より前に実行されるか、verify より後に `failure()` 以外の上記条件で実行されるものに限る。
    // 静的チェックではそのステップが何を読むかは分からず、いつ実行されるかしか分からない。
    // どのステップも continue-on-error を持たない。
    // 【補足】正規表現のキャプチャ: match[2] が status 関数、match[4] が絞り込みに使うステップ id。
    // 下のループでは running（verify に依存しない outcome を持つステップ id の集合）を順に育てながら検査する。
    const runsAfterRedVerify =
      /^(always\(\)|\$\{\{ (always\(\)|!cancelled\(\)|failure\(\))( && steps\.([\w-]+)\.outcome [!=]= '\w+')? \}\})$/;
    const riding = after
      .filter((step) => !runsAfterRedVerify.test(String(step.if ?? '')))
      .map(label);
    expect(
      riding,
      `steps outside the accepted conditions: ${riding.join(', ')}`,
    ).toEqual([
      'Check that every Hosted integration test class ran',
      'Check Hosted latency measurements',
    ]);
    const running = new Set(
      steps
        .slice(0, verify)
        .map((step) => step.id)
        .filter(Boolean),
    );
    for (const step of after) {
      const match = runsAfterRedVerify.exec(String(step.if ?? ''));
      if (!match) continue;
      const narrowing = match[4];
      if (narrowing) {
        expect(
          running.has(narrowing),
          `${label(step)} narrows on ${narrowing}, whose outcome may depend on the verify`,
        ).toBe(true);
      }
      // A failure() step runs only when something failed, so its outcome
      // still follows the verify and can't anchor another step.
      // failure() のステップは何かが失敗したときだけ実行されるので、その outcome は依然として
      // verify に左右され、他のステップの絞り込みの基準にはできない。
      if (step.id && match[2] !== 'failure()') running.add(step.id);
    }
    const absorbing = after
      .filter((step) => 'continue-on-error' in step)
      .map(label);
    expect(
      absorbing,
      `steps with continue-on-error: ${absorbing.join(', ')}`,
    ).toEqual([]);
    // The Maven gates, derived from the job rather than listed so a gate
    // added later joins the contract, take this exact condition. Maven may
    // sit anywhere in the command (after `&&`, in a loop, behind `timeout`,
    // an env assignment or a quoted path), so match the word.
    // Maven ゲートは一覧で列挙せずジョブ定義から導出する。こうすれば後から追加したゲートも
    // 自動的にこの約束の対象になり、すべてこの条件を正確に持たなければならない。mvn はコマンド中の
    // どこにでも現れ得る（`&&` の後、ループ内、`timeout` の後ろ、環境変数代入や引用符付きパスの後）
    // ので、単語として一致させる（mvnw / mvnd も含む）。
    const gates = after.filter((step) =>
      /(^|[^\w.-])mvn[wd]?(?![\w.-])/.test(step.run ?? ''),
    );
    expect(gates.map(label)).toEqual(
      expect.arrayContaining([
        'Run Runtime Broker fault gates',
        'Verify Hosted admission gates',
        'Verify O4 filesystem process and capacity gates',
      ]),
    );
    for (const step of gates) {
      expect(step.if, label(step)).toBe(
        "${{ !cancelled() && steps.managed_dependencies.outcome == 'success' }}",
      );
      // A ceiling enters the summed step budget above, so a new gate has to
      // re-derive the setup allowance instead of quietly spending it.
      // 上限は前述のステップ上限合計に算入されるので、新しいゲートを追加したら、セットアップ余裕を
      // 黙って使うのではなく計算し直す必要がある（上限 0 ＝未設定は許さない）。
      expect(step['timeout-minutes'] ?? 0, label(step)).toBeGreaterThan(0);
    }
  });

  // 【補足】admission ステップの直後に「全 admission ゲートクラスが実行されたか」のチェックがあり、
  // そのチェックが admission の成功だけを条件に動き、失敗を握りつぶさないことを確認する。
  it('checks the admission gate classes whenever the admission step passes', () => {
    const steps = java.jobs['hosted-harness-mysql'].steps;
    const admission = steps.find(
      (step) => step.name === 'Verify Hosted admission gates',
    );
    expect(admission, 'the admission step').toBeDefined();
    expect(admission.id).toBe('hosted_admission');
    const check = steps.find(
      (step) =>
        step.name === 'Check that every Hosted admission gate class ran',
    );
    expect(check, 'the admission class check').toBeDefined();
    // Without its own condition the check runs only on a green job, so
    // after a red Hosted verify it would skip while the admission step it
    // audits ran: a class silently dropped from the profile would pass.
    // 独自の条件がないとチェックはジョブが緑のときだけ実行されるため、Hosted verify が赤になると、
    // 監査対象の admission ステップは実行されたのにチェックだけがスキップされる。すると
    // プロファイルから黙って外れたクラスがあっても合格してしまう。
    expect(check.if).toBe(
      "${{ !cancelled() && steps.hosted_admission.outcome == 'success' }}",
    );
    // The check must still be able to fail the job: continue-on-error, an
    // `|| true` on the command or a custom shell could turn a dropped gate
    // class into a pass, the silent drift it exists to catch.
    // チェックはジョブを失敗させられなければならない。continue-on-error、コマンド末尾の `|| true`、
    // 独自の shell 指定のいずれかがあると、ゲートクラスの脱落が合格扱いになり得る。それこそが
    // このチェックが捕まえるべき「気付かれない逸脱」である。
    expect(check.run).toBe(
      'node scripts/check-failsafe-reports.js hosted-gates packages/managed-agent-server',
    );
    expect(check['continue-on-error'], check.name).toBeUndefined();
    expect(check.shell, check.name).toBeUndefined();
    expect(steps.indexOf(check)).toBe(steps.indexOf(admission) + 1);
  });

  it('boots the admission gates on a database of their own', () => {
    const job = java.jobs['hosted-harness-mysql'];
    const admission = job.steps.find(
      (step) => step.name === 'Verify Hosted admission gates',
    );
    expect(admission, 'the admission step').toBeDefined();
    // Managed schema validation refuses any table outside the managed set,
    // so an fg*_fire table a killed Hosted IT left in hosted_harness_test
    // would fail both gates at boot, on the red nights they now run on.
    // The command, its env and its shell are pinned whole. An `||`
    // fallback, a pipe, or -fn in the command or MAVEN_ARGS could hide a
    // failure the class check misses, since it counts a failed class as
    // one that ran; a second -Dmysql.url would point it back at the shared
    // database. The default shell's -e stops it when CREATE DATABASE fails.
    //
    // 日本語
    // Managed のスキーマ検証は管理対象外のテーブルを拒否する。そのため、強制終了された Hosted IT が
    // hosted_harness_test に残した fg*_fire テーブルがあると、両ゲートが起動時に失敗する。しかも
    // それはゲートが今や実行されるようになった「赤の夜」に起きる。そこで admission 専用の DB
    // （qwen_admission_ci）を作ってそこで起動する。
    // コマンド・env・shell は丸ごと固定する。コマンドや MAVEN_ARGS に `||` のフォールバック、パイプ、
    // -fn（fail-never）があると、クラスチェックが見逃す失敗を隠し得る（クラスチェックは失敗した
    // クラスも「実行された」と数えるため）。2 つ目の -Dmysql.url があると共有 DB に向き直ってしまう。
    // CREATE DATABASE が失敗したときは、既定のシェル（bash）の -e で処理が止まる。
    expect(admission.run).toBe(
      [
        `docker exec --env MYSQL_PWD=hosted-fixture "\${MYSQL_CONTAINER}" mysql --no-defaults --protocol=TCP --host=127.0.0.1 --port=3306 --user=root -e 'CREATE DATABASE qwen_admission_ci'`,
        'mvn --batch-mode --no-transfer-progress -f packages/managed-agent-server/pom.xml \\',
        '  -Phosted-harness-gates \\',
        '  -Dnode.executable="$(command -v node)" \\',
        '  -Dqwen.cli.entry="${GITHUB_WORKSPACE}/dist/cli.js" \\',
        '  -Dmysql.url="jdbc:mysql://127.0.0.1:${MYSQL_PORT}/qwen_admission_ci?allowPublicKeyRetrieval=true&useSSL=false" \\',
        '  -Dmysql.user=root -Dmysql.password=hosted-fixture clean verify checkstyle:check',
      ].join('\n'),
    );
    expect(admission.shell, admission.name).toBe('bash');
    expect(admission.env).toEqual({
      MAVEN_ARGS:
        "--settings ${{ runner.temp }}/setup-java-m2/settings.xml --toolchains ${{ runner.temp }}/setup-java-m2/toolchains.xml${{ runner.environment == 'self-hosted' && format(' -Dmaven.repo.local={0}/m2-repo', runner.temp) || '' }}",
    });
  });

  // 【補足】failover E2E 用の MySQL は、docker イメージからバイナリと必要ファイルだけを
  // ジョブ専用ディレクトリ（HOSTED_JAVA_TOOLS/mysql）へコピーして使う。GitHub ホストランナーでは
  // apt で依存を入れ、pool ランナーでは apt を使わない。ネイティブ AIO 無効、実際に起動・ping・
  // shutdown するスモーク、後片付けステップの存在などを確認する。
  it('keeps failover MySQL private and disables native AIO on the pool', () => {
    const job = java.jobs['hosted-failover-e2e'];
    const step = job.steps.find(
      (candidate) =>
        candidate.name === 'Install MySQL binaries for the failover E2E',
    );
    expect(step.run).toContain(
      'docker create --name "${container}" mysql:8.4.6',
    );
    expect(step.run).toContain('root="${HOSTED_JAVA_TOOLS}/mysql"');
    const [hostedSetup, poolSetup] = step.run.split('\n  exit 0\nfi\n');
    expect(hostedSetup).toContain(
      `if [ "\${RUNNER_ENVIRONMENT}" = 'github-hosted' ]; then`,
    );
    expect(hostedSetup).toContain('apt-get install');
    expect(poolSetup).not.toContain('apt-get');
    expect(step.run).toContain('docker rm --force "${container}"');
    expect(step.run).toContain(
      '"${container}:/usr/share/mysql-8.4" "${root}/usr/share/"',
    );
    expect(step.run).toContain(
      'test -f "${root}/usr/share/mysql-8.4/english/errmsg.sys"',
    );
    expect(step.run).toContain(
      'test -d "${root}/usr/share/mysql-8.4/charsets"',
    );
    // mysqld carries a built-in URN for this component, so every start loads
    // it from plugin-dir; staging just the object keeps the 20 MiB plugin
    // tree (and its libc dependencies) off the host.
    // mysqld にはこのコンポーネントの URN が組み込まれていて、起動のたびに plugin-dir から読み込む。
    // その .so ファイルだけを配置すれば、20 MiB のプラグイン一式（とその libc 依存）をホストに
    // 持ち込まずに済む。
    expect(step.run).toContain(
      'docker cp -L "${container}:/usr/lib64/mysql/plugin/component_reference_cache.so"',
    );
    expect(step.run).toContain('--plugin-dir="${root}/usr/lib64/mysql/plugin"');
    expect(step.run).toContain('--basedir="${root}/usr"');
    expect(step.run).toContain(
      '--lc-messages-dir="${root}/usr/share/mysql-8.4"',
    );
    // The image bakes in /var/lib/mysql-files, which a pool host lacks; the
    // server aborts on it at start (not at --initialize-insecure), so the
    // wrapper has to lift the restriction and the smoke has to really start.
    // イメージには /var/lib/mysql-files が焼き込まれているが、pool ホストにはそれがない。サーバーは
    // （--initialize-insecure 時ではなく）起動時にそれで異常終了するため、ラッパーはその制限を
    // 外す（--secure-file-priv=NULL）必要があり、スモークも本当に起動まで行う必要がある。
    expect(step.run).toContain('--secure-file-priv=NULL');
    expect(step.run).toContain('--innodb-use-native-aio=0');
    expect(step.run).toContain(
      '--initialize-insecure --datadir="${smoke_data}"',
    );
    expect(step.run).toContain('--skip-networking --mysqlx=0');
    expect(step.run).toContain(
      '--socket="${root}/smoke.sock" --user=root ping',
    );
    expect(step.run).toContain(
      '--socket="${root}/smoke.sock" --user=root shutdown',
    );
    expect(step.run).toContain('kill "${smoke_pid}"');
    expect(step.run).not.toMatch(/LD_LIBRARY_PATH[^\n]*GITHUB_ENV/);
    expect(job.steps.at(-1).name).toBe('Clean up Hosted failover resources');
    expect(job.steps.at(-1).if).toBe('${{ always() }}');
    expect(job.env.QWEN_E2E_EXTENSION_CGROUP_ROOT).toBeDefined();
  });

  // 【補足】Corepack（Node 同梱の pnpm/yarn ランチャー）のシムを、ジョブ専用の一時ディレクトリに
  // インストールして GITHUB_PATH に追加することを確認する。共有ホスト（ECS）でグローバルな
  // シムを書き換えて他ジョブに影響しないようにするため【推測】。それ以外の環境では通常の corepack enable。
  it.each(['hosted-harness-mysql', 'hosted-failover-e2e'])(
    'keeps Corepack shims private to the %s ECS job',
    (jobName) => {
      const step = java.jobs[jobName].steps.find(
        (candidate) => candidate.name === 'Enable Corepack',
      );
      expect(step).toBeDefined();
      expect(step.run).toContain(
        'mktemp -d "${RUNNER_TEMP}/hosted-java-tools.XXXXXX"',
      );
      expect(step.run).toContain(
        'corepack enable --install-directory "${tools}"',
      );
      expect(step.run).toContain('echo "${tools}" >> "${GITHUB_PATH}"');
      expect(step.run).toContain('else\n  corepack enable\nfi');
    },
  );

  // A per-run root on a persistent host must not outlive the job: every
  // job that delegates one reaps it under always(), deepest-first.
  // 永続ホスト上の実行ごとの cgroup ルートはジョブより長生きしてはならない。ルートを委譲する
  // ジョブはすべて、always() の後片付けステップで cgroup.kill によりプロセスを止め、
  // 深い階層から順に（find -depth）ディレクトリを削除する。
  it.each([
    [
      'hosted-harness-mysql',
      'QWEN_MANAGED_HOOK_CGROUP_ROOT',
      'Clean up Hosted process resources',
    ],
    [
      'hosted-failover-e2e',
      'QWEN_E2E_EXTENSION_CGROUP_ROOT',
      'Clean up Hosted failover resources',
    ],
  ])('reaps the %s cgroup root under always()', (name, root, cleanupName) => {
    const job = java.jobs[name];
    expect(job.env[root]).toContain('${{ github.run_id }}');
    const cleanup = job.steps.find((step) => step.name === cleanupName);
    expect(cleanup.if).toBe('${{ always() }}');
    expect(cleanup.run).toContain('cgroup.kill');
    expect(cleanup.run).toContain('-depth -type d -exec rmdir -- {} +');
  });

  // The Hosted*IT classes share one failsafe fork, so a case stalled to its
  // @Timeout must still leave the fork its healthy runtime: on main the
  // classes measured 437–546s with HostedTeamLeadMySqlIT adding ~65s, the
  // FG8 monitor/run letters grew from two letters / seven cases to five
  // letters / twenty-one cases in #14334 — on that PR's lane (run
  // 38848525079 at fee23d2d3c) four letters finished by ~700s into the
  // fork, the fork was still killed at the old 1800s budget before the last
  // letter reported, and the fork now sits at 3600s for the same 2×
  // headroom — and the FG9 session/relay letters, six since slice 3,
  // measure 528–557s for the class locally on JDK 21 + MySQL 8.4 across
  // three acceptance runs (~950s budgeted at >1.7x the heaviest measured
  // run, up from slice 2's ~534s; the class ran 310s on lane run
  // 38957583765 with four letters, as locally) in the same envelope, the
  // FG8c process-crash letter adds 144s measured locally on JDK 21 +
  // MySQL 8.4.6 (~290s budgeted at 2x), and the FG10a workflow digest
  // letter — four cases since #14390 — measures 15.9–16.2s for the letter
  // locally on macOS JDK 26 + MySQL 8.4.6 across four acceptance runs
  // (~33s budgeted at 2x), and the FG10b–f workflow relay letters
  // (HostedWorkflowRelayFaultGatesIT, five letters since slice 3's FG10d)
  // measure 246.1–246.8s for the class locally on JDK 21 + MySQL 8.4.6
  // across three acceptance runs (~494s budgeted at 2x, as FG10a, up from
  // slice 2's ~363s); with the fork itself ~14s, 3874s (3545s after slice
  // 1, plus slice 2's ~198s and slice 3's ~131s) covers them; FG12a's
  // ~15s budgeted at 2x raises it to 3889s. On the lane (run 39087108383
  // at a029896eff, FG10d's head, before FG12a) the nineteen classes then
  // in the fork ran 3085s from the first class's start to the last
  // class's end. FG12c's five-case restart matrix measures ~49s healthy
  // locally (~98s budgeted at 2x); the FG13c Hook owner-restart cells
  // (issue #14449, three cases) are budgeted at 300s until the lane
  // measures them. The healthy sum becomes 4238s; the FG13d cancel/timeout
  // cells (issue #14449, two cases) add 200s, so it becomes 4438s. The FG11a
  // automation lost-reply letter (HostedAutomationFaultGatesIT, eight cases
  // sharing one minute boundary) measures 46.3-85.0s locally on JDK 21 +
  // MySQL 8.4.6 across four acceptance runs (~170s budgeted at 2x), so it
  // becomes 4608s; the FG13d worker-stop cancel cell adds 150s, so it
  // becomes 4758s. FG11b's Spring-side store faults, a second method of the
  // automation class (six cases sharing one minute boundary), measure
  // 30.8-64.5s across three acceptance runs (~130s budgeted at 2x), so it
  // becomes 4888s. FG11b slice 2's Harness-side store faults, a third method
  // of the class (four cases, three cold restarts), measure 62.1-72.4s across
  // three acceptance runs (~145s budgeted at 2x), so it becomes 5033s. The
  // event-stream liveness gates (HostedEventStreamLivenessIT, four cases on
  // the shipped 15s keepalive and 45s bound) measure 214.4–215.0s for the
  // class locally on JDK 21 and 25 + MySQL 8.4.6 across four acceptance runs
  // (~440s budgeted at 2x), so it becomes 5473s; the FG13d dropped-reply
  // cancel cell adds 150s, so it becomes 5623s; the FG12b store-failure
  // class adds ~120s (49.6s measured on JDK 21 + MySQL 8.0.46), so it
  // becomes 5743s; the FG12f stream-gap class (HostedMcpStreamGapIT, three
  // cases, three cold boots) measures 121.1s locally on the merged base
  // (~242s budgeted), so it becomes 5985s; the FG13a execute lost-reply
  // cell adds 150s, so it becomes 6135s; the FG13a status lost-reply cell
  // adds 150s, so it becomes 6285s; the FG11c Harness-crash method (144.8s
  // measured, ~550s budgeted at 2x) becomes 6835s; the FG13d DELETE-drain
  // cell adds 150s, so it becomes 6985s; the FG11c Spring-crash class
  // (262.0s measured, ~524s budgeted at 2x) becomes 7509s; the FG13a
  // catalog lost-reply cell adds 150s, so it becomes 7659s; the FG13a HTTP
  // lost-reply cell adds 150s, so it becomes 7809s; the FG13f deny lost-reply
  // cell adds 150s, so it becomes 7959s; the FG11d disabled-span cell adds
  // 336s (2x its measured 168.1s), so it becomes 8295s; the FG13f failClosed
  // lost-reply cell adds 150s, so it becomes 8445s; the FG12d refused-release
  // cell adds 6s, so it becomes 8451s. The cleanup-retention MySQL class
  // measures 22.2s on JDK 21 + MySQL 8.4.11, budgeted at 60s, so it becomes
  // 8511s; the FG13b Hook intent store-rejection cell adds 150s, so it
  // becomes 8661s; the FG13b Hook dispatch store-rejection cell adds 150s,
  // so it becomes 8811s; the FG11f publication cell adds 82s, so it becomes
  // 8893s; the FG12f delivery cell adds 30s, so it becomes 8923s; the FG11f
  // refusing-arms cells add 242s, so it becomes 9165s; the FG13b Hook result
  // store-rejection cell adds 150s, so it becomes 9315s; the FG13b Hook
  // plan-result store-rejection cell adds 150s, so it becomes 9465s; the FG11d
  // cancel cell adds 15s (2x its measured 7.4s), so it becomes 9480s; the
  // FG12f delivery entry moves from 30s to 50s at 2x (four cases, 24.16s
  // measured), so it becomes 9500s; the FG11d retire-at-intent cell adds 18s
  // (2x its measured 8.6s), so it becomes 9518s.
  // Class-boundary cleanup adds 60s for 9578s; the FG13e Hook stream-gap
  // cell adds 150s, so it becomes 9728s; the FG11d close-queued cell adds
  // 134s (2x its measured 67.2s), so it becomes 9862s; the close-in-flight
  // refusal cell adds 9s (2x its measured 4.5s), so it becomes 9871s; the
  // FG13f MessageDisplay reload cell adds 150s, so it becomes 10021s; the
  // FG12d cancel-before-dispatch cell adds 18s (2x its measured 9.1s), so it
  // becomes 10039s; the retry-reuse cell adds 11s (2x its measured 5.3s), so it
  // becomes 10050s; the FG12d Spring-restart owner-release cell adds 24s (2x
  // its measured 11.9s), so it becomes 10074s; the settled-outcome cell adds
  // 9s (2x its measured 4.5s), so it becomes 10083s; the FG13a result store
  // ack-loss cell adds 150s, so it becomes 10233s; the FG13a dispatch
  // ack-loss cell adds 150s, so it becomes 10383s; the FG13a registration-settle
  // ack-loss cell adds 150s, so it becomes 10533s; the FG11e stream cells
  // add 42s (2x their measured 14.1s and 6.1s), so it becomes 10575s; the cancel-retry cell adds 12s (2x its measured
  // 5.8s), so it becomes 10587s; the second-fire refusal cell adds 25s (2x its
  // measured 12.3s), so it becomes 10612s; the cancel-isolation cell adds 11s (2x its measured
  // 5.1s), so it becomes 10623s; the queue-one cell adds 13s (2x its measured
  // 6.5s), so it becomes 10636s; the FG12e Runtime connection replacement cell
  // adds 28s (2x its measured 13.8s), so it becomes 10664s. The pool fixture
  // provisionally reserves 180s (its 120s method ceiling plus 60s for
  // process/context cleanup), so it becomes 10844s until CI measures it. The
  // side-query process fixture provisionally reserves 120s (its 60s method
  // ceiling plus 60s for process/context cleanup), so it becomes 10964s until
  // CI measures it. The client-files relay joint fixture adds 204s (2x its
  // measured 101.6s for the registration-loop and turn cases), so it becomes
  // 11168s until CI measures it. The largest ceiling (600s) plus
  // that healthy sum still fits the fork. A larger ceiling lets failsafe
  // kill the fork mid-run, and the classes left unrun never report, failing
  // the gate undiagnosably (#13780).
  //
  // 日本語（要約訳）
  // Hosted*IT クラス群は 1 つの failsafe fork（子 JVM）を共有する。そのため、あるケースが自分の
  // @Timeout まで固まっても、fork には他のクラスが健全に走りきる時間（healthy runtime）が残って
  // いなければならない。上の英語コメントは、その健全時の合計実行時間の見積もりを、クラスや
  // ケース（FG8〜FG13 の letter/cell、イベントストリーム生存確認、pool フィクスチャ、side-query
  // フィクスチャ、client-files リレーなど）を追加するたびに、計測値の約 2 倍（未計測なら暫定値）で
  // 積み上げてきた履歴である。現在の合計は 11168 秒。
  // 最大のケース上限（600 秒）にこの健全時合計を足しても fork タイムアウトに収まる必要がある。
  // それより大きな上限を許すと、failsafe が実行途中で fork を殺し、未実行のクラスは何も報告しない
  // まま、ゲートが診断不能な形で失敗する（#13780）。
  // 【補足】この値は下の「各クラスの上限 + 健全時合計 ≤ fork タイムアウト」の検証で使われる。
  const hostedForkHealthySeconds = 11168;
  // 【補足】以下は Hosted*IT クラスの Java ソースや POM を静的解析するためのヘルパー群
  // （hostedForkSeconds: POM から fork タイムアウト秒を取得、hostedTestPath: クラス名→ファイルパス、
  // hostedTestClasses: 全 Hosted*IT を列挙、javaCode: コメント・文字列除去、ceilingsOf: @Timeout の値一覧、
  // casesOf: テストケース数）。const のアロー関数は巻き上げ（hoisting）で初期化されないが、
  // このファイル前半の it コールバックから呼ばれるのはテスト実行時（describe 本体の評価後）なので問題ない。
  const hostedForkSeconds = () =>
    Number(
      read('packages/managed-agent-server/verification/pom.xml')
        .split('<id>hosted-harness-mysql</id>')[1]
        .match(/<forkedProcessTimeoutInSeconds>(\d+)</)[1],
    );
  const hostedTestPath = (className) =>
    'packages/managed-agent-server/verification/src/test/java/' +
    `com/alibaba/qwen/code/managedagent/${className}.java`;
  // Every class the fork's **/Hosted*IT.java include picks up, in any
  // package.
  // fork の **/Hosted*IT.java という include が拾うすべてのクラス（どのパッケージでも）。
  // 【補足】readdirSync の recursive でサブディレクトリまで列挙し、{ name, file } を名前順で返す。
  // Windows の区切り文字（path.sep）は '/' に正規化している。
  const hostedTestClasses = () => {
    const root = 'packages/managed-agent-server/verification/src/test/java/';
    return readdirSync(new URL(`../../${root}`, import.meta.url), {
      recursive: true,
    })
      .map(String)
      .filter((file) => /^Hosted\w*IT\.java$/.test(path.basename(file)))
      .map((file) => ({
        name: path.basename(file, '.java'),
        file: root + file.split(path.sep).join('/'),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  };
  // Java code without its string literals and comments, so neither a
  // commented-out annotation nor a "/*" inside a string skews the counts.
  // One pass, so whichever of a literal or a comment opens first wins.
  // 文字列リテラルとコメントを取り除いた Java コード。コメントアウトされたアノテーションや、
  // 文字列中の "/*" によって数え上げが狂わないようにする。1 回の置換で処理するので、
  // リテラルとコメントのうち先に始まった方が優先される。
  // 【補足】文字列は "" / '' に置き換えて残し（構文の形は保つ）、コメントは空文字に消す。
  const javaCode = (source) =>
    source.replace(
      /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
      (token) =>
        token.startsWith('"') ? '""' : token.startsWith("'") ? "''" : '',
    );
  const hostedTestSource = (className) =>
    javaCode(read(hostedTestPath(className)));
  const ceilingsOf = (source) =>
    [...source.matchAll(/@(?:[\w.]+\.)?Timeout\((\d+)\)/g)].map((m) =>
      Number(m[1]),
    );

  const casesOf = (source) =>
    [
      ...source.matchAll(
        /@(?:[\w.]+\.)?(Test|RepeatedTest|ParameterizedTest|TestFactory|TestTemplate)\b/g,
      ),
    ].length;
  // A regression in these classes stalls every case at once; the summed
  // rule below holds them.
  // これらのクラスでは、1 つの不具合で全ケースが同時に固まる。そのため下の「上限の合計」ルールで縛る
  // （他のクラスは「各ケースの上限」ルールで縛る）。
  const hostedSummedClasses = [
    'HostedTeamLeadMySqlIT',
    'HostedTeamMemberCommandMySqlIT',
  ];

  it('budgets every Hosted*IT class the shared fork runs', () => {
    // A new class adds its runtime to hostedForkHealthySeconds in the same
    // diff; pinning the list puts that on a red here, not on a fork kill
    // on main (#14148).
    // 新しいクラスを追加する diff では、その実行時間を hostedForkHealthySeconds にも加算する。
    // クラス一覧を固定しておくことで、加算忘れが main での fork 強制終了ではなく、ここでの赤として現れる（#14148）。
    expect(hostedTestClasses().map(({ name }) => name)).toEqual([
      'HostedAutomationFaultGatesIT',
      'HostedAutomationSpringCrashIT',
      'HostedChannelFaultGatesIT',
      'HostedChannelProcessCrashIT',
      'HostedCleanupRetentionMySqlIT',
      'HostedClientFilesRelayIT',
      'HostedCommittedEventLineReplayIT',
      'HostedConcurrentTurnBurstMySqlIT',
      'HostedEventStreamLivenessIT',
      'HostedExtensionsIT',
      'HostedHarnessMySqlIT',
      'HostedHarnessPoolMySqlIT',
      'HostedHookCancelFaultGatesIT',
      'HostedHookFaultGatesIT',
      'HostedHookMessageDisplayReloadIT',
      'HostedHookReplyLossFaultGatesIT',
      'HostedHookStreamGapIT',
      'HostedMcpReplyLossIT',
      'HostedMcpRestartFaultGatesIT',
      'HostedMcpResultDeliveryIT',
      'HostedMcpStoreFaultGatesIT',
      'HostedMcpStreamGapIT',
      'HostedMonitorRunFaultGatesIT',
      'HostedMySqlIsolationIT',
      'HostedProcessCrashIT',
      'HostedPublicWorkspaceIT',
      'HostedSessionRelayFaultGatesIT',
      'HostedShellLifecycleRecoveryIT',
      'HostedSideQueryProcessIT',
      'HostedTeamLeadMySqlIT',
      'HostedTeamMemberCommandMySqlIT',
      'HostedWorkflowFaultGatesIT',
      'HostedWorkflowRelayFaultGatesIT',
      'HostedWorkspaceConcurrencyIT',
      'HostedWorkspaceRecoveryWorkerIT',
      'HostedWorkspaceStorageGuardMySqlIT',
      'HostedWorkspaceToolTurnIT',
    ]);
  });

  it.each(
    hostedTestClasses()
      .filter(({ name }) => !hostedSummedClasses.includes(name))
      .map(({ name, file }) => [name, file]),
  )('keeps each %s ceiling inside the shared fork budget', (name, file) => {
    // A stalled case fails alone and the fork runs on, so each ceiling
    // must leave the fork its healthy runtime — the shape the FG7–FG10
    // letters, independent fixtures sharing the fork, were first held
    // to. A case with no ceiling can stall until failsafe kills the fork.
    // 固まったケースは単独で失敗し fork は走り続けるので、各上限は fork に健全時の実行時間を
    // 残さなければならない。これは、fork を共有する独立したフィクスチャである FG7〜FG10 の
    // letter が最初に課された形である。上限のないケースは、failsafe が fork を殺すまで固まり得る。
    // 【補足】そのため「ケース数 = @Timeout の数」も確認している。
    const source = javaCode(read(file));
    const ceilings = ceilingsOf(source);
    expect(casesOf(source), name).toBeGreaterThan(0);
    expect(ceilings, name).toHaveLength(casesOf(source));
    for (const ceiling of ceilings) {
      expect(ceiling + hostedForkHealthySeconds, name).toBeLessThanOrEqual(
        hostedForkSeconds(),
      );
    }
  });

  it.each(hostedSummedClasses)(
    'keeps every %s ceiling together inside the shared fork budget',
    (className) => {
      const source = hostedTestSource(className);
      const cases = casesOf(source);
      const ceilings = ceilingsOf(source);
      expect(cases).toBeGreaterThan(0);
      expect(ceilings).toHaveLength(cases);
      // A regression such as a lost wake Turn or a stalled message relay
      // leaves no failed row for the cases to stop on, so every case may
      // stall to its ceiling at once.
      // wake Turn の消失やメッセージリレーの停止のような不具合では、ケースが止まるきっかけになる
      // 失敗行が残らないため、全ケースが同時に上限まで固まり得る。よって上限の合計で評価する。
      const total = ceilings.reduce((sum, ceiling) => sum + ceiling, 0);
      expect(total + hostedForkHealthySeconds).toBeLessThanOrEqual(
        hostedForkSeconds(),
      );
      // Awaitility ignores the interrupt a @Timeout sends, so a ceiling
      // holds only when every wait goes through the helper that fails on
      // it.
      // Awaitility（Java の非同期待機ライブラリ）は @Timeout が送る割り込みを無視する。そのため上限が
      // 効くのは、すべての待機が、割り込みで失敗するヘルパーを通るときだけ。
      // 【補足】await() の呼び出しがクラス内に 1 箇所（ヘルパー内）だけであることで、それを保証している。
      expect([...source.matchAll(/\bawait\(\)/g)]).toHaveLength(1);
      // A class may configure awaitility before chaining failFast — for
      // example to ignore a deadlock a sibling delivery thread rolled back —
      // so pin the guard itself, not the exact `await().failFast` prefix.
      // クラスによっては failFast をつなげる前に awaitility を設定する（例: 兄弟の配送スレッドが
      // ロールバックしたデッドロックを無視するため）。そこで `await().failFast` という接頭辞ではなく、
      // ガード（failFast の呼び出しとメッセージ）そのものを固定する。
      expect(read(hostedTestPath(className))).toContain(
        '.failFast("The case\'s @Timeout interrupted it"',
      );
    },
  );

  // Awaitility replaces, rather than composes, the exception predicate each
  // ignore* call installs. A helper that polls a child JVM's readiness must
  // therefore keep ConnectException in the same predicate as the deadlock it
  // newly ignores, or the first refused connection aborts the case.
  // Awaitility では、ignore* 系の呼び出しがインストールする例外判定（predicate）は合成されず
  // 置き換えられる。そのため子 JVM の準備完了をポーリングするヘルパーは、新たに無視する
  // デッドロック例外と同じ predicate 内に ConnectException も残しておかなければならない。
  // さもないと、最初の接続拒否でケースが中断する。
  it.each(['HostedExtensionsIT', 'HostedHookFaultGatesIT'])(
    'keeps %s waiting through a refused connection and a deadlock',
    (className) => {
      const chain = hostedTestSource(className).match(
        /await\(\)[\s\S]*?\.untilAsserted\(/,
      );
      expect(chain, className).not.toBeNull();
      expect(chain[0], className).toContain('.ignoreExceptionsMatching(');
      expect(chain[0], className).toContain(
        'e instanceof java.net.ConnectException',
      );
      expect(chain[0], className).toContain(
        'e instanceof CannotAcquireLockException',
      );
    },
  );

  // The Hosted*IT classes share one fork, and Spring caches a test context
  // for the rest of it. A Managed Agent context's recovery scans cover
  // every tenant of its schema, so one left open on the shared MySQL schema
  // claims the work of the classes that run after it. A context inherited
  // from a base class or a meta-annotation is not seen here; none exists.
  // Hosted*IT クラスは 1 つの fork を共有し、Spring はテストコンテキストを fork の残りの間
  // キャッシュし続ける。Managed Agent のコンテキストの復旧スキャンはそのスキーマの全テナントを
  // 対象にするので、共有 MySQL スキーマ上で開いたまま残ったコンテキストは、後に実行される
  // クラスの仕事を横取りしてしまう。基底クラスやメタアノテーションから継承したコンテキストは
  // ここでは検出できないが、そのようなものは現状存在しない。
  // 【補足】そのため Spring のテストアノテーションを持つクラスには @DirtiesContext
  // （classMode は AFTER_CLASS か AFTER_EACH_TEST_METHOD）を必須にしている。
  it('closes the Spring test context each Hosted IT class declares', () => {
    const contexts = hostedTestClasses()
      .map(({ name, file }) => {
        const code = javaCode(read(file));
        const declaration = code.search(new RegExp(`\\bclass\\s+${name}\\b`));
        expect(declaration, name).toBeGreaterThan(0);
        // Only the annotations on the test class itself: the header starts
        // where a type declared before it ends, a brace closed outside any
        // parentheses (an annotation's array initializer sits inside them).
        // テストクラス自身に付いたアノテーションだけを対象にする。ヘッダーの開始位置は、その前に宣言された
        // 型が終わる位置、つまり丸括弧の外で閉じられた波括弧の直後とする（アノテーションの配列初期化子
        // `{...}` は丸括弧の内側にあるので除外される）。
        let start = 0;
        for (let i = 0, braces = 0, parens = 0; i < declaration; i++) {
          if (code[i] === '(') parens++;
          else if (code[i] === ')') parens--;
          else if (code[i] === '{') braces++;
          else if (code[i] === '}' && --braces === 0 && parens === 0)
            start = i + 1;
        }
        return { name, header: code.slice(start, declaration) };
      })
      .filter(({ header }) =>
        /@\s*(?:[\w.]+\.)?(?:SpringBootTest|SpringJUnitConfig|SpringJUnitWebConfig|ContextConfiguration)\b/.test(
          header,
        ),
      );
    expect(contexts.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'HostedConcurrentTurnBurstMySqlIT',
        'HostedWorkspaceRecoveryWorkerIT',
      ]),
    );
    for (const { name, header } of contexts) {
      const dirties = header.match(
        /@\s*(?:[\w.]+\.)?DirtiesContext\b(?:\s*\(([^)]*)\))?/,
      );
      expect(dirties, name).not.toBeNull();
      // classMode defaults to AFTER_CLASS; AFTER_EACH_TEST_METHOD also
      // closes the context before the next class starts.
      // classMode の既定値は AFTER_CLASS。AFTER_EACH_TEST_METHOD でも次のクラスの開始前にコンテキストは閉じられる。
      const mode = (dirties[1] ?? '').match(
        /\bclassMode\s*=\s*(?:[\w.]+\s*\.\s*)*(\w+)/,
      );
      if (mode !== null) {
        expect(['AFTER_CLASS', 'AFTER_EACH_TEST_METHOD'], name).toContain(
          mode[1],
        );
      }
    }
  });
});
