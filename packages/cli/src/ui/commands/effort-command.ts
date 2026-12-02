/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SlashCommand,
  CommandContext,
  MessageActionReturn,
  OpenDialogActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { applyModelReasoningEffort } from '../../config/model-preferences.js';
import {
  normalizeReasoningEffort,
  REASONING_EFFORT_TIERS,
} from '@qwen-code/qwen-code-core';
import { formatEffortChangeMessage } from './effort-utils.js';
import { getReasoningEffortsForConfig } from '../../acp-integration/model-configuration.js';

// 【補足】このファイルの役割: スラッシュコマンド `/effort [tier]` の定義。推論対応モデルの
// 推論強度（reasoning effort: low/medium/high/xhigh/max）を設定する。
// - 引数なし: 対話モードではピッカーダイアログ（'effort'）を開く。非対話/ACP では現在値と選択肢を返す。
// - 引数あり: 正規化して検証し、applyModelReasoningEffort()（packages/cli/src/config/model-preferences.ts）で
//   Config に反映・設定ファイルへ保存してから、effort-utils.ts の formatEffortChangeMessage() で結果を返す。
// 使える強度はモデルごとに異なり、getReasoningEffortsForConfig()
// （packages/cli/src/acp-integration/model-configuration.ts）で取得する。

// 【補足】説明文用の全強度一覧（モデルに依存しない、コアで定義された全段階）。
const TIER_LIST = REASONING_EFFORT_TIERS.join(', ');

export const effortCommand: SlashCommand = {
  name: 'effort',
  get description() {
    return t(
      'Set how hard reasoning-capable models think ({{tiers}}); mapped and clamped per provider.',
      { tiers: TIER_LIST },
    );
  },
  // The tiers show up as a placeholder via argumentHint rather than as
  // autocompletion suggestions: bare `/effort` should open the picker dialog
  // (no tier auto-selected), while `/effort <tier>` still sets one directly. A
  // completion function would surface the tiers as submenu-like entries and let
  // Enter auto-pick the first one, which we don't want here.
  //
  // 日本語
  // 強度の一覧は補完候補ではなく argumentHint によるプレースホルダーとして表示する。
  // 引数なしの `/effort` ではピッカーダイアログを開き（強度は自動選択しない）、
  // `/effort <tier>` なら直接設定できるようにしたいため。補完関数を用意すると強度がサブメニューのような
  // 項目として現れ、Enter で先頭の項目が自動選択されてしまうが、ここではそれを避けたい。
  argumentHint: '[low|medium|high|xhigh|max]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    actionArgs: string,
  ): Promise<MessageActionReturn | OpenDialogActionReturn> => {
    const { services } = context;
    const { config, settings } = services;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Configuration not available.'),
      };
    }

    // 【補足】context.invocation?.args（呼び出し時の生の引数）を優先し、無ければ action の第 2 引数を使う。
    // `?.` は途中が null/undefined なら undefined を返すオプショナルチェーン。`||` なので空文字列も次へ進む。
    const args = context.invocation?.args?.trim() || actionArgs.trim();
    const availableTiers = getReasoningEffortsForConfig(config);

    if (availableTiers.length === 0) {
      return {
        type: 'message',
        messageType: 'info',
        content: t('The current model does not expose reasoning effort tiers.'),
      };
    }

    const availableTierList = availableTiers.join(', ');

    // No argument: open the interactive picker, or (non-interactive/ACP) report
    // the current tier and the available options.
    // 引数なし: 対話モードではピッカーを開き、非対話/ACP では現在の強度と選択肢を報告する。
    if (!args) {
      if (context.executionMode === 'interactive') {
        return { type: 'dialog', dialog: 'effort' };
      }
      const current = config.getReasoningEffort();
      return {
        type: 'message',
        messageType: 'info',
        content:
          current && availableTiers.includes(current)
            ? t(
                'Current reasoning effort: {{current}}\nAvailable: {{tiers}}\nUse "/effort <tier>" to change it.',
                { current, tiers: availableTierList },
              )
            : t(
                'Reasoning effort: not set (using the model/provider default).\nAvailable: {{tiers}}\nUse "/effort <tier>" to set it.',
                { tiers: availableTierList },
              ),
      };
    }

    // 【補足】normalizeReasoningEffort() は大文字小文字などの表記揺れを吸収して正規の強度に変換し、
    // 不明な値なら undefined を返す。さらに現在のモデルが対応する強度かどうかも検証する。
    const tier = normalizeReasoningEffort(args);
    if (!tier || !availableTiers.includes(tier)) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Unknown reasoning effort "{{value}}". Choose one of: {{tiers}}.',
          { value: args, tiers: availableTierList },
        ),
      };
    }

    if (!settings) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Settings service not available.'),
      };
    }

    // 【補足】第 4 引数は「設定ファイルへ永続化するか」。実行ポリシーで persistModelSelection が
    // 明示的に false の場合（SSH ワークスペースや ACP のスタンドアロン実行。packages/cli/src/acp-integration/
    // ssh-workspace-guards.ts と session/Session.ts のポリシー）だけ永続化しない。`!== false` なので未指定は true 扱い。
    applyModelReasoningEffort(
      config,
      settings,
      tier,
      context.executionPolicy?.persistModelSelection !== false,
    );

    return {
      type: 'message',
      messageType: 'info',
      content: formatEffortChangeMessage(config, tier),
    };
  },
};
