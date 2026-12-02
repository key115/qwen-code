/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/branch [name]` の定義。
// 現在の会話を分岐（フォーク）させて新しいセッションを作る。このファイルでは前提条件を検査して
// `dialog: 'branch'` を返すだけで、実際の分岐処理は ui/hooks/slashCommandProcessor.ts の
// `case 'branch'` から呼ばれる actions.handleBranch() が行う。
// services/BuiltinCommandLoader.ts で登録される。

export const branchCommand: SlashCommand = {
  name: 'branch',
  kind: CommandKind.BUILT_IN,
  get description() {
    return t('Fork the current conversation into a new session');
  },
  action: async (context, args): Promise<SlashCommandActionReturn> => {
    const { config } = context.services;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config is not available.'),
      };
    }

    // Guard: streaming or awaiting tool confirmation — forking mid-flight
    // would tear the new session's parent chain.
    //
    // 日本語
    // ガード: ストリーミング中、またはツール実行の確認待ちのとき。
    // 処理の途中で分岐すると、新しいセッションの親チェーン（どの記録から派生したかのつながり）が壊れる。
    if (context.ui.isIdleRef?.current === false) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Cannot branch while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.',
        ),
      };
    }

    // Guard: nothing to fork from.
    // ガード: 分岐元となる会話がない（セッションの記録がまだ保存されていない）。
    const sessionService = config.getSessionService();
    const currentId = config.getSessionId();
    const hasRecords = await sessionService.sessionExists(currentId);
    if (!hasRecords) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('No conversation to branch.'),
      };
    }

    // 【補足】分岐後のセッション名。改行は 1 つの空白に置き換え、1 行の名前にする。
    // 名前が空なら name プロパティ自体を付けない。
    const name = args.trim().replace(/[\r\n]+/g, ' ');
    return (
      name
        ? { type: 'dialog', dialog: 'branch', name }
        : { type: 'dialog', dialog: 'branch' }
    ) as SlashCommandActionReturn;
  },
};
