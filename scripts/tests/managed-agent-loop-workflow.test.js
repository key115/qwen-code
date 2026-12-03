/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割:
// GitHub Actions のワークフロー定義 .github/workflows/managed-agent-loop.yml の「メタテスト」。
// YAML を parse して JavaScript オブジェクトとして読み込み、トリガー・マトリクス・各ステップの
// 内容が意図どおりかを固定（pin）する。ワークフロー本体は CI 上でしか動かないため、
// 誰かが YAML を編集してガード（検証ステップ）を骨抜きにしても気付きにくい。それを防ぐのが目的。
// AGENTS.md の「ワークフローを変えたら scripts/tests/ のメタテストも更新する」ルールの対象ファイル。
// 関連: integration-tests/vitest.managed-loop.config.ts（専用の統合テスト設定）、
//       .github/scripts/check-disk-floor.sh（セルフホストランナーのディスク残量チェック）。
// 注意: readFileSync の相対パスはリポジトリルート基準。vitest をルートの scripts 用設定から実行する前提。

// 【補足】ワークフロー YAML をパースした結果（ただのネストしたオブジェクト）。
// job は matrix で shared / kernel の 2 モードを回す 'managed-loop' ジョブ。
const workflow = parse(
  readFileSync('.github/workflows/managed-agent-loop.yml', 'utf8'),
);
const job = workflow.jobs['managed-loop'];

