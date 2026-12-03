/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: scripts/check-failsafe-reports.js のテスト。
// managed-agent-server（Java）の統合テストは、Maven Failsafe プラグインが
// target/failsafe-reports/TEST-<クラス名>.xml にレポートを書く。Maven は -Dit.test などで
// 実行対象が絞り込まれても成功扱いにしてしまうため、このスクリプトがジョブ後に
// 「ソースツリーにある対象ファミリーの *IT クラスが全部 1 件以上テストを実行したか」
// 「他ファミリーのクラスが紛れ込んでいないか」「実行が絞り込まれていないか」を検査する。
// 使い方: node check-failsafe-reports.js <family> <maven-module-dir>...
// family の例: hosted（Hosted*IT）, non-hosted（それ以外の *IT）, hosted-gates（Hosted*Gate）,
// o4-mysql 等のオプトイン（明示的に有効化する）ゲート。
// 終了コード: 0＝合格、1＝不合格、2＝使い方の誤り。
const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'check-failsafe-reports.js',
);
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-failsafe-reports-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// A Maven module holding test sources and the failsafe reports of a run.
// Each report lists `[ran, skipped]` test cases as failsafe writes them, with
// a passing test's log in CDATA, where markup is only text.
//
// 日本語
// テストソースと、ある実行の failsafe レポートを持つ Maven モジュールを一時ディレクトリに作る。
// 各レポートには failsafe が書くのと同じ形で `[実行数, スキップ数]` 個のテストケースを並べる。
// 成功したテストのログは CDATA に入れる（CDATA 内のマークアップはただの文字列）。
// 【補足】CDATA 内にわざと <skipped/><failure/><error/> を入れているのは、スクリプトが XML を
// 単純な文字列検索で見て、ログ中の文字列をスキップ／失敗と誤認しないかを確かめるため。
// 引数: name＝モジュールのディレクトリ名、sources＝src/test/java に作る空の .java（完全修飾クラス名）、
// reports＝クラス名 → [ran, skipped]、properties＝レポートの <properties> に入れる XML（Maven のユーザープロパティ）。
function module(name, sources, reports = {}, properties = '') {
  const dir = join(root, name);
  mkdirSync(join(dir, 'src', 'test', 'java'), { recursive: true });
  for (const className of sources) {
    const file = `${join(dir, 'src', 'test', 'java', ...className.split('.'))}.java`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  const reportDir = join(dir, 'target', 'failsafe-reports');
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, 'failsafe-summary.xml'), '<failsafe-summary/>');
  for (const [className, [ran, skipped]] of Object.entries(reports)) {
    const cases = [
      ...Array(ran).fill(
        '<testcase name="passes"><system-out><![CDATA[log: <skipped/><failure/><error/>]]></system-out></testcase>',
      ),
      ...Array(skipped).fill(
        '<testcase name="skips"><skipped message="disabled"/></testcase>',
      ),
    ];
    writeFileSync(
      join(reportDir, `TEST-${className}.xml`),
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${className}" tests="${ran + skipped}" skipped="${skipped}">\n<properties>${properties}</properties>\n${cases.join('\n')}\n</testsuite>\n`,
    );
  }
  return dir;
}

