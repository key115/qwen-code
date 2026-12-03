/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: integration-tests/vitest.config.ts（統合テスト用の Vitest 設定）が
// 環境変数 RUNNER_ENVIRONMENT（GitHub Actions が設定する。'self-hosted' か 'github-hosted'）に応じて
// 正しく設定を切り替えることを検証する。
//   - 共有のセルフホストランナーでは、テストファイルを 1 プロセスで直列実行する（並列実行で負荷が高くなり不安定になるのを防ぐ）。
//   - セルフホストでは未処理エラー（unhandled error）を無視する例外設定を有効にする。
// 【補足】テスト間で環境変数が漏れないよう、元の値を保存しておき afterEach で復元する。
// vi.resetModules() は Vitest のモジュールキャッシュを消す処理で、次の import で設定ファイルを再評価させる。

const savedRunnerEnvironment = process.env['RUNNER_ENVIRONMENT'];

afterEach(() => {
  if (savedRunnerEnvironment === undefined) {
    delete process.env['RUNNER_ENVIRONMENT'];
  } else {
    process.env['RUNNER_ENVIRONMENT'] = savedRunnerEnvironment;
  }
  vi.resetModules();
});

// The settings read RUNNER_ENVIRONMENT at config import time, so each case
// re-imports the config under a controlled value instead of trusting the
// ambient one.
// 設定は import された時点で RUNNER_ENVIRONMENT を読むため、各ケースでは実行環境の値を
// そのまま信用せず、値を制御したうえで設定を import し直す。
// 【補足】`await import(...)` は動的 import（実行時に読み込む ESM の構文）。resetModules の直後なので
// 毎回新しく評価されたモジュールが返る。`default: config` は default エクスポートを config という名前で受け取る分割代入。
async function configFor(runnerEnvironment: string | undefined) {
  vi.resetModules();
  if (runnerEnvironment === undefined) {
    delete process.env['RUNNER_ENVIRONMENT'];
  } else {
    process.env['RUNNER_ENVIRONMENT'] = runnerEnvironment;
  }
  const { default: config } = await import(
    '../../integration-tests/vitest.config.js'
  );
  return config;
}

describe('integration Vitest config', () => {
  // 【補足】セルフホストでは pool='forks'（子プロセスで実行）かつ fork 数を 1 に固定し、
  // テストファイルが直列に実行されることを確認する。threads 用の設定が混ざっていないことも確認する。
  // 【補足】`config.test?.pool` の `?.` はオプショナルチェーン。test が undefined なら例外ではなく undefined を返す。
  it('serializes test files on shared self-hosted runners', async () => {
    const config = await configFor('self-hosted');
    expect(config.test?.pool).toBe('forks');
    expect(config.test?.poolOptions?.forks).toEqual({
      minForks: 1,
      maxForks: 1,
    });
    expect(config.test?.poolOptions?.threads).toBeUndefined();
  });

  // 【補足】GitHub ホストのランナーやローカル実行（変数未設定）では、従来どおり 2〜4 並列のままであることを確認する。
  it('keeps the existing fork limits outside the shared pool', async () => {
    for (const environment of ['github-hosted', undefined]) {
      const config = await configFor(environment);
      expect(config.test?.poolOptions?.forks).toEqual({
        minForks: 2,
        maxForks: 4,
      });
    }
  });

  describe('unhandled-error exemption', () => {
    it('exempts self-hosted pool runners on every platform', async () => {
      // Dropping the self-hosted clause makes the shared pool's pressure
      // flakes exit all-green E2E runs red again (#10325).
      // セルフホスト向けの条件を消してしまうと、共有プールの負荷起因の不安定なエラーで、
      // 全テスト成功の E2E 実行が再び失敗（赤）扱いで終了するようになる（#10325）。
      const config = await configFor('self-hosted');
      expect(config.test?.dangerouslyIgnoreUnhandledErrors).toBe(true);
    });

    it('keeps unhandled errors fatal on github-hosted Linux and local runs', async () => {
      // toBe, not toBeFalsy: a deleted flag is `undefined` and must fail
      // this pin on every platform, including Linux where the value is false.
      // toBeFalsy ではなく toBe を使う: フラグが削除されると値は `undefined` になり、値が false の
      // Linux を含むすべてのプラットフォームでこの固定チェックが失敗しなければならないため。
      // 【補足】期待値は「Linux 以外では true、Linux では false」。つまり macOS/Windows では
      // GitHub ホストでも未処理エラーを無視する設定になっている、という現状の仕様を固定している。
      for (const environment of ['github-hosted', undefined]) {
        const config = await configFor(environment);
        expect(config.test?.dangerouslyIgnoreUnhandledErrors).toBe(
          process.platform !== 'linux',
        );
      }
    });
  });
});
