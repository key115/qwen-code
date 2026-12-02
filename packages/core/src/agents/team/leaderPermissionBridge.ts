/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Leader Permission Bridge — module-level singleton that routes
 * teammate tool approval requests to the leader's UI.
 *
 * In Phase 1 (in-process), teammates share the same Node.js
 * process as the leader. When a teammate's CoreToolScheduler
 * decides a tool needs user approval, the TOOL_WAITING_APPROVAL
 * event is forwarded through this bridge so the leader's UI
 * can show the confirmation dialog with a worker badge
 * (teammate name + color).
 *
 * Usage:
 *   1. Leader registers via registerLeader() on team create.
 *   2. TeamManager.setupEventBridge() calls forwardApproval()
 *      when a teammate emits TOOL_WAITING_APPROVAL.
 *   3. Leader's UI reads the forwarded approval from the queue.
 *   4. Leader unregisters via unregisterLeader() on team delete.
 *
 * 日本語
 * チームメンバーのツール承認要求をリーダーの UI に渡す、モジュール単位のシングルトンです。
 * 同じプロセスで動くフェーズ 1 では、チームメンバーとリーダーが Node.js プロセスを共有します。メンバーの CoreToolScheduler がツールにユーザーの承認が必要と判断すると、TOOL_WAITING_APPROVAL をこのブリッジ経由で転送します。リーダーの UI はメンバー名と色のバッジ付きで確認ダイアログを表示できます。
 * チームを作るとき、リーダーは registerLeader() で登録します。メンバーが TOOL_WAITING_APPROVAL を出すと、TeamManager.setupEventBridge() が forwardApproval() を呼び、リーダーの UI はキューから承認要求を読みます。チームを削除するときは unregisterLeader() で登録を解除します。
 */

import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
} from '../../tools/tools.js';

// 【補足】このファイルの役割: エージェントチーム（Team）機能で、メンバー（teammate）のツール実行承認要求を
// リーダー側 UI へ橋渡しするモジュールスコープのシングルトン（Java の static フィールド＋static メソッドに相当）。
// 主な利用元:
// - packages/core/src/agents/team/TeamManager.ts（TOOL_WAITING_APPROVAL を受けて wrapConfirmWithBadge() → forwardApproval()。
//   false が返ったら emitTeammateApprovalRequest() でチームイベントとしてホストへ回す）
// - packages/core/src/tools/team-delete.ts（チーム削除時に unregisterLeader()）
// 【注意: 実装との差異】冒頭の説明では「チーム作成時に registerLeader() で登録する」とあるが、
// 本番コード内に registerLeader() の呼び出し箇所は見当たらない（テストのみ）。そのため現状は
// forwardApproval() が常に false を返し、チームイベント経由の経路が使われると考えられる。

// ─── Types ───────────────────────────────────────────────────
//
// 日本語
// ─── 型の定義（タイプ） ───

/**
 * Approval request forwarded from a teammate to the leader's UI.
 *
 * 日本語
 * チームメンバーからリーダーの UI へ転送した承認要求です。
 */
export interface ForwardedApproval {
  /** Teammate that needs approval. （承認を必要とするチームメンバーです。） */
  teammateName: string;
  /** Teammate's assigned color for UI badge. （UI のバッジに使用する、チームメンバーに割り当てた色です。） */
  teammateColor?: string;
  /** Original confirmation details (with onConfirm callback). （onConfirm コールバックを含む、元の確認情報です。） */
  details: ToolCallConfirmationDetails;
}

/**
 * Callbacks that the leader's UI registers on the bridge.
 *
 * 日本語
 * リーダーの UI がブリッジに登録するコールバックです。
 */
export interface LeaderApprovalCallbacks {
  /**
   * Push a teammate's tool approval request into the
   * leader's confirmation queue. The leader's UI will
   * render it alongside the leader's own pending approvals.
   *
   * 日本語
   * チームメンバーのツール承認要求をリーダーの確認キューに入れます。リーダーの UI は、自身の保留中の承認要求と並べて表示します。
   */
  enqueueApproval(approval: ForwardedApproval): void;
}

// ─── Singleton State ─────────────────────────────────────────
//
// 日本語
// シングルトンの状態

