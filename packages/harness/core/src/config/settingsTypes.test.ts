/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 型レベルのテスト（実行時の値ではなく型の一致を検証する）。
// 設定ファイル側の型（@qwen-code/resource の MergedSettings）と、Core 側のドメイン型
// （MCPServerConfig・AgentOverride など）が完全に一致していることを保証する。
// expectTypeOf<A>().toEqualTypeOf<B>() は A と B が同一型でなければ型チェック（tsc）で失敗する。
// 片方だけ型を変更してずれた場合に、ここでビルドエラーとして検知できる。

import { expectTypeOf, it } from 'vitest';
import type { MergedSettings } from '@qwen-code/resource';
import type {
  AgentOverride,
  CustomTheme,
  ModelPreferenceEntry,
} from './config.js';
import type { MCPServerConfig } from '../mcp/mcpServerConfig.js';
import type { JudgmentSettings } from '../judgment/settings.js';

// The settings boundary describes data; Core owns runtime/domain definitions.
// Keep these contracts assignable in both directions as either side evolves.
//
// 日本語
// 設定（settings）の境界はデータの形を記述するだけで、実行時/ドメインの定義は Core が持つ。
// どちらかが変更されても、これらの型の取り決めが双方向に代入可能（＝同一型）であり続けるようにする。
it('preserves Settings compatibility with Core domain types', () => {
  expectTypeOf<
    MergedSettings['mcpServers'][string]
  >().toEqualTypeOf<MCPServerConfig>();
  expectTypeOf<
    MergedSettings['agents']['overrides'][string]
  >().toEqualTypeOf<AgentOverride>();
  expectTypeOf<
    MergedSettings['ui']['customThemes'][string]
  >().toEqualTypeOf<CustomTheme>();
  expectTypeOf<
    NonNullable<MergedSettings['model']['preferences']>[string]
  >().toEqualTypeOf<ModelPreferenceEntry>();
  expectTypeOf<
    NonNullable<MergedSettings['judgment']>
  >().toEqualTypeOf<JudgmentSettings>();
});
