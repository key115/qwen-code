/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The MQ3 multi-node gates span the SDK Java workflow job, the
// event-transport-multi-node-gates Maven profile, the broker script and the
// gate class. A name, a path or a budget that drifts in one of them fails the
// gate only on CI, after a broker boot and four process starts, or not at all.
//
// 日本語
// MQ3 のマルチノードゲートは、SDK Java ワークフローのジョブ、Maven プロファイル
// event-transport-multi-node-gates、ブローカースクリプト、ゲートクラスにまたがる。
// どれか 1 つで名前・パス・時間予算がずれると、ゲートは CI 上で、しかもブローカー起動と
// 4 つのプロセス起動の後にしか失敗しないか、まったく失敗しない。
// 【補足】このファイルの役割: 上記ファイル群を文字列・YAML として読み、値の一致を静的に検証するメタテスト。
// 兄弟ファイル event-transport-broker-ci.test.js（単一ノードのブローカーゲート）と同じ考え方で、
// こちらは複数のサーバープロセス（ノード）間の協調、時計のずれ（libfaketime）、MySQL 連携などを扱う。

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = parse(readFileSync('.github/workflows/sdk-java.yml', 'utf8'));
const job = workflow.jobs['event-transport-multi-node'];
const step = (name) => {
  const found = job.steps.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing workflow step: ${name}`);
  return found;
};
// 【補足】ゲート本体を実行するステップ。複数のテストから使うので関数にしている。
const verify = () => step('Verify the EventTransport multi-node gates');
const pom = readFileSync(
  'packages/managed-agent-server/verification/pom.xml',
  'utf8',
);
const profile = pom
  .split('<id>event-transport-multi-node-gates</id>')[1]
  .split('</profile>')[0];
const server = 'packages/managed-agent-server';
// 【補足】failsafe が実行するテストクラス/メソッドを列挙したファイル（includesFile）のパス。
const gcGateInclude = 'src/test/event-transport-multi-node-includes.txt';
const properties = readFileSync(
  `${server}/server/src/main/java/com/alibaba/qwen/code/managedagent/config/ManagedAgentProperties.java`,
  'utf8',
);
const gate = readFileSync(
  `${server}/verification/src/test/java/com/alibaba/qwen/code/managedagent/EventTransportMultiNodeGate.java`,
  'utf8',
);
const script = readFileSync('scripts/rocketmq-lite-broker.sh', 'utf8');

// 【補足】Java の定数値 / シェルスクリプトの既定値を正規表現で抜き出すヘルパー（broker-ci 側と同じ）。
const gateConstant = (name) =>
  new RegExp(`static final String ${name} = "([^"]+)";`).exec(gate)?.[1];
const scriptDefault = (name) =>
  new RegExp(`^${name}="\\$\\{${name}:-([^}]*)\\}"$`, 'm').exec(script)?.[1];

