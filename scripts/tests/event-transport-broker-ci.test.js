/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The MQ2d EventTransport broker gates span four files that must agree: the
// SDK Java workflow job, scripts/rocketmq-lite-broker.sh that provisions the
// broker, the event-transport-broker-gates Maven profile, and the gate class
// with the server's property defaults. A name or budget that drifts in one of
// them fails the gate only on CI, after a broker boot, or not at all.
//
// 日本語
// MQ2d の EventTransport ブローカーゲート（RocketMQ を実際に起動して行う結合検証）は、互いに整合して
// いなければならない 4 つのファイルにまたがる: SDK Java ワークフローのジョブ、ブローカーを用意する
// scripts/rocketmq-lite-broker.sh、Maven プロファイル event-transport-broker-gates、そしてゲートクラスと
// サーバー側プロパティの既定値。どれか 1 つで名前や時間予算がずれると、ゲートは CI 上で、
// しかもブローカー起動後にしか失敗しないか、まったく失敗しない（＝気付けない）。
// 【補足】このファイルの役割: 上記 4 ファイルを文字列・YAML として読み、値が一致していることを
// ブローカーを起動せずに（ポート選択スクリプトだけは実際に実行して）検証するメタテスト。
// 関連: .github/workflows/sdk-java.yml、.github/scripts/choose-rocketmq-ports.mjs、
// packages/managed-agent-server（Java。EventTransportBrokerGate.java）、ci-runner-routing.test.mjs。

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = parse(readFileSync('.github/workflows/sdk-java.yml', 'utf8'));
const job = workflow.jobs['event-transport-broker'];
// 【補足】ジョブ内のステップを名前で引く。見つからなければ例外にし、ステップ名の変更にも気付けるようにする。
const step = (name) => {
  const found = job.steps.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing workflow step: ${name}`);
  return found;
};
const script = readFileSync('scripts/rocketmq-lite-broker.sh', 'utf8');
const pom = readFileSync(
  'packages/managed-agent-server/verification/pom.xml',
  'utf8',
);
// 【補足】pom.xml から event-transport-broker-gates プロファイルの部分だけを文字列で切り出す。
const profile = pom
  .split('<id>event-transport-broker-gates</id>')[1]
  .split('</profile>')[0];
const server = 'packages/managed-agent-server';
const properties = readFileSync(
  `${server}/server/src/main/java/com/alibaba/qwen/code/managedagent/config/ManagedAgentProperties.java`,
  'utf8',
);
const gate = readFileSync(
  `${server}/verification/src/test/java/com/alibaba/qwen/code/managedagent/EventTransportBrokerGate.java`,
  'utf8',
);

// 【補足】以下 3 つは各ファイルから既定値を正規表現で抜き出すヘルパー:
//   scriptDefault  : シェルスクリプトの `NAME="${NAME:-既定値}"` の既定値
//   propertyDefault: Java の `private String field = "値";` の値
//   gateConstant   : Java の `static final String NAME = "値";` の値
// 一致しなければ `?.[1]` により undefined を返す。
const scriptDefault = (name) =>
  new RegExp(`^${name}="\\$\\{${name}:-([^}]*)\\}"$`, 'm').exec(script)?.[1];
const propertyDefault = (field) =>
  new RegExp(`private String ${field} =\\s*"([^"]+)";`).exec(properties)?.[1];
const gateConstant = (name) =>
  new RegExp(`static final String ${name} = "([^"]+)";`).exec(gate)?.[1];

