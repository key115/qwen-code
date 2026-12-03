/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - フック設定の「静的診断（読み込み・検証時に見つかった問題）」の型定義だけを持つ。
// - 診断の生成は packages/harness/cli/src/hookDiagnostics.ts の buildHookDiagnostics()、
//   SDK への送信形式は protocol/schemas/sdk-message.ts で使われる。
// - hook_ref は hookConfigurationRef.ts で生成されるキーで、診断と具体的なフック定義を結びつける。

// 【補足】code はユニオン型（列挙した文字列リテラルのどれか）。Java の enum に近いが、実体はただの文字列。
/** Static issues reported by existing configuration loaders and validators. （既存の設定ローダーやバリデーターが報告する静的な問題） */
export interface HookDiagnostic {
  code:
    | 'hook_validation_error'
    | 'settings_load_error'
    | 'plugin_hook_load_error'
    | 'hook_reload_error';
  message: string;
  event?: string;
  field?: string;
  /** 不透明条目关联键；仅对当前配置内容有效。 */
  // （上の中国語コメントの訳）エントリ対応付け用の不透明なキー。現在の設定内容に対してのみ有効。
  hook_ref?: string;
}

// 【補足】ある時点の診断結果のスナップショット。CLI 側で生成され、ホスト（IDE など）へ通知される。
export interface HookDiagnosticsSnapshot {
  /** Complete means reading completed, not that the hooks can execute successfully. */
  // （訳）complete は「読み込みが完了した」という意味であり、フックが正常に実行できることまでは保証しない。
  // partial は一部の設定の読み込みに失敗、failed は全体の読み込みに失敗した状態。
  readStatus: 'complete' | 'partial' | 'failed';
  checkedAt: string;
  diagnostics: HookDiagnostic[];
}
