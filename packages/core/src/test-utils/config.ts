/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト用の「最小限の Config（設定オブジェクト）」を手早く作るヘルパー。
// 本物の Config クラス（packages/core/src/config/config.ts）は多数の必須パラメータを持つため、
// 各テストが毎回それを組み立てなくて済むよう、既定値と makeFakeConfig() を提供する。
// 主な利用元: packages/core/src/permissions/disabled-tools-coverage.test.ts、
// packages/core/src/qwen/subscription-content-generator.test.ts など多数のテスト。

import type { ConfigParameters } from '../config/config.js';
import { Config } from '../config/config.js';

/**
 * Default parameters used for {@link FAKE_CONFIG}
 *
 * 日本語
 * {@link FAKE_CONFIG} で使う既定パラメータ。
 * 【補足】model はテスト専用の架空のモデル名、targetDir/cwd は '/' に固定している。
 * 【注意: 実装との差異】このファイルに FAKE_CONFIG という定数は存在しない。実際には makeFakeConfig() の既定値として使われる。
 */
export const DEFAULT_CONFIG_PARAMETERS: ConfigParameters = {
  usageStatisticsEnabled: true,
  debugMode: false,
  proxy: undefined,
  model: 'qwen-9001-super-duper',
  targetDir: '/',
  cwd: '/',
};

/**
 * Produces a config.  Default parameters are set to
 * {@link DEFAULT_CONFIG_PARAMETERS}, optionally, fields can be specified to
 * override those defaults.
 *
 * 日本語
 * Config を生成する。既定値は {@link DEFAULT_CONFIG_PARAMETERS} で、必要なフィールドだけ指定して上書きできる。
 * 【補足】`Partial<ConfigParameters>` は「全プロパティを省略可能にした型」（Java でいう Builder の一部だけ設定する感覚）。
 * スプレッド構文 `{ ...A, ...B }` は後に書いた B の値が優先されるので、引数 config で既定値を上書きできる。
 * 例: `makeFakeConfig({ debugMode: true })` → debugMode だけ true、他は既定値。
 */
export function makeFakeConfig(
  config: Partial<ConfigParameters> = {
    ...DEFAULT_CONFIG_PARAMETERS,
  },
): Config {
  return new Config({
    ...DEFAULT_CONFIG_PARAMETERS,
    ...config,
  });
}
