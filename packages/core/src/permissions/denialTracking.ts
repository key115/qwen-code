/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * AUTO mode denial-tracking state machine.
 *
 * Protects users from infinite loops when the classifier persistently blocks
 * (LLM stuck in a dead-end) or persistently fails (infrastructure problem).
 * The exact blocked action may be retried once through DEFAULT-mode
 * confirmation. Calls that reach a consecutive threshold or the total denial
 * cap also fall back on that same call. The session itself stays in AUTO; only
 * the single offending call is downgraded.
 *
 * Block and unavailable counters cross-reset: they represent different
 * failure modes and should not accumulate together. Switching ApprovalMode
 * resets all counters.
 *
 * `total*` counters are cumulative for the session and trigger a total
 * denial cap even when the model avoids consecutive-cap thresholds by
 * alternating blocks, unavailable verdicts, and allowed calls.
 * Only one pending retry fingerprint is stored; a later classifier block for
 * another action replaces it.
 */

/** Reasons the orchestrator may choose to fall back to manual approval. （オーケストレーターが手動の承認に切り替える理由です。） */
export type DenialFallbackReason =
  | 'classifier_blocked_retry'
  | 'consecutive_block'
  | 'consecutive_unavailable'
  | 'total_denial';

export interface AutoModeDenialState {
  consecutiveBlock: number;
  consecutiveUnavailable: number;
  totalBlock: number;
  totalUnavailable: number;
  pendingManualRetryFingerprint?: string;
}

export const AUTO_MODE_DENIAL_LIMITS = {
  maxConsecutiveBlock: 3,
  maxConsecutiveUnavailable: 2,
  maxTotalDenials: 20,
} as const;

function hasReachedTotalCap(state: AutoModeDenialState): boolean {
  return (
    state.totalBlock + state.totalUnavailable >=
    AUTO_MODE_DENIAL_LIMITS.maxTotalDenials
  );
}

/** Freshly-initialised state with all counters zero. （すべてのカウンターがゼロである初期状態です。） */
export function createDenialState(): AutoModeDenialState {
  return {
    consecutiveBlock: 0,
    consecutiveUnavailable: 0,
    totalBlock: 0,
    totalUnavailable: 0,
  };
}

/** Format denial counters for AUTO-mode debug logs. （AUTO モードのデバッグログ用に拒否のカウンターを書式化します。） */
export function formatDenialStateLog(state: AutoModeDenialState): string {
  return (
    `consecutiveBlock=${state.consecutiveBlock}, ` +
    `consecutiveUnavailable=${state.consecutiveUnavailable}, ` +
    `totalBlock=${state.totalBlock}, ` +
    `totalUnavailable=${state.totalUnavailable}`
  );
}

/** True when a fallback reason came from denial tracking. （拒否の追跡がフォールバックの理由であれば true です。） */
export function isDenialFallbackReason(
  reason: string,
): reason is DenialFallbackReason {
  return (
    reason === 'consecutive_block' ||
    reason === 'classifier_blocked_retry' ||
    reason === 'consecutive_unavailable' ||
    reason === 'total_denial'
  );
}

/** Record a successful (allow) decision. Resets both consecutive counters. （許可された判定を記録し、連続回数を数える両方のカウンターをリセットします。） */
export function recordAllow(
  state: AutoModeDenialState,
  actionFingerprint?: string,
): AutoModeDenialState {
  const clearsPendingRetry =
    actionFingerprint !== undefined &&
    state.pendingManualRetryFingerprint === actionFingerprint;
  if (
    state.consecutiveBlock === 0 &&
    state.consecutiveUnavailable === 0 &&
    !clearsPendingRetry
  ) {
    return state; // no-op（何もしません。）
  }
  const next = {
    ...state,
    consecutiveBlock: 0,
    consecutiveUnavailable: 0,
  };
  if (clearsPendingRetry) delete next.pendingManualRetryFingerprint;
  return next;
}

/**
 * Record a classifier-policy block. Increments `consecutiveBlock` and
 * `totalBlock`; cross-resets `consecutiveUnavailable`.
 *
 * 日本語
 * 分類器のポリシーによって拒否された結果を記録します。`consecutiveBlock` と `totalBlock` を増やし、`consecutiveUnavailable` をリセットします。
 */
