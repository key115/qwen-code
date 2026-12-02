/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル応答中に表示する「ローディングインジケーター」用の値を計算するフック。
// 経過時間（useTimer）、承認待ちの文言、タスク開始時点のトークン数・ストリーミング文字数（＝そこからの差分で
// 「このタスクで何トークン生成したか」を表示するための基準値）を返す。
// 主な呼び出し元: ui/AppContainer.tsx。
// ストリーミング状態の遷移に応じた処理:
//   - 承認待ち → 応答中: タイマーをリセットし、基準値を現在値に更新（承認後は新しいタスクとして数え直す）
//   - 応答中 → アイドル: タイマーと基準値をリセット
//   - それ以外から応答中へ: 基準値を現在値に設定
//   - 承認待ち中: その時点の経過時間を保持して表示（タイマーは止まる）
// ツール実行中（isToolExecuting）は、その間に増えたトークン／文字数を基準値側にも加算し、
// 表示上の「生成量」がツール実行中に増えないようにしている（一時停止の扱い）。
import { StreamingState } from '../types.js';
import { useTimer } from './useTimer.js';
import { t } from '../../i18n/index.js';
import { useState, useEffect, useRef } from 'react';

export const useLoadingIndicator = (
  streamingState: StreamingState,
  currentCandidatesTokens?: number,
  currentStreamingChars?: number,
  isToolExecuting = false,
) => {
  const [timerResetKey, setTimerResetKey] = useState(0);
  const isTimerActive = streamingState === StreamingState.Responding;

  // 【補足】useTimer(isActive, resetKey, isPaused)（ui/hooks/useTimer.ts）。timerResetKey を増やすと
  // タイマーが 0 から数え直され、応答中にツールを実行している間は一時停止する。
  const elapsedTimeFromTimer = useTimer(
    isTimerActive,
    timerResetKey,
    isTimerActive && isToolExecuting,
  );

  const currentLoadingPhrase =
    streamingState === StreamingState.WaitingForConfirmation
      ? t('Waiting for user confirmation...')
      : undefined;

  const [retainedElapsedTime, setRetainedElapsedTime] = useState(0);
  const [taskStartTokens, setTaskStartTokensState] = useState(0);
  const [taskStartStreamingChars, setTaskStartStreamingCharsState] =
    useState(0);
  // 【補足】基準値は state（表示用）と ref（effect 内で同期的に最新値を読む用）の両方で持つ。
  // pause* 系の ref はツール実行開始時点の値を記録しておくためのもの（null なら一時停止していない）。
  const taskStartTokensRef = useRef(0);
  const taskStartStreamingCharsRef = useRef(0);
  const pauseStartTokensRef = useRef<number | null>(null);
  const pauseStartStreamingCharsRef = useRef<number | null>(null);
  const pauseBaseTaskStartTokensRef = useRef(0);
  const pauseBaseTaskStartStreamingCharsRef = useRef(0);
  const prevStreamingStateRef = useRef<StreamingState | null>(null);

  useEffect(() => {
    const currentTokens = currentCandidatesTokens ?? 0;
    const currentChars = currentStreamingChars ?? 0;
    const setTaskStartTokens = (tokens: number) => {
      if (taskStartTokensRef.current === tokens) {
        return;
      }
      taskStartTokensRef.current = tokens;
      setTaskStartTokensState(tokens);
    };
    const setTaskStartStreamingChars = (chars: number) => {
      if (taskStartStreamingCharsRef.current === chars) {
        return;
      }
      taskStartStreamingCharsRef.current = chars;
      setTaskStartStreamingCharsState(chars);
    };

    if (
      prevStreamingStateRef.current === StreamingState.WaitingForConfirmation &&
      streamingState === StreamingState.Responding
    ) {
      setTimerResetKey((prevKey) => prevKey + 1);
      setRetainedElapsedTime(0);
      setTaskStartTokens(currentTokens);
      setTaskStartStreamingChars(currentChars);
    } else if (
      streamingState === StreamingState.Idle &&
      prevStreamingStateRef.current === StreamingState.Responding
    ) {
      setTimerResetKey((prevKey) => prevKey + 1);
      setRetainedElapsedTime(0);
      setTaskStartTokens(0);
      setTaskStartStreamingChars(0);
    } else if (
      streamingState === StreamingState.Responding &&
      prevStreamingStateRef.current !== StreamingState.Responding
    ) {
      setTaskStartTokens(currentTokens);
      setTaskStartStreamingChars(currentChars);
    } else if (streamingState === StreamingState.WaitingForConfirmation) {
      setRetainedElapsedTime(elapsedTimeFromTimer);
    }

    if (streamingState === StreamingState.Responding && isToolExecuting) {
      if (pauseStartTokensRef.current === null) {
        pauseStartTokensRef.current = currentTokens;
        pauseStartStreamingCharsRef.current = currentChars;
        pauseBaseTaskStartTokensRef.current = taskStartTokensRef.current;
        pauseBaseTaskStartStreamingCharsRef.current =
          taskStartStreamingCharsRef.current;
      }

      setTaskStartTokens(
        pauseBaseTaskStartTokensRef.current +
          Math.max(0, currentTokens - pauseStartTokensRef.current),
      );
      setTaskStartStreamingChars(
        pauseBaseTaskStartStreamingCharsRef.current +
          Math.max(
            0,
            currentChars - (pauseStartStreamingCharsRef.current ?? 0),
          ),
      );
    } else {
      pauseStartTokensRef.current = null;
      pauseStartStreamingCharsRef.current = null;
    }

    prevStreamingStateRef.current = streamingState;
  }, [
    streamingState,
    elapsedTimeFromTimer,
    currentCandidatesTokens,
    currentStreamingChars,
    isToolExecuting,
  ]);

  return {
    elapsedTime:
      streamingState === StreamingState.WaitingForConfirmation
        ? retainedElapsedTime
        : elapsedTimeFromTimer,
    currentLoadingPhrase,
    taskStartTokens,
    taskStartStreamingChars,
  };
};
