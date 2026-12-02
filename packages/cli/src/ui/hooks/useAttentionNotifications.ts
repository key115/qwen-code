/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef } from 'react';
import { StreamingState } from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { captureHookExecutionOwner } from '@qwen-code/qwen-code-core/hooks/hook-execution-context.js';
import { fireNotificationHook } from '@qwen-code/qwen-code-core/core/toolHookTriggers.js';
import { NotificationType } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { TerminalNotification } from './useTerminalNotification.js';
import type {
  TrackedExecutingToolCall,
  TrackedToolCall,
} from './useReactToolScheduler.js';
import type { PendingBackgroundApproval } from '../components/background-view/BackgroundTasksPill.js';
import { sendNotification } from '../../services/notificationService.js';

// 【補足】このファイルの役割: ユーザーの注意が必要なとき（ツール承認待ち、長時間タスクの完了）に、
// 端末がフォーカスされていなければデスクトップ通知・端末ベルを出すフック。あわせて idle 移行時に
// Notification フック（ユーザー定義のフックスクリプト、NotificationType.IdlePrompt）を発火する。
// 呼び出し元: packages/cli/src/ui/AppContainer.tsx。通知の送出は
// packages/cli/src/services/notificationService.ts の sendNotification()。
// 3 つの useEffect がそれぞれ独立した通知を担当する:
// 1. バックグラウンドのエージェント／ワークフローが保留した承認の通知
// 2. メインセッションの承認待ち（WaitingForConfirmation）の通知
// 3. 長時間（20 秒以上）応答した後に idle に戻ったときの通知と、idle_prompt フックの発火

// 【補足】応答にかかった時間がこの秒数以上なら「長時間タスク」とみなし、完了時に通知する。
export const LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS = 20;

const NOTIFICATION_TITLE = 'Qwen Code';

// The two accepted values for `general.notificationMode`:
//   - 'all' (default, historical behavior) — fire on every WaitingForConfirmation
//     transition AND on long-task idle.
//   - 'task-complete' — suppress per-approval notifications; only fire on
//     long-task idle. Requested in #6898: users driving many tool approvals
//     otherwise get "几十次弹窗" per task.
// The value read from settings is defensively narrowed at the call site — an
// unknown value falls back to 'all' rather than silently disabling approval
// notifications.
//
// 日本語
// `general.notificationMode` が受け付ける 2 つの値:
//   - 'all'（既定、従来の挙動）— WaitingForConfirmation への遷移のたびに通知し、長時間タスクの
//     完了（idle 化）でも通知する。
//   - 'task-complete' — 承認ごとの通知を抑止し、長時間タスクの完了時だけ通知する。#6898 での要望:
//     多数のツール承認を行うユーザーは、1 タスクあたり「几十次弹窗」（数十回のポップアップ）を受けてしまう。
// 設定から読んだ値は呼び出し箇所で防御的に絞り込む — 未知の値は承認通知を黙って無効にするのではなく
// 'all' にフォールバックする。
export type NotificationMode = 'all' | 'task-complete';

interface UseAttentionNotificationsOptions {
  isFocused: boolean;
  streamingState: StreamingState;
  elapsedTime: number;
  settings: LoadedSettings;
  config?: Config;
  terminal: TerminalNotification;
  pendingToolCalls?: TrackedToolCall[];
  /** Approvals parked by background agents and workflows, oldest first. （バックグラウンドのエージェントやワークフローが保留中の承認。古い順） */
  backgroundApprovals?: readonly PendingBackgroundApproval[];
}