describe('EventTransport broker gates CI', () => {
  it('runs the gate profile and checks that the gate class ran', () => {
    const run = step('Verify the EventTransport broker gates').run;
    expect(run).toContain('-Pevent-transport-broker-gates');
    for (const property of ['endpoints', 'topic', 'normal-topic']) {
      expect(run).toContain(`-Dqwen.gate.rocketmq.${property}=`);
    }
    expect(run).toContain(
      'node scripts/check-failsafe-reports.js event-transport packages/managed-agent-server',
    );
  });

  it('runs only the gate class, never the unit suite, and fails on no tests', () => {
    expect(profile).toContain(
      '<include>**/EventTransportBrokerGate.java</include>',
    );
    expect(profile.match(/<include>/g)).toHaveLength(1);
    expect(profile).toContain('<failIfNoTests>true</failIfNoTests>');
    expect(profile).toMatch(
      /<artifactId>maven-surefire-plugin<\/artifactId>\s*<configuration>\s*<skipTests>true<\/skipTests>/,
    );
  });

  // 【補足】タイムアウトの入れ子関係を確認する: Maven failsafe のフォークのタイムアウト < ゲートステップの
  // timeout-minutes、かつ各ステップの timeout-minutes の合計 < ジョブの timeout-minutes。
  // 外側が先に切れると、どこで止まったのかの証拠（レポート）が残らないため。
  it('lets the gate step outlive its failsafe fork, and the job its steps', () => {
    const fork = Number(
      /<forkedProcessTimeoutInSeconds>(\d+)</.exec(profile)[1],
    );
    const verify = step('Verify the EventTransport broker gates');
    expect(verify['timeout-minutes'] * 60).toBeGreaterThan(fork);
    const capped = job.steps
      .map((candidate) => candidate['timeout-minutes'] ?? 0)
      .reduce((sum, minutes) => sum + minutes, 0);
    expect(job['timeout-minutes']).toBeGreaterThan(capped);
  });

  // 【補足】ゲートが失敗してもブローカー停止とレポートのアップロードは always() で必ず実行されること、
  // ただしブローカー起動ステップ自体がスキップされた場合は実行しないことを確認する。
  it('always stops the broker it started and keeps its evidence', () => {
    for (const name of [
      'Upload broker gate reports',
      'Stop the RocketMQ cluster',
    ]) {
      expect(step(name).if).toContain('always()');
      expect(step(name).if).toContain("steps.broker.outcome != 'skipped'");
    }
    expect(step('Stop the RocketMQ cluster').run).toBe(
      'scripts/rocketmq-lite-broker.sh stop',
    );
    expect(step('Stop the RocketMQ cluster').env.RMQ_WORK_DIR).toBe(
      step('Start the RocketMQ LiteTopic cluster').env.RMQ_WORK_DIR,
    );
  });

  it('routes like the non-Hosted MySQL lane, with the JDK 17 the broker needs', () => {
    // The evaluated routing matrix lives in ci-runner-routing.test.mjs.
    // ルーティング式を実際に評価する網羅的な検証は ci-runner-routing.test.mjs にある。
    // 【補足】ここでは mysql-integration ジョブと同じ runs-on であることと、JDK 17/21 の両方を用意することだけを確認する。
    expect(job['runs-on']).toBe(workflow.jobs['mysql-integration']['runs-on']);
    const java = step('Set up Java').with['java-version'];
    expect(String(java).split('\n')).toEqual(['17', '21']);
  });

  it('boots the cluster on free ports chosen for this job', () => {
    // A pool host runs many jobs at once: the script's fixed defaults would
    // collide between them, so every port it binds comes from the job env.
    // プールのホストは多数のジョブを同時に動かす: スクリプトの固定の既定ポートではジョブ間で衝突するため、
    // バインドするポートはすべてジョブの環境変数から与える。
    // 【補足】このテストは 'Choose RocketMQ ports' ステップの run スクリプトを bash で実際に実行し、
    // GITHUB_ENV ファイルに書かれた NAME=PORT を読み取って検証する。
    const names = [
      'RMQ_NAMESRV_PORT',
      'RMQ_BROKER_PORT',
      'RMQ_PROXY_GRPC_PORT',
      'RMQ_PROXY_REMOTING_PORT',
    ];
    for (const name of names) expect(scriptDefault(name)).toBeDefined();
    const choose = step('Choose RocketMQ ports');
    const order = job.steps.map((candidate) => candidate.name);
    expect(order.indexOf('Choose RocketMQ ports')).toBeLessThan(
      order.indexOf('Start the RocketMQ LiteTopic cluster'),
    );
    const dir = mkdtempSync(join(tmpdir(), 'rmq-ports-'));
    let holderDir;
    try {
      const envFile = join(dir, 'github_env');
      writeFileSync(envFile, '');
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', choose.run], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_ENV: envFile },
      });
      expect(result.status, result.stderr).toBe(0);
      const chosen = Object.fromEntries(
        readFileSync(envFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      );
      expect(Object.keys(chosen).sort()).toEqual(
        [...names, 'RMQ_HOLDER_DIR'].sort(),
      );
      const ports = names.map((name) => Number(chosen[name]));
      expect(new Set(ports).size).toBe(names.length);
      // The broker also binds listenPort - 2 (fast channel) and + 1 (HA).
      // ブローカーは listenPort - 2（fast channel）と + 1（HA: 高可用性レプリケーション用）にもバインドする。
      const broker = Number(chosen.RMQ_BROKER_PORT);
      expect(ports).not.toContain(broker - 2);
      expect(ports).not.toContain(broker + 1);
      // Every chosen port (and the broker companions) stays parked behind a
      // live holder process until the broker script takes it over, so a
      // sibling job cannot steal the port in between.
      // 選ばれた各ポート（とブローカーの付随ポート）は、ブローカースクリプトが引き継ぐまで、生きている
      // 保持プロセス（holder process）の後ろに確保され続ける。そのため間に隣のジョブがポートを奪えない。
      // 【補足】4 ポート + 付随 2 ポート = 6 個の pid ファイルがあり、各 pid のプロセスが生存していること
      // （process.kill(pid, 0) はシグナルを送らず存在確認だけ行う）を確認する。
      holderDir = chosen.RMQ_HOLDER_DIR;
      const held = readdirSync(holderDir).sort();
      expect(held).toHaveLength(6);
      for (const file of held) {
        const pid = Number(readFileSync(join(holderDir, file), 'utf8'));
        try {
          process.kill(pid, 0);
        } catch {
          throw new Error(
            `holder ${pid} for port ${file} is not alive (dir ${holderDir})`,
          );
        }
      }
    } finally {
      if (holderDir && existsSync(holderDir)) {
        for (const file of readdirSync(holderDir)) {
          try {
            process.kill(Number(readFileSync(join(holderDir, file), 'utf8')));
          } catch {
            // Holder already gone.
            // 保持プロセスはすでに終了している。
          }
        }
        rmSync(holderDir, { recursive: true, force: true });
      }
      rmSync(dir, { recursive: true, force: true });
    }
    const verify = step('Verify the EventTransport broker gates').run;
    expect(verify).toContain(
      '-Dqwen.gate.rocketmq.endpoints=127.0.0.1:${RMQ_PROXY_GRPC_PORT}',
    );
    const text = JSON.stringify(job);
    for (const name of names) {
      expect(text).not.toContain(scriptDefault(name));
    }
  });

  // 【補足】境界条件のテスト: ブローカー候補ポートが 65535 だと HA 用の +1 が 65536（TCP の範囲外）になる。
  // その場合はそのポートを捨てて選び直すことを確認する。
  // 仕組み: --import で先に読み込む preload スクリプト（boundary.mjs）が net.createServer・child_process.spawn・
  // process.kill を偽物に差し替え、空きポート要求（port 0）に対して 41000, 42000, 43000, 65535, 44000 を
  // 順に返す。syncBuiltinESMExports() は、書き換えた CommonJS 側の値を ESM の named export にも反映させる Node の API。
  // 終了時に「割り当てたポート・保持を試みたポート・保持中のポート」をファイルに書き出し、テスト側で検証する。
  // 期待: ブローカーは 44000 になり、付随ポート 43998（-2）と 44001（+1）も保持され、65536 は試されない。
  it('reselects a broker port when its HA companion exceeds the TCP range', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rmq-port-boundary-'));
    let holderDir;
    try {
      const preload = join(dir, 'boundary.mjs');
      const observed = join(dir, 'observed');
      writeFileSync(
        preload,
        `import net from 'node:net';
import childProcess from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const createServer = net.createServer;
const candidates = [41000, 42000, 43000, 65535, 44000];
const allocated = [];
const held = new Set();
const holders = new Map();
const attempts = [];
let nextPid = 1_000_000;
childProcess.spawn = (executable, args) => {
  const port = Number(args[2]);
  const pid = ++nextPid;
  attempts.push(port);
  if (port >= 1 && port <= 65535 && !held.has(port)) {
    held.add(port);
    holders.set(pid, port);
    writeFileSync(args[3], String(pid) + '\\n');
  }
  return { pid, unref() {} };
};
process.kill = (pid) => {
  if (!holders.has(pid)) throw new Error('Unknown fixture holder');
  held.delete(holders.get(pid));
  holders.delete(pid);
  return true;
};
syncBuiltinESMExports();
net.createServer = (...args) => {
  const server = createServer(...args);
  const listen = server.listen;
  let selected;
  server.listen = function (port, host, callback) {
    if (port < 0 || port > 65535) return listen.call(this, port, host, callback);
    selected = port === 0 ? candidates.shift() : port;
    if (selected === undefined) throw new Error('Candidate sequence exhausted');
    if (port === 0) allocated.push(selected);
    if (held.has(selected)) {
      queueMicrotask(() => server.emit('error', new Error('Port in use')));
    } else {
      held.add(selected);
      queueMicrotask(callback);
    }
    return server;
  };
  server.address = () => ({ port: selected });
  server.close = () => {
    held.delete(selected);
    return server;
  };
  return server;
};
process.on('exit', () => writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ allocated, attempts, held: [...held] })));
`,
      );
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(preload).href,
          '.github/scripts/choose-rocketmq-ports.mjs',
        ],
        { encoding: 'utf8', timeout: 10_000 },
      );
      const chosen = Object.fromEntries(
        result.stdout
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      );
      holderDir = chosen.RMQ_HOLDER_DIR;
      expect(result.status, result.stderr).toBe(0);
      const reservation = JSON.parse(readFileSync(observed, 'utf8'));
      expect(reservation.allocated).toEqual([
        41000, 42000, 43000, 65535, 44000,
      ]);
      expect(reservation.attempts).not.toContain(65536);
      expect(reservation.held.sort((a, b) => a - b)).toEqual([
        41000, 42000, 43000, 43998, 44000, 44001,
      ]);
      expect(Object.keys(chosen).sort()).toEqual(
        [
          'RMQ_HOLDER_DIR',
          'RMQ_NAMESRV_PORT',
          'RMQ_BROKER_PORT',
          'RMQ_PROXY_GRPC_PORT',
          'RMQ_PROXY_REMOTING_PORT',
        ].sort(),
      );
      const ports = [
        'RMQ_NAMESRV_PORT',
        'RMQ_BROKER_PORT',
        'RMQ_PROXY_GRPC_PORT',
        'RMQ_PROXY_REMOTING_PORT',
      ].map((name) => Number(chosen[name]));
      expect(new Set(ports).size).toBe(4);
      for (const port of ports) {
        expect(Number.isInteger(port)).toBe(true);
        expect(port).toBeGreaterThanOrEqual(1);
        expect(port).toBeLessThanOrEqual(65535);
      }
      const broker = Number(chosen.RMQ_BROKER_PORT);
      expect(broker).toBe(44000);
      expect(broker - 2).toBeGreaterThanOrEqual(1);
      expect(broker + 1).toBeLessThanOrEqual(65535);
      expect(ports).not.toContain(broker - 2);
      expect(ports).not.toContain(broker + 1);
    } finally {
      if (holderDir) rmSync(holderDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still runs the gate on its only live triggers', () => {
    // Keep both daily coverage and the release caller after leaving PR CI.
    // PR の CI から外れた後も、毎日の定期実行（schedule）とリリースからの呼び出し（workflow_call）の両方を残す。
    expect(Object.keys(workflow.on).sort()).toEqual([
      'schedule',
      'workflow_call',
      'workflow_dispatch',
    ]);
    expect(workflow.on.schedule).toContainEqual({ cron: expect.any(String) });
  });

  // 【補足】ブローカー起動時に作成するコンシューマーグループ・トピックが、サーバーの既定値
  // （ManagedAgentProperties.java）とゲートクラスの定数のすべてを含むことを確認する。
  // 1 つでも欠けると、購読に失敗してゲートが CI 上でのみ失敗する。
  it('provisions every group the server and the gate subscribe in', () => {
    const groups = scriptDefault('RMQ_GROUPS').split(' ');
    for (const field of [
      'capabilityProbeGroup',
      'wakeBootstrapGroup',
      'ownerGroup',
    ]) {
      expect(groups).toContain(propertyDefault(field));
    }
    const start = step('Start the RocketMQ LiteTopic cluster').env;
    expect(start.RMQ_EXTRA_GROUPS).toBe(gateConstant('ORACLE_GROUP'));
    expect(start.RMQ_NORMAL_GROUPS).toBe(gateConstant('NORMAL_PROBE_GROUP'));
    const run = step('Verify the EventTransport broker gates').run;
    expect(run).toContain(
      `-Dqwen.gate.rocketmq.topic=${scriptDefault('RMQ_TOPIC')}`,
    );
    expect(run).toContain(
      `-Dqwen.gate.rocketmq.normal-topic=${start.RMQ_NORMAL_TOPIC}`,
    );
    expect(run).toContain(
      '-Dqwen.gate.rocketmq.endpoints=127.0.0.1:${RMQ_PROXY_GRPC_PORT}',
    );
  });

  // The proxy refuses a lite topic name outside this pattern (code 40020);
  // Session ids are UUIDs and pass it, and so must the fixed names.
  // プロキシはこのパターンから外れた lite topic 名を拒否する（コード 40020）。
  // セッション ID は UUID なので通るが、固定で決めている名前も同様に通らなければならない。
  it('keeps the fixed lite topic names within the proxy rule', () => {
    for (const name of [
      propertyDefault('wakeBootstrapLiteTopic'),
      /CAPABILITY_PROBE_LITE = "([^"]+)"/.exec(
        readFileSync(
          `${server}/server/src/main/java/com/alibaba/qwen/code/managedagent/config/EventTransportConfiguration.java`,
          'utf8',
        ),
      )[1],
    ]) {
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    }
  });
});
