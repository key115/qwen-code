/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Agent の「リファレンス配布物」を作る
// scripts/package-managed-agent-reference.mjs と、配布物に同梱される初期設定スクリプト
// packages/managed-agent-server/distribution/bin/qwen-managed-agent-bootstrap.mjs のテスト。
// vitest ではなく Node.js 標準のテストランナー（node:test）と node:assert を使う
// （JUnit の @Test + assertEquals に相当）。
// 主な検証対象:
//   1. tar.gz の中身・チェックサム（SHA256SUMS）・manifest.json の互換性情報が正しいこと、
//      同じ入力から同じバイト列ができる（再現可能ビルド）こと
//   2. 起動スクリプト（bin/qwen-managed-agent-server, bin/qwen-managed-agent-admin）が
//      設定ファイルの有無に応じて正しい引数で java を呼ぶこと
//   3. 同梱ドキュメント間のリンクがアーカイブ内のファイル名に書き換わること
//   4. systemd ユニット・env テンプレート・bootstrap が生成する秘密情報ファイルの内容と権限
//   5. リリース用 GitHub Actions ワークフロー（release-managed-agent-reference.yml）の手順順序
// 一時ディレクトリに偽のリポジトリ（fixture）を作り、本物の Java ビルドなしで検証している。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  accountCanEnter,
  directoriesToEnter,
  generateSecrets,
  lookupServiceUser,
  renderApplicationYml,
  renderHarnessEnv,
  renderMysqlSetup,
  renderServerEnv,
} from '../../packages/managed-agent-server/distribution/bin/qwen-managed-agent-bootstrap.mjs';
import {
  ADMIN_COMMANDS,
  DOCUMENTATION,
  createReferenceDistribution,
  shippedDocumentLinks,
} from '../package-managed-agent-reference.mjs';

// 【補足】Java の完全修飾クラス名（例: com.example.Main）を、そのソースファイルの
// リポジトリ内パス（.../com/example/Main.java）に変換する。管理コマンドの main クラスが
// 実在するかの確認や、fixture に偽の Java ソースを置くために使う。
function mainSource(main) {
  return `packages/managed-agent-server/server/src/main/java/${main.replaceAll('.', '/')}.java`;
}

// 【補足】root 配下に「配布物を作るのに必要な最小限の偽リポジトリ」を作る。
// キーがリポジトリ相対パス、値がファイル内容。本物の JAR やドキュメントの代わりに
// 短い文字列を置き、createReferenceDistribution() が読み取る値（バージョン番号、
// プロトコルバージョン、Flyway マイグレーション番号、安全なデフォルト値など）だけを
// 現実と同じ形式で用意している。
//   - pom.xml: サーバーのバージョン 0.4.0-alpha と Java 21
//   - V1__baseline.sql / V9__latest.java: DB スキーマの最小・最新マイグレーション番号（1 と 9）
//   - application.yml / hosted-harness-contract.ts: 公開 Shell 無効・v2 プロファイル有効という
//     安全側のデフォルト（配布スクリプトがこれを検査する）
// 最後に ADMIN_COMMANDS の各 main クラスについて、main メソッドを持つ偽 Java ソースも置く。
async function fixture(root) {
  const files = {
    'package.json': JSON.stringify({
      version: '1.2.3',
      engines: { node: '>=22.0.0' },
    }),
    LICENSE: 'license\n',
    'packages/managed-agent-server/pom.xml': `
      <artifactId>qwen-managed-agent-parent</artifactId>
      <version>0.4.0-alpha</version>
      <java.version>21</java.version>
    `,
    'packages/managed-agent-server/server/target/qwen-managed-agent-server-0.4.0-alpha-exec.jar':
      'server',
    'packages/managed-agent-server/server/src/main/resources/application.yml':
      "workspace-shell-enabled: '${QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED:false}'\n",
    'packages/managed-agent-server/distribution/config/application.example.yml':
      'template\n',
    'packages/managed-agent-server/distribution/systemd/qwen-managed-agent-server.service':
      '[Service]\nKillMode=process\n',
    'packages/managed-agent-server/distribution/systemd/qwen-hosted-harness.service':
      'ExecStart=qwen serve --profile hosted-harness --no-web\n',
    'packages/managed-agent-server/distribution/systemd/harness.env.example':
      'QWEN_SERVER_TOKEN=\n',
    'packages/managed-agent-server/distribution/systemd/server.env.example':
      'SPRING_DATASOURCE_URL=\n',
    'packages/managed-agent-server/distribution/systemd/README.md': 'systemd\n',
    'packages/managed-agent-server/distribution/systemd/README.zh-CN.md':
      'systemd zh\n',
    'packages/managed-agent-server/distribution/bin/qwen-managed-agent-bootstrap':
      '#!/usr/bin/env sh\n',
    'packages/managed-agent-server/distribution/bin/qwen-managed-agent-bootstrap.mjs':
      'export {};\n',
    'packages/managed-agent-server/distribution/bin/qwen-managed-agent-upgrade':
      '#!/usr/bin/env sh\nupgrade\n',
    'packages/managed-agent-server/distribution/bin/qwen-managed-agent-upgrade.mjs':
      'export {};\n',
    'packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json':
      JSON.stringify({ info: { version: '1.46.0' } }),
    'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__baseline.sql':
      'select 1;',
    'packages/managed-agent-server/src/main/java/db/migration/V9__latest.java':
      'class Latest {}',
    'packages/sdk-typescript/src/daemon/capabilities.ts':
      "export const SERVE_PROTOCOL_VERSION = 'v1' as const;\n",
    'packages/cli/src/serve/managed-runtime-broker-client.ts':
      'export const MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION = 2 as const;\n',
    'packages/cli/src/serve/hosted-harness-contract.ts':
      "const profiles = (\n  process.env[HOSTED_LIFECYCLE_V2_PROFILES_ENV] ??\n  'hosted-workspace-files/1,hosted-workspace-shell/1'\n).split(',');\n",
    'docs/users/managed-agent-reference-deployment.md': 'deploy\n',
    'docs/users/managed-agent-reference-deployment.zh-CN.md': '部署\n',
    'docs/users/hosted-workspace-recovery.md': 'recover\n',
    'docs/users/hosted-workspace-recovery.zh-CN.md': '恢复\n',
    'docs/users/managed-agent-configuration-reference.md':
      '[中文](managed-agent-configuration-reference.zh-CN.md) [guide](managed-agent-reference-deployment.md#upgrade) [site](https://example.com/a.md) [design](../design/x.md)\n',
    'docs/users/managed-agent-configuration-reference.zh-CN.md': '配置\n',
    'packages/managed-agent-server/README.md':
      'server reference, [configuration](../../docs/users/managed-agent-configuration-reference.md)\n',
  };
  for (const [, main] of ADMIN_COMMANDS) {
    files[mainSource(main)] =
      'class Main { public static void main(String[] args) {} }\n';
  }
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
}

