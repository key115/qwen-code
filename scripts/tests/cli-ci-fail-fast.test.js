/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: packages/cli/package.json の `test`（vitest run）と
// `test:ci`（vitest run --bail=1）スクリプトが、CI での「失敗予算（failure budget）」を
// 期待どおりに扱うかを、実際に vitest を子プロセスで起動して検証する。
// - `--bail=1`: 1 件でも（リトライ後に）失敗が確定したら残りのテストを実行せず打ち切る（fail-fast）。
// - `--retry=2`: 失敗したテストを最大 2 回再試行する（不安定なテスト = flaky test 対策）。
// CI 時間の浪費を防ぎつつ、一時的な失敗はリトライで救う、という両立が崩れていないかを見張る。

// 【補足】import.meta.url は ESM で「このファイル自身の URL」。Java の getClass().getResource() に近い。
// そこから 2 階層上（リポジトリルート）を求めている。
const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(root, 'packages/cli');
const { scripts } = JSON.parse(
  readFileSync(path.join(cli, 'package.json'), 'utf8'),
);

describe('CLI CI failure budget', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // 各行は [スクリプト名, 恒久的に失敗するか, 期待失敗数, 未実行で残る数, 期待試行回数]。
  //   - test:ci + 恒久失敗: 最初のテストが 3 回（初回+リトライ2回）失敗した時点で bail し、
  //     残り 2 件は未実行（pending）。試行は計 3 回。
  //   - test:ci + 一時失敗: 各テストが 3 回目で成功するので失敗 0、試行は 3 件×3 回 = 9 回。
  //   - test（bail なし）+ 恒久失敗: 3 件とも 3 回ずつ試行して全部失敗。試行 9 回。
  it.each([
    ['test:ci', true, 1, 2, 3],
    ['test:ci', false, 0, 0, 9],
    ['test', true, 3, 0, 9],
  ])(
    '%s with permanent failure=%s reports %i failures and leaves %i tests unrun after %i attempts',
    (script, permanent, failures, unrun, attempts) => {
      const fixture = mkdtempSync(path.join(tmpdir(), 'qwen-cli-ci-'));
      try {
        const evidence = path.join(fixture, 'attempts.txt');
        const jsonReport = path.join(fixture, 'results.json');
        const junitReport = path.join(fixture, 'junit.xml');
        const config = path.join(fixture, 'vitest.config.mjs');
        // 【補足】一時ディレクトリに専用の vitest 設定とテスト（fixture）を書き出す。
        // 結果は JSON と JUnit XML の両方で出力させ、後で件数や状態を読んで検証する。
        // fixture テストは実行のたびに attempts.txt へ名前を追記するので、
        // 「何回実行されたか（リトライ含む）」を外から数えられる。
        // permanent=false の場合は 3 回目の試行で成功する「一時的に不安定なテスト」になる。
        writeFileSync(
          config,
          `export default ${JSON.stringify({
            test: {
              globals: true,
              include: ['fixture.test.js'],
              maxWorkers: 1,
              minWorkers: 1,
              reporters: ['json', 'junit'],
              outputFile: { json: jsonReport, junit: junitReport },
            },
          })};`,
        );
        writeFileSync(
          path.join(fixture, 'fixture.test.js'),
          `import { appendFileSync } from 'node:fs';
          for (const name of ['first settle', 'second settle', 'third settle']) {
            let attempts = 0;
            it(name, async () => {
              attempts++;
              appendFileSync(${JSON.stringify(evidence)}, name + '\\n');
              await vi.waitFor(() => {
                expect(${permanent} || attempts < 3, 'hasActivePrompt never cleared').toBe(false);
              }, { timeout: 20, interval: 5 });
            });
          }`,
        );

        // 【補足】package.json のスクリプト文字列（例: "vitest run --bail=1"）を分解し、
        // 先頭が vitest であることを確認したうえで、引数部分だけを本物の vitest に渡す。
        // こうすることで package.json 側のフラグ変更がこのテストに直接反映される。
        const [command, ...args] = scripts[script].split(/\s+/);
        expect(command).toBe('vitest');
        const result = spawnSync(
          process.execPath,
          [
            path.join(root, 'node_modules/vitest/vitest.mjs'),
            ...args,
            '--root',
            fixture,
            '--config',
            config,
            '--retry=2',
          ],
          {
            cwd: cli,
            encoding: 'utf8',
            timeout: 60_000,
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(
          failures ? 1 : 0,
        );
        // 【補足】JSON レポートで失敗数・成功数・各テストの状態を、attempts.txt で試行回数を、
        // JUnit XML で CI 表示用レポートにも失敗が正しく載ることを確認する。
        const report = JSON.parse(readFileSync(jsonReport, 'utf8'));
        expect(report.numFailedTests).toBe(failures);
        expect(report.numPassedTests).toBe(3 - failures - unrun);
        const assertions = report.testResults[0].assertionResults;
        expect(assertions.map(({ status }) => status)).toEqual(
          unrun
            ? ['failed', 'pending', 'pending']
            : Array(3).fill(failures ? 'failed' : 'passed'),
        );
        const started = readFileSync(evidence, 'utf8').trim().split('\n');
        expect(started).toHaveLength(attempts);
        expect(started.filter((name) => name === 'first settle')).toHaveLength(
          3,
        );
        const junit = readFileSync(junitReport, 'utf8');
        expect(junit).toContain(`failures="${failures}"`);
        if (failures) expect(junit).toContain('hasActivePrompt never cleared');
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});
