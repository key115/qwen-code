/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Anthropic（Claude 系 Messages API）向け ContentGenerator の
// 公開エントリポイント（いわゆるバレルファイル）。
// - packages/core/src/core/contentGenerator.ts の createContentGenerator() が
//   AuthType.USE_ANTHROPIC のときに動的 import（`await import(...)`）でこのモジュールを読み込み、
//   createAnthropicContentGenerator() を呼ぶ。動的 import にすることで、Anthropic を使わない
//   起動時には SDK 読み込みコストを払わずに済む。
// - 実体は ./anthropicContentGenerator.ts、Gemini 形式 ⇔ Anthropic 形式の変換は ./converter.ts。

// 【補足】`import type` は型情報だけを読み込む ESM/TypeScript の構文で、コンパイル後の JS には
// 残らない（Java の import と違い、実行時の依存を生まない）。
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import type { Config } from '../../config/config.js';
import { AnthropicContentGenerator } from './anthropicContentGenerator.js';

// 【補足】re-export（再エクスポート）。テスト等がクラス本体を直接参照できるようにしている。
export { AnthropicContentGenerator } from './anthropicContentGenerator.js';

// 【補足】ファクトリ関数。contentGeneratorConfig はモデル名・API キー・baseUrl などの
// プロバイダー接続設定、cliConfig は CLI 全体の設定（Config）。
// 戻り値は ContentGenerator インターフェースとして扱われ、呼び出し側はプロバイダーの違いを意識しない。
export function createAnthropicContentGenerator(
  contentGeneratorConfig: ContentGeneratorConfig,
  cliConfig: Config,
): ContentGenerator {
  return new AnthropicContentGenerator(contentGeneratorConfig, cliConfig);
}