export function recordBlock(
  state: AutoModeDenialState,
  actionFingerprint?: string,
): AutoModeDenialState {
  return {
    ...state,
    consecutiveBlock: state.consecutiveBlock + 1,
    consecutiveUnavailable: 0,
    totalBlock: state.totalBlock + 1,
    totalUnavailable: state.totalUnavailable,
    ...(actionFingerprint
      ? { pendingManualRetryFingerprint: actionFingerprint }
      : {}),
  };
}

/**
 * Record a classifier-unavailable (infrastructure failure) outcome.
 * Increments `consecutiveUnavailable` and `totalUnavailable`; cross-resets
 * `consecutiveBlock`.
 *
 * 日本語
 * インフラの障害で分類器を利用できなかった結果を記録します。`consecutiveUnavailable` と `totalUnavailable` を増やし、`consecutiveBlock` をリセットします。
 */
export function recordUnavailable(
  state: AutoModeDenialState,
): AutoModeDenialState {
  return {
    ...state,
    consecutiveBlock: 0,
    consecutiveUnavailable: state.consecutiveUnavailable + 1,
    totalBlock: state.totalBlock,
    totalUnavailable: state.totalUnavailable + 1,
  };
}

/**
 * Decide whether a tool call should bypass the classifier and fall back to
 * DEFAULT-mode confirmation. The fallback applies to a single call only; the
 * session remains in AUTO. The total denial cap takes precedence over
 * consecutive caps so alternating denial modes cannot avoid fallback.
 *
 * 日本語
 * ツール呼び出しを分類器に渡さず、DEFAULT モードと同じ確認に切り替えるか判定します。適用するのは今回の呼び出しだけで、セッションは AUTO のままです。異なる理由の拒否が交互に発生しても切り替えを避けられないよう、連続回数の上限より総数の上限を優先します。
 */
export function shouldFallback(
  state: AutoModeDenialState,
  actionFingerprint?: string,
): { fallback: true; reason: DenialFallbackReason } | { fallback: false } {
  if (hasReachedTotalCap(state)) {
    return { fallback: true, reason: 'total_denial' };
  }
  if (state.consecutiveBlock >= AUTO_MODE_DENIAL_LIMITS.maxConsecutiveBlock) {
    return { fallback: true, reason: 'consecutive_block' };
  }
  if (
    state.consecutiveUnavailable >=
    AUTO_MODE_DENIAL_LIMITS.maxConsecutiveUnavailable
  ) {
    return { fallback: true, reason: 'consecutive_unavailable' };
  }
  if (
    actionFingerprint !== undefined &&
    state.pendingManualRetryFingerprint === actionFingerprint
  ) {
    return { fallback: true, reason: 'classifier_blocked_retry' };
  }
  return { fallback: false };
}

/** Consume the one-shot manual retry before its confirmation is displayed. （確認を表示する前に、1回限りの手動再試行を消費します。） */
export function consumePendingManualRetry(
  state: AutoModeDenialState,
): AutoModeDenialState {
  if (state.pendingManualRetryFingerprint === undefined) return state;
  const next = { ...state };
  delete next.pendingManualRetryFingerprint;
  return next;
}

/**
 * Called after the user manually approves a fallback-prompted tool call.
 * Resets BOTH consecutive counters so the agent can resume normal AUTO flow.
 * If the total denial cap was reached, also clears total counters so the
 * session does not stay permanently pinned to manual prompts.
 *
 * A manual approval signals the user accepted the action, and the next call
 * should re-engage the classifier. If the classifier or its infrastructure is
 * still degraded, the next call's verdict will simply re-arm the appropriate
 * counter (one block / one unavailable) — same recovery curve as initial
 * onset, no permanent lock-out. Resetting only `consecutiveBlock` (the
 * original v1 behaviour) created an asymmetry: a transient API blip past
 * `maxConsecutiveUnavailable` would permanently downgrade the rest of the
 * session to manual approval even after the user approved the fallback
 * prompt, until ApprovalMode toggled.
 *
 * 日本語
 * フォールバックによる確認で、ユーザーがツール呼び出しを手動承認した後に呼ばれます。連続回数を数える両方のカウンターをリセットし、通常の AUTO モードの処理に戻せるようにします。拒否の総数が上限に達していた場合は、セッションがずっと手動確認に固定されないよう、総数のカウンターもリセットします。
 * 手動承認はユーザーが操作を許可したことを示すため、次の呼び出しから分類器を再び使います。分類器やインフラの不調が続いていれば、次の判定に応じて該当するカウンターが再び 1（拒否か利用不可）になり、当初と同様に復旧する機会があります。当初の v1 では `consecutiveBlock` だけをリセットしていたため、API の一時的な不調で `maxConsecutiveUnavailable` に達すると、フォールバックの確認でユーザーが承認しても、ApprovalMode を切り替えるまで手動承認が続くという非対称な挙動になっていました。
 */