describe('Managed loop CI coverage', () => {
  // 【補足】トリガーとジョブ構成の検証。
  // - PR（main 向け）・main への push・nightly スケジュールの 3 経路で動くこと。
  // - pull_request_target（フォーク PR にシークレットを渡し得る危険なトリガー）を使っていないこと。
  // - needs を持たない＝Managed Agent gate の Java tier 選択結果に依存せず独立して走ること。
  // - matrix で shared / kernel の両ループモードを回し、fail-fast: false で片方が落ちても
  //   もう片方の結果が得られること。
  // - 権限は contents: read のみ（最小権限）。
  // - core / cli / managed-loop テストの変更でトリガーされること（paths フィルタ）。
  it('runs both loop modes on PRs, main and nightly without depending on Java tier selection', () => {
    expect(workflow.on.pull_request.branches).toContain('main');
    expect(workflow.on.push.branches).toContain('main');
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.on).not.toHaveProperty('pull_request_target');
    expect(job).not.toHaveProperty('needs');
    expect(job.strategy.matrix.loop).toEqual(['shared', 'kernel']);
    expect(job.strategy['fail-fast']).toBe(false);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.on.pull_request.paths).toEqual(
      expect.arrayContaining([
        'packages/core/**',
        'packages/cli/**',
        'integration-tests/managed-loop/**',
      ]),
    );
  });

  // 【補足】専用テストスイートの設定と「完了ガード」ステップの中身を文字列レベルで検証する。
  // retry: 0 なのは、リトライで偶然通る（flaky を隠す）ことを防ぎ、ループの回帰を確実に検出するため。
  // passWithNoTests が無いこと＝テストが 0 件でも成功扱いにならないこと、も確認している。
  it('runs the dedicated no-retry suite and rejects skipped or missing path evidence', () => {
    const config = readFileSync(
      'integration-tests/vitest.managed-loop.config.ts',
      'utf8',
    );
    // Recursive, to match the recursive `**/managed-loop/**` exclusion in
    // the ordinary config: a non-recursive include leaves a nested test
    // collected by neither lane.
    //
    // 日本語
    // 通常の統合テスト設定（vitest.config.ts）は `**/managed-loop/**` を再帰的に除外しているので、
    // こちらの include も再帰パターン（**）にそろえる。非再帰だとサブディレクトリに置いたテストが
    // どちらのレーンにも拾われず、黙って実行されなくなる。
    expect(config).toContain("include: ['managed-loop/**/*.test.ts']");
    expect(config).toContain('retry: 0');
    expect(
      readFileSync('integration-tests/vitest.config.ts', 'utf8'),
    ).toContain("'**/managed-loop/**'");
    const run = job.steps.find(
      (step) => step.name === 'Run both Managed paths without retries',
    );
    expect(run.run).toContain('--config vitest.managed-loop.config.ts');
    expect(run.run).not.toContain('passWithNoTests');
    // 【補足】完了ガードは vitest の JSON レポートを読み、2 件が成功・スキップ（pending）0 件で
    // あること、さらに hosted-agent-core / daemon-acp の 2 経路それぞれの証跡ファイルがあることを
    // assert する。upload-artifact は always() で、失敗時も証跡を残して原因調査できるようにする。
    const guard = job.steps.find(
      (step) => step.name === 'Require both paths to have passed',
    );
    expect(guard.run).toContain('report.numPassedTests, 2');
    expect(guard.run).toContain('report.numPendingTests, 0');
    expect(guard.run).toContain("['hosted-agent-core', 'daemon-acp']");
    const upload = job.steps.find((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    expect(upload.if).toBe('${{ always() }}');
  });

  it('preflights the fleet host before installing on it', () => {
    // This lane joined the persistent fleet with the trusted-PR routing split,
    // and every other heavy ecs-qwen lane fails fast on a saturated host before
    // it installs and builds. Without the gate a trusted PR that lands on a
    // host at its disk or inode floor reaches `Install dependencies` and dies
    // mid-build, which reads as a loop regression on the lane whose job is
    // telling that apart from a host fault.
    //
    // 日本語
    // このレーンは trusted PR のルーティング分離に伴い永続的なセルフホストランナー群（fleet）に
    // 参加した。他の重い ecs-qwen レーンはどれも、インストールやビルドの前に「ホストが満杯か」を
    // 確認して早期に失敗する。このゲートが無いと、ディスク容量や inode が下限に達したホストに
    // 載った trusted PR が `Install dependencies` まで進んでビルド途中で落ちる。それは
    // 「ループの回帰」に見えてしまい、回帰とホスト障害を見分けることが役目のこのレーンでは致命的。
    const gate = job.steps.find(
      (step) => step.name === 'Disk floor gate (self-hosted)',
    );
    expect(gate.if).toBe("${{ runner.environment == 'self-hosted' }}");
    expect(gate.env).toEqual({
      DISK_FLOOR_MIN_FREE_KB: '8388608',
      DISK_FLOOR_MAX_USED_PCT: '85',
    });
    // The invocation and its position are what make the gate act: a gutted
    // `run:` that keeps the name and both overrides, or a gate below the
    // install it protects, must red here.
    //
    // 日本語
    // ゲートを実際に効かせているのは、呼び出すコマンドとステップの位置。名前と 2 つの閾値
    // （env）を残したまま `run:` の中身を空にした場合や、守るべき install より後ろにゲートを
    // 置いた場合は、ここでテストが失敗（red）しなければならない。
    // 【補足】位置は「Recreate runner Git metadata より後、Install dependencies より前」を確認する。
    expect(gate.run).toBe(
      'bash .github/scripts/check-disk-floor.sh "${GITHUB_WORKSPACE}" "${RUNNER_TEMP:-/tmp}"',
    );
    const names = job.steps.map((step) => step.name);
    expect(names.indexOf('Disk floor gate (self-hosted)')).toBeGreaterThan(
      names.indexOf('Recreate runner Git metadata'),
    );
    expect(names.indexOf('Disk floor gate (self-hosted)')).toBeLessThan(
      names.indexOf('Install dependencies'),
    );
  });

  // 【補足】文字列チェックだけでなく、完了ガードのスクリプトを「実際に実行」して挙動を確かめる。
  // 手順:
  //   1. YAML の run: からヒアドキュメント（<<'NODE' … NODE）の中身＝Node スクリプトを切り出す。
  //   2. 一時ディレクトリに tests.json（vitest レポート）と 2 経路分の証跡 JSON を書く。
  //   3. node --input-type=module -e で実行し、終了コードを見る。
  //   4. 正常 → 0、スキップ 1 件 → 非 0、証跡ファイル欠落 → 非 0 になることを確認する。
  it('fails the actual completion guard when a path was skipped or its evidence is absent', () => {
    const guard = job.steps.find(
      (step) => step.name === 'Require both paths to have passed',
    );
    // 【補足】"<<'NODE'\n" 以降を取り、末尾の "\nNODE" を除いた部分が実行対象の JS 本体。
    const script = guard.run.split("<<'NODE'\n")[1].replace(/\nNODE$/, '');
    const root = mkdtempSync(path.join(tmpdir(), 'managed-loop-gate-'));
    const dir = path.join(root, 'shared');
    mkdirSync(dir);
    const report = {
      numTotalTests: 2,
      numPassedTests: 2,
      numPendingTests: 0,
      success: true,
    };
    // 【補足】save は現在の report を tests.json に書き出す。run はガードスクリプトを子プロセスで
    // 実行し、終了コード（status）だけを返す。MANAGED_LOOP_* 環境変数で読み取り先を一時ディレクトリに向ける。
    const save = () =>
      writeFileSync(path.join(dir, 'tests.json'), JSON.stringify(report));
    const run = () =>
      spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          MANAGED_LOOP_MODE: 'shared',
          MANAGED_LOOP_REPORT_DIR: root,
        },
        encoding: 'utf8',
      }).status;
    try {
      save();
      for (const surface of ['hosted-agent-core', 'daemon-acp']) {
        writeFileSync(
          path.join(dir, `${surface}.json`),
          JSON.stringify({
            mode: 'shared',
            surface,
            evidence: { status: 'pass' },
          }),
        );
      }
      expect(run()).toBe(0);
      // 【補足】ケース 2: 1 件がスキップ扱い（pending）→ ガードは失敗すべき。
      // ケース 3: スキップは戻した上で daemon-acp の証跡ファイルを消す → ガードは失敗すべき。
      report.numPendingTests = 1;
      save();
      expect(run()).not.toBe(0);
      report.numPendingTests = 0;
      save();
      rmSync(path.join(dir, 'daemon-acp.json'));
      expect(run()).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
