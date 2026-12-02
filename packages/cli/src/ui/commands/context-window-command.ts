/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { saveModelPreference } from '../../config/model-preferences.js';
import { t } from '../../i18n/index.js';
import { CommandKind, type SlashCommand } from './types.js';

// 【補足】このファイルの役割: スラッシュコマンド `/context-window <tokens|default>` の定義（対話モード専用）。
// 現在のモデルについて、コンテキストウィンドウ（1 回のリクエストで扱う最大入力トークン数）の
// 上書き値をモデルごとの設定（settings の model.preferences.<modelKey>.contextWindow）に保存する。
// `default` を指定すると上書きを解除する（undefined を保存）。値はモデル本来の上限
// （Config.getModelPreferenceContextLimit()）を超えられない。保存処理は config/model-preferences.ts。
// 小さめのウィンドウにすると自動圧縮が早めに走り、コストや遅延を抑えられる【推測】。
// services/BuiltinCommandLoader.ts で登録される。

export const contextWindowCommand: SlashCommand = {
  name: 'context-window',
  get description() {
    return t('Save the context window for the current model.');
  },
  argumentHint: '<tokens|default>',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: (context, actionArgs) => {
    const { config, settings } = context.services;
    // 【補足】modelKey が取れない（ワークスペース単位のモデル設定を使っている等）場合や、
    // 実行ポリシーでモデル選択の永続化が禁止されているセッションでは保存できないのでエラーにする。
    const modelKey = config?.getModelPreferenceKey();
    if (
      !config ||
      !settings ||
      !modelKey ||
      context.executionPolicy?.persistModelSelection === false
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Model preferences are not available in this session.'),
      };
    }

    const argument = context.invocation?.args?.trim() || actionArgs.trim();
    // 【補足】数字のみ（/^\d+$/）かつ 1～上限の安全な整数であることを検証する。
    // Number('') は 0、Number('1e3') は 1000 になるため、正規表現で数字のみの入力に限定している。
    const contextWindow = argument === 'default' ? undefined : Number(argument);
    const limit = config.getModelPreferenceContextLimit();
    if (
      contextWindow !== undefined &&
      (!/^\d+$/.test(argument) ||
        !Number.isSafeInteger(contextWindow) ||
        contextWindow < 1 ||
        contextWindow > limit)
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Use /context-window <tokens|default>. The window must be between 1 and {{limit}} tokens.',
          { limit: String(limit) },
        ),
      };
    }

    // 【補足】保存後、実際に適用されたコンテキストウィンドウ（ContentGeneratorConfig 側の値）を表示する。
    saveModelPreference(config, settings, modelKey, { contextWindow });
    const effective =
      config.getContentGeneratorConfig()?.contextWindowSize ?? limit;
    return {
      type: 'message',
      messageType: 'info',
      content: t('Context window for {{model}} is {{tokens}} tokens.', {
        model: config.getModel(),
        tokens: String(effective),
      }),
    };
  },
};