export function recordFallbackApprove(
  state: AutoModeDenialState,
): AutoModeDenialState {
  if (hasReachedTotalCap(state)) {
    return {
      ...state,
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    };
  }
  if (state.consecutiveBlock === 0 && state.consecutiveUnavailable === 0) {
    return state;
  }
  return { ...state, consecutiveBlock: 0, consecutiveUnavailable: 0 };
}

// (No `recordFallbackReject` helper: rejection deliberately leaves
// counters unchanged. The invariant is enforced by simply not calling
// any state-mutating function on the reject path — adding a no-op
// helper would invite future maintainers to wire it in and create
// drift between the doc'd "reject preserves state" rule and code.)
//
// 日本語
// （拒否時にはカウンターを変更しないため、`recordFallbackReject` はありません。
// この条件は、拒否時に状態を変更する関数を
// 呼び出さないことで保ちます。何もしないヘルパーを加えると、
// 後から保守担当者がそれを処理に組み込み、文書の
// 「拒否時に状態を維持する」という規則とコードが食い違うおそれがあります。）

/**
 * True when a `ToolConfirmationOutcome` represents the user approving
 * the call (any kind of "proceed"). Shared between the CLI scheduler's
 * outcome handler and the ACP Session's outcome handler so adding a new
 * approve-shaped outcome can't drift between the two paths.
 *
 * Cancel / abort intentionally not handled — they leave denialTracking
 * untouched on the AUTO-fallback path. Caller decides.
 *
 * 日本語
 * `ToolConfirmationOutcome` がユーザーによる承認（いずれかの「続行」）を表す場合に true です。CLI スケジューラーと ACP Session の結果ハンドラーで共用し、新しい承認結果が追加されたときに両者の処理が食い違わないようにします。
 * AUTO モードのフォールバックでのキャンセルや中断は呼び出し元が扱い、ここでは denialTracking を変更しません。
 */
export function isApproveOutcome(outcome: string): boolean {
  return (
    outcome === 'proceed_once' ||
    outcome === 'proceed_once_and_switch_to_default' ||
    outcome === 'proceed_always' ||
    outcome === 'proceed_always_project' ||
    outcome === 'proceed_always_user' ||
    // The per-server and per-tool "always allow" buttons. They are older than
    // the project/user pair above but still reach here -- web-shell's
    // ToolApproval sends them, and background-tasks, tool-call-decision and
    // the ACP Session all count them as approvals. Omitting them here meant a
    // user who approved a fallen-back call with one of these two buttons did
    // not clear the AUTO denial counters, so the session kept prompting.
    //
    // 日本語
    // サーバー単位とツール単位の「常に許可」ボタンです。上の
    // プロジェクト単位とユーザー単位のボタンより以前からあり、今もここに到達します。
    // web-shell の ToolApproval が結果を送り、background-tasks、tool-call-decision、
    // ACP Session ではいずれも承認として数えます。ここに含めなかったときは、
    // フォールバックした呼び出しをどちらかのボタンで承認したユーザーの
    // AUTO モードの拒否カウンターが消去されず、確認が繰り返されていました。
    outcome === 'proceed_always_server' ||
    outcome === 'proceed_always_tool' ||
    outcome === 'modify_with_editor'
  );
}

/**
 * Reset every counter. Called when the user switches ApprovalMode (a
 * deliberate change of intent invalidates the historic signal).
 *
 * 日本語
 * すべてのカウンターをリセットします。ユーザーが ApprovalMode を切り替えた場合に呼ばれます。意図的な変更により、それまでの判定履歴が無効になるためです。
 */
export function resetDenialState(): AutoModeDenialState {
  return createDenialState();
}
