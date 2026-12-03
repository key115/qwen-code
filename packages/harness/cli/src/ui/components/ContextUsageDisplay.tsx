/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ステータス行に「42% context used」のような
// コンテキストウィンドウ（context window: モデルが一度に読めるトークン上限）の使用率を表示する。
// 呼び出し元は components/StatusRow.tsx。promptTokenCount は直近の API 応答で報告された
// プロンプトのトークン数で、それをウィンドウサイズで割って % にする。
// 使用率が警告/エラーのしきい値を超えると黄/赤に色が変わり、自動圧縮（compression）が近いことを知らせる。
// しきい値計算は core の calculateTokenWarningState*（StatusLineDefault.tsx も同じ基準を使う）。
import { Text } from 'ink';
import {
  calculateTokenWarningState,
  calculateTokenWarningStateForContextWindow,
  getEffectiveContextWindowSize,
  getRawContextWindowSize,
} from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import { useConfig, useModel } from '../contexts/ConfigContext.js';
import { getContextUsagePercentage } from '../utils/contextUsage.js';
import { MIN_TERMINAL_WIDTH_FOR_FULL_LABEL } from '../constants.js';
import { useI18nService } from '../i18n/index.js';

export const ContextUsageDisplay = ({
  promptTokenCount,
  model,
  terminalWidth,
  contextWindowSize,
}: {
  promptTokenCount: number;
  model: string | undefined;
  terminalWidth: number;
  contextWindowSize?: number;
}) => {
  const i18n = useI18nService();
  // The core helpers read model limits from this session's Config, never a
  // process global. The two paths without a caller-resolved window also use it
  // as the window source; without that they would drop to the listed limit.
  // コアの補助関数は、このセッションの Config からモデルの上限を読む。
  // 呼び出し側でウィンドウサイズを求めていない2つの経路でも、同じ Config からウィンドウサイズを取得する。
  // これがないと、モデル一覧に記載された上限に戻ってしまう。
  const config = useConfig();
  // 【補足】listed はモデル一覧（設定）に載っているモデル情報。ウィンドウサイズの決定順は
  // 1) 呼び出し側から渡された contextWindowSize → 2) Config が求めた実効ウィンドウ、の順（`??` は
  // 左辺が null/undefined のときだけ右辺を使う演算子）。
  // raw は「圧縮用の予約分などを差し引く前の生のウィンドウサイズ」で、% 表示はこれを分母にする。
  const listed = useModel(config, model);
  const resolvedContextWindow =
    contextWindowSize ??
    (model ? config.getEffectiveContextWindow(listed, model) : undefined);
  const rawContextWindowSize =
    model && resolvedContextWindow && resolvedContextWindow > 0
      ? getRawContextWindowSize(listed, resolvedContextWindow)
      : resolvedContextWindow;
  const percentage =
    rawContextWindowSize && rawContextWindowSize > 0
      ? promptTokenCount / rawContextWindowSize
      : getContextUsagePercentage(
          promptTokenCount,
          model ? listed : undefined,
          resolvedContextWindow,
        );
  const percentageUsed = (percentage * 100).toFixed(0);

  // 【補足】文字色を決める。通常はグレー、警告しきい値超えで警告色、エラーしきい値超え
  // またはブロック上限（これ以上送れない）で赤。ウィンドウサイズが分かる場合は実効サイズ基準で、
  // 分からずモデル名だけある場合はモデル情報から推定して判定する。
  let textColor = theme.text.secondary;
  if (rawContextWindowSize && rawContextWindowSize > 0) {
    const warningContextWindowSize = model
      ? getEffectiveContextWindowSize(listed, rawContextWindowSize)
      : rawContextWindowSize;
    const warningState = calculateTokenWarningStateForContextWindow(
      promptTokenCount,
      warningContextWindowSize,
    );
    if (warningState.isAtBlockingLimit || warningState.isAboveErrorThreshold) {
      textColor = theme.status.error;
    } else if (warningState.isAboveWarningThreshold) {
      textColor = theme.status.warning;
    }
  } else if (model) {
    const warningState = calculateTokenWarningState(
      promptTokenCount,
      listed,
      resolvedContextWindow,
    );
    if (warningState.isAtBlockingLimit || warningState.isAboveErrorThreshold) {
      textColor = theme.status.error;
    } else if (warningState.isAboveWarningThreshold) {
      textColor = theme.status.warning;
    }
  }

  // 【補足】端末幅が狭いときは「42%」だけの短い表記にしてステータス行のはみ出しを防ぐ。
  const label =
    terminalWidth < MIN_TERMINAL_WIDTH_FOR_FULL_LABEL
      ? `${percentageUsed}%`
      : i18n.get('status.contextUsed', { percentage: percentageUsed });

  return <Text color={textColor}>{label}</Text>;
};
