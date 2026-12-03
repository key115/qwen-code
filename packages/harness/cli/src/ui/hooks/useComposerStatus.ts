/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { useThemeRevision } from './useThemeRevision.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import {
  permissionModeColor,
  isYoloMode,
  isDontAskMode,
  isAcceptEditsMode,
} from '@qwen-code/core';
import { usePermissionQueueItems } from '../permissions/usePermissionQueue.js';
import {
  isContextUsageHigh,
  isAtBlockingLimit,
} from '../utils/contextUsage.js';
import { resolveThemeColor } from '../semantic-colors.js';
import { shouldShowLoadingIndicator } from './streamingUtils.js';
import { useConfig, useModel } from '../contexts/ConfigContext.js';
import {
  getLocalizedPermissionModeShortTitle,
  useI18nService,
} from '../i18n/index.js';

/**
 * A hook that encapsulates complex status and action-required logic for the Composer.
 */
// Composer のステータス判定と、ユーザーの操作が必要かどうかの判定をまとめるフック。
// 【補足】このファイルの役割: 画面下部の入力エリア（Composer）とステータス行（StatusRow）の表示を決めるための
// 派生値をまとめて計算するフック。
// - 呼び出し元: components/Composer.tsx、components/StatusRow.tsx。
// - 主な戻り値:
//   hasPendingActionRequired: ツール承認・コマンド確認・認証同意・拡張機能更新の確認・カスタムダイアログなど、
//     ユーザーの操作待ちがあるか（あれば入力欄を隠したりスピナーを止めたりする）。
//   showLoadingIndicator: スピナーを出すか（streamingUtils.ts の shouldShowLoadingIndicator()）。
//   modeContentObj: YOLO / dontAsk / acceptEdits など、注意が必要な権限モードの短い表示文字列と色。
//   showMinimalContext / atBlockingLimit: コンテキストウィンドウの使用量が多い／上限に達したか（トークン管理の警告用）。
//   showTips / showWit: 待機中に表示するヒント・ユーモア文の種類（設定 ui.loadingPhrases による）。
export const useComposerStatus = () => {
  const themeRevision = useThemeRevision();
  const uiState = useUIState();
  const settings = useSettings();
  const config = useConfig();
  const i18n = useI18nService();
  const getUiText = i18n.get;

  // Guard against the async gap between queue clearance (synchronous) and
  // tool status transitions to Cancelled (async): without this, the Composer
  // stays hidden even with no active permission dialog.
  // 同期的にキューを空にしてから、非同期でツールの状態が Cancelled に変わるまでのずれに対処する。
  // この対処がないと、権限ダイアログが開いていなくても Composer が隠れたままになる。
  const permissionQueueItems = usePermissionQueueItems();

  // Reads the boolean uiState publishes rather than the pending array, so
  // Composer and StatusRow do not re-render on every streaming delta.
  // 保留中の配列の代わりに uiState が公開する真偽値を読むことで、ストリーミングの差分ごとに Composer と StatusRow が再描画されるのを防ぐ。
  const hasPendingToolConfirmation =
    permissionQueueItems.length > 0 && uiState.hasPendingToolConfirmation;

  const hasPendingActionRequired =
    hasPendingToolConfirmation ||
    Boolean(uiState.commandConfirmationRequest) ||
    Boolean(uiState.authConsentRequest) ||
    (uiState.confirmUpdateExtensionRequests?.length ?? 0) > 0 ||
    Boolean(uiState.customDialog);

  const showLoadingIndicator = shouldShowLoadingIndicator(
    uiState.streamingState,
    uiState.isModelTurnActive,
    uiState.isCommandProgressActive,
    hasPendingActionRequired,
  );

  const showPermissionModeIndicator = uiState.showPermissionModeIndicator;

  const modeContentObj = useMemo(() => {
    // Semantic color getters depend on the external palette revision.
    // 意味別の色を取得する関数は、外部パレットのリビジョンに依存する。
    void themeRevision;
    const hideMinimalModeHintWhileBusy =
      !uiState.cleanUiDetailsVisible &&
      (showLoadingIndicator || uiState.activeHooks.length > 0);

    if (hideMinimalModeHintWhileBusy) return null;

    if (
      isYoloMode(showPermissionModeIndicator) ||
      isDontAskMode(showPermissionModeIndicator) ||
      isAcceptEditsMode(showPermissionModeIndicator)
    ) {
      return {
        text: getLocalizedPermissionModeShortTitle(
          showPermissionModeIndicator,
          getUiText,
        ),
        color: resolveThemeColor(
          permissionModeColor(showPermissionModeIndicator),
        ),
      };
    }
    return null;
  }, [
    themeRevision,
    uiState.cleanUiDetailsVisible,
    showLoadingIndicator,
    uiState.activeHooks.length,
    showPermissionModeIndicator,
    getUiText,
  ]);

  // 【補足】直前のプロンプトのトークン数と、現在のモデルの実効コンテキストウィンドウ（最大入力トークン数）を比べて、
  // 使用率が高いか・上限に達したかを判定する（../utils/contextUsage.ts）。上限に達した場合、Composer は警告を出し、
  // エージェントループ側はまず自動圧縮を試み、それでも超えていればリクエストを拒否する。
  const contextModel = uiState.currentModel || config.getModel();
  const listed = useModel(config, contextModel);
  const effectiveContextWindow = config.getEffectiveContextWindow(
    listed,
    contextModel,
  );
  const showMinimalContext = isContextUsageHigh(
    uiState.sessionStats.lastPromptTokenCount,
    listed,
    effectiveContextWindow,
  );

  const atBlockingLimit = isAtBlockingLimit(
    uiState.sessionStats.lastPromptTokenCount,
    listed,
    effectiveContextWindow,
  );

  const loadingPhrases = settings.merged.ui.loadingPhrases;
  const showTips = loadingPhrases === 'tips' || loadingPhrases === 'all';
  const showWit = loadingPhrases === 'witty' || loadingPhrases === 'all';

  /**
   * Use the setting if provided, otherwise default to true for the new UX.
   * This allows tests to override the collapse behavior.
   */
  // 設定があればその値を使い、なければ新しい操作仕様の既定値 true を使う。
  // テストでは折りたたみ動作を上書きできる。
  const shouldCollapseDuringApproval =
    settings.merged.ui.collapseDrawerDuringApproval !== false;

  return {
    hasPendingActionRequired,
    shouldCollapseDuringApproval,
    showLoadingIndicator,
    showTips,
    showWit,
    modeContentObj,
    showMinimalContext,
    atBlockingLimit,
  };
};
