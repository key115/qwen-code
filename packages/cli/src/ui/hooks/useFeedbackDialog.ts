// 【補足】このファイルの役割: 会話の区切り（AI の応答が終わってアイドルになった時点）で、
// ユーザーに満足度フィードバック（Good / Bad / Fine）を尋ねるダイアログを確率的に表示するフック。
// 表示条件（利用統計が有効、設定で無効化されていない、セッションが十分に長い、25% の抽選、
// 前回表示から 24 時間経過＝疲労（fatigue）対策）をすべて満たしたときだけ開く。
// 回答はテレメトリ（telemetry/loggers.ts の logUserFeedback）に送られ、表示時刻はユーザー設定に保存される。
// 主な呼び出し元: ui/AppContainer.tsx。ダイアログ本体は ui/FeedbackDialog.tsx。
import { useState, useCallback, useEffect } from 'react';
import * as fs from 'node:fs';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { logUserFeedback } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { UserFeedbackEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import type { UserFeedbackRating } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isNodeError } from '@qwen-code/qwen-code-core/utils/errors.js';
import { StreamingState, MessageType, type HistoryItem } from '../types.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import { FEEDBACK_OPTIONS } from '../FeedbackDialog.js';
import stripJsonComments from 'strip-json-comments';

const FEEDBACK_SHOW_PROBABILITY = 0.25; // 25% probability of showing feedback dialog （フィードバックダイアログを表示する確率 25%）
const MIN_TOOL_CALLS = 10; // Minimum tool calls to show feedback dialog （表示に必要なツール呼び出しの最小回数）
const MIN_USER_MESSAGES = 5; // Minimum user messages to show feedback dialog （表示に必要なユーザーメッセージの最小数）

// Fatigue mechanism constants
// 疲労（fatigue）対策の定数。何度も聞いてユーザーをうんざりさせないための仕組み。
const FEEDBACK_COOLDOWN_HOURS = 24; // Hours to wait before showing feedback dialog again （再表示までに待つ時間）
const debugLogger = createDebugLogger('FEEDBACK_DIALOG');

/**
 * Check if the last message in the conversation history is an AI response
 *
 * 日本語
 * 会話履歴の最後のメッセージが AI の応答かどうかを判定する。
 * 【補足】MessageType.GEMINI は歴史的経緯（Gemini CLI からのフォーク）による名前で、モデル応答全般を表す。
 */
const lastMessageIsAIResponse = (history: HistoryItem[]): boolean =>
  history.length > 0 && history[history.length - 1].type === MessageType.GEMINI;

/**
 * Read feedbackLastShownTimestamp directly from the user settings file
 *
 * 日本語
 * ユーザー設定ファイルから feedbackLastShownTimestamp を直接読み取る。
 * 【補足】メモリ上の LoadedSettings ではなくファイルを毎回読むのは、同時に動いている
 * 別の CLI セッションが書き込んだ値も反映するため（「セッションをまたいだ疲労対策」）【推測】。
 * 設定ファイルはコメント付き JSON なので strip-json-comments で除去してからパースする。
 * ファイルがない（ENOENT）場合は警告を出さず 0（＝一度も表示していない）を返す。
 */
const getFeedbackLastShownTimestampFromFile = (): number => {
  try {
    const userSettingsPath = Storage.getGlobalSettingsPath();
    if (fs.existsSync(userSettingsPath)) {
      const content = fs.readFileSync(userSettingsPath, 'utf-8');
      const settings = JSON.parse(stripJsonComments(content));
      return settings?.ui?.feedbackLastShownTimestamp ?? 0;
    }
  } catch (error) {
    if (isNodeError(error) && error.code !== 'ENOENT') {
      debugLogger.warn(
        'Failed to read feedbackLastShownTimestamp from settings file:',
        error,
      );
    }
  }
  return 0;
};

/**
 * Check if we should show the feedback dialog based on fatigue mechanism
 *
 * 日本語
 * 疲労対策の観点から、フィードバックダイアログを表示してよいかを判定する（前回表示から 24 時間以上経過していれば true）。
 */
const shouldShowFeedbackBasedOnFatigue = (): boolean => {
  const feedbackLastShownTimestamp = getFeedbackLastShownTimestampFromFile();

  const now = Date.now();
  const timeSinceLastShown = now - feedbackLastShownTimestamp;
  const cooldownMs = FEEDBACK_COOLDOWN_HOURS * 60 * 60 * 1000;

  return timeSinceLastShown >= cooldownMs;
};

/**
 * Check if the session meets the minimum requirements for showing feedback
 * Either tool calls > 10 OR user messages > 5
 *
 * 日本語
 * セッションがフィードバックを表示するための最低条件を満たしているかを判定する。
 * ツール呼び出しが 10 回超、またはユーザーメッセージが 5 件超のどちらかを満たせばよい。
 */
export const meetsMinimumSessionRequirements = (
  sessionStats: SessionStatsState,
): boolean => {
  const toolCallsCount = sessionStats.metrics.tools.totalCalls;
  const userMessagesCount = sessionStats.userPromptCount;

  return (
    toolCallsCount > MIN_TOOL_CALLS || userMessagesCount > MIN_USER_MESSAGES
  );
};

