/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime の提供側（ランタイムの起動・割り当てを行う層）が投げる
// 専用エラー型を定義する。主な送出元は packages/cli/src/serve/local-process-runtime-activator.ts の
// unavailable()（容量不足や停止中で新しい利用を受け付けられないとき）。
// 呼び出し側は code で原因を判別し、retryable で再試行してよいかを判断できる。

// 【補足】コンストラクタ引数に `readonly` を付けると、TypeScript の「パラメータプロパティ」構文により
// 同名の読み取り専用フィールドが自動で宣言・代入される（Java でフィールド宣言＋this.code = code を書くのと同等）。
// code は文字列リテラルのユニオン型で、取り得る値は次の 4 つに限定される:
//   - managed_runtime_identity_conflict: 同じランタイムに別の識別情報（テナント/セッション等）で要求が来た
//   - managed_runtime_unavailable: ランタイムが利用不可（起動失敗・停止中など）
//   - managed_runtime_disposed: ランタイムが既に破棄済み
//   - managed_runtime_capacity_exhausted: 同時利用数などの容量上限に達した
// retryable は、時間をおいて再試行すれば成功し得るかどうかを示す。
export class ManagedRuntimeProviderError extends Error {
  constructor(
    readonly code:
      | 'managed_runtime_identity_conflict'
      | 'managed_runtime_unavailable'
      | 'managed_runtime_disposed'
      | 'managed_runtime_capacity_exhausted',
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    // 【補足】name を明示しておくと、スタックトレースやログで Error ではなくこのクラス名が表示される。
    this.name = 'ManagedRuntimeProviderError';
  }
}
