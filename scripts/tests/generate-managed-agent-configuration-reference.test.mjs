/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  APPLICATION_YML,
  DESCRIPTIONS,
  JAVA_SOURCES,
  METADATA,
  PAGES,
  buildReference,
  parseApplicationYml,
  parsePlaceholder,
  scanJavaPlaceholders,
} from '../generate-managed-agent-configuration-reference.mjs';

// 【補足】このファイルの役割: scripts/generate-managed-agent-configuration-reference.mjs のテスト。
// このスクリプトは Java 製 Managed Agent サーバー（packages/managed-agent-server）の設定項目一覧
// （docs/users/managed-agent-configuration-reference.md と .zh-CN.md）を、次の 3 つの入力から自動生成する:
//   1. Spring Boot のビルドが出力する spring-configuration-metadata.json（設定名・型・サーバー側デフォルト）
//   2. application.yml（環境変数名と、その環境変数が未設定のときのフォールバック値）
//   3. configuration-descriptions.json（人が書く英語/中国語の説明文）
// --check を付けると「説明の欠け・余分な説明・ページが古い」を検出して失敗するので、CI で文書の陳腐化を防ぐ。
// テストランナーは vitest ではなく Node.js 標準の node:test と node:assert/strict を使っている。
// 前半は純粋関数（YAML 読み取り、プレースホルダー解析、表の組み立て）を直接呼ぶ単体テスト、
// 最後の --check テストだけは spawnSync で実際にスクリプトを子プロセス起動する結合テスト。

// 【補足】テスト対象スクリプトの絶対パス。import.meta.url（このテストファイル自身の URL）から相対解決する。
// ESM には CommonJS の __dirname が無いため、fileURLToPath(new URL(..., import.meta.url)) が定番の書き方。

const SCRIPT = fileURLToPath(
  new URL(
    '../generate-managed-agent-configuration-reference.mjs',
    import.meta.url,
  ),
);

// 【補足】application.yml のテスト用フィクスチャ。Spring の `${環境変数名:デフォルト}` 形式の
// プレースホルダー、値の中のシングルクォートのエスケープ（'' → '）、プレースホルダーの入れ子
// （session-store.enabled は「環境変数が無ければ harness.enabled の値に従う」）など、
// パーサーが扱うべき書き方を一通り含めている。
// 注意: テンプレートリテラル内の `# A quote ...` は YAML のコメントであり JS のコメントではない。
const YML = `spring:
  datasource:
    url: '\${SPRING_DATASOURCE_URL:jdbc:mysql://127.0.0.1:3306/db}'
logging:
  pattern:
    # A quote inside a quoted value.
    correlation: '%X{id} ''x'''
qwen:
  managed-agent:
    harness:
      enabled: '\${QWEN_MANAGED_AGENT_HARNESS_ENABLED:false}'
      base-url: '\${QWEN_MANAGED_AGENT_HARNESS_BASE_URL:http://127.0.0.1:4170}'
      token: '\${QWEN_MANAGED_AGENT_HARNESS_TOKEN:}'
      connect-timeout: '5s'
    session-store:
      enabled: '\${QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED:\${qwen.managed-agent.harness.enabled:false}}'
    dispatch:
      scan-delay: '1s'
`;

