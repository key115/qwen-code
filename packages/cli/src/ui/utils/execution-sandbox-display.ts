/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルツール実行用サンドボックス（bwrap / Landlock）の現在の方針を
// UI 表示用の 1 行文字列に整形する。packages/cli/src/ui/components/Footer.tsx（フッター表示）、
// packages/cli/src/ui/systemInfo.ts（/about などのシステム情報）、
// packages/cli/src/ui/opentui/opentui-footer.tsx から呼ばれる。
// 方針の型定義は packages/core/src/sandbox/sandbox-execution.ts の ExecutionSandboxPolicy。

import type { Config } from '@qwen-code/qwen-code-core';

// 【補足】引数は Config 全体ではなく `Pick<Config, 'getShellExecutionSandbox'>`（Config から
// そのメソッドだけを抜き出した部分型）。テストでは 1 メソッドだけのスタブを渡せる。
// Java で言えば必要なメソッドだけを持つ小さなインターフェースを受け取るのに近い。
// 出力例: "tools / auto → landlock (partial, ABI 4) / workspace-write / command network: closed"
//   1. requestedBackend（設定で要求したバックエンド。未指定なら 'auto'）
//   2. effectiveBackend（実際に解決されたバックエンド。未解決なら 'unresolved'）
//   3. enforcement（full / partial）と Landlock の ABI バージョン（あれば）
//   4. filesystem（read-only / workspace-write）と network（open / closed）
// 方針が無い（サンドボックス無効）場合は undefined を返し、呼び出し側は表示を省略する。
export function formatExecutionSandbox(
  config?: Pick<Config, 'getShellExecutionSandbox'> | null,
): string | undefined {
  const policy = config?.getShellExecutionSandbox?.();
  if (!policy) return undefined;
  const effective = policy.effectiveBackend ?? 'unresolved';
  const enforcement = policy.enforcement
    ? ` (${policy.enforcement}${policy.landlockAbi ? `, ABI ${policy.landlockAbi}` : ''})`
    : '';
  return `tools / ${policy.requestedBackend ?? 'auto'} → ${effective}${enforcement} / ${policy.filesystem} / command network: ${policy.network}`;
}
