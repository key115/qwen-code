/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The Java integration-test jobs split `*IT.java` by name: `Hosted*IT` runs
// only in the Hosted MySQL job, and every other `*IT` runs in the MySQL 8.4
// mysql-integration job.
// Maven still passes when a profile's <includes>, or -Dit.test in MAVEN_ARGS
// or .mvn/maven.config, narrows that selection, so after a job's tests this
// compares the failsafe reports with the source tree of each module: every
// `*IT` class of the job's family must have run at least one test (so an
// abstract base class must not end in IT), and no other test class may have
// run. The reports also record Maven's user properties, so a run under
// -Dit.test or -Dfailsafe.includesFile/excludesFile given on the command line,
// in MAVEN_ARGS or in .mvn/maven.config fails too, even one that keeps a
// single method of every class, and so does a report without properties.
//
// 日本語
// Java の結合テスト（integration test）ジョブは `*IT.java` をクラス名で振り分ける。
// `Hosted*IT` は Hosted MySQL ジョブだけで実行し、それ以外の `*IT` はすべて
// MySQL 8.4 の mysql-integration ジョブで実行する。
// プロファイルの <includes> や、MAVEN_ARGS / .mvn/maven.config 中の -Dit.test で
// 対象が絞り込まれても Maven 自体は成功してしまう。そこでジョブのテスト後に、
// failsafe のレポートと各モジュールのソースツリーを突き合わせる:
// ジョブの担当ファミリーに属する `*IT` クラスはすべて 1 件以上テストを実行している
// こと（つまり抽象基底クラスの名前を IT で終わらせてはいけない）、かつ他のテストクラスは
// 実行されていないこと。レポートには Maven のユーザープロパティも記録されるので、
// コマンドライン・MAVEN_ARGS・.mvn/maven.config で -Dit.test や
// -Dfailsafe.includesFile/excludesFile を指定した実行も、たとえ各クラスのメソッドを
// 1 つずつ残していても失敗扱いにする。プロパティの記録がないレポートも同様に失敗とする。
//
// 【補足】このファイルの役割:
// - .github/workflows/sdk-java.yml の各結合テストジョブの直後に
//   `node scripts/check-failsafe-reports.js <family> packages/managed-agent-server` として呼ばれる。
// - 第 1 引数 family（hosted / non-hosted / hosted-gates / o4-mysql など）で「このジョブで
//   走るべきテストクラスの集合」を決め、第 2 引数以降が Maven モジュールのディレクトリ。
// - 「テストが 1 件も走らずに緑になる」「別ジョブの担当テストが紛れ込む」といった
//   CI の見逃しを防ぐのが目的。失敗時は GitHub Actions の `::error::` 注釈を出し終了コード 1。
// - メタテストは scripts/tests/check-failsafe-reports.test.js。

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// 【補足】ファミリー判定の仕組み:
// 1. optIn: 特定のゲート用ファミリー（o4-mysql 等）は「クラス名の明示リスト」で判定する。
// 2. それ以外（hosted / non-hosted / hosted-gates）はクラス名の正規表現で判定する。
// inFamily はどちらの場合も「単純クラス名 → このジョブの担当か」を返す関数になる。
// 未知の family が渡されると Map#get が undefined を返し、usage を表示して終了コード 2。
const isHosted = (className) => /^Hosted.*IT$/.test(className);
const isGate = (className) => /^Hosted.*Gate$/.test(className);
const [family, ...modules] = process.argv.slice(2);
const gcMqClass = 'SessionResourceCollectionMySqlIT';
const optIn = new Map([
  ['o4-mysql', ['O4MySqlGate']],
  ['o4-oss', ['O4OssGate']],
  ['event-transport', ['EventTransportBrokerGate']],
  ['event-transport-multi-node', ['EventTransportMultiNodeGate', gcMqClass]],
]).get(family);
const inFamily = optIn
  ? (className) => optIn.includes(className)
  : new Map([
      ['hosted', isHosted],
      [
        'non-hosted',
        (className) => /IT$/.test(className) && !isHosted(className),
      ],
      ['hosted-gates', isGate],
    ]).get(family);
if (!inFamily || modules.length === 0) {
  console.error(
    'usage: node scripts/check-failsafe-reports.js hosted|non-hosted|hosted-gates|o4-mysql|o4-oss|event-transport|event-transport-multi-node <maven-module-dir>...',
  );
  process.exit(2);
}

const simpleName = (className) => className.split('.').at(-1);