// 【補足】spring-configuration-metadata.json のテスト用フィクスチャ。
// 実物は Maven ビルド（mvn ... process-classes）で ManagedAgentProperties から生成される。
// groups は出力ページの節（## 見出し）、properties は表の行の元になる。
// defaultValue はサーバー側（Java）の既定値で、application.yml に値があればそちらが優先される
// （例: harness.enabled は metadata では true だが、YML のフォールバックは false なので表は false になる）。
const METADATA_FIXTURE = {
  groups: [
    { name: 'qwen.managed-agent' },
    { name: 'qwen.managed-agent.harness' },
    { name: 'qwen.managed-agent.harness.pool' },
    { name: 'qwen.managed-agent.session-store' },
  ],
  properties: [
    {
      name: 'qwen.managed-agent.agent-revision',
      type: 'java.lang.String',
      defaultValue: '1',
    },
    {
      name: 'qwen.managed-agent.harness.enabled',
      type: 'java.lang.Boolean',
      defaultValue: true,
    },
    { name: 'qwen.managed-agent.harness.base-url', type: 'java.lang.String' },
    {
      name: 'qwen.managed-agent.harness.token',
      type: 'java.lang.String',
      defaultValue: 'unused',
    },
    {
      name: 'qwen.managed-agent.harness.connect-timeout',
      type: 'java.time.Duration',
      defaultValue: '1s',
    },
    {
      name: 'qwen.managed-agent.harness.request-timeout',
      type: 'java.time.Duration',
      defaultValue: '30s',
    },
    {
      name: 'qwen.managed-agent.harness.pool.instances',
      type: 'java.util.List<com.example.Instance>',
    },
    {
      name: 'qwen.managed-agent.session-store.enabled',
      type: 'java.lang.Boolean',
    },
    {
      name: 'qwen.managed-agent.definition-models',
      type: 'java.util.List<java.lang.String>',
      defaultValue: ['a|b', 'c'],
    },
  ],
};

// 【補足】names の各設定に機械的な説明文（en/zh）を付けた descriptions オブジェクトを作る。
// overrides で一部の設定の説明や type を差し替えられる。
function described(names, overrides = {}) {
  const properties = {};
  for (const name of names) {
    properties[name] = { en: `About ${name}.`, zh: `关于 ${name}。` };
  }
  // A copy, so a test that edits it leaves the shared entries alone.
  // コピーを返す。テストが中身を書き換えても、共有している元データに影響しないようにするため。
  // 【補足】structuredClone はディープコピー（Java の clone() と違い入れ子まで複製）する標準関数。
  return structuredClone({
    groups: groupDescriptions(),
    properties: { ...properties, ...overrides },
  });
}

function groupDescriptions() {
  return Object.fromEntries(
    METADATA_FIXTURE.groups.map(({ name }) => [
      name,
      { en: `The ${name} group.`, zh: `${name} 分组。` },
    ]),
  );
}

// 【補足】ALL: 説明が必要な全設定名（metadata の設定 + Java の @Scheduled 等でだけ読まれる設定 +
// application.yml でだけ使う spring.* 設定）。
// TYPED: metadata に載らない設定は型が分からないので、descriptions 側で type を明示する必要がある。
const ALL = [
  ...METADATA_FIXTURE.properties.map((property) => property.name),
  'qwen.managed-agent.dispatch.scan-delay',
  'spring.datasource.url',
];
const TYPED = {
  'qwen.managed-agent.dispatch.scan-delay': {
    en: 'How often.',
    zh: '多久一次。',
    type: 'duration',
  },
  'spring.datasource.url': {
    en: 'The JDBC URL.',
    zh: 'JDBC URL。',
    type: 'string',
  },
};

// 【補足】フィクスチャ一式で buildReference() を呼ぶヘルパー。戻り値は { problems, pages }
// （問題が 1 件でもあれば pages は undefined）。placeholders は scanJavaPlaceholders() の結果の代わり。
function reference(
  overrides = {},
  placeholders = new Map([['qwen.managed-agent.dispatch.scan-delay', '1s']]),
) {
  return buildReference({
    metadata: METADATA_FIXTURE,
    yml: YML,
    placeholders,
    descriptions: described(ALL, { ...TYPED, ...overrides }),
  });
}

// 【補足】生成された Markdown から、1 列目が `label` の表の行を 1 行探して返す。
function rowOf(page, label) {
  return page.split('\n').find((line) => line.startsWith(`| \`${label}\` |`));
}

// 【補足】parseApplicationYml(): 入れ子のキーが「a.b.c」形式のドット区切りパスになり、
// クォートが外れ（'' は ' に戻る）、プレースホルダー文字列はそのまま残ることを確認する。
// 値を持たない中間キー（qwen.managed-agent.harness）は登録されない。
test('application.yml values come back by dotted path, unquoted', () => {
  const values = parseApplicationYml(YML);
  assert.equal(values.get('qwen.managed-agent.harness.connect-timeout'), '5s');
  assert.equal(values.get('logging.pattern.correlation'), "%X{id} 'x'");
  assert.equal(
    values.get('qwen.managed-agent.session-store.enabled'),
    '${QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED:${qwen.managed-agent.harness.enabled:false}}',
  );
  assert.equal(values.has('qwen.managed-agent.harness'), false);
});