// 【補足】配布物作成の基本ケース。次を順に確認する:
//   1. manifest.json にソースのコミット、互換性情報（Qwen Code 本体・serve プロトコル・
//      Broker プロトコル・DB スキーマ範囲）、安全なデフォルト値が入っている
//   2. tar.gz を展開すると、中の SHA256SUMS で各ファイルを検証できる（sha256sum --check）
//   3. 起動スクリプト・設定例・systemd ユニット・bootstrap/upgrade スクリプトが正しく入り、
//      upgrade は実行権限 0755 を持つ
//   4. 同梱ドキュメントのリンクがアーカイブ内の名前に書き換わっている
//   5. 同じ入力で 2 回作ったアーカイブがバイト単位で一致する（再現可能ビルド）
// 利用者がダウンロードした配布物を「独立して」検証できることが目的。
test('packages an independently verifiable reference distribution', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'qwen-reference-'));
  try {
    const root = path.join(temporary, 'repo');
    const output = path.join(temporary, 'release');
    const secondOutput = path.join(temporary, 'release-second');
    const extracted = path.join(temporary, 'extracted');
    await fixture(root);

    const result = await createReferenceDistribution({
      repoRoot: root,
      outputDirectory: output,
      version: '0.1.0-alpha.1',
      sourceRevision: 'a'.repeat(40),
    });

    assert.equal(result.manifest.source.revision, 'a'.repeat(40));
    assert.equal(result.manifest.compatibility.qwenCodeVersion, '1.2.3');
    assert.equal(result.manifest.compatibility.serveProtocolVersion, 'v1');
    assert.equal(
      result.manifest.compatibility.managedRuntimeBrokerProtocolVersion,
      2,
    );
    assert.deepEqual(result.manifest.compatibility.databaseSchema, {
      migrationTool: 'Flyway',
      minimumMigrationVersion: '1',
      latestMigrationVersion: '9',
    });
    assert.deepEqual(
      result.manifest.components.map(({ name }) => name),
      ['qwen-managed-agent-server'],
    );
    assert.deepEqual(result.manifest.defaults, {
      publicShellEnabled: false,
      v2CapabilityAdvertisementEnabled: true,
    });

    await mkdir(extracted);
    execFileSync('tar', ['-xzf', result.archive, '-C', extracted]);
    const bundle = path.join(
      extracted,
      'qwen-managed-agent-reference-0.1.0-alpha.1',
    );
    execFileSync('sha256sum', ['--check', 'SHA256SUMS'], {
      cwd: bundle,
      stdio: 'pipe',
    });
    const launcher = await readFile(
      path.join(bundle, 'bin/qwen-managed-agent-server'),
      'utf8',
    );
    assert.match(launcher, /lib\/qwen-managed-agent-server-0\.4\.0-alpha\.jar/);
    assert.match(launcher, /config\/application\.yml/);
    assert.match(launcher, /SPRING_CONFIG_ADDITIONAL_LOCATION/);
    assert.doesNotMatch(launcher, /set --/);
    assert.equal(
      await readFile(
        path.join(bundle, 'config/application.example.yml'),
        'utf8',
      ),
      'template\n',
    );
    assert.equal(
      await readFile(
        path.join(bundle, 'systemd/qwen-managed-agent-server.service'),
        'utf8',
      ),
      '[Service]\nKillMode=process\n',
    );
    assert.match(
      await readFile(
        path.join(bundle, 'systemd/qwen-hosted-harness.service'),
        'utf8',
      ),
      /--profile hosted-harness/,
    );
    assert.equal(
      await readFile(
        path.join(bundle, 'bin/qwen-managed-agent-bootstrap'),
        'utf8',
      ),
      '#!/usr/bin/env sh\n',
    );
    const upgrade = path.join(bundle, 'bin/qwen-managed-agent-upgrade');
    assert.equal(
      await readFile(upgrade, 'utf8'),
      '#!/usr/bin/env sh\nupgrade\n',
    );
    assert.equal((await stat(upgrade)).mode & 0o777, 0o755);
    // Links to the other shipped documents name them as the archive does.
    // 同梱される他のドキュメントへのリンクは、アーカイブ内でのファイル名で指していること。
    // 【補足】リポジトリでは docs/users/managed-agent-configuration-reference.md だが、
    // アーカイブでは docs/configuration.md になるため、リンク先も書き換える必要がある。
    // 外部 URL や同梱されないファイル（../design/x.md）へのリンクはそのまま残る。
    for (const [page, contents] of [
      [
        'docs/configuration.md',
        '[中文](configuration.zh-CN.md) [guide](deployment.md#upgrade) [site](https://example.com/a.md) [design](../design/x.md)\n',
      ],
      ['docs/configuration.zh-CN.md', '配置\n'],
      [
        'docs/server-reference.md',
        'server reference, [configuration](configuration.md)\n',
      ],
    ]) {
      assert.equal(await readFile(path.join(bundle, page), 'utf8'), contents);
    }
    assert.equal(
      result.manifest.documentation.configuration,
      'docs/configuration.md',
    );
    assert.equal(
      result.manifest.documentation.configurationChinese,
      'docs/configuration.zh-CN.md',
    );
    for (const module of [
      'qwen-managed-agent-bootstrap.mjs',
      'qwen-managed-agent-upgrade.mjs',
    ]) {
      assert.equal(
        await readFile(path.join(bundle, 'bin', module), 'utf8'),
        'export {};\n',
      );
    }
    execFileSync('sha256sum', ['--check', 'SHA256SUMS.txt'], {
      cwd: output,
      stdio: 'pipe',
    });

    // 【補足】同じ入力で 2 回目を作り、アーカイブのバイト列が完全一致することを確認する。
    // タイムスタンプや所有者が混入すると一致しなくなる（再現可能ビルドの検証）。
    const second = await createReferenceDistribution({
      repoRoot: root,
      outputDirectory: secondOutput,
      version: '0.1.0-alpha.1',
      sourceRevision: 'a'.repeat(40),
    });
    assert.deepEqual(
      await readFile(second.archive),
      await readFile(result.archive),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】起動スクリプトの挙動を、本物の Java の代わりに「受け取った環境変数と引数を
// 表示するだけの偽 java」（fakeBin/java）を PATH の先頭に置いて検証する（モックの意図:
// JVM を起動せずにシェルスクリプトが組み立てたコマンドラインだけを観察するため）。
//   1. config/application.yml が無い → SPRING_CONFIG_ADDITIONAL_LOCATION は空
//   2. ある → file:<パス> が設定される（引数ではなく環境変数で渡す）
//   3. 運用者が自分で環境変数を設定済みなら、それを上書きしない
//   4. bin/qwen-managed-agent-admin <コマンド> は、同じサーバー JAR を Spring Boot の
//      PropertiesLauncher 経由で起動し、-Dloader.main で main クラスを切り替える
//   5. 引数なしならヘルプを表示（Java は起動しない）、未知のコマンドは終了コード 2
test('launchers load the distribution config only when it exists', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'qwen-reference-'));
  try {
    const root = path.join(temporary, 'repo');
    const output = path.join(temporary, 'release');
    const extracted = path.join(temporary, 'extracted');
    const fakeBin = path.join(temporary, 'bin');
    await fixture(root);
    const result = await createReferenceDistribution({
      repoRoot: root,
      outputDirectory: output,
      version: '0.1.0-alpha.1',
      sourceRevision: 'a'.repeat(40),
    });
    await mkdir(extracted);
    execFileSync('tar', ['-xzf', result.archive, '-C', extracted]);
    const bundle = path.join(
      extracted,
      'qwen-managed-agent-reference-0.1.0-alpha.1',
    );

    await mkdir(fakeBin);
    const java = path.join(fakeBin, 'java');
    await writeFile(
      java,
      '#!/bin/sh\nprintf "ENV=%s\\n" "${SPRING_CONFIG_ADDITIONAL_LOCATION:-}"\n' +
        'printf "ARG=%s\\n" "$@"\n',
    );
    await chmod(java, 0o755);
    const baseEnv = { ...process.env };
    delete baseEnv.SPRING_CONFIG_ADDITIONAL_LOCATION;
    const env = { ...baseEnv, PATH: `${fakeBin}:${process.env.PATH}` };
    const launcherPath = path.join(bundle, 'bin/qwen-managed-agent-server');
    const run = (script, args, overrides = {}) =>
      execFileSync('sh', [script, ...args], {
        env: { ...env, ...overrides },
        encoding: 'utf8',
      });

    const withoutConfig = run(launcherPath, ['--spring.profiles.active=test']);
    assert.ok(withoutConfig.includes('ENV=\n'));
    assert.ok(withoutConfig.includes('ARG=--spring.profiles.active=test'));
    assert.ok(
      !withoutConfig.includes('ARG=--spring.config.additional-location'),
    );

    const config = path.join(bundle, 'config/application.yml');
    await writeFile(config, 'qwen: {}\n');
    const withConfig = run(launcherPath, ['--spring.profiles.active=test']);
    assert.ok(withConfig.includes(`ENV=file:${config}`));
    assert.ok(withConfig.includes('ARG=--spring.profiles.active=test'));
    assert.ok(!withConfig.includes('ARG=--spring.config.additional-location'));

    const operator = run(launcherPath, [], {
      SPRING_CONFIG_ADDITIONAL_LOCATION: '/tmp/operator.yml',
    });
    assert.ok(operator.includes('ENV=/tmp/operator.yml'));

    // One server jar runs every maintenance entry point.
    // 1 つのサーバー JAR で、すべてのメンテナンス用エントリーポイントを実行する。
    // 【補足】コマンドごとに別 JAR を同梱せず、-Dloader.main=<クラス名> で起動クラスを選ぶ。
    const admin = path.join(bundle, 'bin/qwen-managed-agent-admin');
    const registration = run(admin, [
      'storage-registration',
      'inspect',
      't',
      's',
    ]);
    assert.ok(registration.includes(`ENV=file:${config}`));
    assert.deepEqual(
      registration.split('\n').filter((line) => line.startsWith('ARG=')),
      [
        'ARG=-Dloader.main=com.alibaba.qwen.code.managedagent.maintenance.WorkspaceStorageRegistrationMain',
        'ARG=-cp',
        `ARG=${bundle}/lib/qwen-managed-agent-server-0.4.0-alpha.jar`,
        'ARG=org.springframework.boot.loader.launch.PropertiesLauncher',
        'ARG=inspect',
        'ARG=t',
        'ARG=s',
      ],
    );
    for (const [name, main] of ADMIN_COMMANDS) {
      assert.ok(
        run(admin, [name]).includes(`ARG=-Dloader.main=${main}\n`),
        name,
      );
    }
    const help = run(admin, []);
    for (const [name, , summary] of ADMIN_COMMANDS) {
      assert.match(
        help,
        new RegExp(`^  ${name} +${summary.replace('.', '\\.')}$`, 'm'),
      );
    }
    assert.ok(!help.includes('ARG='), 'help runs no Java');
    assert.throws(
      () => run(admin, ['no-such-command'], {}),
      (error) =>
        error.status === 2 &&
        String(error.stderr).includes('unknown command: no-such-command'),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】ADMIN_COMMANDS に登録された main クラスが、(1) main メソッドを持たない、
// (2) ソースファイル自体が無い、のどちらでも配布物の作成を失敗させることを確認する。
// Java 側でクラスを削除・改名したのに管理コマンドの一覧を直し忘れると、
// 実行時まで気付けない壊れた管理コマンドを出荷してしまうため。
test('refuses an admin command whose entry point is gone', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'qwen-reference-'));
  try {
    const root = path.join(temporary, 'repo');
    await fixture(root);
    const [name, main] = ADMIN_COMMANDS[0];
    const source = path.join(root, mainSource(main));
    await writeFile(source, 'class Main {}\n');
    const build = () =>
      createReferenceDistribution({
        repoRoot: root,
        outputDirectory: path.join(temporary, 'release'),
        version: '0.1.0-alpha.1',
        sourceRevision: 'a'.repeat(40),
      });
    await assert.rejects(
      build,
      new RegExp(`${name}: ${main} has no main method`),
    );
    await rm(source);
    await assert.rejects(
      build,
      new RegExp(`${name} names a missing class ${main}`),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】shippedDocumentLinks()（Markdown リンクの書き換え関数）の単体テスト。
// documentation は「リポジトリ内パス → アーカイブ内パス」の対応表。
// 相対リンクをリポジトリ上で解決し、同梱対象ならアーカイブ内の相対パスに書き換える。
// 例: docs/users/guide.md 内の (guide.zh-CN.md#top) → (deployment.zh-CN.md#top)
test('a shipped document links to another by its name in the archive', () => {
  const documentation = [
    ['docs/users/guide.md', 'docs/deployment.md'],
    ['docs/users/guide.zh-CN.md', 'docs/deployment.zh-CN.md'],
    ['packages/server/README.md', 'docs/server-reference.md'],
    ['LICENSE', 'LICENSE'],
  ];
  const links = (text, source) =>
    shippedDocumentLinks(text, source, documentation);
  assert.equal(
    links(
      '[中文](guide.zh-CN.md#top) and [it](./guide.zh-CN.md) [server](../../packages/server/README.md)',
      'docs/users/guide.md',
    ),
    '[中文](deployment.zh-CN.md#top) and [it](deployment.zh-CN.md) [server](server-reference.md)',
  );
  assert.equal(
    links(
      '[guide](../../docs/users/guide.md#upgrade)',
      'packages/server/README.md',
    ),
    '[guide](deployment.md#upgrade)',
  );
  // LICENSE ships too, one level up from the documents.
  // LICENSE も同梱され、ドキュメント（docs/）から見て 1 つ上の階層に置かれる。
  assert.equal(
    links('[license](../../LICENSE)', 'packages/server/README.md'),
    '[license](../LICENSE)',
  );
  // An unshipped file, a URL, an anchor and an absolute path stay as
  // written, even an absolute path that would join to a shipped one.
  // 同梱されないファイル、URL、ページ内アンカー、絶対パスへのリンクは書いたまま残す。
  // 絶対パスを結合すると偶然同梱ファイルを指してしまう場合でも書き換えない。
  const kept =
    '[notes](notes/unshipped.md) [web](https://example.com/guide.zh-CN.md) [here](#top) [root](/guide.zh-CN.md)';
  assert.equal(links(kept, 'docs/users/guide.md'), kept);
});

// 【補足】こちらは偽データではなく、リポジトリにある本物のドキュメント（DOCUMENTATION の
// 一覧）に対して書き換えを実行する統合的なテスト。各 Markdown について:
//   1. 書き換え前後でリンクの数が変わらない
//   2. 同梱先を指していたリンクは、書き換え後にアーカイブ内で同じファイルへ解決される
//   3. リポジトリ内の長いファイル名（managed-agent-configuration-reference 等）が残っていない
// ドキュメント側に新しいリンクを足したとき、配布物の中でリンク切れになるのを防ぐ。
test('the shipped documents reach each other by their archive names', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const shipped = new Map(DOCUMENTATION);
  const pattern = /\]\(([^()\s#]+)(#[^()\s]*)?\)/g;
  const rewritten = {};
  for (const [source, destination] of DOCUMENTATION) {
    if (!source.endsWith('.md')) {
      continue;
    }
    const text = await readFile(path.join(root, source), 'utf8');
    const after = shippedDocumentLinks(text, source);
    rewritten[destination] = after;
    const before = [...text.matchAll(pattern)];
    const now = [...after.matchAll(pattern)];
    assert.equal(now.length, before.length, destination);
    before.forEach(([, target], index) => {
      const named = shipped.get(
        path.posix.normalize(
          path.posix.join(path.posix.dirname(source), target),
        ),
      );
      if (named !== undefined) {
        const resolved = path.posix.join(
          path.posix.dirname(destination),
          now[index][1],
        );
        assert.equal(resolved, named, `${destination}: ${target}`);
      }
    });
    assert.doesNotMatch(
      after,
      /\]\([^)]*(managed-agent-configuration-reference|managed-agent-reference-deployment)/,
      destination,
    );
  }
  assert.match(
    rewritten['docs/configuration.md'],
    /\]\(configuration\.zh-CN\.md\)/,
  );
  assert.match(rewritten['docs/configuration.md'], /\]\(deployment\.md\)/);
  assert.match(
    rewritten['docs/configuration.zh-CN.md'],
    /\]\(deployment\.zh-CN\.md\)/,
  );
  assert.match(rewritten['docs/deployment.md'], /\]\(configuration\.md\)/);
  assert.match(
    rewritten['docs/deployment.zh-CN.md'],
    /\]\(configuration\.zh-CN\.md\)/,
  );
  assert.match(
    rewritten['docs/server-reference.md'],
    /\]\(configuration\.md\)/,
  );
});

