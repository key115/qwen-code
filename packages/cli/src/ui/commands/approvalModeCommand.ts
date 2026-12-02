/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SlashCommand,
  CommandContext,
  OpenDialogActionReturn,
  MessageActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import type { ApprovalMode } from '@qwen-code/qwen-code-core';
import {
  APPROVAL_MODES,
  ApprovalMode as ApprovalModeEnum,
} from '@qwen-code/qwen-code-core';
import { formatApprovalModeName } from '../utils/approvalModeDisplay.js';

// 【補足】このファイルの役割: スラッシュコマンド `/approval-mode [<mode>]` の定義（対話モード専用）。
// 承認モード（ツール実行前にユーザー確認を求めるかどうか）を表示・変更する。
// モードは packages/core/src/config/approval-mode.ts の enum ApprovalMode
// （plan / default / auto-edit / auto / yolo）。引数なしなら選択ダイアログを開き、
// 引数ありなら現在のセッションにだけ適用する（設定ファイルには保存しない）。
// services/BuiltinCommandLoader.ts で登録される。Shift+Tab による切替（ui/hooks/useAutoAcceptIndicator.ts）と同じ役割。
// 【補足】同じ ApprovalMode を `import type`（型としてのみ）と通常 import（enum の値として
// ApprovalModeEnum の別名）の 2 通りで読み込んでいる。`import type` はコンパイル後に消える。

/**
 * Parses the argument string and returns the corresponding ApprovalMode if valid.
 * Returns undefined if the argument is empty or not a valid mode.
 *
 * 日本語
 * 引数文字列を解析し、有効なら対応する ApprovalMode を返す。
 * 引数が空、または有効なモードでなければ undefined を返す。
 */
function parseApprovalModeArg(arg: string): ApprovalMode | undefined {
  const trimmed = arg.trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  // Match against valid approval modes (case-insensitive)
  // 有効な承認モードと照合する（大文字小文字を区別しない）
  return APPROVAL_MODES.find((mode) => mode.toLowerCase() === trimmed);
}

export const approvalModeCommand: SlashCommand = {
  name: 'approval-mode',
  get description() {
    return t('View or change the approval mode for tool usage');
  },
  argumentHint: '<mode>',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<OpenDialogActionReturn | MessageActionReturn> => {
    const mode = parseApprovalModeArg(args);

    // If no argument provided, open dialog in interactive mode;
    // in non-interactive/ACP, return current state instead
    //
    // 日本語
    // 引数が無ければ、対話モードではダイアログを開く。
    // 非対話/ACP モードでは代わりに現在の状態を返す。
    // 【注意: 実装との差異】実装はモードを問わず常にダイアログを返しており、「現在の状態を返す」
    // 分岐は存在しない。ただし supportedModes が ['interactive'] のみなので、
    // 実際には非対話/ACP からこのコマンドは呼ばれない想定。
    if (!args.trim()) {
      return {
        type: 'dialog',
        dialog: 'approval-mode',
      };
    }

    // If invalid argument, return error message with valid options
    // 引数が不正なら、有効な選択肢を添えたエラーメッセージを返す
    if (!mode) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Invalid approval mode "{{arg}}". Valid modes: {{modes}}', {
          arg: args.trim(),
          modes: APPROVAL_MODES.join(', '),
        }),
      };
    }

    // Set the mode for current session only (not persisted)
    // 現在のセッションにだけモードを設定する（永続化しない）
    // 【補足】まず変更前のモードを取得する。AUTO に「入った」かどうかの判定に使う。
    // setApprovalMode() は信頼されていないフォルダーで特権的なモードを有効にしようとした場合などに
    // 例外を投げるため、そのメッセージをエラーとしてユーザーに返す（getApprovalMode() も同様に try/catch で囲む）。
    const { config, settings } = context.services;
    let priorMode: ApprovalMode | undefined;
    if (config) {
      try {
        priorMode = config.getApprovalMode();
      } catch (e) {
        return {
          type: 'message',
          messageType: 'error',
          content: (e as Error).message,
        };
      }
    }

    // 【補足】AUTO へ新たに切り替える場合だけ、案内表示用モジュールを動的 import（`await import()`）する。
    // 必要なときだけ読み込むことで、通常のコマンド実行時に React フックのモジュールを読まずに済む【推測】。
    const autoModeNotices =
      mode === ApprovalModeEnum.AUTO &&
      priorMode !== ApprovalModeEnum.AUTO &&
      config
        ? await import('../hooks/useAutoAcceptIndicator.js')
        : undefined;

    if (config) {
      try {
        config.setApprovalMode(mode);
      } catch (e) {
        return {
          type: 'message',
          messageType: 'error',
          content: (e as Error).message,
        };
      }
    }

    // When the user switches INTO AUTO via this command (not just via
    // Shift+Tab), emit the same first-time-acknowledgement + stripped-rules
    // notices as the keyboard handler.
    //
    // 日本語
    // ユーザーがこのコマンドで AUTO に切り替えた場合も（Shift+Tab だけでなく）、
    // キーボードハンドラーと同じ「初回確認」と「取り除かれたルール」の通知を出す。
    if (autoModeNotices && config) {
      autoModeNotices.emitAutoModeEntryNotices({
        config,
        settings,
        addItem: context.ui.addItem,
      });
    }

    return {
      type: 'message',
      messageType: 'info',
      content: t('Approval mode set to "{{mode}}"', {
        mode: formatApprovalModeName(mode),
      }),
    };
  },
};