export interface UseFeedbackDialogProps {
  config: Config;
  settings: LoadedSettings;
  streamingState: StreamingState;
  history: HistoryItem[];
  sessionStats: SessionStatsState;
}

export const useFeedbackDialog = ({
  config,
  settings,
  streamingState,
  history,
  sessionStats,
}: UseFeedbackDialogProps) => {
  // Feedback dialog state
  // フィードバックダイアログの状態。
  // 【補足】isFeedbackDismissedTemporarily は「今回はスキップ」で一時的に閉じたことを表し、
  // 次の AI 応答が始まるまで再表示を抑止する（下の effect でリセット）。
  const [isFeedbackDialogOpen, setIsFeedbackDialogOpen] = useState(false);
  const [isFeedbackDismissedTemporarily, setIsFeedbackDismissedTemporarily] =
    useState(false);

  const openFeedbackDialog = useCallback(() => {
    setIsFeedbackDialogOpen(true);
  }, []);

  const closeFeedbackDialog = useCallback(
    () => setIsFeedbackDialogOpen(false),
    [],
  );

  const temporaryCloseFeedbackDialog = useCallback(() => {
    setIsFeedbackDialogOpen(false);
    setIsFeedbackDismissedTemporarily(true);
  }, []);

  const submitFeedback = useCallback(
    (rating: number) => {
      // Only create and log feedback event for ratings 1-3 (GOOD, BAD, FINE)
      // Rating 0 (DISMISS) should not trigger any telemetry
      //
      // 日本語
      // フィードバックイベントの作成と記録は評価 1〜3（GOOD、BAD、FINE）のときだけ行う。
      // 評価 0（DISMISS）ではテレメトリを一切送らない。
      if (rating >= FEEDBACK_OPTIONS.GOOD && rating <= FEEDBACK_OPTIONS.FINE) {
        const feedbackEvent = new UserFeedbackEvent(
          sessionStats.sessionId,
          rating as UserFeedbackRating,
          config.getModel(),
          config.getApprovalMode(),
        );

        logUserFeedback(config, feedbackEvent);
      }

      // Record the timestamp when feedback dialog is submitted
      // フィードバックダイアログが送信された時刻を記録する（DISMISS の場合も記録され、疲労対策の起点になる）。
      settings.setValue(
        SettingScope.User,
        'ui.feedbackLastShownTimestamp',
        Date.now(),
      );

      closeFeedbackDialog();
    },
    [closeFeedbackDialog, sessionStats.sessionId, config, settings],
  );

  useEffect(() => {
    const checkAndShowFeedback = () => {
      if (streamingState === StreamingState.Idle && history.length > 0) {
        // Show feedback dialog if:
        // 1. Qwen logger is enabled (required for feedback submission)
        // 2. User feedback is enabled in settings
        // 3. The last message is an AI response
        // 4. Random chance (25% probability)
        // 5. Meets minimum requirements (tool calls > 10 OR user messages > 5)
        // 6. Fatigue mechanism allows showing (not shown recently across sessions)
        // 7. Not temporarily dismissed
        //
        // 日本語
        // 次の条件をすべて満たすときにフィードバックダイアログを表示する:
        // 1. Qwen ロガーが有効（フィードバック送信に必要）
        // 2. 設定でユーザーフィードバックが有効
        // 3. 最後のメッセージが AI の応答
        // 4. 抽選に当たる（確率 25%）
        // 5. 最低条件を満たす（ツール呼び出し 10 回超、またはユーザーメッセージ 5 件超）
        // 6. 疲労対策が表示を許可している（セッションをまたいで最近表示していない）
        // 7. 一時的に閉じられていない
        // 【補足】1 は config.getUsageStatisticsEnabled()（利用統計の有効化）で判定している。
        // Math.random() による抽選は effect が走るたびに行われる点に注意（依存値が変わるたびに再抽選）。
        if (
          !config.getUsageStatisticsEnabled() ||
          settings.merged.ui?.enableUserFeedback === false ||
          !lastMessageIsAIResponse(history) ||
          Math.random() > FEEDBACK_SHOW_PROBABILITY ||
          !meetsMinimumSessionRequirements(sessionStats) ||
          isFeedbackDismissedTemporarily
        ) {
          return;
        }

        // Check fatigue mechanism (synchronous)
        // 疲労対策を確認する（同期処理。ファイルを同期的に読む）。
        if (shouldShowFeedbackBasedOnFatigue()) {
          openFeedbackDialog();
        }
      }
    };

    checkAndShowFeedback();
  }, [
    streamingState,
    history,
    sessionStats,
    isFeedbackDialogOpen,
    isFeedbackDismissedTemporarily,
    openFeedbackDialog,
    settings.merged.ui?.enableUserFeedback,
    config,
  ]);

  // Reset temporary dismissal when a new AI response starts streaming
  // 新しい AI 応答のストリーミングが始まったら、一時的なスキップ状態をリセットする。
  useEffect(() => {
    if (
      streamingState === StreamingState.Responding &&
      isFeedbackDismissedTemporarily
    ) {
      setIsFeedbackDismissedTemporarily(false);
    }
  }, [streamingState, isFeedbackDismissedTemporarily]);

  return {
    isFeedbackDialogOpen,
    openFeedbackDialog,
    closeFeedbackDialog,
    temporaryCloseFeedbackDialog,
    submitFeedback,
  };
};
