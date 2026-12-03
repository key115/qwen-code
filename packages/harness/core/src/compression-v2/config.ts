/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮（compression-v2）の設定値の型と既定値、および取得ヘルパーを定義する。
// auto-compact.ts の runAutoCompactStage 系処理が getCompressionConfig() で
// 「自動圧縮の連続失敗を何回まで許すか」を読み、それを超えると自動圧縮を止める（サーキットブレーカー）。
// 実体の設定は packages/harness/core/src/config/config.ts の Config.getCompressionConfig() が持つ。
import type { Config } from '../config/config.js';

export interface CompressionConfig {
  autoCompact: { maxConsecutiveFailures: number };
}

// 【補足】Config が無い（テストやサブエージェントなど）場合に使う既定値。連続 3 回失敗で自動圧縮を停止する。
export const DEFAULT_COMPRESSION_CONFIG: CompressionConfig = {
  autoCompact: { maxConsecutiveFailures: 3 },
};

// 【補足】Pick<Config, 'getCompressionConfig'> で Config からそのメソッドだけを抜き出し、Partial で任意化した型。
// Config 全体に依存せず「getCompressionConfig を持つかもしれないオブジェクト」を受け取れる（テストでモックしやすい）。
type CompressionConfigProvider = Partial<Pick<Config, 'getCompressionConfig'>>;

// 【補足】`config?.getCompressionConfig?.()` はオプショナルチェーンで、config やメソッドが無ければ undefined。
// `??`（null 合体演算子）で undefined/null のときだけ既定値にフォールバックする。
export function getCompressionConfig(
  config: CompressionConfigProvider | undefined,
): CompressionConfig {
  return config?.getCompressionConfig?.() ?? DEFAULT_COMPRESSION_CONFIG;
}