// 【補足】この簡易 YAML リーダーは、リスト・フロー形式のマップ・ダブルクォート・閉じていない
// クォートを扱えない。誤読して間違った文書を出すより、例外で止めることを保証する。
test('application.yml constructs the reader does not know are refused', () => {
  for (const text of [
    'a:\n  - one\n',
    "a: {b: 'c'}\n",
    'a: "b"\n',
    "a: 'b\n",
  ]) {
    assert.throws(() => parseApplicationYml(text), /unsupported YAML/, text);
  }
});

// 【補足】parsePlaceholder(): `${名前:フォールバック}` を { name, fallback } に分解する。
// 最初の深さ 1 のコロンで区切るので、URL 中のコロン（http://h:1）やフォールバック内の入れ子は壊れない。
// プレースホルダー 1 個だけでない値（'${A}-${B}' や 'plain'）は undefined。
test('a placeholder gives its name and fallback, nested or not', () => {
  assert.deepEqual(parsePlaceholder('${A:b}'), { name: 'A', fallback: 'b' });
  assert.deepEqual(parsePlaceholder('${A:}'), { name: 'A', fallback: '' });
  assert.deepEqual(parsePlaceholder('${A}'), {
    name: 'A',
    fallback: undefined,
  });
  assert.deepEqual(parsePlaceholder('${A:http://h:1}'), {
    name: 'A',
    fallback: 'http://h:1',
  });
  assert.deepEqual(parsePlaceholder('${A:${b.c:false}}'), {
    name: 'A',
    fallback: '${b.c:false}',
  });
  // A placeholder in the name: its colon is not the fallback's.
  // 名前の中にプレースホルダーがある場合、その中のコロンはフォールバックの区切りではない。
  assert.deepEqual(parsePlaceholder('${a.${b:c}:d}'), {
    name: 'a.${b:c}',
    fallback: 'd',
  });
  assert.equal(parsePlaceholder('${A}-${B}'), undefined);
  assert.equal(parsePlaceholder('plain'), undefined);
});

// 【補足】英語ページの表の各列（属性 | 環境変数 | 型 | デフォルト | 説明）が、どの情報源から
// 決まるかを網羅的に確認する中心的なテスト。デフォルトの優先順位は
// application.yml のフォールバック > application.yml のリテラル値 > metadata の defaultValue。
test('each row takes the variable and default application.yml gives', () => {
  const { problems, pages } = reference();
  assert.deepEqual(problems, []);
  const page = pages.en;
  assert.equal(
    rowOf(page, 'enabled'),
    '| `enabled` | `QWEN_MANAGED_AGENT_HARNESS_ENABLED` | boolean | `false` | About qwen.managed-agent.harness.enabled. |',
  );
  // application.yml's fallback, not the server's default; an empty one says so.
  // サーバー側のデフォルトではなく application.yml のフォールバックを使う。空なら *(empty)* と明示する。
  // 【補足】token は metadata では 'unused' だが、YML の `${...TOKEN:}` が空なので空と表示される。
  assert.match(
    rowOf(page, 'token'),
    /\| `QWEN_MANAGED_AGENT_HARNESS_TOKEN` \| string \| \*\(empty\)\* \|/,
  );
  assert.match(rowOf(page, 'base-url'), /\| `http:\/\/127\.0\.0\.1:4170` \|/);
  // A literal in application.yml, with no variable.
  // application.yml に環境変数なしのリテラル値で書かれた設定（環境変数列は —）。
  assert.match(
    rowOf(page, 'connect-timeout'),
    /^\| `connect-timeout` \| — \| duration \| `5s` \|/,
  );
  // Not in application.yml: the server's own default, or none.
  // application.yml に無い設定: サーバー自身のデフォルト、無ければ —。
  // 【補足】リストの既定値はカンマ連結し、Markdown 表を壊す | は \| にエスケープされる。
  assert.match(rowOf(page, 'request-timeout'), /\| — \| duration \| `30s` \|/);
  assert.match(rowOf(page, 'instances'), /\| — \| YAML list \| — \|/);
  assert.match(rowOf(page, 'definition-models'), /\| list \| `a\\\|b,c` \|/);
  // A default that is another property's value.
  // デフォルトが別の設定の値になっているもの（「follows <設定名>」と表示）。
  assert.match(
    page,
    /\| `enabled` \| `QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED` \| boolean \| follows `qwen\.managed-agent\.harness\.enabled` \|/,
  );
  // Read only through a placeholder: its type comes from the descriptions.
  // Java コード中のプレースホルダー経由でのみ読まれる設定。型は descriptions から取る。
  assert.match(
    rowOf(page, 'dispatch.scan-delay'),
    /\| — \| duration \| `1s` \|/,
  );
  assert.match(
    rowOf(page, 'spring.datasource.url'),
    /\| `SPRING_DATASOURCE_URL` \| string \| `jdbc:mysql:\/\/127\.0\.0\.1:3306\/db` \| The JDBC URL\. \|/,
  );
});