// A module can bind an `*IT` class to a surefire execution instead of failsafe.
// Such a class is then excluded from the mysql-integration failsafe (so it can
// never have a report) while still matching the non-hosted roster below, which
// is a contradiction rather than a missed run: #15820 item 1. Name each such
// class here, and keep the pom in agreement — the check below fails if a name
// is not bound to a surefire include and a failsafe exclude in that module.
//
// 日本語
// モジュールによっては `*IT` クラスを failsafe ではなく surefire の実行に割り当てることがある。
// その場合そのクラスは mysql-integration の failsafe から除外される（なのでレポートが
// 生成されることは絶対にない）のに、下の non-hosted の名簿には一致してしまう。これは
// 「実行し損ねた」のではなく設定上の矛盾である（#15820 の項目 1）。そうしたクラスは
// ここに名前を列挙し、pom と一致させておくこと。名前が surefire の include と failsafe の
// exclude の両方に設定されていなければ、下のチェックで失敗する。
// 【補足】キーはモジュールのディレクトリ（リポジトリルートからの相対パス）、値はクラスの単純名の配列。
const SUREFIRE_BOUND = new Map([
  ['packages/managed-agent-server/verification', ['ManagedAgentPackagingIT']],
]);

// The module argument is whatever the job passed to Maven: relative on CI,
// absolute in the meta-tests, so match its trailing segments.
// 日本語: モジュール引数はジョブが Maven に渡した値そのまま（CI では相対パス、メタテストでは
// 絶対パス）なので、末尾のパス区切りで一致を見る。
// 【補足】Windows の区切り文字 `\` も `/` に正規化してから比較している。
const boundNames = (module) => {
  const normalized = path.normalize(module).split(path.sep).join('/');
  for (const [dir, names] of SUREFIRE_BOUND) {
    if (normalized === dir || normalized.endsWith(`/${dir}`)) return names;
  }
  return [];
};

const rosterExempt = (module, name) => boundNames(module).includes(name);

// 【補足】pom.xml に「surefire 側の <include>」と「failsafe 側の <exclude>」の両方が
// 文字列として存在するかを簡易チェックする（XML パースはせず文字列包含で判定）。
const pomBindsBoth = (module, name) => {
  const pom = path.join(module, 'pom.xml');
  if (!existsSync(pom)) return false;
  const xml = readFileSync(pom, 'utf8');
  return (
    xml.includes(`<include>**/${name}.java</include>`) &&
    xml.includes(`<exclude>**/${name}.java</exclude>`)
  );
};
// Not readdirSync's `recursive`: a Node older than 18.17 ignores it, and the
// check would then find no integration test at all.
// 日本語: readdirSync の `recursive` オプションは使わない。Node 18.17 未満ではこれが無視され、
// 結合テストが 1 件も見つからなくなってしまうため。
// 【補足】自前で再帰し、`src/test/java` 配下のパスを `com.example.FooIT.java` のような
// ドット区切りの完全修飾名（＋拡張子）に変換して返す。
const javaFiles = (dir, prefix = []) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? javaFiles(path.join(dir, entry.name), [...prefix, entry.name])
      : [[...prefix, entry.name].join('.')],
  );
