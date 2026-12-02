/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand, MessageActionReturn } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { SettingScope } from '../../config/settings.js';

// 【補足】このファイルの役割: スラッシュコマンド `/history` の定義。セッション再開（resume）時の
// 履歴表示を制御する（対話モード専用）。
//   /history collapse-on-resume : 再開時に過去の履歴を折りたたむ（ユーザー設定 ui.history.collapseOnResume=true）
//   /history expand-on-resume   : 再開時に履歴を展開して表示する（同 false）
//   /history expand-now         : 現在折りたたまれている履歴をこの場で展開する
// 前 2 つはユーザースコープ（~/.qwen/settings.json）に保存され、次回以降の再開に効く。
// 折りたたまれた履歴アイテムには display.suppressOnRestore が付いている。

// 【補足】collapse-on-resume サブコマンド。設定を書き換えて確認メッセージを返すだけ。
const collapseOnResumeCommand: SlashCommand = {
  name: 'collapse-on-resume',
  get description() {
    return t('Set history to collapse by default when resuming a session');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: (context): MessageActionReturn | void => {
    const { settings } = context.services;

    settings.setValue(SettingScope.User, 'ui.history.collapseOnResume', true);

    return {
      type: 'message',
      messageType: 'info',
      content: t(
        'History will be collapsed by default for future resumed sessions.',
      ),
    };
  },
};

const expandOnResumeCommand: SlashCommand = {
  name: 'expand-on-resume',
  get description() {
    return t('Set history to expand by default when resuming a session');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: (context): MessageActionReturn | void => {
    const { settings } = context.services;

    settings.setValue(SettingScope.User, 'ui.history.collapseOnResume', false);

    return {
      type: 'message',
      messageType: 'info',
      content: t(
        'History will be expanded by default for future resumed sessions.',
      ),
    };
  },
};

// 【補足】expand-now サブコマンド。折りたたみ対象（suppressOnRestore）のアイテムが無ければ「展開済み」と返す。
// あれば resumeHistoryUtils.ts の expandCollapsedHistory() で展開した履歴を作り、loadHistory() で UI の履歴を
// 置き換え、refreshStatic() で Ink の Static 領域（一度描画したら再描画しない出力部分）を描き直す。
const expandNowCommand: SlashCommand = {
  name: 'expand-now',
  get description() {
    return t('Expand the currently collapsed history transcript');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (context): Promise<MessageActionReturn | void> => {
    const { history, loadHistory, refreshStatic } = context.ui;

    const hasSuppressed = history.some(
      (item) => item.display?.suppressOnRestore,
    );

    if (!hasSuppressed) {
      return {
        type: 'message',
        messageType: 'info',
        content: t('History is already expanded in this session.'),
      };
    }

    // Remove suppressOnRestore from all items and drop collapse summary items.
    // 全アイテムから suppressOnRestore を取り除き、折りたたみの要約アイテムを削除する。
    // 【補足】ユーティリティは動的 import（`await import()`）で必要なときだけ読み込む。
    const { expandCollapsedHistory } = await import(
      '../utils/resumeHistoryUtils.js'
    );
    const updated = expandCollapsedHistory(history);
    loadHistory(updated, 'expand');
    refreshStatic();
    // No return — the loadHistory/refreshStatic calls handle the UI update
    // 戻り値なし。UI の更新は loadHistory/refreshStatic の呼び出しが担う
  },
};

// 【補足】親コマンド。サブコマンド無しで呼ばれた場合は使い方をエラーとして表示する。
export const historyCommand: SlashCommand = {
  name: 'history',
  get description() {
    return t('Control history display preferences and visibility');
  },
  argumentHint: 'collapse-on-resume|expand-on-resume|expand-now',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  subCommands: [
    collapseOnResumeCommand,
    expandOnResumeCommand,
    expandNowCommand,
  ],
  action: async () => ({
    type: 'message',
    messageType: 'error',
    content: t(
      'Usage: /history collapse-on-resume|expand-on-resume|expand-now',
    ),
  }),
};
