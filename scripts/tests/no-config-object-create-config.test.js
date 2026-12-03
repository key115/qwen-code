/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

// 【補足】このファイルの役割: 自作 ESLint ルール `qwen-code/no-config-object-create`
// （eslint-rules/no-config-object-create.js）が、リポジトリ直下の eslint.config.js
// （flat config）に正しく組み込まれているかを「実際の設定ファイルを読み込んで」確かめる結合テスト。
// ルール単体のロジックは隣の no-config-object-create.test.js が検証しており、こちらは
// 「どのファイルパスにルールが適用され、どこが除外（ignores）されるか」という配線の確認を担う。
// 設定の files/ignores を誤って書き換えると、ルール自体は正しくても本番コードで検出されなくなるため、
// このテストでその退行を捕まえる。

describe('no-config-object-create flat-config integration', () => {
  // 【補足】同じコード片を 3 つの仮想パスで lint し、本番パスだけ違反になることを確認する。
  // lintText の filePath は実在しなくてよく、設定の files/ignores のマッチングにだけ使われる。
  it('reports Object.create Config derivation in production paths, ignores tests and config.ts', async () => {
    // 【補足】process.cwd() はテスト実行時のリポジトリルートを想定。overrideConfigFile で
    // 本物の eslint.config.js を使わせる（テスト用の簡易設定ではなく実設定を検証するため）。
    const eslint = new ESLint({
      cwd: process.cwd(),
      overrideConfigFile: 'eslint.config.js',
    });
    const snippet =
      "import { Config } from '../config/config.js';\n" +
      'const child = Object.create(base);\n';
    const [prodObjectCreate, testObjectCreate, configTsObjectCreate] =
      await Promise.all([
        eslint.lintText(snippet, {
          filePath: 'packages/core/src/foo/bar.ts',
        }),
        eslint.lintText(snippet, {
          filePath: 'packages/core/src/foo/bar.test.ts',
        }),
        eslint.lintText(snippet, {
          filePath: 'packages/core/src/config/config.ts',
        }),
      ]);

    // 【補足】lint 結果（ファイルごとの配列）に対象ルールのメッセージが 1 件でもあれば true。
    // 他ルール（import 解決など）のエラーが混じっても判定に影響しないよう ruleId で絞っている。
    const hasViolation = (results) =>
      results.some((r) =>
        r.messages.some(
          (m) => m.ruleId === 'qwen-code/no-config-object-create',
        ),
      );

    // production file: prototype derivation of Config is caught
    // 本番ファイル: Config をプロトタイプ継承で派生させるコードが検出される
    expect(hasViolation(prodObjectCreate)).toBe(true);
    // test files and the canonical factory module stay exempt via the
    // flat-config `ignores` list
    // テストファイルと、正規の生成処理（factory）を持つモジュール config.ts は、
    // flat config の `ignores` リストによって適用対象外のままであること
    // 【補足】config.ts は deriveConfig() の実装内部で Object.create(base) を正当に使うため除外が必要。
    expect(hasViolation(testObjectCreate)).toBe(false);
    expect(hasViolation(configTsObjectCreate)).toBe(false);
  });
});
