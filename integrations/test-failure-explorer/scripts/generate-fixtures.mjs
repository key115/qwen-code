/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import process from 'node:process';
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: テスト用フィクスチャ（test-fixtures/*.json）として、本物の Vitest 3.2.7 が出力した
// JSON レポートを生成するスクリプト。手書きの近似ではなく実物を使うことで、レポートパーサー（src/vitest-report.ts 等）の
// テストが現実のスキーマとずれないようにする。手動実行用（リポジトリルートで
// `node integrations/test-failure-explorer/scripts/generate-fixtures.mjs`。詳細は test-fixtures/README.md）。
// 処理の流れ:
//   1. Vitest のバージョンが 3.2.7 であることを確認（違えば中止）
//   2. test-fixtures/runner/ を一時ディレクトリへコピーし、リポジトリの node_modules をシンボリックリンクで繋ぐ
//   3. cases の各ケースについて Vitest を子プロセスで実行し、終了コードが期待どおりか確認、JSON レポートを取得
//   4. 一時パスなど環境依存の絶対パスを固定文字列に置き換え（sanitize）、prettier で整形して test-fixtures/ に保存
//   5. 派生サンプル（duplicate-paths.derived.json）を作り、出所情報（provenance.json）にハッシュ等を記録
//   6. 最後に一時ディレクトリを必ず削除
// 注意: provenance.json の generatorSha256 はこのファイル自身のハッシュなので、このファイルを（コメントも含め）
// 編集すると、再生成時に値が変わる。

// 【補足】パス類の準備。import.meta.url（このモジュールの URL）から scripts/ の親＝拡張のルートを求める
// （ESM には __dirname が無いため fileURLToPath + dirname で代用する）。
// createRequire でリポジトリルート基準の require を作り、ルートにインストールされた prettier と vitest を解決する。
const integrationRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(integrationRoot, '../..');
const fixtureRoot = join(integrationRoot, 'test-fixtures');
const runnerRoot = join(fixtureRoot, 'runner');
const require = createRequire(join(repositoryRoot, 'package.json'));
const prettier = require('prettier');
const prettierOptions = await prettier.resolveConfig(fixtureRoot);
const serialize = (value) =>
  prettier.format(JSON.stringify(value), {
    ...prettierOptions,
    parser: 'json',
  });
const vitestPackage = require.resolve('vitest/package.json');
const runner = JSON.parse(await readFile(vitestPackage, 'utf8'));
if (runner.version !== '3.2.7') {
  throw new Error(`Expected locked Vitest 3.2.7, received ${runner.version}`);
}
// 【補足】レポート形式はバージョンで変わりうるので、ロックされた 3.2.7 以外では生成しない。
// runnerCli は Vitest の CLI スクリプトの実体パスで、後で node から直接起動する。
const runnerCli = join(dirname(vitestPackage), 'vitest.mjs');
const hash = (value) => createHash('sha256').update(value).digest('hex');
// 【補足】生成するケース一覧。name = 出力ファイル名、root = runner/ 配下のテストディレクトリ、
// expectedExitCode = Vitest プロセスの期待終了コード（失敗テストを含むなら 1）。
// no-tests は同じ空ディレクトリを 2 回使い、--passWithNoTests の有無で終了コード 1/0 の両方を記録する。
const cases = [
  { name: 'mixed', root: 'mixed', expectedExitCode: 1 },
  { name: 'file-error', root: 'file-error', expectedExitCode: 1 },
  { name: 'statuses', root: 'statuses', expectedExitCode: 0 },
  { name: 'no-tests-fail', root: 'no-tests', expectedExitCode: 1 },
  {
    name: 'no-tests-pass',
    root: 'no-tests',
    expectedExitCode: 0,
    extraArgs: ['--passWithNoTests'],
  },
  { name: 'unhandled', root: 'unhandled', expectedExitCode: 1 },
  { name: 'duplicate-titles', root: 'duplicate-titles', expectedExitCode: 1 },
  { name: 'hostile-text', root: 'hostile-text', expectedExitCode: 1 },
];

// 【補足】ディレクトリを再帰的に走査し、「相対パス → ファイル内容の SHA-256」の対応表を作る。
// フィクスチャの元になったテストソースを provenance.json に記録し、後から同一性を確認できるようにする。
async function sourceHashes(directory, prefix = '') {
  const result = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isDirectory()) {
      Object.assign(
        result,
        await sourceHashes(join(directory, entry.name), name + '/'),
      );
    } else {
      result[name] = hash(await readFile(join(directory, entry.name)));
    }
  }
  return result;
}

// 【補足】出所情報（provenance）の雛形。生成日時・Vitest/Node のバージョン・実行コマンド・サニタイズ方針・
// ソースのハッシュ・このスクリプト自身のハッシュを記録し、reports には各ケースの結果を後で追加していく。
const temporaryRoot = await mkdtemp(join(tmpdir(), 'test-report-fixtures-'));
const projectRoot = join(temporaryRoot, 'project');
const provenance = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  runnerVersion: runner.version,
  nodeVersion: process.version,
  command:
    'node integrations/test-failure-explorer/scripts/generate-fixtures.mjs',
  sanitization: {
    temporaryProjectRoot: '/fixture-workspace',
    repositoryRoot: '/fixture-repository',
    temporaryOutputDirectory: '/fixture-output',
    policy:
      'Recursively replace only generated absolute path prefixes in JSON string values. Keep reporter counts, states, timings, messages and stacks otherwise unchanged. Hash both original bytes and the committed sanitized JSON.',
  },
  sources: await sourceHashes(runnerRoot),
  generatorSha256: hash(await readFile(fileURLToPath(import.meta.url))),
  reports: [],
};

// 【補足】レポート（JSON）内の文字列を再帰的に走査し、実行環境固有の絶対パス
// （一時プロジェクト・リポジトリ・一時出力先・node 実行ファイル）を固定の疑似パスに置き換える。
// これにより、誰がどこで生成しても同じ内容のフィクスチャになり、ユーザー名などの環境情報もコミットされない。
// 数値・真偽値などは変更しない。
function sanitize(value) {
  if (typeof value === 'string') {
    return value
      .replaceAll(projectRoot, '/fixture-workspace')
      .replaceAll(repositoryRoot, '/fixture-repository')
      .replaceAll(temporaryRoot, '/fixture-output')
      .replaceAll(process.execPath, '/fixture-node');
  }
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitize(entry)]),
    );
  }
  return value;
}

// 【補足】try/finally で、途中で失敗しても一時ディレクトリは必ず削除する。
try {
  await cp(runnerRoot, projectRoot, { recursive: true });
  await symlink(
    join(repositoryRoot, 'node_modules'),
    join(projectRoot, 'node_modules'),
  );
  await writeFile(
    join(projectRoot, 'package.json'),
    '{"private":true,"type":"module"}\n',
  );
  // 【補足】各ケースを直列に実行する。spawnSync は子プロセスの終了まで同期的に待つ（60 秒でタイムアウト）。
  // 色付き出力を無効化（FORCE_COLOR=0 / NO_COLOR=1）してコンソール出力のハッシュを安定させる。
  // 終了コードが期待と違えば、標準出力/標準エラーを含めたエラーで中止する。
  // 成功したら、レポートを sanitize → 整形して保存し、assertion の状態別件数などの観測値を provenance に記録する。
  for (const sample of cases) {
    const output = join(temporaryRoot, sample.name + '.json');
    const args = [
      runnerCli,
      'run',
      '--root',
      join(projectRoot, sample.root),
      '--config',
      join(projectRoot, 'vitest.config.mjs'),
      '--reporter=default',
      '--reporter=json',
      '--outputFile.json=' + output,
      ...(sample.extraArgs ?? []),
    ];
    const execution = spawnSync(process.execPath, args, {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    if (execution.error || execution.status !== sample.expectedExitCode) {
      throw new Error(
        `${sample.name}: expected exit ${sample.expectedExitCode}, received ${execution.status}; ${execution.error ?? ''}\n${execution.stdout}\n${execution.stderr}`,
      );
    }
    const raw = await readFile(output);
    const report = sanitize(JSON.parse(raw.toString('utf8')));
    const formatted = await serialize(report);
    await writeFile(join(fixtureRoot, sample.name + '.json'), formatted);
    const statuses = {};
    for (const file of report.testResults) {
      for (const assertion of file.assertionResults) {
        statuses[assertion.status] = (statuses[assertion.status] ?? 0) + 1;
      }
    }
    const consoleOutput = execution.stdout + execution.stderr;
    provenance.reports.push({
      filename: sample.name + '.json',
      origin: 'real-vitest-3.2.7',
      command: sanitize([process.execPath, ...args]).join(' '),
      exitCode: execution.status,
      rawSha256: hash(raw),
      sanitizedSha256: hash(formatted),
      consoleSha256: hash(consoleOutput),
      unhandledRejectionObserved:
        consoleOutput.includes('Unhandled Rejection') &&
        consoleOutput.includes('Fixture unhandled rejection'),
      observed: {
        success: report.success,
        numTotalTestSuites: report.numTotalTestSuites,
        numTotalTests: report.numTotalTests,
        numPassedTests: report.numPassedTests,
        numFailedTests: report.numFailedTests,
        numPendingTests: report.numPendingTests,
        numTodoTests: report.numTodoTests,
        fileEntries: report.testResults.length,
        assertionStatuses: statuses,
        filesWithMessages: report.testResults.filter((file) => file.message)
          .length,
      },
    });
    process.stdout.write(
      `${sample.name}: exit=${execution.status}, report.success=${report.success}\n`,
    );
  }

  // 【補足】unhandled ケースが意図どおり「テスト自体は全部成功（report.success = true）なのに、
  // 未処理の Promise reject でプロセスは終了コード 1」という状況を再現できたかを確認する。
  // パーサーがこの食い違いを正しく扱えるかのテストに使うため、再現できていなければ中止する。
  const unhandled = provenance.reports.find(
    (entry) => entry.filename === 'unhandled.json',
  );
  if (!unhandled.unhandledRejectionObserved || !unhandled.observed.success) {
    throw new Error(
      'Unhandled sample did not demonstrate successful assertions/report with process exit 1',
    );
  }

  // 【補足】派生サンプル duplicate-paths.derived.json の作成。duplicate-titles.json の testResults の
  // 1 件目をそのまま複製して「同じファイルパスが 2 回現れるレポート」を作り、集計カウンターも 2 倍にする。
  // 実際の Vitest 実行ではないので、provenance には origin: 'derived-not-a-real-run' と変換内容を明記する。
  const source = await readFile(
    join(fixtureRoot, 'duplicate-titles.json'),
    'utf8',
  );
  const derived = JSON.parse(source);
  derived.testResults.push(globalThis.structuredClone(derived.testResults[0]));
  for (const key of [
    'numTotalTestSuites',
    'numFailedTestSuites',
    'numTotalTests',
    'numFailedTests',
  ]) {
    derived[key] *= 2;
  }
  const derivedText = await serialize(derived);
  await writeFile(
    join(fixtureRoot, 'duplicate-paths.derived.json'),
    derivedText,
  );
  provenance.reports.push({
    filename: 'duplicate-paths.derived.json',
    origin: 'derived-not-a-real-run',
    source: 'duplicate-titles.json',
    sourceSha256: hash(source),
    sanitizedSha256: hash(derivedText),
    transformation:
      'Duplicate the one testResults entry verbatim and double total/failed suite and test counters. No process execution or exit code is claimed for this derived sample.',
  });
  await writeFile(
    join(fixtureRoot, 'provenance.json'),
    await serialize(provenance),
  );
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