// 【補足】ES モジュールはプロセス内で 1 度だけ評価されるため、このモジュール変数はプロセス全体で 1 つ。
// 登録できるリーダーは同時に 1 人だけで、再登録すると上書きされる。
let leaderCallbacks: LeaderApprovalCallbacks | null = null;

// ─── Public API ──────────────────────────────────────────────
//
// 日本語
// 公開 API（パブリックな関数群）

/**
 * Register the leader's approval callbacks.
 * Called once when the team is created.
 *
 * 日本語
 * リーダーの承認用コールバックを登録します。チームを作るときに一度だけ呼び出します。
 */
export function registerLeader(callbacks: LeaderApprovalCallbacks): void {
  leaderCallbacks = callbacks;
}

/**
 * Get the currently registered leader callbacks, or null
 * if no leader is registered (startup race / not in a team).
 *
 * 日本語
 * 現在登録されているリーダーのコールバックを返します。起動時の競合やチームに属さないなどの理由でリーダーが未登録なら、null を返します。
 */
export function getLeader(): LeaderApprovalCallbacks | null {
  return leaderCallbacks;
}

/**
 * Unregister the leader. Called on team delete / cleanup.
 *
 * 日本語
 * リーダーの登録を解除します。チームの削除や後片付けで呼び出します。
 */
export function unregisterLeader(): void {
  leaderCallbacks = null;
}

/**
 * Forward a teammate's tool approval request to the leader.
 *
 * If the bridge is registered, the request is pushed to the
 * leader's approval queue. Returns true if forwarded.
 *
 * If no leader is registered (bridge is null), returns false.
 * The caller should fall back to a host-side permission channel
 * (e.g. emit a `TEAMMATE_APPROVAL_REQUEST` team event).
 *
 * 日本語
 * チームメンバーのツール承認要求をリーダーへ転送します。
 * ブリッジが登録済みならリーダーの承認キューに入れ、true を返します。
 * リーダーが未登録でブリッジが null なら false を返します。呼び出し元は、TEAMMATE_APPROVAL_REQUEST をチームイベントとして通知するなど、ホスト側の承認経路に切り替えます。
 */
export function forwardApproval(
  teammateName: string,
  teammateColor: string | undefined,
  details: ToolCallConfirmationDetails,
): boolean {
  if (!leaderCallbacks) {
    return false;
  }
  leaderCallbacks.enqueueApproval({
    teammateName,
    teammateColor,
    details,
  });
  return true;
}

/**
 * Create a wrapper around a teammate-tool confirmation that adds
 * the teammate's name as a UI badge. The wrapper's `onConfirm`
 * delegates to the supplied `respond` callback (from the
 * `AgentApprovalRequestEvent`) — using `original.onConfirm`
 * directly would throw because the agent-event boundary strips
 * that callback off.
 *
 * 日本語
 * チームメンバーのツール確認を包み、メンバー名を UI のバッジに追加します。ラッパーの onConfirm は AgentApprovalRequestEvent から受け取った respond に処理を委ねます。エージェントイベントの境界でコールバックを取り除くため、original.onConfirm を直接使うと例外になります。
 */
export function wrapConfirmWithBadge(
  original: Omit<ToolCallConfirmationDetails, 'onConfirm'> & {
    type: ToolCallConfirmationDetails['type'];
  },
  teammateName: string,
  respond: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>,
  _teammateColor?: string,
): ToolCallConfirmationDetails {
  // 【補足】スプレッド構文 `...original` で元の確認情報を浅くコピーし、title の先頭に「[メンバー名]」を付け、
  // onConfirm を respond に委譲する関数に差し替える。`Omit<T, 'onConfirm'>` は T から onConfirm を除いた型。
  // _teammateColor は現状未使用（先頭の _ は「意図的に未使用」の慣習）。
  // 最後の `as ToolCallConfirmationDetails` は、ユニオン型の各バリアントに合うことをコンパイラに断言する型アサーション。
  return {
    ...original,
    title: `[${teammateName}] ${original.title}`,
    onConfirm: async (
      outcome: ToolConfirmationOutcome,
      payload?: ToolConfirmationPayload,
    ) => {
      await respond(outcome, payload);
    },
  } as ToolCallConfirmationDetails;
}