// 【補足】スクリプトを同期実行し、終了コードと stdout+stderr の結合を返す。
function check(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe('check-failsafe-reports', () => {
  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s に各値が入る。
  // オプトインのゲートクラスが failure / error になったら、レポートに
  // maven.test.failure.ignore=true（失敗を無視して Maven を成功させる設定）があっても不合格にすること。
  it.each([
    ['o4-mysql', 'O4MySqlGate', 'failure'],
    ['o4-mysql', 'O4MySqlGate', 'error'],
    ['o4-oss', 'O4OssGate', 'failure'],
    ['o4-oss', 'O4OssGate', 'error'],
    ['event-transport', 'EventTransportBrokerGate', 'failure'],
    ['event-transport', 'EventTransportBrokerGate', 'error'],
    ['event-transport-multi-node', 'EventTransportMultiNodeGate', 'failure'],
    ['event-transport-multi-node', 'EventTransportMultiNodeGate', 'error'],
  ])('rejects %s %s %s even with Maven failure-ignore', (family, gate, tag) => {
    const className = `com.example.${gate}`;
    const dir = module('failed', [className]);
    writeFileSync(
      join(dir, 'target', 'failsafe-reports', `TEST-${className}.xml`),
      `<testsuite name="${className}" tests="1" failures="${tag === 'failure' ? 1 : 0}" errors="${tag === 'error' ? 1 : 0}" skipped="0"><properties><property name="maven.test.failure.ignore" value="true"/></properties><testcase name="fails"><${tag} message="failed"/></testcase></testsuite>`,
    );
    const result = check(family, dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain('skipped or failed gate case');
  });

  // 【補足】オプトインファミリーの「完全な実行の証拠」を要求しつつ、通常ファミリー（non-hosted）の
  // 判定は変えないこと。以下を順に確認する:
  //   complete: ゲートが 3 件成功 → 合格
  //   ordinary: 通常の IT だけ実行 → non-hosted では合格、オプトインファミリーでは不合格
  //   skipped : ゲートにスキップがある → 不合格
  //   narrowed: it.test でメソッドを絞って実行 → 不合格
  //   absent  : ゲートのソース自体が無い → 不合格
  it.each([
    ['o4-mysql', 'O4MySqlGate'],
    ['o4-oss', 'O4OssGate'],
    ['event-transport', 'EventTransportBrokerGate'],
  ])(
    'requires complete opt-in %s evidence without changing the ordinary family',
    (family, gate) => {
      const sources = [
        'com.example.OrdersIT',
        'com.example.O4MySqlGate',
        'com.example.O4OssGate',
        'com.example.EventTransportBrokerGate',
        'com.example.EventTransportMultiNodeGate',
      ];
      const complete = module('complete', sources, {
        [`com.example.${gate}`]: [3, 0],
      });
      expect(check(family, complete).status).toBe(0);
      const ordinary = module('ordinary', sources, {
        'com.example.OrdersIT': [1, 0],
      });
      expect(check('non-hosted', ordinary).status).toBe(0);
      expect(check(family, ordinary).status).toBe(1);
      const skipped = module('skipped', sources, {
        [`com.example.${gate}`]: [2, 1],
      });
      expect(check(family, skipped).output).toContain(
        'skipped or failed gate case',
      );
      expect(check(family, skipped).status).toBe(1);
      const narrowed = module(
        'narrowed',
        sources,
        { [`com.example.${gate}`]: [1, 0] },
        `<property name="it.test" value="${gate}#one"/>`,
      );
      expect(check(family, narrowed).status).toBe(1);
      const absent = module('absent', ['com.example.OrdersIT']);
      expect(check(family, absent).status).toBe(1);
    },
  );

  // 【補足】event-transport-multi-node ファミリーでは、GC（セッション資源回収）の MQ 用テスト
  // SessionResourceCollectionMySqlIT の特定メソッド rocketMqWakeupsAndPolling が成功している必要がある。
  // スキップ・失敗・エラー・別メソッド・レポート欠如はいずれも不合格になることを確認する。
  it.each([
    ['passes', 'rocketMqWakeupsAndPolling(Path)', '', 0],
    ['skipped', 'rocketMqWakeupsAndPolling(Path)', '<skipped/>', 1],
    ['failed', 'rocketMqWakeupsAndPolling(Path)', '<failure/>', 1],
    ['errored', 'rocketMqWakeupsAndPolling(Path)', '<error/>', 1],
    ['wrong method', 'rowCountPageBoundariesAndResumeAcrossOwners', '', 1],
    ['missing report', null, '', 1],
  ])('checks the GC MQ case when it is %s', (label, method, result, status) => {
    const eventGate = 'com.example.EventTransportMultiNodeGate';
    const gcGate = 'com.example.SessionResourceCollectionMySqlIT';
    const dir = module(label, [eventGate, gcGate], { [eventGate]: [1, 0] });
    if (method !== null) {
      writeFileSync(
        join(dir, 'target', 'failsafe-reports', `TEST-${gcGate}.xml`),
        `<testsuite name="${gcGate}"><properties/><testcase name="${method}" classname="${gcGate}">${result}</testcase></testsuite>`,
      );
    }
    const checked = check('event-transport-multi-node', dir);
    expect(checked.status, checked.output).toBe(status);
  });

  // 【補足】ファミリーの全 IT が実行されていれば、他ファミリーがどうであれ合格すること。
  // ネストクラス（OrdersIT$Retry）のレポートは外側クラス OrdersIT の実行数に合算される（2+1=3）。
  it('passes when every integration test of the family ran, whatever the other family did', () => {
    const sources = [
      'com.example.OrdersIT',
      'com.example.store.LedgerIT',
      'com.example.HostedFlowIT',
      'com.example.HostedFlowTest',
    ];
    const mariadb = module('mariadb', sources, {
      'com.example.OrdersIT': [2, 1],
      'com.example.OrdersIT$Retry': [1, 0],
      'com.example.store.LedgerIT': [1, 0],
    });
    const result = check('non-hosted', mariadb);
    expect(result.output).toContain('com.example.OrdersIT ran 3 test(s)');
    expect(result.output).toContain('com.example.store.LedgerIT ran 1 test(s)');
    expect(result.status).toBe(0);
    const hosted = module('hosted', sources, {
      'com.example.HostedFlowIT': [1, 0],
    });
    expect(check('hosted', hosted).status).toBe(0);
  });

  it('exempts a class the module binds to surefire, and fails when the pom disagrees', () => {
    // The real module name, because the exemption is keyed on it: the pom binds
    // ManagedAgentPackagingIT to a surefire execution and excludes it from the
    // mysql-integration failsafe, so it can never satisfy the non-hosted roster.
    //
    // 日本語
    // 免除はモジュール名をキーにしているので、実際のモジュール名を使う。この pom は
    // ManagedAgentPackagingIT を surefire（単体テスト用プラグイン）の実行に結び付け、
    // mysql-integration の failsafe からは除外している。そのため non-hosted の名簿を満たすことは決してない。
    const name = 'packages/managed-agent-server/verification';
    const sources = [
      'com.example.ManagedAgentPackagingIT',
      'com.example.OrdersIT',
    ];
    const bound = module(name, sources, { 'com.example.OrdersIT': [1, 0] });
    writeFileSync(
      join(bound, 'pom.xml'),
      '<project><plugin><configuration><includes><include>**/ManagedAgentPackagingIT.java</include></includes></configuration></plugin><plugin><configuration><excludes><exclude>**/ManagedAgentPackagingIT.java</exclude></excludes></configuration></plugin></project>',
    );
    const exempt = check('non-hosted', bound);
    expect(exempt.output).toContain(
      'ManagedAgentPackagingIT runs under surefire, not failsafe',
    );
    expect(exempt.status).toBe(0);

    // Drift guard: the exemption is only valid while the pom keeps both bindings.
    // ずれ（drift）の検知: 免除が有効なのは、pom が include と exclude の両方の結び付けを保っている間だけ。
    writeFileSync(
      join(bound, 'pom.xml'),
      '<project><plugin><configuration><excludes><exclude>**/ManagedAgentPackagingIT.java</exclude></excludes></configuration></plugin></project>',
    );
    const drifted = check('non-hosted', bound);
    expect(drifted.output).toContain(
      'no longer binds it to a surefire include',
    );
    expect(drifted.status).toBe(1);
  });

  // 【補足】failsafe はネストクラスのテストケースを外側クラスのレポートにまとめることがある。
  // tests="0" でも testcase 要素を数えて実行数とすること。
  it('counts the test cases failsafe folds into an outer report', () => {
    const dir = module('nested', ['com.example.OrdersIT']);
    writeFileSync(
      join(dir, 'target', 'failsafe-reports', 'TEST-com.example.OrdersIT.xml'),
      '<testsuite name="com.example.OrdersIT" tests="0" skipped="0">\n<properties/>\n<testcase name="runs" classname="com.example.OrdersIT$Inner"/>\n</testsuite>\n',
    );
    const result = check('non-hosted', dir);
    expect(result.output).toContain('com.example.OrdersIT ran 1 test(s)');
    expect(result.status).toBe(0);
  });

  // 【補足】1 件も実行されなかった IT クラス（実行 0、または全件スキップ）をすべて名指しで報告すること。
  it('names every integration test of the family that ran no test', () => {
    const dir = module(
      'narrowed',
      ['com.example.OrdersIT', 'com.example.LedgerIT', 'com.example.AuditIT'],
      {
        'com.example.OrdersIT': [2, 0],
        'com.example.LedgerIT': [0, 0],
        'com.example.AuditIT': [0, 2],
      },
    );
    const result = check('non-hosted', dir);
    expect(result.output).toContain('com.example.LedgerIT ran no test');
    expect(result.output).toContain('com.example.AuditIT ran no test');
    expect(result.output).not.toContain('com.example.OrdersIT ran no test');
    expect(result.status).toBe(1);
    const unrun = module('unrun', ['com.example.HostedFlowIT']);
    expect(check('hosted', unrun).output).toContain(
      'com.example.HostedFlowIT ran no test',
    );
  });

  // 【補足】-Dit.test や -Dfailsafe.includesFile で実行が絞り込まれていたら、全クラスが
  // 何かしら実行していても不合格（各クラス 1 メソッドだけ実行して通す抜け道を塞ぐ）。
  // 絞り込みの有無はレポートの <properties> に記録された Maven のユーザープロパティで判定する。
  it('rejects a run under -Dit.test even when every class ran a test', () => {
    const dir = module(
      'filtered',
      ['com.example.OrdersIT', 'com.example.LedgerIT'],
      {
        'com.example.OrdersIT': [1, 0],
        'com.example.LedgerIT': [1, 0],
      },
      '<property name="it.test" value="OrdersIT#one,LedgerIT#one"/>',
    );
    const result = check('non-hosted', dir);
    expect(result.output).toContain(
      '-Dit.test=OrdersIT#one,LedgerIT#one narrowed this run',
    );
    expect(result.status).toBe(1);
    const listed = module(
      'listed',
      ['com.example.OrdersIT'],
      { 'com.example.OrdersIT': [1, 0] },
      '<property name="failsafe.includesFile" value="/work/selected.txt"/>',
    );
    expect(check('non-hosted', listed).output).toContain(
      '-Dfailsafe.includesFile=/work/selected.txt narrowed this run',
    );
  });

  // 【補足】<properties> の無いレポートは、絞り込みの有無を確認できないので不合格。
  it('rejects a report that records no properties', () => {
    const dir = module('bare', ['com.example.OrdersIT']);
    writeFileSync(
      join(dir, 'target', 'failsafe-reports', 'TEST-com.example.OrdersIT.xml'),
      '<testsuite name="com.example.OrdersIT" tests="1" skipped="0">\n<testcase name="runs"/>\n</testsuite>\n',
    );
    const result = check('non-hosted', dir);
    expect(result.output).toContain(
      'TEST-com.example.OrdersIT.xml records no properties',
    );
    expect(result.status).toBe(1);
  });

  // 【補足】他ファミリーの IT や、どのファミリーにも属さない *Test クラスが実行されていたら不合格
  // （実行範囲が想定より広がっている＝ジョブの分担が崩れている）。
  it('rejects a test class of the other family, or no family at all', () => {
    const mariadb = module('mariadb', ['com.example.HostedFlowIT'], {
      'com.example.HostedFlowIT$Retry': [1, 0],
      'com.example.OrdersTest': [1, 0],
    });
    const result = check('non-hosted', mariadb);
    expect(result.output).toContain(
      'com.example.HostedFlowIT ran outside the non-hosted family',
    );
    expect(result.output).toContain(
      'com.example.OrdersTest ran outside the non-hosted family',
    );
    expect(result.status).toBe(1);
    const hosted = module(
      'hosted',
      ['com.example.HostedFlowIT', 'com.example.OrdersIT'],
      {
        'com.example.HostedFlowIT': [1, 0],
        'com.example.OrdersIT': [1, 0],
        'com.example.HostedFlowTest': [1, 0],
      },
    );
    const widened = check('hosted', hosted);
    expect(widened.output).toContain(
      'com.example.OrdersIT ran outside the hosted family',
    );
    expect(widened.output).toContain(
      'com.example.HostedFlowTest ran outside the hosted family',
    );
    expect(widened.status).toBe(1);
  });

  // 【補足】複数モジュールを渡したら全部を検査すること。対象ファミリーのソースが 1 つも無い場合も不合格。
  it('checks every module it is given', () => {
    const complete = module('complete', ['com.example.OrdersIT'], {
      'com.example.OrdersIT': [1, 0],
    });
    const incomplete = module('incomplete', ['com.example.LedgerIT']);
    const result = check('non-hosted', complete, incomplete);
    expect(result.output).toContain('com.example.LedgerIT ran no test');
    expect(result.status).toBe(1);
    const noFamily = join(root, 'no-family');
    mkdirSync(join(noFamily, 'src', 'test', 'java'), { recursive: true });
    expect(check('hosted', noFamily).status).toBe(1);
    expect(check('hosted', noFamily).output).toContain(
      'no hosted test sources found',
    );
  });

  // 【補足】Hosted*Gate は独立した hosted-gates ファミリー。ファミリー外のクラスが実行された場合も、
  // ゲートが実行されなかった場合も、どちらの方向のずれも不合格にする。
  it('hosts admission gates as their own family and rejects drift in both directions', () => {
    const gates = module('gates', ['com.example.HostedAdmissionGate'], {
      'com.example.HostedAdmissionGate': [1, 0],
    });
    expect(check('hosted-gates', gates).status).toBe(0);
    expect(check('hosted-gates', gates).output).toContain(
      'gates: com.example.HostedAdmissionGate ran 1 test(s)',
    );
    const outside = module('outsiders', ['com.example.HostedFlowIT'], {
      'com.example.HostedFlowIT': [1, 0],
    });
    expect(check('hosted-gates', outside).output).toContain(
      'com.example.HostedFlowIT ran outside the hosted-gates family',
    );
    expect(check('hosted-gates', outside).status).toBe(1);
    const unrun = module('unrun-gate', ['com.example.HostedWedgeGate']);
    expect(check('hosted-gates', unrun).output).toContain(
      'com.example.HostedWedgeGate ran no test in this job',
    );
    expect(check('hosted-gates', unrun).status).toBe(1);
  });

  // 【補足】未知のファミリー名やモジュール未指定は終了コード 2。'constructor' は Map ではなく
  // 素のオブジェクトで引くとプロトタイプのプロパティに当たってしまう名前で、その罠が無いことを確認している。
  it('refuses an unknown family or a missing module', () => {
    expect(check('mariadb', root).status).toBe(2);
    expect(check('constructor', root).status).toBe(2);
    expect(check('hosted').status).toBe(2);
    expect(check('hosted', join(root, 'absent')).status).not.toBe(0);
  });
});