describe('EventTransport multi-node gates CI', () => {
  // 【補足】ゲートクラスが `for (String name : List.of(...))` で必須チェックしているシステムプロパティ名を
  // Java ソースから抜き出し、ワークフローの mvn コマンドがそのすべてを -D で渡していることを確認する。
  it('runs the gate profile with every coordinate the gate requires', () => {
    const run = verify().run;
    expect(run).toContain('-Pevent-transport-multi-node-gates');
    const required = /for \(String name : List\.of\(([^)]*)\)\)/
      .exec(gate)[1]
      .match(/"[^"]+"/g)
      .map((quoted) => quoted.slice(1, -1));
    expect(required.length).toBeGreaterThan(0);
    for (const property of required) {
      expect(run).toContain(`-D${property}=`);
    }
    for (const property of [
      'qwen.gate.rocketmq.work-dir',
      'qwen.gate.faketime.library',
      'node.executable',
      'mysql.password',
    ]) {
      expect(run).toContain(`-D${property}=`);
    }
    expect(run).toContain(
      'node scripts/check-failsafe-reports.js event-transport-multi-node packages/managed-agent-server',
    );
  });

  // 【補足】プロファイルが includesFile で「マルチノードゲート」と「セッションリソース GC の RocketMQ テスト」
  // だけを実行し、テストが 0 件なら失敗し、フォークを再利用しない（テストごとに JVM を分ける）ことを確認する。
  it('runs the multi-node gate and the GC MQ method, and fails on no tests', () => {
    expect(profile).toContain(
      `<includesFile>\${project.basedir}/${gcGateInclude}</includesFile>`,
    );
    expect(
      readFileSync(`${server}/verification/${gcGateInclude}`, 'utf8')
        .trim()
        .split('\n'),
    ).toEqual([
      'com.alibaba.qwen.code.managedagent.EventTransportMultiNodeGate',
      'com.alibaba.qwen.code.managedagent.persistence.SessionResourceCollectionMySqlIT#rocketMqWakeupsAndPolling',
    ]);
    expect(profile).not.toContain('<includes>');
    expect(profile).toContain('<gc.mq.required>true</gc.mq.required>');
    expect(profile).toContain('<failIfNoTests>true</failIfNoTests>');
    expect(profile).toContain('<reuseForks>false</reuseForks>');
    expect(profile).toMatch(
      /<artifactId>maven-surefire-plugin<\/artifactId>\s*<configuration>\s*<skipTests>true<\/skipTests>/,
    );
  });

  // 【補足】タイムアウトの入れ子: failsafe フォーク < ゲートステップ、各ステップの合計 < ジョブ。
  it('lets the gate step outlive its failsafe fork, and the job its steps', () => {
    const fork = Number(
      /<forkedProcessTimeoutInSeconds>(\d+)</.exec(profile)[1],
    );
    expect(verify()['timeout-minutes'] * 60).toBeGreaterThan(fork);
    const capped = job.steps
      .map((candidate) => candidate['timeout-minutes'] ?? 0)
      .reduce((sum, minutes) => sum + minutes, 0);
    expect(job['timeout-minutes']).toBeGreaterThan(capped);
  });

  // Awaitility ignores the interrupt a row's @Timeout sends, so the gate's
  // waits fail fast on it; the rows' ceilings must then fit the fork, or a
  // stalled class ends as a fork timeout with no per-row result (#13503).
  // Awaitility（Java の非同期待機ライブラリ）は各行（テストメソッド）の @Timeout が送る割り込みを無視するため、
  // ゲートの待機処理はそれを検知して即座に失敗する（failFast）。その上で、各行のタイムアウト上限の合計が
  // フォークのタイムアウトに収まっていなければならない。さもないと、止まったクラスは行ごとの結果を残さず
  // フォークのタイムアウトとして終わってしまう（#13503）。
  it("keeps the rows' timeouts within the failsafe fork", () => {
    const fork = Number(
      /<forkedProcessTimeoutInSeconds>(\d+)</.exec(profile)[1],
    );
    const rows = [...gate.matchAll(/@Timeout\((\d+)\)/g)].map((match) =>
      Number(match[1]),
    );
    expect(rows.length).toBe((gate.match(/@Test\b/g) ?? []).length);
    expect(rows.reduce((sum, seconds) => sum + seconds, 0)).toBeLessThan(fork);
    expect(gate).toContain('failFast(');
  });

  it('always stops the broker it started and keeps its evidence', () => {
    for (const name of [
      'Upload multi-node gate reports',
      'Stop the RocketMQ cluster',
    ]) {
      expect(step(name).if).toContain('always()');
      expect(step(name).if).toContain("steps.broker.outcome != 'skipped'");
    }
    expect(step('Stop the RocketMQ cluster').run).toBe(
      'scripts/rocketmq-lite-broker.sh stop',
    );
    const workDir = step('Start the RocketMQ LiteTopic cluster').env
      .RMQ_WORK_DIR;
    expect(step('Stop the RocketMQ cluster').env.RMQ_WORK_DIR).toBe(workDir);
    // The gate freezes the proxy whose pid file lives in that directory.
    // ゲートは、そのディレクトリに pid ファイルがあるプロキシを凍結（停止）させる。
    // 【補足】だから起動・停止・ゲートの 3 か所で同じ作業ディレクトリを指している必要がある。
    expect(workDir).toBe('${{ runner.temp }}/rocketmq');
    expect(verify().run).toContain(
      '-Dqwen.gate.rocketmq.work-dir="${RUNNER_TEMP}/rocketmq"',
    );
    expect(step('Upload multi-node gate reports').with.path).toContain(
      'packages/managed-agent-server/verification/target/mq3-multi-node/',
    );
  });

  it('routes like the non-Hosted MySQL lane, with the JDK 17 the broker needs', () => {
    // The evaluated routing matrix lives in ci-runner-routing.test.mjs.
    // ルーティング式を実際に評価する網羅的な検証は ci-runner-routing.test.mjs にある。
    expect(job['runs-on']).toBe(workflow.jobs['mysql-integration']['runs-on']);
    const java = step('Set up Java').with['java-version'];
    expect(String(java).split('\n')).toEqual(['17', '21']);
  });

  it('boots the cluster on per-job ports, as the broker lane does', () => {
    // The broker lane's test runs the chooser; the bodies stay one recipe.
    // ポート選択スクリプトの実行テストはブローカーレーン側（event-transport-broker-ci.test.js）で行う。
    // ここでは両ジョブのステップ本文が同一（1 つのレシピ）であることだけを確認する。
    const broker = workflow.jobs['event-transport-broker'].steps.find(
      (candidate) => candidate.name === 'Choose RocketMQ ports',
    );
    expect(step('Choose RocketMQ ports').run).toBe(broker.run);
    const order = job.steps.map((candidate) => candidate.name);
    expect(order.indexOf('Choose RocketMQ ports')).toBeLessThan(
      order.indexOf('Start the RocketMQ LiteTopic cluster'),
    );
  });

  it('keeps setup-node and Corepack shims off the pool', () => {
    // nodejs.org may be unreachable from the pool. `corepack pnpm` needs no
    // `corepack enable` (the non-Hosted MySQL lane installs that way on both legs),
    // which would write global shims beside a shared host's Node.
    // プールからは nodejs.org に到達できない場合がある。`corepack pnpm` は `corepack enable` を必要としない
    // （非ホスト型 MySQL レーンも両方の脚でそのやり方でインストールしている）。`corepack enable` は
    // 共有ホストの Node の横にグローバルなシム（shim）を書き込んでしまうので使わない。
    expect(step('Set up Node.js (hosted)').if).toBe(
      "${{ runner.environment == 'github-hosted' }}",
    );
    expect(step('Use pre-installed Node.js (self-hosted)').uses).toBe(
      './.github/actions/self-hosted-node',
    );
    expect(JSON.stringify(job)).not.toContain('corepack enable');
  });

  // 【補足】ゲートの「正解確認用（oracle）」コンシューマーグループがブローカー起動時に作られること、
  // ゲートのブートストラップ用 lite topic 名がサーバーの既定値と一致すること、
  // エンドポイントが固定の既定ポートではなくジョブごとのポートを使うことを確認する。
  it('provisions the oracle group and points the gate at the bootstrap lane', () => {
    expect(
      step('Start the RocketMQ LiteTopic cluster').env.RMQ_EXTRA_GROUPS,
    ).toBe(gateConstant('ORACLE_GROUP'));
    expect(gateConstant('BOOTSTRAP_LITE_TOPIC')).toBe(
      /private String wakeBootstrapLiteTopic =\s*"([^"]+)";/.exec(
        properties,
      )[1],
    );
    const run = verify().run;
    expect(run).toContain(
      `-Dqwen.gate.rocketmq.topic=${scriptDefault('RMQ_TOPIC')}`,
    );
    expect(run).toContain(
      '-Dqwen.gate.rocketmq.endpoints=127.0.0.1:${RMQ_PROXY_GRPC_PORT}',
    );
    expect(run).not.toContain(scriptDefault('RMQ_PROXY_GRPC_PORT'));
  });

  // 【補足】セッションリソースの GC（後片付け）は、遅延メッセージ（DELAY）用の別トピックと通常のグループを使う。
  // メインの lite topic と混ざらないこと、ブローカースクリプトがそれらを作成することを確認する。
  it('uses a separate delay topic and ordinary group for Session resource GC', () => {
    expect(job.env.RMQ_DELAY_TOPIC).toBe('qwen-session-resource-gc');
    expect(job.env.RMQ_DELAY_TOPIC).not.toBe(scriptDefault('RMQ_TOPIC'));
    expect(job.env.RMQ_DELAY_GROUP).toBe('qwen-session-resource-gc-workers');
    expect(step('Start the RocketMQ LiteTopic cluster').run).toBe(
      'scripts/rocketmq-lite-broker.sh start',
    );
    expect(script).toContain(
      'updateTopic -c "${CLUSTER}" -t "${RMQ_DELAY_TOPIC}" -a +message.type=DELAY',
    );
    expect(script).toContain(
      'updateSubGroup -c "${CLUSTER}" -g "${RMQ_DELAY_GROUP}" -o false',
    );
    expect(verify().run).toContain(
      '-Dgc.mq.endpoints="127.0.0.1:${RMQ_PROXY_GRPC_PORT}"',
    );
    expect(verify().run).toContain('-Dgc.mq.topic="${RMQ_DELAY_TOPIC}"');
    expect(verify().run).toContain('-Dgc.mq.group="${RMQ_DELAY_GROUP}"');
  });

  it('installs the libfaketime the clock-skew row preloads', () => {
    // The pool mixes x64 and aarch64 hosts, so the multiarch directory is
    // resolved at run time rather than pinned to one of them.
    // プールには x64 と aarch64 のホストが混在するため、multiarch ディレクトリはどちらかに固定せず実行時に解決する。
    // 【補足】libfaketime は LD_PRELOAD でプロセスの時刻を偽装するライブラリ。時計のずれ（clock skew）を再現する行で使う。
    expect(verify().run).toContain(
      '-Dqwen.gate.faketime.library="${FAKETIME_LIB}"',
    );
    const install = step('Install libfaketime').run;
    expect(install).toContain('-name libfaketimeMT.so.1');
    expect(install).toContain('echo "FAKETIME_LIB=${lib}"');
  });

  // 【補足】MySQL コンテナ起動コマンドのデータベース名・パスワードと、ゲートに渡す JDBC URL・パスワードが一致し、
  // 動的に割り当てたポートを GITHUB_ENV 経由で後続ステップへ渡していることを確認する。
  it('points the gate at the database its MySQL container creates', () => {
    const start = step('Start MySQL without native AIO').run;
    const database = /--env MYSQL_DATABASE='([^']+)'/.exec(start)[1];
    const password = /--env MYSQL_ROOT_PASSWORD='([^']+)'/.exec(start)[1];
    expect(verify().run).toContain(
      `-Dmysql.url="jdbc:mysql://127.0.0.1:\${MYSQL_PORT}/${database}?`,
    );
    expect(verify().run).toContain(`-Dmysql.password=${password}`);
    expect(start).toContain(
      'echo "MYSQL_PORT=${MYSQL_PORT}" >> "${GITHUB_ENV}"',
    );
  });

  it('runs a job-owned MySQL a shared pool host can hold', () => {
    // #14416: a service container cannot take a command, and its native AIO
    // contexts can exhaust the pool host's fs.aio-nr before any step runs.
    // #14416: サービスコンテナ（services:）にはコマンド引数を渡せず、またそのネイティブ AIO のコンテキストが
    // どのステップも走らないうちにプールホストの fs.aio-nr（カーネルの非同期 I/O 上限）を使い切ることがある。
    // 【補足】そのため services を使わず、--innodb-use-native-aio=0 付きでジョブ自身が docker run し、
    // tmpfs にデータを置き、最後のステップで always() で削除する。
    expect(job.services).toBeUndefined();
    const start = step('Start MySQL without native AIO').run;
    expect(start).toContain("--publish '127.0.0.1::3306'");
    expect(start).toContain('--mount type=tmpfs,destination=/var/lib/mysql');
    expect(start).toMatch(/mysql:8\.4\.6 --innodb-use-native-aio=0\n/);
    // qwen-code-* is the host reaper's name filter for anything leaked.
    // qwen-code-* は、取り残されたコンテナを回収するホスト側の掃除処理（reaper）が使う名前フィルター。
    expect(job.env.MYSQL_CONTAINER).toBe(
      'qwen-code-mq3-mysql-${{ github.run_id }}-${{ github.run_attempt }}',
    );
    const order = job.steps.map((candidate) => candidate.name);
    expect(order.at(-1)).toBe('Remove the MySQL container');
    expect(step('Remove the MySQL container').if).toBe('${{ always() }}');
    expect(step('Remove the MySQL container').run).toContain(
      'docker rm --force "${MYSQL_CONTAINER}"',
    );
  });
});