// 【補足】本物の Java ソースに対する双方向チェック:
//   - ADMIN_COMMANDS の各コマンド名がケバブケースで重複せず、main メソッドを持つクラスを指す
//   - 逆に、サーバーのソース内で main メソッドを持つクラス（サーバー本体を除く）は
//     すべて ADMIN_COMMANDS に登録されている
// 新しいメンテナンス用 main クラスを追加したのに管理コマンドを足し忘れるのを防ぐ。
test('maps every admin command to an entry point in the server', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const names = ADMIN_COMMANDS.map(([name]) => name);
  assert.equal(new Set(names).size, names.length);
  for (const [name, main] of ADMIN_COMMANDS) {
    assert.match(name, /^[a-z]+(-[a-z]+)*$/);
    assert.match(
      await readFile(path.join(root, mainSource(main)), 'utf8'),
      /public static void main\(String/,
      name,
    );
  }
  // And the other way: a new entry point needs a command too. The server
  // application is the one main the admin launcher does not run.
  // 逆方向の確認: 新しいエントリーポイントにはコマンドも必要。サーバーアプリケーション本体
  // （ManagedAgentServerApplication）だけは、管理ランチャーが実行しない唯一の main である。
  const sources = path.join(
    root,
    'packages/managed-agent-server/server/src/main/java',
  );
  const mains = [];
  for (const file of await readdir(sources, { recursive: true })) {
    if (
      file.endsWith('.java') &&
      /public static void main\(String/.test(
        await readFile(path.join(sources, file), 'utf8'),
      )
    ) {
      mains.push(file.slice(0, -'.java'.length).replaceAll(path.sep, '.'));
    }
  }
  assert.deepEqual(
    mains
      .filter(
        (main) =>
          main !==
          'com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication',
      )
      .sort(),
    ADMIN_COMMANDS.map(([, main]) => main).sort(),
  );
});

// 【補足】リポジトリにある本物の systemd ユニットファイルの内容を検証する。
// KillMode は「サービス停止時にどのプロセスへシグナルを送るか」の設定:
//   - サーバー（JVM）: process … メインプロセスだけに SIGTERM
//   - Harness（qwen serve）: mixed … メインに SIGTERM、残った子プロセスには SIGKILL
// ほかに、状態ディレクトリ・環境変数ファイル・起動コマンドのパス、秘密情報（Broker トークン）を
// コマンドライン引数に載せていないこと（ps で他ユーザーから見えるため）、タブ文字や
// 末尾改行の有無といった書式も確認する。
test('ships systemd units with the documented kill modes', async () => {
  const directory = new URL(
    '../../packages/managed-agent-server/distribution/systemd/',
    import.meta.url,
  );
  const server = await readFile(
    new URL('qwen-managed-agent-server.service', directory),
    'utf8',
  );
  const harness = await readFile(
    new URL('qwen-hosted-harness.service', directory),
    'utf8',
  );

  assert.match(server, /^KillMode=process$/m);
  // A JVM stopped by SIGTERM exits 143; without this the stopped unit fails.
  // SIGTERM で停止した JVM は終了コード 143（128 + シグナル番号 15）で終わる。この設定が
  // ないと、正常に停止しただけのユニットが systemd 上で「failed」扱いになる。
  assert.match(server, /^SuccessExitStatus=143$/m);
  assert.match(server, /^StateDirectory=qwen-managed-agent$/m);
  assert.match(
    server,
    /^EnvironmentFile=\/etc\/qwen-managed-agent\/server\.env$/m,
  );
  assert.match(
    server,
    /^ExecStart=\/opt\/qwen-managed-agent\/bin\/qwen-managed-agent-server$/m,
  );
  assert.match(harness, /^KillMode=mixed$/m);
  assert.match(harness, /^StateDirectory=qwen-managed-agent$/m);
  assert.match(harness, /--profile hosted-harness/);
  assert.match(harness, /--no-web/);
  // The Broker token reaches the Harness through harness.env, never argv.
  // Broker のトークンは harness.env（環境変数ファイル）経由で Harness に渡し、
  // コマンドライン引数（argv）には決して載せない。
  assert.doesNotMatch(harness, /BROKER/);
  assert.match(
    harness,
    /^EnvironmentFile=\/etc\/qwen-managed-agent\/harness\.env$/m,
  );
  assert.match(
    harness,
    /^ExecStart=\/usr\/local\/bin\/qwen serve --profile hosted-harness --hostname 127\.0\.0\.1 --port 4170 --no-web$/m,
  );
  assert.ok(server.endsWith('\n'));
  assert.ok(harness.endsWith('\n'));
  assert.doesNotMatch(server, /\t/);
  assert.doesNotMatch(harness, /\t/);
});

// 【補足】bootstrap が生成する秘密情報と、それを書き込む各ファイルの内容を検証する。
//   - generateSecrets(): 共有トークン、能力ダイジェスト（sha256:...）、Broker トークン、
//     DB パスワード、32 バイトの資格情報暗号鍵（base64）を作る
//   - renderHarnessEnv(): Harness 用 harness.env（トークン類をここだけに書く）
//   - renderServerEnv(): サーバー用 server.env（トークンは書かず harness.env のパスを指す。
//     DB パスワードと、指定時のみサービスユーザー名を書く）
//   - renderApplicationYml(): 鍵 ID を含む Spring の設定
// 秘密情報の写しを 1 か所（harness.env）に限定し、両者の値の食い違いを防ぐのが設計意図。
test('bootstrap renders matching credentials and a 32-byte key', () => {
  const secrets = generateSecrets('reference-test');
  assert.match(secrets.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(Buffer.from(secrets.credentialKey, 'base64').length, 32);
  const harness = renderHarnessEnv(secrets);
  assert.ok(harness.includes(secrets.token));
  // The control plane refuses a `;` comment, which a shell stops reading the file at.
  // コントロールプレーン（Java サーバー）は `;` で始まるコメント行を拒否する。シェルで
  // このファイルを読み込む（source する）と `;` の行で読み込みが止まってしまうため。
  assert.doesNotMatch(harness, /^\s*;/m);
  assert.ok(
    harness
      .split('\n')
      .includes(`QWEN_MANAGED_RUNTIME_BROKER_TOKEN=${secrets.brokerToken}`),
  );
  assert.match(
    harness,
    /^QWEN_MANAGED_RUNTIME_BROKER_URL=http:\/\/127\.0\.0\.1:8080$/m,
  );
  const paths = {
    databasePassword: secrets.databasePassword,
    applicationConfigPath: '/tmp/application.yml',
    harnessEnvPath: '/tmp/harness.env',
  };
  const server = renderServerEnv(paths);
  assertReadsHarnessCredentials(server, secrets, '/tmp/harness.env');
  assertDerivesSessionStoreWiring(server);
  assert.ok(
    server
      .split('\n')
      .includes(`SPRING_DATASOURCE_PASSWORD=${secrets.databasePassword}`),
  );
  assert.doesNotMatch(server, /SERVICE_USER/);
  assert.match(
    renderServerEnv({ ...paths, serviceUser: 'qwen-managed-agent' }),
    /^QWEN_MANAGED_AGENT_SERVICE_USER=qwen-managed-agent$/m,
  );
  assert.match(
    renderApplicationYml(secrets),
    /credential-key-id: 'reference-test'/,
  );
});

// 【補足】renderMysqlSetup() が出力する SQL を 1 文ずつ厳密に比較する（`--` コメント行は除外）。
// DB 作成、localhost と 127.0.0.1 の両方からのユーザー作成・権限付与（MySQL では
// 接続元ホストごとに別ユーザー扱いのため）、performance_schema の参照権限を含む。
// パスワードは 16 進 64 文字で、SQL の引用符を壊す文字を含まないことも確認している。
test('bootstrap writes the MySQL setup for the generated password', () => {
  const secrets = generateSecrets();
  assert.match(secrets.databasePassword, /^[0-9a-f]{64}$/);
  const sql = renderMysqlSetup(secrets);
  const statements = sql.split('\n').filter((line) => !line.startsWith('--'));
  assert.deepEqual(statements, [
    'CREATE DATABASE qwen_managed_agent CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
    `CREATE USER 'qwen'@'localhost' IDENTIFIED BY '${secrets.databasePassword}';`,
    `CREATE USER 'qwen'@'127.0.0.1' IDENTIFIED BY '${secrets.databasePassword}';`,
    "GRANT ALL ON qwen_managed_agent.* TO 'qwen'@'localhost';",
    "GRANT ALL ON qwen_managed_agent.* TO 'qwen'@'127.0.0.1';",
    "GRANT SELECT ON performance_schema.user_variables_by_thread TO 'qwen'@'localhost';",
    "GRANT SELECT ON performance_schema.user_variables_by_thread TO 'qwen'@'127.0.0.1';",
    '',
  ]);
});

// 【補足】lookupServiceUser() の検証。ファイルの所有者を変更する前に、サービス用アカウントの
// uid/gid/所属グループを `id` コマンド相当で取得する。lookup を偽関数に差し替える
// （モックの意図: 実際の OS ユーザーに依存せずに検証するため）。
//   - 正常: uid/gid/groups を返す
//   - 不正な名前（空、大文字、- 始まり、空白、; を含む、33 文字以上）→ エラー
//   - root 以外（uid 1000）で実行 → 「root で実行せよ」エラー
//   - 存在しないユーザー → エラー
test('bootstrap resolves the service account before changing owners', () => {
  const ids = { '-u': [990], '-g': [985], '-G': [985, 4] };
  const lookup = (flag) => ids[flag];
  assert.deepEqual(
    lookupServiceUser('qwen-managed-agent', { lookup, uid: 0 }),
    { uid: 990, gid: 985, groups: [985, 4] },
  );
  // The name is written unquoted into server.env.
  // ユーザー名は server.env に引用符なしで書き込まれるため、安全な文字だけを許可する。
  for (const name of ['', 'Qwen', '-x', 'a b', 'a;b', 'x'.repeat(33)]) {
    assert.match(
      lookupServiceUser(name, { lookup, uid: 0 }).error,
      /must be a user name/,
    );
  }
  assert.match(
    lookupServiceUser('qwen-managed-agent', { lookup, uid: 1000 }).error,
    /run the bootstrap as root/,
  );
  assert.match(
    lookupServiceUser('missing', {
      lookup: () => {
        throw new Error('no such user');
      },
      uid: 0,
    }).error,
    /User missing does not exist/,
  );
});

// 【補足】accountCanEnter() は「そのアカウントがディレクトリに入れる（x 権限がある）か」を
// Linux カーネルと同じ規則で判定する。カーネルは所有者 → グループ → その他の順に
// 「最初に該当した 1 つ」のビットだけを見る（権限の和集合ではない）。
// 例: mode 0o055 で所有者本人なら、グループ/その他に x があっても所有者ビット 0 で入れない。
// 生成した秘密情報ファイルのディレクトリにサービスアカウントが到達できるかの事前確認に使う。
test('bootstrap checks directory entry the way the kernel does', () => {
  const account = { uid: 990, gid: 985, groups: [985, 4] };
  // The owner bits alone apply to the owner, even when others may enter.
  // 所有者には所有者ビットだけが適用される。たとえ「その他」が入れる設定であっても同じ。
  assert.equal(
    accountCanEnter({ uid: 990, gid: 0, mode: 0o055 }, account),
    false,
  );
  assert.equal(
    accountCanEnter({ uid: 990, gid: 0, mode: 0o700 }, account),
    true,
  );
  assert.equal(accountCanEnter({ uid: 0, gid: 4, mode: 0o750 }, account), true);
  assert.equal(
    accountCanEnter({ uid: 0, gid: 4, mode: 0o705 }, account),
    false,
  );
  assert.equal(accountCanEnter({ uid: 0, gid: 0, mode: 0o755 }, account), true);
  assert.equal(
    accountCanEnter({ uid: 0, gid: 0, mode: 0o750 }, account),
    false,
  );
});

// 【補足】directoriesToEnter() は、指定パスに到達するまでに通過する全ディレクトリを列挙する。
// シンボリックリンクがあれば（絶対・相対どちらも）リンク先をたどり、リンク先にしか現れない
// ディレクトリも含める。権限チェックの漏れを防ぐため。
// 循環リンク（loop-a → loop-b → loop-a）は「Too many symbolic links」で拒否されることも確認。
// mkdtemp の結果を realpath() するのは、macOS の /tmp 自体がシンボリックリンクであり、
// 期待値のパスとずれないようにするため。
test('bootstrap follows symbolic links to the directories the account enters', async () => {
  const temporary = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'qwen-bootstrap-links-')),
  );
  try {
    const target = path.join(temporary, 'private', 'config');
    await mkdir(target, { recursive: true });
    await mkdir(path.join(temporary, 'etc'));
    const absolute = path.join(temporary, 'etc', 'qwen-managed-agent');
    await symlink(target, absolute);
    const relative = path.join(temporary, 'etc', 'relative');
    await symlink(path.join('..', 'private', 'config'), relative);
    for (const link of [absolute, relative]) {
      const entered = await directoriesToEnter(link);
      // The directory holding the link, and one that only the target names.
      // リンクを置いたディレクトリ（etc）と、リンク先のパスにしか現れないディレクトリ（private）の
      // 両方が含まれること。
      assert.ok(entered.includes(path.join(temporary, 'etc')), link);
      assert.ok(entered.includes(path.join(temporary, 'private')), link);
      assert.equal(entered.at(-1), target, link);
    }
    await symlink('loop-b', path.join(temporary, 'loop-a'));
    await symlink('loop-a', path.join(temporary, 'loop-b'));
    await assert.rejects(
      directoriesToEnter(path.join(temporary, 'loop-a')),
      /Too many symbolic links/,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】bootstrap スクリプトを子プロセスとして実際に実行する E2E 的なテスト。
//   1. 4 つのファイル（harness.env / server.env / application.yml / mysql-setup.sql）を作り、
//      各ファイル間で同じ秘密情報が一貫して使われている
//   2. すべてのファイルの権限が 0600（所有者のみ読み書き可）
//   3. 標準出力に秘密情報を一切表示しない（ログや端末履歴への漏えい防止）
//   4. 既存ファイルがあると終了コード 1 で失敗し、--force を付けると上書きできる
test('bootstrap writes private files without printing secrets', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'qwen-bootstrap-'));
  try {
    const directory = path.join(temporary, 'config');
    const script = fileURLToPath(
      new URL(
        '../../packages/managed-agent-server/distribution/bin/' +
          'qwen-managed-agent-bootstrap.mjs',
        import.meta.url,
      ),
    );
    const output = execFileSync(
      process.execPath,
      [script, '--directory', directory],
      { encoding: 'utf8' },
    );
    const harness = await readFile(path.join(directory, 'harness.env'), 'utf8');
    const server = await readFile(path.join(directory, 'server.env'), 'utf8');
    const application = await readFile(
      path.join(directory, 'application.yml'),
      'utf8',
    );
    const token = harness.match(/^QWEN_SERVER_TOKEN=([0-9a-f]{64})$/m)[1];
    const digest = harness.match(
      /^QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST=(sha256:[0-9a-f]{64})$/m,
    )[1];
    const brokerToken = harness.match(
      /^QWEN_MANAGED_RUNTIME_BROKER_TOKEN=([0-9a-f]{64})$/m,
    )[1];
    assertReadsHarnessCredentials(
      server,
      { token, digest, brokerToken },
      path.join(directory, 'harness.env'),
    );
    assert.match(application, /credential-key: '[A-Za-z0-9+/=]{44}'/);
    const sql = await readFile(path.join(directory, 'mysql-setup.sql'), 'utf8');
    const password = server.match(
      /^SPRING_DATASOURCE_PASSWORD=([0-9a-f]{64})$/m,
    )[1];
    assert.ok(sql.includes(`IDENTIFIED BY '${password}';`));
    for (const name of [
      'harness.env',
      'server.env',
      'application.yml',
      'mysql-setup.sql',
    ]) {
      assert.equal(
        (await stat(path.join(directory, name))).mode & 0o777,
        0o600,
      );
    }
    for (const secret of [token, digest, brokerToken, password]) {
      assert.ok(!output.includes(secret));
    }
    assert.throws(
      () =>
        execFileSync(process.execPath, [script, '--directory', directory], {
          stdio: 'pipe',
        }),
      (error) => error.status === 1,
    );
    execFileSync(
      process.execPath,
      [script, '--directory', directory, '--force'],
      { encoding: 'utf8' },
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】--service-user を指定したときの所有者・権限の割り当てを検証する。chown には root 権限が
// 要るため、root 以外の実行ではスキップする（skip オプション。process.getuid?.() の `?.` は
// Windows のように getuid が無い環境で undefined を返すためのオプショナルチェーン）。
// 期待値（owners）: ディレクトリは root:グループ 0750、Harness/アプリが読むファイルは
// サービスユーザー所有 0600、server.env は root 所有でグループ読み取り可 0640、
// mysql-setup.sql は root のみ 0600。
// また、親ディレクトリにサービスアカウントが入れない場合は、何も書かずにエラーにする。
test(
  'bootstrap gives the service account its files',
  { skip: process.getuid?.() !== 0 && 'needs root to change owners' },
  async () => {
    const temporary = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-bootstrap-owner-'),
    );
    try {
      const script = fileURLToPath(
        new URL(
          '../../packages/managed-agent-server/distribution/bin/' +
            'qwen-managed-agent-bootstrap.mjs',
          import.meta.url,
        ),
      );
      const user = 'nobody';
      const ids = (flag) =>
        execFileSync('id', [flag, user], { encoding: 'utf8' })
          .trim()
          .split(/\s+/)
          .map(Number);
      const [uid] = ids('-u');
      const [gid] = ids('-g');
      const directory = path.join(temporary, 'config');
      const run = (target = directory) =>
        execFileSync(
          process.execPath,
          [script, '--directory', target, '--service-user', user],
          { encoding: 'utf8', stdio: 'pipe' },
        );
      // mkdtemp's 0700 parent keeps the account out, so nothing is written.
      // mkdtemp が作る親ディレクトリは 0700 なのでアカウントが入れず、何も書き込まれない。
      assert.throws(run, (error) =>
        String(error.stderr).includes(`${user} cannot enter ${temporary}`),
      );
      await chmod(temporary, 0o755);
      await rm(directory, { recursive: true, force: true });
      run();
      const owners = {
        '.': [0, gid, 0o750],
        'harness.env': [uid, gid, 0o600],
        'application.yml': [uid, gid, 0o600],
        'server.env': [0, gid, 0o640],
        'mysql-setup.sql': [0, 0, 0o600],
      };
      for (const [name, expected] of Object.entries(owners)) {
        const info = await stat(path.join(directory, name));
        assert.deepEqual(
          [info.uid, info.gid, info.mode & 0o777],
          expected,
          name,
        );
      }
      assert.match(
        await readFile(path.join(directory, 'server.env'), 'utf8'),
        /^QWEN_MANAGED_AGENT_SERVICE_USER=nobody$/m,
      );
      // A 0700 directory reached only through a symbolic link keeps the
      // account out too.
      // シンボリックリンク経由でしか到達しない 0700 のディレクトリも、同様にアカウントを締め出す
      // （エラーになり、リンク先には何も書かれない）。
      const hidden = path.join(temporary, 'private');
      await mkdir(path.join(hidden, 'config'), { recursive: true });
      await chmod(hidden, 0o700);
      const linked = path.join(temporary, 'linked');
      await symlink(path.join(hidden, 'config'), linked);
      assert.throws(
        () => run(linked),
        (error) =>
          String(error.stderr).includes(`${user} cannot enter ${hidden}`),
      );
      assert.deepEqual(await readdir(path.join(hidden, 'config')), []);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

// 【補足】bootstrap スクリプトをシンボリックリンク経由で起動しても動くことを確認する。
// スクリプト末尾の「直接実行されたか」の判定は argv[1] と import.meta.url を
// realpathSync() で実体パスに解決して比較している。これを素の文字列比較に戻すと、
// リンク経由の起動で一致せず何もせず終了してしまうため、その退行を検出する。
test('bootstrap runs through a symlinked entry point', async () => {
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-bootstrap-link-'),
  );
  try {
    const script = fileURLToPath(
      new URL(
        '../../packages/managed-agent-server/distribution/bin/' +
          'qwen-managed-agent-bootstrap.mjs',
        import.meta.url,
      ),
    );
    const link = path.join(temporary, 'bootstrap-link.mjs');
    await symlink(script, link);
    const directory = path.join(temporary, 'config');
    execFileSync(process.execPath, [link, '--directory', directory], {
      encoding: 'utf8',
    });
    const harness = await readFile(path.join(directory, 'harness.env'), 'utf8');
    assert.match(harness, /QWEN_SERVER_TOKEN=[0-9a-f]{64}/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】server.env はシェルで `. server.env`（source）されることもある。パスに `$` を含む
// ディレクトリ名（config-$PR14634）でも、変数展開されずに元のパスがそのまま読めるよう
// 単一引用符で囲まれていることを、実際に sh で読み込んで確認する。
test('bootstrap quotes the configuration path for shell sourcing', async () => {
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-bootstrap-path-'),
  );
  try {
    const script = fileURLToPath(
      new URL(
        '../../packages/managed-agent-server/distribution/bin/' +
          'qwen-managed-agent-bootstrap.mjs',
        import.meta.url,
      ),
    );
    const directory = path.join(temporary, 'config-$PR14634');
    execFileSync(process.execPath, [script, '--directory', directory], {
      encoding: 'utf8',
    });
    const value = execFileSync(
      'sh',
      [
        '-c',
        'set -a; . "$1"; printf %s "$SPRING_CONFIG_ADDITIONAL_LOCATION"',
        'sh',
        path.join(directory, 'server.env'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(value, `file:${path.join(directory, 'application.yml')}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】単一引用符 `'` を含むパスは単一引用符で安全に囲めないため、bootstrap は
// 終了コード 1 で失敗し、ファイルを 1 つも書かないことを確認する。
test('bootstrap rejects a configuration path it cannot quote', async () => {
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-bootstrap-quote-'),
  );
  try {
    const script = fileURLToPath(
      new URL(
        '../../packages/managed-agent-server/distribution/bin/' +
          'qwen-managed-agent-bootstrap.mjs',
        import.meta.url,
      ),
    );
    const directory = path.join(temporary, "config-'");
    assert.throws(
      () =>
        execFileSync(process.execPath, [script, '--directory', directory], {
          stdio: 'pipe',
        }),
      (error) => error.status === 1,
    );
    await assert.rejects(readFile(path.join(directory, 'harness.env')));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】SPRING_CONFIG_ADDITIONAL_LOCATION はカンマ区切りのリストとして解釈されるため、
// カンマを含むパスは 2 つの場所に分割されてしまう。そうしたパスを拒否することを確認する。
test('bootstrap rejects a configuration path the location list splits on', async () => {
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-bootstrap-comma-'),
  );
  try {
    const script = fileURLToPath(
      new URL(
        '../../packages/managed-agent-server/distribution/bin/' +
          'qwen-managed-agent-bootstrap.mjs',
        import.meta.url,
      ),
    );
    const directory = path.join(temporary, 'config,one');
    assert.throws(
      () =>
        execFileSync(process.execPath, [script, '--directory', directory], {
          stdio: 'pipe',
        }),
      (error) => error.status === 1,
    );
    await assert.rejects(readFile(path.join(directory, 'harness.env')));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】ロックファイル（.bootstrap.lock）が既にある＝別の bootstrap が実行中とみなし、
// 失敗して何も書かないことを確認する。同時実行で秘密情報ファイルが混ざるのを防ぐ排他制御。
test('bootstrap refuses to run while another bootstrap holds the lock', async () => {
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-bootstrap-lock-'),
  );
  try {
    const script = fileURLToPath(
      new URL(
        '../../packages/managed-agent-server/distribution/bin/' +
          'qwen-managed-agent-bootstrap.mjs',
        import.meta.url,
      ),
    );
    const directory = path.join(temporary, 'config');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, '.bootstrap.lock'), '', {
      mode: 0o600,
    });
    assert.throws(
      () =>
        execFileSync(process.execPath, [script, '--directory', directory], {
          stdio: 'pipe',
        }),
      (error) => error.status === 1,
    );
    await assert.rejects(readFile(path.join(directory, 'harness.env')));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】同梱の server.env.example テンプレートを検証する。Harness 有効化と、
// 資格情報ファイル（harness.env）のパス指定だけを持ち、トークン類やセッションストアの
// 個別設定は書かない（サーバー側のデフォルト・自動導出に任せる）こと。
test('leaves the Session Store wiring to the server defaults in the env template', async () => {
  const template = await readFile(
    new URL(
      '../../packages/managed-agent-server/distribution/systemd/server.env.example',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(template, /^QWEN_MANAGED_AGENT_HARNESS_ENABLED=true$/m);
  assertDerivesSessionStoreWiring(template);
  assert.doesNotMatch(
    template,
    /^QWEN_MANAGED_AGENT_(HARNESS_TOKEN|CAPABILITY_DIGEST)=/m,
  );
  assert.doesNotMatch(template, /RUNTIME_BROKER_TOKEN/);
  assert.match(
    template,
    /^QWEN_MANAGED_AGENT_HARNESS_CREDENTIALS_FILE=\/etc\/qwen-managed-agent\/harness\.env$/m,
  );
});

// The server derives the store switch, URL and workspace ID; an explicit
// workspace ID would conflict with the local-process Broker's derived one.
//
// 日本語
// サーバーはセッションストアの有効化スイッチ・URL・ワークスペース ID を自分で導出する。
// ワークスペース ID を明示すると、ローカルプロセス版 Broker が導出する ID と衝突してしまう。
// 【補足】server.env の生成結果とテンプレートの両方で使う共通アサーション。
// ワークスペースの作業ディレクトリ（/srv/qwen-workspace）だけは明示されていることを確認する。
function assertDerivesSessionStoreWiring(env) {
  assert.doesNotMatch(env, /^QWEN_MANAGED_AGENT_SESSION_STORE_/m);
  assert.doesNotMatch(env, /^QWEN_MANAGED_AGENT_WORKSPACE_ID=/m);
  assert.match(
    env,
    /^QWEN_MANAGED_AGENT_WORKSPACE_CWD=\/srv\/qwen-workspace$/m,
  );
}

// harness.env is the one copy of the shared credentials; server.env names it.
// 共有の資格情報の写しは harness.env の 1 つだけで、server.env はそのファイルパスを指すだけ。
// 【補足】server.env にトークン・ダイジェスト・Broker トークンの値も、それらを直接設定する
// 変数も含まれず、QWEN_MANAGED_AGENT_HARNESS_CREDENTIALS_FILE='<harness.env のパス>' が
// あることを確認する共通アサーション。
function assertReadsHarnessCredentials(
  server,
  { token, digest, brokerToken },
  harnessEnv,
) {
  assert.ok(!server.includes(token));
  assert.ok(!server.includes(digest));
  assert.ok(!server.includes(brokerToken));
  assert.doesNotMatch(
    server,
    /^QWEN_MANAGED_AGENT_(HARNESS_TOKEN|CAPABILITY_DIGEST|RUNTIME_BROKER_TOKEN)=/m,
  );
  assert.ok(
    server
      .split('\n')
      .includes(`QWEN_MANAGED_AGENT_HARNESS_CREDENTIALS_FILE='${harnessEnv}'`),
  );
}

// 【補足】同梱の harness.env.example テンプレートのキー名と値の形式が、コントロールプレーン
// （Java サーバー）の読み取り規則と一致していることを検証する。テンプレートを手で直したときに
// サーバーが読めない形式になるのを防ぐ。
test('ships the Harness credential keys the control plane reads', async () => {
  const template = await readFile(
    new URL(
      '../../packages/managed-agent-server/distribution/systemd/harness.env.example',
      import.meta.url,
    ),
    'utf8',
  );
  // The control plane matches these keys exactly, from the start of a line,
  // and accepts only these characters in their values.
  // コントロールプレーンはこれらのキーを行頭から完全一致で探し、値にはこれらの文字だけを許す。
  assert.match(template, /^QWEN_SERVER_TOKEN=[A-Za-z0-9._:/+=-]+$/m);
  assert.match(
    template,
    /^QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST=sha256:[A-Za-z0-9._:/+=-]+$/m,
  );
  // It refuses a `;` comment, which a shell stops reading the file at.
  // `;` で始まるコメントは拒否される（シェルで source するとそこで読み込みが止まるため）。
  assert.doesNotMatch(template, /^\s*;/m);
  // The tool path's pair ships commented, for the operator to enable together.
  // ツール実行経路用の 2 つ（Broker の URL とトークン）はコメントアウトした状態で同梱し、
  // 運用者が 2 つ同時に有効化する。
  assert.match(
    template,
    /^# QWEN_MANAGED_RUNTIME_BROKER_URL=http:\/\/127\.0\.0\.1:8080$/m,
  );
  assert.match(
    template,
    /^# QWEN_MANAGED_RUNTIME_BROKER_TOKEN=[A-Za-z0-9._:/+=-]+$/m,
  );
  assert.doesNotMatch(template, /^#? *QWEN_HOSTED_HARNESS_BROKER_ARGS=/m);
});

// 【補足】次の 2 つはバージョン文字列の検証。配布物は「実験的」扱いのため、
// プレリリース部の無い安定版（1.0.0）は拒否する。また SemVer の規則上、数値だけの
// プレリリース識別子は先頭 0 を許さない（01 は不正）。repoRoot が '.' でも、
// ファイルを読む前にバージョン検査で失敗することも暗に確認している。
test('rejects a stable distribution version', async () => {
  await assert.rejects(
    createReferenceDistribution({
      repoRoot: '.',
      outputDirectory: '.',
      version: '1.0.0',
      sourceRevision: 'a'.repeat(40),
    }),
    /experimental SemVer/,
  );
});

test('rejects a numeric prerelease identifier with a leading zero', async () => {
  await assert.rejects(
    createReferenceDistribution({
      repoRoot: '.',
      outputDirectory: '.',
      version: '1.0.0-01',
      sourceRevision: 'a'.repeat(40),
    }),
    /experimental SemVer/,
  );
});

// 【補足】配布スクリプトは、ソース上の「安全なデフォルト値」（公開 Shell は無効、
// hosted lifecycle v2 プロファイルはファイル操作と Shell の正規の組み合わせ）を文字列として
// 読み取って manifest に記録する。読み取りが誤魔化されるケースを拒否できるかを検証する:
//   - コメントアウトされた行に安全な値があり、実際の行は危険な値（true）
//   - ブロックコメント内に期待値があり、実際のコードは空文字
//   - 同じ設定が 2 回出現して一意に決められない
// context.test() は node:test のサブテスト（JUnit 5 の @ParameterizedTest に近い使い方）。
test('rejects stale or ambiguous safety defaults', async (context) => {
  const cases = [
    {
      name: 'commented public Shell default',
      file: 'packages/managed-agent-server/server/src/main/resources/application.yml',
      contents:
        "# workspace-shell-enabled: '${QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED:false}'\nworkspace-shell-enabled: '${QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED:true}'\n",
      error: /Public Shell must default to false/,
    },
    {
      name: 'commented lifecycle v2 default',
      file: 'packages/cli/src/serve/hosted-harness-contract.ts',
      contents:
        "/*\nprocess.env[HOSTED_LIFECYCLE_V2_PROFILES_ENV] ?? 'hosted-workspace-files/1,hosted-workspace-shell/1'\n*/\nconst profiles = (\n  process.env[HOSTED_LIFECYCLE_V2_PROFILES_ENV] ?? ''\n).split(',');\n",
      error:
        /Hosted lifecycle v2 profiles must default to canonical files and Shell/,
    },
    {
      name: 'duplicate public Shell default',
      file: 'packages/managed-agent-server/server/src/main/resources/application.yml',
      contents:
        "workspace-shell-enabled: '${QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED:false}'\nworkspace-shell-enabled: '${QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED:false}'\n",
      error: /Cannot uniquely read public Shell default/,
    },
  ];

  for (const candidate of cases) {
    await context.test(candidate.name, async () => {
      const temporary = await mkdtemp(
        path.join(os.tmpdir(), 'qwen-reference-'),
      );
      try {
        const root = path.join(temporary, 'repo');
        await fixture(root);
        await writeFile(path.join(root, candidate.file), candidate.contents);
        await assert.rejects(
          createReferenceDistribution({
            repoRoot: root,
            outputDirectory: path.join(temporary, 'release'),
            version: '0.1.0-alpha.1',
            sourceRevision: 'a'.repeat(40),
          }),
          candidate.error,
        );
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    });
  }
});

// 【補足】リリースワークフロー（.github/workflows/release-managed-agent-reference.yml）の
// 「Verify and boot the exact archive」ステップのシェルスクリプト部分を YAML から切り出し、
// 実際に bash で 2 回実行するテスト。
//   1. YAML 内のステップ開始位置から `run: |-` の後、`server_port=` の直前までを抜き出し、
//      先頭 10 文字のインデントを除去する
//   2. 前回ジョブの残骸（stale.txt）を置いた状態で実行しても、毎回新しいディレクトリに
//      展開され、残骸が混ざらない・前回の残骸を消さないことを確認する
// セルフホストランナーのように作業ディレクトリが再利用される環境で、古いファイルを
// 検証してしまう事故を防ぐ。パスに空白（'qwen-reference pool-'）を入れて引用漏れも検出する。
test('verifies archives in fresh directories on a reused runner', async () => {
  const workflow = await readFile(
    new URL(
      '../../.github/workflows/release-managed-agent-reference.yml',
      import.meta.url,
    ),
    'utf8',
  );
  const stepStart = workflow.indexOf(
    "      - name: 'Verify and boot the exact archive'",
  );
  const runMarker = '        run: |-\n';
  const runStart = workflow.indexOf(runMarker, stepStart);
  const boundary = workflow.indexOf('          server_port=', runStart);
  assert.ok(stepStart >= 0);
  assert.ok(runStart > stepStart);
  assert.ok(boundary > runStart);
  const script = workflow
    .slice(runStart + runMarker.length, boundary)
    .replace(/^ {10}/gm, '');
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-reference pool-'),
  );
  try {
    const root = path.join(temporary, 'repo');
    const output = path.join(temporary, 'managed-agent-reference');
    const version = '0.1.0-alpha.1';
    const name = `qwen-managed-agent-reference-${version}`;
    await fixture(root);
    // The archive probe reads migrations before Java starts.
    // アーカイブの事前検査は、Java を起動する前に JAR 内のマイグレーションを読む。
    // 【補足】そのため、BOOT-INF/classes/db/managed-schema/V1__baseline.sql だけを含む
    // 最小の ZIP（JAR）を base64 で埋め込み、偽の文字列 JAR と差し替えている。
    const serverJar = Buffer.from(
      'UEsDBBQAAAAAAAAAIQA5b9fWCQAAAAkAAAAzAAAAQk9PVC1JTkYvY2xhc3Nlcy9kYi9tYW5hZ2Vk' +
        'LXNjaGVtYS9WMV9fYmFzZWxpbmUuc3Fsc2VsZWN0IDE7UEsBAhQDFAAAAAAAAAAhADlv19YJAAAA' +
        'CQAAADMAAAAAAAAAAAAAAIABAAAAAEJPT1QtSU5GL2NsYXNzZXMvZGIvbWFuYWdlZC1zY2hlbWEv' +
        'VjFfX2Jhc2VsaW5lLnNxbFBLBQYAAAAAAQABAGEAAABaAAAAAAA=',
      'base64',
    );
    await writeFile(
      path.join(
        root,
        'packages/managed-agent-server/server/target/qwen-managed-agent-server-0.4.0-alpha-exec.jar',
      ),
      serverJar,
    );
    const upgradeModule =
      'packages/managed-agent-server/distribution/bin/qwen-managed-agent-upgrade.mjs';
    await writeFile(
      path.join(root, upgradeModule),
      await readFile(new URL(`../../${upgradeModule}`, import.meta.url)),
    );
    await createReferenceDistribution({
      repoRoot: root,
      outputDirectory: output,
      version,
      sourceRevision: 'a'.repeat(40),
    });
    const legacy = path.join(output, 'extracted', name, 'stale.txt');
    await mkdir(path.dirname(legacy), { recursive: true });
    await writeFile(legacy, 'previous job');
    const bundles = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = execFileSync(
        'bash',
        ['-c', `${script}\nprintf '%s\\n' "$PWD"`],
        {
          env: {
            ...process.env,
            RUNNER_TEMP: temporary,
            RELEASE_VERSION: version,
          },
          encoding: 'utf8',
        },
      );
      const bundle = result.trim().split('\n').at(-1);
      assert.equal(path.basename(bundle), name);
      assert.ok(!bundles.includes(bundle));
      await assert.rejects(readFile(path.join(bundle, 'stale.txt')), {
        code: 'ENOENT',
      });
      await writeFile(path.join(bundle, 'stale.txt'), 'current job');
      bundles.push(bundle);
    }
    assert.equal(await readFile(legacy, 'utf8'), 'previous job');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

// 【補足】リリースワークフローの公開手順の「順序」を、YAML 内の文字列の出現位置で検証する。
// 正しい順序: ドラフトのリリースを作成 → 成果物をアップロード → アップロード済みの名前一覧を
// 確認 → ダウンロードしたダイジェストをローカルと比較（不一致ならエラー）→ タグを作成 →
// ドラフトを解除して公開。検証が終わるまでタグも公開もしないことで、壊れた成果物が
// 正式リリースとして見える瞬間を作らない。
test('publishes verified draft assets behind an exact tag', async () => {
  const workflow = await readFile(
    new URL(
      '../../.github/workflows/release-managed-agent-reference.yml',
      import.meta.url,
    ),
    'utf8',
  );
  const draft = workflow.indexOf('draft:true');
  const upload = workflow.indexOf('gh release upload');
  const assetVerification = workflow.indexOf('actual_names=');
  const digestVerification = workflow.indexOf('remote_digest=');
  const digestMismatch = workflow.indexOf('Uploaded digest mismatch');
  const tag = workflow.indexOf('git/refs');
  const publish = workflow.indexOf('-F draft=false');

  assert.ok(draft >= 0);
  assert.ok(draft < upload);
  assert.ok(upload < assetVerification);
  assert.ok(assetVerification < digestVerification);
  assert.ok(digestVerification < digestMismatch);
  assert.ok(digestMismatch < tag);
  assert.ok(assetVerification < tag);
  assert.ok(tag < publish);
  assert.match(workflow, /Accept: application\/octet-stream/);
  assert.match(workflow, /remote_digest.*!=.*local_digest/);
  assert.match(workflow, /scripts\/contract-version-utils\.js/);
  assert.match(workflow, /scripts\/flyway-migration-utils\.js/);
  assert.match(workflow, /grep -x 'managed-agent-reference-v\.\*'/);
  assert.match(workflow, /previous_tag_name:\$previous/);
});