// 【補足】モジュールごとのメイン処理:
// 1. ソースツリーから「走るべきクラス」(expected) を列挙する（surefire 割り当て分は除く）。
// 2. surefire 割り当てクラスが pom と一致しているか検証する。
// 3. failsafe-reports の TEST-*.xml を読み、クラスごとの実行件数・絞り込みプロパティを集計する。
// 4. 「期待クラスが 0 件実行」「ファミリー外のクラスが実行」「絞り込みあり」を ::error:: で報告。
// failed は途中で 1 つでも問題があれば true になり、最後に終了コードへ反映される。
let failed = false;
for (const requestedModule of modules) {
  // 【補足】ルートの managed-agent-server を渡された場合は、結合テストが実際に置かれている
  // verification サブモジュールに読み替える。
  const module =
    path.basename(path.resolve(requestedModule)) === 'managed-agent-server'
      ? path.join(requestedModule, 'verification')
      : requestedModule;
  const expected = javaFiles(path.join(module, 'src', 'test', 'java'))
    .filter((file) => file.endsWith('.java'))
    .map((file) => file.slice(0, -'.java'.length))
    .filter((className) => inFamily(simpleName(className)))
    .filter((className) => {
      const name = simpleName(className);
      if (!rosterExempt(module, name)) return true;
      console.log(`${module}: ${name} runs under surefire, not failsafe`);
      return false;
    });
  for (const name of boundNames(module)) {
    if (!pomBindsBoth(module, name)) {
      failed = true;
      console.error(
        `::error::${module}: ${name} is listed as surefire-bound but its pom no longer binds it to a surefire include and a failsafe exclude`,
      );
    }
  }
  if (expected.length === 0) {
    failed = true;
    console.error(`::error::${module}: no ${family} test sources found`);
  }
  // 【補足】ゲート系ファミリーでは、各ゲートクラスのソースがちょうど 1 つ存在することを要求する
  // （リネームや重複で誤ったクラスを数えてしまうのを防ぐ）。
  for (const gate of optIn ?? []) {
    if (
      expected.filter((className) => simpleName(className) === gate).length !==
      1
    ) {
      failed = true;
      console.error(`::error::${module}: expected exactly one ${gate} source`);
    }
  }
  const reports = path.join(module, 'target', 'failsafe-reports');
  const ran = new Map();
  const filters = new Set();
  const unrecorded = [];
  // 【補足】ran: クラス名 → 実際に実行された（スキップ除く）テストケース数。
  // filters: レポートに記録された絞り込み系プロパティ（-Dit.test 等）。
  // unrecorded: <properties> を含まず検証不能なレポートファイル名。
  for (const file of existsSync(reports) ? readdirSync(reports) : []) {
    // A nested class that gets a report of its own counts as its outer class.
    // 日本語: 独自のレポートを持つネストクラス（`Outer$Inner`）は外側のクラスとして数える。
    const className = /^TEST-(.+)\.xml$/.exec(file)?.[1].split('$')[0];
    if (!className) continue;
    // Count test cases, not the suite's `tests` attribute: some failsafe
    // versions fold @Nested cases into the outer report and leave it at 0.
    // 日本語: スイートの `tests` 属性ではなく <testcase> 要素の数を数える。failsafe の
    // バージョンによっては @Nested のケースを外側のレポートにまとめ、`tests` を 0 のままにするため。
    // 【補足】CDATA（標準出力など）を先に除去し、ログ中の `<testcase` 文字列を誤カウントしないようにしている。
    const report = readFileSync(path.join(reports, file), 'utf8').replace(
      /<!\[CDATA\[[\s\S]*?\]\]>/g,
      '',
    );
    const count = (element) =>
      report.match(new RegExp(`<${element}\\b`, 'g'))?.length ?? 0;
    // 【補足】ゲート系ではスキップも失敗も許さない（ゲートが黙ってスキップされると検証の意味がないため）。
    if (
      optIn &&
      ['skipped', 'failure', 'error'].some((element) => count(element))
    ) {
      failed = true;
      console.error(
        `::error::${module}: ${file} contains a skipped or failed gate case`,
      );
    }
    // 【補足】multi-node ジョブでは SessionResourceCollectionMySqlIT のうち
    // rocketMqWakeupsAndPolling だけを走らせる前提なので、それ以外のケースが混ざっていないか確認する。
    if (
      family === 'event-transport-multi-node' &&
      simpleName(className) === gcMqClass &&
      (count('testcase') !== 1 ||
        !/<testcase\b[^>]*\sname="rocketMqWakeupsAndPolling(?:\([^"]*\))?"/.test(
          report,
        ))
    ) {
      failed = true;
      console.error(
        `::error::${module}: ${file} must report exactly the rocketMqWakeupsAndPolling case`,
      );
    }
    ran.set(
      className,
      (ran.get(className) ?? 0) + count('testcase') - count('skipped'),
    );
    // 【補足】<property name="it.test" ...> などが記録されていれば、誰かが実行対象を絞った証拠。
    if (!/<properties\b/.test(report)) unrecorded.push(file);
    for (const [, name, value] of report.matchAll(
      /<property name="(it\.test|failsafe\.(?:in|ex)cludesFile)" value="([^"]*)"/g,
    )) {
      filters.add(`-D${name}=${value}`);
    }
  }
  for (const filter of filters) {
    failed = true;
    console.error(`::error::${module}: ${filter} narrowed this run`);
  }
  for (const file of unrecorded) {
    failed = true;
    console.error(
      `::error::${module}: ${file} records no properties, so its selection cannot be checked`,
    );
  }
  for (const className of expected) {
    if (ran.get(className) > 0) {
      console.log(`${module}: ${className} ran ${ran.get(className)} test(s)`);
    } else {
      failed = true;
      console.error(`::error::${module}: ${className} ran no test in this job`);
    }
  }
  for (const className of ran.keys()) {
    if (!inFamily(simpleName(className))) {
      failed = true;
      console.error(
        `::error::${module}: ${className} ran outside the ${family} family`,
      );
    }
  }
}
process.exitCode = failed ? 1 : 0;