export const useAttentionNotifications = ({
  isFocused,
  streamingState,
  elapsedTime,
  settings,
  config,
  terminal,
  pendingToolCalls,
  backgroundApprovals,
}: UseAttentionNotificationsOptions) => {
  // 【補足】general.terminalBell が未設定なら通知を有効（true）とする。false ならデスクトップ通知・ベルを一切出さない
  // （idle_prompt フックの発火はこの設定に関係なく行われる）。
  const terminalBellEnabled: boolean =
    (settings?.merged?.general?.terminalBell as boolean) ?? true;
  // Only 'task-complete' suppresses the per-approval notification; any other
  // value (including missing / legacy configs) preserves the historical "all"
  // behavior. See #6898.
  // 承認ごとの通知を抑止するのは 'task-complete' だけ。それ以外の値（未設定や古い設定を含む）は
  // 従来の "all" の挙動を保つ。#6898 を参照。
  const notificationMode: NotificationMode =
    (settings?.merged?.general as { notificationMode?: unknown } | undefined)
      ?.notificationMode === 'task-complete'
      ? 'task-complete'
      : 'all';
  const approvalNotificationsEnabled = notificationMode === 'all';

  // 【補足】通知の重複送信を防ぐためのフラグ類（再レンダーを起こさないよう ref で保持）:
  // awaitingNotificationSentRef=承認待ち通知を送信済みか、respondingElapsedRef=直近の応答の経過秒数、
  // idleNotificationSentRef=idle_prompt フックを発火済みか。
  const awaitingNotificationSentRef = useRef(false);
  const respondingElapsedRef = useRef(0);
  const idleNotificationSentRef = useRef(false);

  // Extract the awaiting tool name as a primitive so the effect doesn't
  // re-fire on every render due to pendingToolCalls array identity changes.
  // 承認待ちのツール名をプリミティブ（文字列）として取り出し、pendingToolCalls 配列の参照が
  // 変わるたびに effect が再実行されないようにする。
  const awaitingToolName = useMemo(() => {
    const awaitingTool = pendingToolCalls?.find(
      (tc) => tc.status === 'awaiting_approval',
    );
    if (awaitingTool) return awaitingTool.request.name;
    // A foreground subagent's prompt rides on the executing Agent call's live
    // output. Only name a tool if the active prompt is unambiguous.
    // フォアグラウンドのサブエージェントの承認要求は、実行中の Agent 呼び出しのライブ出力に載っている。
    // 有効な承認要求が一意に決まる場合にだけツール名を出す。
    // 【補足】承認待ちのサブエージェントが複数ある、または 1 つの中で承認待ちが 1 件でない場合は
    // undefined を返し、汎用メッセージ（"waiting for your input"）にする。
    let subagentToolName: string | undefined;
    for (const tc of pendingToolCalls ?? []) {
      if (tc.status !== 'executing') continue;
      const liveOutput = (tc as TrackedExecutingToolCall).liveOutput;
      if (
        typeof liveOutput === 'object' &&
        liveOutput !== null &&
        'type' in liveOutput &&
        liveOutput.type === 'task_execution' &&
        liveOutput.pendingConfirmation != null
      ) {
        if (subagentToolName !== undefined) return undefined;
        const awaitingCalls = liveOutput.toolCalls?.filter(
          (call) => call.status === 'awaiting_approval',
        );
        if (awaitingCalls?.length !== 1) return undefined;
        subagentToolName = awaitingCalls[0].name;
      }
    }
    return subagentToolName;
  }, [pendingToolCalls]);

  // Approvals parked by background agents and workflows never put the main
  // session into WaitingForConfirmation, so they need their own trigger.
  // Each one notifies once per unfocused stretch, keyed by a primitive
  // signature so array identity changes don't re-run the effect.
  //
  // 日本語
  // バックグラウンドのエージェントやワークフローが保留した承認は、メインセッションを
  // WaitingForConfirmation にしないので、独自の通知トリガーが必要。各承認は、フォーカスが外れている
  // 一続きの期間ごとに 1 回だけ通知する。配列の参照変化で effect が再実行されないよう、
  // プリミティブな署名（JSON 文字列）をキーにしている。
  const backgroundApprovalSignature = useMemo(
    () =>
      JSON.stringify(
        (backgroundApprovals ?? []).map((approval) => [
          approval.key,
          approval.toolName,
        ]),
      ),
    [backgroundApprovals],
  );
  const notifiedBackgroundApprovalsRef = useRef(new Set<string>());

  useEffect(() => {
    const pending = (
      JSON.parse(backgroundApprovalSignature) as Array<[string, string]>
    ).map(([key, toolName]) => ({ key, toolName }));
    // 【補足】既に解決された（一覧から消えた）承認のキーは「通知済み」集合からも取り除く。
    const notified = notifiedBackgroundApprovalsRef.current;
    const pendingKeys = new Set(pending.map((approval) => approval.key));
    for (const key of notified) {
      if (!pendingKeys.has(key)) notified.delete(key);
    }
    if (isFocused) {
      // Re-arm, like the main prompt: losing focus again with an approval
      // still parked notifies again.
      // メインのプロンプトと同様に再設定する: 承認が保留されたまま再びフォーカスを失うと、また通知する。
      notified.clear();
      return;
    }
    // Defer these alerts until the main prompt clears.
    // メインのプロンプト（承認待ち）が解消されるまで、これらの通知は後回しにする。
    if (streamingState === StreamingState.WaitingForConfirmation) return;
    if (!terminalBellEnabled || !approvalNotificationsEnabled) return;
    for (const { key, toolName } of pending) {
      if (notified.has(key)) continue;
      sendNotification(
        {
          message: toolName
            ? `Qwen Code needs your permission to use ${toolName}`
            : 'Qwen Code is waiting for your input',
          title: NOTIFICATION_TITLE,
        },
        terminal,
        terminalBellEnabled,
      );
      notified.add(key);
    }
  }, [
    backgroundApprovalSignature,
    isFocused,
    streamingState,
    terminalBellEnabled,
    approvalNotificationsEnabled,
    terminal,
  ]);

  // 【補足】メインセッションの承認待ち通知。承認待ち・非フォーカス・未送信・通知有効のときに 1 回だけ送る。
  // 承認待ちを抜けるかフォーカスが戻ったら送信済みフラグを戻し、次の承認待ちで再び通知できるようにする。
  useEffect(() => {
    if (
      streamingState === StreamingState.WaitingForConfirmation &&
      !isFocused &&
      !awaitingNotificationSentRef.current &&
      terminalBellEnabled &&
      approvalNotificationsEnabled
    ) {
      const message = awaitingToolName
        ? `Qwen Code needs your permission to use ${awaitingToolName}`
        : 'Qwen Code is waiting for your input';

      sendNotification(
        { message, title: NOTIFICATION_TITLE },
        terminal,
        terminalBellEnabled,
      );
      awaitingNotificationSentRef.current = true;
    }

    if (streamingState !== StreamingState.WaitingForConfirmation || isFocused) {
      awaitingNotificationSentRef.current = false;
    }
  }, [
    isFocused,
    streamingState,
    terminalBellEnabled,
    approvalNotificationsEnabled,
    terminal,
    awaitingToolName,
  ]);

  // 【補足】長時間タスク完了の通知と idle_prompt フック。Responding 中は経過時間を記録し続け、
  // Idle になった時点で記録が閾値以上かつ非フォーカスなら通知する（notificationMode に関係なく送る）。
  // idle_prompt フックは idle に入るたびに 1 回だけ、フックが無効化されていなければ発火する。
  // フックの結果が端末シーケンス（例: タイトル変更やベル）を返したら、それを端末へ書き出す。
  useEffect(() => {
    if (streamingState === StreamingState.Responding) {
      respondingElapsedRef.current = elapsedTime;
      idleNotificationSentRef.current = false;
      return;
    }

    if (streamingState === StreamingState.Idle) {
      const wasLongTask =
        respondingElapsedRef.current >=
        LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS;
      if (wasLongTask && !isFocused && terminalBellEnabled) {
        sendNotification(
          {
            message: 'Qwen Code is waiting for your input',
            title: NOTIFICATION_TITLE,
          },
          terminal,
          terminalBellEnabled,
        );
      }
      respondingElapsedRef.current = 0;

      // Fire idle_prompt notification hook when entering idle state
      // idle 状態に入ったときに idle_prompt 通知フックを発火する
      if (config && !idleNotificationSentRef.current) {
        const messageBus = config.getMessageBus();
        const hooksEnabled = !config.getDisableAllHooks();
        if (hooksEnabled && messageBus) {
          fireNotificationHook(
            messageBus,
            'Qwen Code is waiting for your input',
            NotificationType.IdlePrompt,
            'Waiting for input',
            undefined,
            captureHookExecutionOwner(config, null),
          )
            .then((hookResult) => {
              if (hookResult.terminalSequence) {
                terminal.writeTerminalSequence(hookResult.terminalSequence);
              }
            })
            .catch(() => {
              // Silently ignore errors - fireNotificationHook has internal error handling
              //
              // 日本語
              // fireNotificationHook は内部でエラー処理を行うので、ここではエラーを通知しない。
            });
        }
        idleNotificationSentRef.current = true;
      }
      return;
    }

    idleNotificationSentRef.current = false;
  }, [
    streamingState,
    elapsedTime,
    isFocused,
    terminalBellEnabled,
    config,
    terminal,
  ]);
};
