/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { REASONING_EFFORT_TIERS } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 推論の深さ（reasoning effort: low / medium / high / xhigh / max）を選ぶダイアログ。
// 推論（thinking）に対応したモデルで、どれだけ考えさせるか（=速度・コスト・品質のトレードオフ）を切り替える。
// 選べる段階はモデルにより異なり、DialogManager.tsx が getReasoningEffortsForConfig() で求めて efforts に渡す。
// 主な呼び出し元: components/DialogManager.tsx。説明文 EFFORT_DESCRIPTIONS は opentui/dialogs-modes.tsx からも使われる。

interface EffortDialogProps {
  /** Callback when a tier is chosen; `undefined` means the dialog was cancelled. （段階が選ばれたときのコールバック。`undefined` はキャンセルを意味する） */
  onSelect: (effort: ReasoningEffort | undefined) => void;

  /** The currently active effort, used to pre-select the list. （現在有効な effort。リストの初期選択に使う） */
  currentEffort?: ReasoningEffort;
  efforts?: readonly ReasoningEffort[];
}

// 【補足】Record<K, V> は「キー K から値 V への対応表」型（Java の Map<K, V> に近いが、
// K がユニオン型ならすべてのキーが揃っていることをコンパイル時に検査できる）。
// 文字列は表示時に t() に通すので、i18n の翻訳キーも兼ねている。
export const EFFORT_DESCRIPTIONS: Record<ReasoningEffort, string> = {
  low: 'Fastest and cheapest; least reasoning.',
  medium: 'Balanced speed, cost, and reasoning.',
  high: 'Default — strong reasoning for hard tasks.',
  xhigh: 'Extended reasoning for agentic/coding work.',
  max: 'Maximum reasoning; highest cost and latency.',
};

export function EffortDialog({
  onSelect,
  currentEffort,
  efforts = REASONING_EFFORT_TIERS,
}: EffortDialogProps): React.JSX.Element {
  const items = efforts.map((tier) => ({
    label: `${tier} — ${t(EFFORT_DESCRIPTIONS[tier])}`,
    value: tier,
    key: tier,
  }));

  // Pre-select only a tier this model actually exposes. An unset effort starts
  // at the top rather than highlighting 'high', as does an unsupported
  // fallback tier — either way the cursor must not read as "this tier is
  // current", or a bare Enter silently overwrites the stored value with it.
  //
  // 日本語
  // 初期選択にするのは、このモデルが実際に提供している段階だけ。effort が未設定の場合は 'high' を
  // ハイライトせず先頭から始め、サポート外のフォールバック段階の場合も同様にする — いずれにせよ、カーソル位置が
  // 「この段階が現在の値」と読めてはならない。さもないと、ただ Enter を押しただけで保存済みの値が黙って上書きされる。
  // 【補足】configuredIndex === -1 のときは、下部に「モデル/プロバイダーの既定値を使用中」と説明を出す。
  const configuredIndex = currentEffort ? efforts.indexOf(currentEffort) : -1;
  const initialIndex = Math.max(0, configuredIndex);

  const handleSelect = useCallback(
    (effort: ReasoningEffort) => {
      onSelect(effort);
    },
    [onSelect],
  );

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onSelect(undefined);
      }
    },
    { isActive: true },
  );

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>
        {'> '}
        {t('Reasoning Effort')}{' '}
        <Text color={theme.text.secondary}>
          {t('(for the current model, within provider limits)')}
        </Text>
      </Text>
      <Box height={1} />
      <RadioButtonSelect
        items={items}
        initialIndex={initialIndex}
        onSelect={handleSelect}
        isFocused
        showNumbers
      />
      {configuredIndex === -1 && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary} wrap="truncate">
            {currentEffort
              ? t(
                  '{{effort}} is not available for this model — using the model/provider default.',
                  { effort: currentEffort },
                )
              : t('No effort configured — using the model/provider default.')}
          </Text>
        </Box>
      )}
      <Box marginTop={1}>
        <Text color={theme.text.secondary} wrap="truncate">
          {t('(Use Enter to select, Esc to cancel)')}
        </Text>
      </Box>
    </Box>
  );
}