// 【補足】中国語ページ（pages.zh）も同じ行を持ち、見出し・列名・型名・(empty) 表記・
// 「follows」表記・関連文書へのリンクが中国語版に置き換わっていることを確認する。
test('the Chinese page carries the same rows in its own words', () => {
  const { pages } = reference();
  const page = pages.zh;
  assert.match(page, /^# Managed Agent 服务端配置参考\n/);
  assert.match(page, /\| 属性 \| 环境变量 \| 类型 \| 默认值 \| 说明 \|/);
  assert.match(
    rowOf(page, 'token'),
    /\| 字符串 \| \*（空）\* \| 关于 qwen\.managed-agent\.harness\.token。 \|/,
  );
  assert.match(
    page,
    /\| 布尔 \| 同 `qwen\.managed-agent\.harness\.enabled` \|/,
  );
  assert.match(
    page,
    /\[部署指南\]\(managed-agent-reference-deployment\.zh-CN\.md\)/,
  );
});

// 【補足】節（## 見出し）の並び順: 先頭に固定の「Database and listener」（spring.* 等）、
// 次に metadata の groups 順。グループの説明文は見出しの直後に段落として入る。
test('sections follow the groups, the top level first and the rest in order', () => {
  const { pages } = reference();
  const headings = pages.en
    .split('\n')
    .filter((line) => line.startsWith('## '));
  assert.deepEqual(headings, [
    '## Database and listener',
    '## `qwen.managed-agent`',
    '## `qwen.managed-agent.harness`',
    '## `qwen.managed-agent.harness.pool`',
    '## `qwen.managed-agent.session-store`',
  ]);
  // A setting outside every metadata group joins the top level.
  // どの metadata グループにも属さない設定は、最上位（qwen.managed-agent）の節に入る。
  const top = pages.en.split('## `qwen.managed-agent`')[1].split('\n## ')[0];
  assert.match(top, /\| `dispatch\.scan-delay` \|/);
  assert.match(top, /\| `agent-revision` \|/);
  assert.match(
    pages.en,
    /## `qwen\.managed-agent\.harness`\n\nThe qwen\.managed-agent\.harness group\.\n/,
  );
});

// 【補足】metadata にも application.yml にも無い設定（例: Spring 標準の server.port）でも、
// descriptions 側で variable/default/type を宣言すれば先頭の節に行として載せられることを確認する。
test('a setting declared with its variable joins the first section', () => {
  const { problems, pages } = reference({
    'server.port': {
      en: 'The port.',
      zh: '端口。',
      type: 'integer',
      variable: 'SERVER_PORT',
      default: '8080',
    },
  });
  assert.deepEqual(problems, []);
  assert.equal(
    rowOf(pages.en, 'server.port'),
    '| `server.port` | `SERVER_PORT` | integer | `8080` | The port. |',
  );
});

// 【補足】説明データの不備をすべて problems として列挙し、ページを 1 枚も出さないことを確認する。
// わざと仕込んでいる不備:
//   - token の説明が無い（en/zh とも）/ agent-revision の zh が無い
//   - base-url の説明に表を壊す | や改行が入っている
//   - harness.pool グループの説明が無い
//   - 存在しない設定・グループの説明がある（削除された設定の説明が残っている状況）
//   - プレースホルダー専用設定 scan-delay に type が無い
//   - application.yml に、サーバーがバインドも参照もしない unbound がある
// 一度に全部報告されるので、開発者は 1 回の実行ですべて直せる。
test('a setting without a usable description stops the pages', () => {
  const missing = described(
    ALL.filter((name) => name !== 'qwen.managed-agent.harness.token'),
    TYPED,
  );
  missing.properties['qwen.managed-agent.harness.base-url'] = {
    en: 'A | B.',
    zh: '换\n行',
  };
  delete missing.properties['qwen.managed-agent.agent-revision'].zh;
  delete missing.groups['qwen.managed-agent.harness.pool'];
  missing.properties['qwen.managed-agent.harness.removed'] = {
    en: 'Gone.',
    zh: '已删。',
  };
  missing.groups['qwen.managed-agent.removed'] = { en: 'Gone.', zh: '已删。' };
  delete missing.properties['qwen.managed-agent.dispatch.scan-delay'].type;
  const result = buildReference({
    metadata: METADATA_FIXTURE,
    yml: `${YML}    unbound: 'x'\n`,
    placeholders: new Map([['qwen.managed-agent.dispatch.scan-delay', '1s']]),
    descriptions: missing,
  });
  assert.equal(result.pages, undefined);
  assert.deepEqual(
    result.problems.sort(),
    [
      `${APPLICATION_YML} sets qwen.managed-agent.unbound, which the server neither binds nor reads`,
      `${DESCRIPTIONS} describes group qwen.managed-agent.removed, which is no group`,
      `${DESCRIPTIONS} describes qwen.managed-agent.harness.removed, which is no setting`,
      `group qwen.managed-agent.harness.pool has no en description in ${DESCRIPTIONS}`,
      `group qwen.managed-agent.harness.pool has no zh description in ${DESCRIPTIONS}`,
      `qwen.managed-agent.agent-revision has no zh description in ${DESCRIPTIONS}`,
      'qwen.managed-agent.dispatch.scan-delay needs a "type" in ' +
        DESCRIPTIONS,
      "qwen.managed-agent.harness.base-url's en description has a | or a line break",
      "qwen.managed-agent.harness.base-url's zh description has a | or a line break",
      `qwen.managed-agent.harness.token has no en description in ${DESCRIPTIONS}`,
      `qwen.managed-agent.harness.token has no zh description in ${DESCRIPTIONS}`,
    ].sort(),
  );
});

// 【補足】scanJavaPlaceholders(): 一時ディレクトリに Java ソースを置いて走査させる。
// - 各モジュールの src/main/java 配下の .java だけが対象（.txt や src/test は無視）。
// - qwen.managed-agent.* 以外（unrelated.setting）は無視。
// - 同じ設定が複数ファイルで同じデフォルトなら問題なし、違うデフォルトなら problems に載る。
// try/finally で、失敗しても一時ディレクトリを必ず削除する。
test('the Java sources give the placeholder settings and refuse two defaults', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qma-config-reference-'));
  try {
    const one = 'first/src/main/java/a';
    const two = 'second/src/main/java/a/b';
    await mkdir(path.join(root, one), { recursive: true });
    await mkdir(path.join(root, two), { recursive: true });
    await mkdir(path.join(root, 'second/src/test/java'), { recursive: true });
    await writeFile(
      path.join(root, one, 'One.java'),
      '@Scheduled(fixedDelayString = "${qwen.managed-agent.dispatch.scan-delay:1s}")\n' +
        '@Value("${qwen.managed-agent.other.flag:false}") boolean flag;\n' +
        '@Value("${unrelated.setting:1}") int unrelated;\n',
    );
    await writeFile(
      path.join(root, two, 'Two.java'),
      '@Scheduled(fixedDelayString = "${qwen.managed-agent.dispatch.scan-delay:1s}")\n' +
        '@Scheduled(fixedDelayString = "${qwen.managed-agent.relay.scan-delay:2s}")\n',
    );
    await writeFile(
      path.join(root, two, 'notes.txt'),
      '${qwen.managed-agent.ignored:1}',
    );
    // A test's placeholder is no setting of the server.
    // テストコード中のプレースホルダーはサーバーの設定ではない（対象外）。
    await writeFile(
      path.join(root, 'second/src/test/java/Fixture.java'),
      '@Value("${qwen.managed-agent.fixture.only:1}") int fixture;\n',
    );
    let scanned = await scanJavaPlaceholders(root);
    assert.deepEqual(scanned.problems, []);
    assert.deepEqual([...scanned.placeholders].sort(), [
      ['qwen.managed-agent.dispatch.scan-delay', '1s'],
      ['qwen.managed-agent.other.flag', 'false'],
      ['qwen.managed-agent.relay.scan-delay', '2s'],
    ]);
    await writeFile(
      path.join(root, two, 'Three.java'),
      '@Scheduled(fixedDelayString = "${qwen.managed-agent.relay.scan-delay:5s}")\n',
    );
    scanned = await scanJavaPlaceholders(root);
    assert.deepEqual(scanned.problems, [
      'qwen.managed-agent.relay.scan-delay has two defaults in the Java sources: 5s and 2s',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// 【補足】CLI としての結合テスト。一時ディレクトリを cwd にして実スクリプトを子プロセスで起動し、
// 終了コードと stdout/stderr を見る。流れ:
//   1. metadata.json が無い → 「先にサーバーをビルドせよ」で失敗（status 1）
//   2. metadata を置くが文書が無い → --check は「古い。mvn ... を実行せよ」で失敗
//   3. 引数なしで実行 → ページを書き出して成功。中身は buildReference() の結果と一致し、以後 --check は成功
//   4. zh ページを手で編集 → --check は zh-CN.md が古いとして失敗（手編集の上書き事故を CI で検出）
//   5. 説明が欠けた descriptions → 書き出しモードでも失敗する
test('--check fails on a stale page, and passes once the pages are written', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qma-config-reference-'));
  // 【補足】spawnSync は子プロセスの終了まで同期的に待つ。process.execPath は今動いている node 本体のパス。
  const run = (...args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: root,
      encoding: 'utf8',
    });
  try {
    for (const file of [METADATA, APPLICATION_YML, DESCRIPTIONS, PAGES.en]) {
      await mkdir(path.join(root, path.dirname(file)), { recursive: true });
    }
    const sources = path.join(root, JAVA_SOURCES, 'core/src/main/java/x');
    await mkdir(sources, { recursive: true });
    await writeFile(
      path.join(sources, 'Scan.java'),
      '@Scheduled(fixedDelayString = "${qwen.managed-agent.dispatch.scan-delay:1s}")\n',
    );
    await writeFile(path.join(root, APPLICATION_YML), YML);
    await writeFile(
      path.join(root, DESCRIPTIONS),
      JSON.stringify(described(ALL, TYPED)),
    );

    let result = run('--check');
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /cannot read .*spring-configuration-metadata\.json.*build the server first/,
    );

    await writeFile(
      path.join(root, METADATA),
      JSON.stringify(METADATA_FIXTURE),
    );
    result = run('--check');
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /docs\/users\/managed-agent-configuration-reference\.md and docs\/users\/managed-agent-configuration-reference\.zh-CN\.md are out of date; run: mvn /,
    );

    result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /Wrote docs\/users\/managed-agent-configuration-reference\.md/,
    );
    assert.equal(
      await readFile(path.join(root, PAGES.en), 'utf8'),
      reference().pages.en,
    );
    assert.equal(run('--check').status, 0);

    await writeFile(path.join(root, PAGES.zh), 'edited by hand\n');
    result = run('--check');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /zh-CN\.md is out of date/);

    const descriptions = described(ALL.slice(1), TYPED);
    await writeFile(
      path.join(root, DESCRIPTIONS),
      JSON.stringify(descriptions),
    );
    result = run();
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /qwen\.managed-agent\.agent-revision has no en description/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
