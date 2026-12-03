/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The PermissionDenied hook.
 *
 * Only an auto-mode classifier denial fires it: rule or mode refusals are
 * final. A denial's attribution marks the classifier source. When the hook
 * asks for a retry, the gate attaches `permissionDeniedHookRetry` to the
 * denied outcome and the executor surfaces it to the model; the fire is
 * therefore awaited.
 *
 * 日本語
 * PermissionDenied フック（ユーザー定義の hook で「権限拒否されたとき」に呼ばれるもの）。
 *
 * このフックを発火させるのは auto モードの分類器（classifier）による拒否だけである。
 * ルールやモードによる拒否は最終決定であり、フックの対象外。分類器由来かどうかは
 * 拒否理由の attribution（出所情報）で判定する。フックが再試行（retry）を求めた場合、
 * 実行前ゲートは拒否結果に `permissionDeniedHookRetry` を付け、ツール実行器（executor）が
 * それをモデルに伝える。そのため発火は await して結果を待つ。
 *
 * 【補足】このファイルの役割: 上記フックの発火ロジックと、拒否理由が auto モード分類器
 * 由来かを判定する型ガードを提供する。呼び出し元は
 * packages/harness/core/src/tool-executor/streaming/pre-execution-gate.ts。
 * 「再試行して」と返されると、モデルは別のやり方でツールを呼び直す機会を得る。
 */

import type { AggregatedHookResult } from '../hooks/hookAggregator.js';
import { runLogger } from '../utils/runLogger.js';
import type { ToolPermissionReason } from '../tools/tool-checkers/checker-reasons.js';

// 【補足】フックシステムのうち、ここで必要なメソッドだけを切り出した構造的な型。
// TypeScript は構造的型付け（structural typing）なので、このメソッドを持つ任意のオブジェクトを
// 渡せる（Java のように implements 宣言は不要）。テストでモックしやすくする意図もある【推測】。
type PermissionDeniedHookSystem = {
  firePermissionDeniedEvent?: (
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    reason: string,
    signal?: AbortSignal,
    model?: string,
  ) => Promise<AggregatedHookResult | undefined>;
};

// 【補足】フックの集約結果 finalOutput のうち、shouldRetry() を持つ形だけを想定した型。
type RetryAwareHookOutput = {
  shouldRetry?: () => boolean;
};

/** A denial reason the auto-mode classifier authored. （auto モード分類器が出した拒否理由） */
type AutoModeClassifierDenyReason = ToolPermissionReason & {
  attribution: {
    type: 'classifier';
    classifier: 'auto-mode';
    reason: string;
  };
};

/** Whether a denial reason is the auto-mode classifier's. （拒否理由が auto モード分類器のものかどうか） */
// 【補足】戻り値型 `reason is AutoModeClassifierDenyReason` は型ガード（type guard）。
// true を返した分岐では、呼び出し側で reason が絞り込まれた型として扱われ、
// reason.attribution.reason に安全にアクセスできる（Java の instanceof + キャストに近い）。
export function isAutoModeClassifierDenyReason(
  reason: ToolPermissionReason | undefined,
): reason is AutoModeClassifierDenyReason {
  const attribution = reason?.attribution;
  return (
    attribution?.type === 'classifier' &&
    attribution.classifier === 'auto-mode'
  );
}

/**
 * Fire the PermissionDenied hook for an auto-mode classifier denial.
 *
 * Returns whether the hook asked for a retry. Anything else — a non-classifier
 * denial, no hook system, a hook that throws — returns false and the denial
 * stands as-is.
 *
 * 日本語
 * auto モード分類器による拒否に対して PermissionDenied フックを発火する。
 *
 * 戻り値はフックが再試行を求めたかどうか。それ以外のケース（分類器以外の拒否、
 * フックシステムが無い、フックが例外を投げた）はすべて false を返し、拒否はそのまま確定する。
 *
 * 【補足】引数はオブジェクトの分割代入（destructuring）で受け取り、logPrefix には既定値がある。
 * Java の名前付き引数・ビルダーに近い使い方。
 */
export async function firePermissionDeniedHookForAutoModeClassifierDeny({
  hookSystem,
  reason,
  toolName,
  toolInput,
  toolUseId,
  signal,
  model,
  logPrefix = 'PermissionDenied',
}: {
  hookSystem: PermissionDeniedHookSystem | undefined;
  reason: ToolPermissionReason | undefined;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId: string;
  signal?: AbortSignal;
  model?: string;
  logPrefix?: string;
}): Promise<boolean> {
  if (
    !isAutoModeClassifierDenyReason(reason) ||
    !hookSystem?.firePermissionDeniedEvent
  ) {
    return false;
  }

  try {
    // Classifier rationale first, then the denial wording.
    // 分類器の判断理由を優先し、無ければ拒否メッセージ、それも無ければ固定文言を使う。
    const hookReason =
      reason.attribution.reason ||
      reason.message ||
      'Permission denied by auto mode classifier.';
    const result = await hookSystem.firePermissionDeniedEvent(
      toolName,
      toolInput,
      toolUseId,
      hookReason,
      signal,
      model,
    );
    const output = result?.finalOutput as RetryAwareHookOutput | undefined;
    return output?.shouldRetry?.() === true;
  } catch (error) {
    // 【補足】フックの失敗で権限判定全体が落ちないよう、ログだけ残して「再試行なし」扱いにする。
    runLogger.debug(
      `[${logPrefix}] PermissionDenied hook failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}
