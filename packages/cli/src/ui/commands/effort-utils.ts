/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config, ReasoningEffort } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 推論強度（reasoning effort）を変更した後にユーザーへ表示する
// メッセージを組み立てる共通関数。呼び出し元は次の 3 か所:
// - packages/cli/src/ui/commands/effort-command.ts（`/effort <tier>` の action）
// - packages/cli/src/ui/hooks/use-effort-command.ts（ダイアログで選択した場合）
// - packages/cli/src/ui/opentui/dialogs-modes.tsx（OpenTUI 版のダイアログ）
// 設定変更自体は呼び出し側で済ませておき、この関数は「要求した値が実際に効くか」を判定して文言を選ぶ。

// 【補足】引数 `config` は変更後の設定、`tier` はユーザーが要求した強度。戻り値は翻訳済みの文字列。
// 判定の流れ:
// 1. config.getReasoningEffort() が tier と一致しない → 推論（thinking）が無効化されている
//    （getReasoningEffort() は `reasoning: false` のとき undefined を返すため）。
//    さらに DashScope 固有の上書き設定があれば「再有効化してもそちらが優先」と伝える。
// 2. 一致していても、DashScope の extra_body / samplingParams に固定の推論設定がある場合は
//    そちらがリクエスト上で優先されるため、その旨を伝える。
// 3. どちらでもなければ「要求は受け付けたが、実際の強度はプロバイダー/モデル次第」と伝える。
// `getReasoningEffortOverride?.()` のオプショナル呼び出し（`?.()`）は、メソッドが存在しない
// 場合（テスト用のモック Config など）に undefined を返して例外を避ける TypeScript/JS の構文。
// getReasoningEffortOverride() の実装は packages/core/src/config/config.ts にある。
export function formatEffortChangeMessage(
  config: Config,
  tier: ReasoningEffort,
): string {
  if (config.getReasoningEffort() !== tier) {
    const override = config.getReasoningEffortOverride?.();
    if (override) {
      return t(
        'Reasoning effort set to {{tier}}, but thinking is currently disabled; after thinking is re-enabled, {{source}}.{{field}} will still have higher priority.',
        { tier, source: override.source, field: override.field },
      );
    }
    return t(
      'Reasoning effort set to {{tier}}, but thinking is currently disabled — it will take effect when thinking is re-enabled.',
      { tier },
    );
  }

  const override = config.getReasoningEffortOverride?.();
  if (override) {
    return t(
      'Reasoning effort: {{tier}} requested, but {{source}}.{{field}} has higher priority for the active DashScope Qwen model; that configured value will remain effective.',
      { tier, source: override.source, field: override.field },
    );
  }

  return t(
    'Reasoning effort: {{tier}} (requested; the effective tier depends on the active provider/model).',
    { tier },
  );
}
