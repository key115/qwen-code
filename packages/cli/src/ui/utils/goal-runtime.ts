/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GoalPersistenceUnavailableError,
  type Config,
  type GoalStateCause,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: Goal（/goal で設定する長期目標を自律的に追う機能）のランタイムに関する
// UI 側の小さなヘルパー。状態遷移の理由を画面に出すかの判定と、ランタイム準備完了の待機を提供する。

// 【補足】Goal の状態遷移の理由（cause）を履歴に表示するかを判定する。
// ターン終了・チェックポイント・検証 OK のような頻繁な管理用イベントは表示せず（false）、
// 作成・一時停止・完了・ブロック・検証 NG などユーザーに意味のある遷移だけ表示する（true）。
// 呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts、packages/cli/src/ui/utils/resumeHistoryUtils.ts、
// packages/cli/src/ui/opentui/event-adapter.ts。
// 【補足】default 節の `const exhaustive: never = cause;` は網羅性チェック。GoalStateCause に新しい値が
// 追加されて case が漏れると、cause が never 型でなくなりコンパイルエラーになる（Java の
// switch 式でsealed/enum の全ケースを要求するのに近い）。
export function shouldDisplayGoalStateCause(cause: GoalStateCause): boolean {
  switch (cause) {
    case 'turn_finished':
    case 'checkpoint':
    case 'verifier_accept':
      return false;
    case 'verifier_reject':
    case 'create':
    case 'replace':
    case 'edit':
    case 'pause':
    case 'resume':
    case 'complete':
    case 'blocked':
    case 'usage_limited':
    case 'clear':
    case 'migrated':
      return true;
    default: {
      const exhaustive: never = cause;
      return exhaustive;
    }
  }
}

/**
 * Awaits the goal runtime becoming ready.
 *
 * `getGoalRuntimeReady()` can stay pending indefinitely when the session
 * writer lease is contended (a crashed/sibling process holding the lease),
 * which previously hung the ink startup gate forever — the command registry
 * was never populated and EVERY slash command, including `/quit`, reported
 * "Unknown command". `timeoutMs` bounds that wait: after the timeout the
 * gate proceeds so the UI stays usable (goal features degrade rather than
 * blocking the whole CLI). Pass no timeout for the original unbounded
 * semantics.
 *
 * Resolves `true` when the runtime settled (or persistence is unavailable,
 * which is treated as settled), `false` when the timeout fired first.
 *
 * 日本語
 * Goal ランタイムの準備完了を待つ。
 *
 * `getGoalRuntimeReady()` は、セッションの書き込みリース（writer lease）が競合している
 * （クラッシュした/兄弟プロセスがリースを握っている）と無期限に保留のままになり得る。以前はこれにより
 * Ink の起動ゲートが永遠に止まり、コマンドレジストリが作られず、`/quit` を含むすべてのスラッシュ
 * コマンドが "Unknown command" になっていた。`timeoutMs` はこの待機に上限を設ける: タイムアウト後は
 * ゲートを先に進め、UI を使える状態に保つ（CLI 全体を止める代わりに Goal 機能が劣化する）。
 * タイムアウトを渡さなければ、従来どおり無制限に待つ。
 *
 * ランタイムが確定した場合（永続化が利用不可の場合も確定とみなす）は `true`、
 * 先にタイムアウトした場合は `false` で解決する。
 * 【補足】呼び出し元: packages/cli/src/ui/AppContainer.tsx（起動時、timeoutMs 付き）、
 * useResumeCommand.ts / useBranchCommand.ts / opentui/session-switch.ts（セッション切替時、上限なし）。
 * `Pick<Config, 'getGoalRuntimeReady'>` は Config 型からそのメソッドだけを抜き出した型で、
 * テストで小さなモックを渡しやすくしている。
 */
export async function waitForGoalRuntime(
  config: Pick<Config, 'getGoalRuntimeReady'>,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const awaitReady = async (): Promise<void> => {
    try {
      await config.getGoalRuntimeReady();
    } catch (error) {
      if (!(error instanceof GoalPersistenceUnavailableError)) throw error;
    }
  };

  const { timeoutMs } = options;
  if (timeoutMs == null || timeoutMs <= 0) {
    await awaitReady();
    return true;
  }

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    // The timeout must not keep the process alive on its own.
    // このタイマー単独でプロセスを生かし続けてはならない。
    // 【補足】unref() したタイマーは、他に処理が無ければ Node.js の終了を妨げない。
    timer.unref?.();
  });
  try {
    // Promise.race keeps a handler on the losing promise too, so a late
    // rejection of the goal-runtime promise cannot become unhandled.
    //
    // 日本語
    // Promise.race は負けた側の Promise にもハンドラーを付けたままにするので、
    // Goal ランタイムの Promise が後から reject されても未処理の拒否（unhandled rejection）にならない。
    // 【補足】finally でタイマーを必ず解除し、競争に勝った/負けたに関わらず後片付けする。
    const winner = await Promise.race([awaitReady(), timeout]);
    return winner !== 'timeout';
  } finally {
    if (timer) clearTimeout(timer);
  }
}
