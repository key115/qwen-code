/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動時に「おかえりなさい（Welcome Back）」ダイアログを出すかを判定し、
// 前回の会話の続きから再開するか（continue）、新しく始めるか（restart）の選択を処理するフック。
// 呼び出し元: ui/AppContainer.tsx の useWelcomeBack(config, handleFinalSubmit, buffer, settings.merged)。
// 前回の要約は .qwen/PROJECT_SUMMARY.md（/summary コマンド = ui/commands/summaryCommand.ts が生成）で、情報取得や選択の永続化は
// core 側の getProjectSummaryInfo / getWelcomeBackState / saveWelcomeBackRestartChoice が担う。
import { useState, useEffect, useCallback } from 'react';
import {
  clearWelcomeBackState,
  getProjectSummaryInfo,
  getWelcomeBackState,
  saveWelcomeBackRestartChoice,
  type ProjectSummaryInfo,
  type Config,
} from '@qwen-code/qwen-code-core';
import { type Settings } from '../../config/settingsSchema.js';

// 【補足】フックが公開する状態。shouldFillInput / inputFillText は「入力欄に文章を差し込む」ための一時状態。
export interface WelcomeBackState {
  welcomeBackInfo: ProjectSummaryInfo | null;
  showWelcomeBackDialog: boolean;
  welcomeBackChoice: 'restart' | 'continue' | null;
  shouldFillInput: boolean;
  inputFillText: string | null;
}

export interface WelcomeBackActions {
  handleWelcomeBackSelection: (choice: 'restart' | 'continue') => void;
  handleWelcomeBackClose: () => void;
  checkWelcomeBack: () => Promise<void>;
  clearInputFill: () => void;
}

export function useWelcomeBack(
  config: Config,
  submitQuery: (query: string) => void,
  buffer: { setText: (text: string) => void },
  settings: Settings,
): WelcomeBackState & WelcomeBackActions {
  // 【補足】引数 submitQuery はこのフック内では使われていない（送信はせず入力欄に差し込むだけの設計）。
  const [welcomeBackInfo, setWelcomeBackInfo] =
    useState<ProjectSummaryInfo | null>(null);
  const [showWelcomeBackDialog, setShowWelcomeBackDialog] = useState(false);
  const [welcomeBackChoice, setWelcomeBackChoice] = useState<
    'restart' | 'continue' | null
  >(null);
  const [shouldFillInput, setShouldFillInput] = useState(false);
  const [inputFillText, setInputFillText] = useState<string | null>(null);

  // Check for conversation history on startup
  // 起動時に会話履歴があるかを確認する。
  const checkWelcomeBack = useCallback(async () => {
    // Check if welcome back is enabled in settings
    // 設定で Welcome Back が有効かを確認する（ui.enableWelcomeBack が明示的に false なら何もしない）。
    if (settings.ui?.enableWelcomeBack === false) {
      return;
    }

    try {
      const info = await getProjectSummaryInfo();
      if (!info.hasHistory) {
        return;
      }

      // 【補足】前回「restart」を選び、かつ要約の内容（フィンガープリント）が変わっていなければ
      // 同じ要約で何度もダイアログを出さないよう抑止する。
      const persistedState = await getWelcomeBackState();
      const isRestartSuppressed =
        persistedState?.lastChoice === 'restart' &&
        persistedState.summaryFingerprint === info.summaryFingerprint;

      if (!isRestartSuppressed) {
        setWelcomeBackInfo(info);
        setShowWelcomeBackDialog(true);
      }
    } catch (error) {
      // Silently ignore errors - welcome back is not critical
      // エラーは黙って無視する。Welcome Back は重要な機能ではないため（デバッグログにだけ残す）。
      config.getDebugLogger().debug('Welcome back check failed:', error);
    }
  }, [config, settings.ui?.enableWelcomeBack]);

  // Handle welcome back dialog selection
  // Welcome Back ダイアログでの選択を処理する。
  // 【補足】restart → 抑止用に要約のフィンガープリントを保存、continue → 保存状態を消去し入力欄に文章を差し込む。
  // 永続化は `void ...catch()` で投げっぱなし（fire-and-forget）にし、UI をブロックしない。
  const handleWelcomeBackSelection = useCallback(
    (choice: 'restart' | 'continue') => {
      setWelcomeBackChoice(choice);
      setShowWelcomeBackDialog(false);

      if (choice === 'restart' && welcomeBackInfo?.summaryFingerprint) {
        void saveWelcomeBackRestartChoice(
          welcomeBackInfo.summaryFingerprint,
        ).catch((error) => {
          config
            .getDebugLogger()
            .debug('Failed to persist welcome back restart choice:', error);
        });
      }

      if (choice === 'continue') {
        void clearWelcomeBackState().catch((error) => {
          config
            .getDebugLogger()
            .debug('Failed to clear welcome back state:', error);
        });
      }

      if (choice === 'continue' && welcomeBackInfo?.content) {
        // Create the context message to fill in the input box
        // 入力欄に差し込むコンテキストメッセージを作る。
        // 【補足】`@.qwen/PROJECT_SUMMARY.md` の @ 参照により、送信時に要約ファイルの内容がプロンプトに添付される。
        const contextMessage = `@.qwen/PROJECT_SUMMARY.md, Based on our previous conversation,Let's continue?`;

        // Set the input fill state instead of directly submitting
        // 直接送信せず、入力欄への差し込み状態をセットする（ユーザーが内容を確認・編集してから送れる）。
        setInputFillText(contextMessage);
        setShouldFillInput(true);
      }
      // If choice is 'restart', just close the dialog and continue normally
      // 'restart' の場合は、ダイアログを閉じて通常どおり続行するだけ。
    },
    [config, welcomeBackInfo],
  );

  const handleWelcomeBackClose = useCallback(() => {
    // 【補足】閉じた場合は restart 扱いにするが、handleWelcomeBackSelection と違い抑止用の状態は保存しない
    // （次回起動時に再びダイアログが出る）。
    setWelcomeBackChoice('restart'); // Default to restart when closed （閉じたときは restart を既定とする）
    setShowWelcomeBackDialog(false);
  }, []);

  const clearInputFill = useCallback(() => {
    setShouldFillInput(false);
    setInputFillText(null);
  }, []);

  // Handle input filling from welcome back
  // Welcome Back からの入力欄への差し込みを処理する（差し込んだら一時状態をクリア）。
  useEffect(() => {
    if (shouldFillInput && inputFillText) {
      buffer.setText(inputFillText);
      clearInputFill();
    }
  }, [shouldFillInput, inputFillText, buffer, clearInputFill]);

  // Check for welcome back on mount
  // マウント時に Welcome Back の確認を行う。
  useEffect(() => {
    checkWelcomeBack();
  }, [checkWelcomeBack]);

  return {
    // State
    // 状態（ステート）
    welcomeBackInfo,
    showWelcomeBackDialog,
    welcomeBackChoice,
    shouldFillInput,
    inputFillText,
    // Actions
    // 操作（アクション）
    handleWelcomeBackSelection,
    handleWelcomeBackClose,
    checkWelcomeBack,
    clearInputFill,
  };
}
