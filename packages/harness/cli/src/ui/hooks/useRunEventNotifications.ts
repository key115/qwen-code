/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef } from 'react';
import {
  StreamingState,
  type ConfirmationRequest,
  type HistoryItemWithoutId,
} from '../types.js';
import {
  BRAND_CLI_NAME,
  NotificationType,
  type Config,
} from '@qwen-code/core';
import { getPendingAttentionNotification } from '../utils/pendingAttentionNotification.js';
import {
  buildRunEventNotificationContent,
  notifyViaTerminal,
} from '../../utils/terminalNotifications.js';

// 【補足】このファイルの役割: ユーザーが端末から目を離している間に、
//   (a) ツール実行の承認・確認などユーザーの対応が必要になったとき（attention 通知）、
//   (b) モデルの応答が終わって入力待ちに戻ったとき（session_complete 通知）
// に、端末のデスクトップ通知（OSC エスケープシーケンス等）やユーザー定義の通知フック（Hook System）を発火するフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx。
// - 端末のフォーカス報告（focus event）を受け取れる端末では、フォーカス中は通知しない（見ているので不要）。
// 定数: 同じ内容の attention 通知を再送しない最短間隔（20 秒）。通知の連打を防ぐ。
const ATTENTION_NOTIFICATION_COOLDOWN_MS = 20_000;

interface RunEventNotificationParams {
  notificationsEnabled: boolean;
  isFocused: boolean;
  hasReceivedFocusEvent: boolean;
  streamingState: StreamingState;
  hasPendingActionRequired: boolean;
  pendingHistoryItems: HistoryItemWithoutId[];
  commandConfirmationRequest: ConfirmationRequest | null;
  authConsentRequest: ConfirmationRequest | null;
  hasConfirmUpdateExtensionRequests: boolean;
  terminalName?: string;
  config?: Config;
}

export function useRunEventNotifications({
  notificationsEnabled,
  isFocused,
  hasReceivedFocusEvent,
  streamingState,
  hasPendingActionRequired,
  pendingHistoryItems,
  commandConfirmationRequest,
  authConsentRequest,
  hasConfirmUpdateExtensionRequests,
  config,
}: RunEventNotificationParams): void {
  // 【補足】保留中の履歴項目や各種確認ダイアログから「今ユーザーの対応が必要なもの」を 1 つ求める。
  // 該当が無ければ null。key で「同じ対応待ちか」を識別する。
  const pendingAttentionNotification = useMemo(
    () =>
      getPendingAttentionNotification(
        pendingHistoryItems,
        commandConfirmationRequest,
        authConsentRequest,
        hasConfirmUpdateExtensionRequests,
      ),
    [
      pendingHistoryItems,
      commandConfirmationRequest,
      authConsentRequest,
      hasConfirmUpdateExtensionRequests,
    ],
  );

  // 【補足】前回の描画時の値を ref に覚えておき、「対応待ちに入った瞬間」「フォーカスが外れた瞬間」
  // 「応答が終わった瞬間」といった状態の“変化”を検出するために使う。
  const hadPendingAttentionRef = useRef(false);
  const previousFocusedRef = useRef(isFocused);
  const previousStreamingStateRef = useRef(streamingState);
  const lastSentAttentionNotificationRef = useRef<{
    key: string;
    sentAt: number;
  } | null>(null);

  useEffect(() => {
    if (!notificationsEnabled) {
      return;
    }

    const wasFocused = previousFocusedRef.current;
    previousFocusedRef.current = isFocused;

    const hasPendingAttention = pendingAttentionNotification !== null;
    const hadPendingAttention = hadPendingAttentionRef.current;
    hadPendingAttentionRef.current = hasPendingAttention;

    if (!hasPendingAttention) {
      lastSentAttentionNotificationRef.current = null;
      return;
    }

    const shouldSuppressForFocus = hasReceivedFocusEvent && isFocused;
    if (shouldSuppressForFocus) {
      return;
    }

    // 【補足】attention 通知を送る条件:
    //   - 対応待ちに新しく入った、または対応待ちの内容（key）が変わった
    //   - フォーカス報告に対応した端末なら、対応待ち中にフォーカスが外れた場合も送る
    // ただし同じ key をクールダウン期間内に送り済みなら送らない。
    const justEnteredAttentionState = !hadPendingAttention;
    const justLostFocus = wasFocused && !isFocused;
    const now = Date.now();
    const currentKey = pendingAttentionNotification.key;
    const lastSent = lastSentAttentionNotificationRef.current;
    const keyChanged = !lastSent || lastSent.key !== currentKey;
    const onCooldown =
      !!lastSent &&
      lastSent.key === currentKey &&
      now - lastSent.sentAt < ATTENTION_NOTIFICATION_COOLDOWN_MS;

    const shouldNotifyByStateChange = hasReceivedFocusEvent
      ? justEnteredAttentionState || justLostFocus || keyChanged
      : justEnteredAttentionState || keyChanged;

    if (!shouldNotifyByStateChange || onCooldown) {
      return;
    }

    lastSentAttentionNotificationRef.current = {
      key: currentKey,
      sentAt: now,
    };

    void notifyViaTerminal(
      notificationsEnabled,
      buildRunEventNotificationContent(pendingAttentionNotification.event),
    );
  }, [
    isFocused,
    hasReceivedFocusEvent,
    notificationsEnabled,
    pendingAttentionNotification,
  ]);

  useEffect(() => {
    const previousStreamingState = previousStreamingStateRef.current;
    previousStreamingStateRef.current = streamingState;

    // 【補足】Responding → Idle への遷移＝モデルの 1 ターンが完了した瞬間。
    // フォーカス中、または承認待ちなど別の対応が必要な場合（attention 通知側が担当）は完了通知を出さない。
    const justCompletedTurn =
      previousStreamingState === StreamingState.Responding &&
      streamingState === StreamingState.Idle;
    const shouldSuppressForFocus = hasReceivedFocusEvent && isFocused;

    if (
      !justCompletedTurn ||
      shouldSuppressForFocus ||
      hasPendingActionRequired
    ) {
      return;
    }

    // Terminal notification — gated by enableNotifications
    // 端末への通知は enableNotifications が有効な場合に限る。
    if (notificationsEnabled) {
      void notifyViaTerminal(
        true,
        buildRunEventNotificationContent({
          type: 'session_complete',
          detail: `${BRAND_CLI_NAME} finished responding.`,
        }),
      );
    }

    // Notification hook — always fire, not gated by enableNotifications
    // 通知フックは enableNotifications の値にかかわらず毎回実行する。
    void config
      ?.getHookSystem()
      ?.fireNotificationEvent(
        NotificationType.IdlePrompt,
        `${BRAND_CLI_NAME} finished responding and is awaiting input.`,
        { streamingState: 'idle' },
      );
  }, [
    streamingState,
    isFocused,
    hasReceivedFocusEvent,
    notificationsEnabled,
    config,
    hasPendingActionRequired,
  ]);
}
