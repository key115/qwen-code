/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ApprovalMode,
  APPROVAL_MODES,
  type Config,
} from '@qwen-code/qwen-code-core';
import { useEffect, useState } from 'react';
import { useKeypress } from './useKeypress.js';
import type { HistoryItemWithoutId } from '../types.js';
import { MessageType } from '../types.js';
import { type LoadedSettings, SettingScope } from '../../config/settings.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 現在の承認モード（ApprovalMode）を UI 表示用に保持し、Shift+Tab
// （Windows の一部端末では Tab）で承認モードを順に切り替えるフック。AUTO モード（LLM 分類器が
// ツール呼び出しの安全性を判定して自動承認する）に入ったときの初回案内も出す。
// フックの呼び出し元: packages/cli/src/ui/AppContainer.tsx（ink 版）。
// emitAutoModeEntryNotices は packages/cli/src/ui/commands/approvalModeCommand.ts と
// packages/cli/src/ui/opentui/opentui-app-shell.tsx（OpenTUI 版はフックを使わず自前でモードを切り替える）からも呼ばれる。

// 【補足】i18n の翻訳キーと、翻訳が無い場合の英語の既定文。t() は翻訳が見つからないとキー文字列を
// そのまま返すので、その場合に既定文へフォールバックする。
const AUTO_MODE_FIRST_TIME_MESSAGE_KEY = 'auto_mode.entry_notice';
const AUTO_MODE_FIRST_TIME_MESSAGE_FALLBACK =
  'Auto mode enabled.\n' +
  '   An LLM classifier evaluates each tool call — safe actions auto-approve,\n' +
  '   risky ones are blocked. Exit: Shift+Tab or /approval-mode default.';

const getAutoModeFirstTimeMessage = () => {
  const message = t(AUTO_MODE_FIRST_TIME_MESSAGE_KEY);
  return message === AUTO_MODE_FIRST_TIME_MESSAGE_KEY
    ? AUTO_MODE_FIRST_TIME_MESSAGE_FALLBACK
    : message;
};

export interface UseAutoAcceptIndicatorArgs {
  config: Config;
  /** Settings handle — used to read/write `ui.autoModeAcknowledged`. （設定ハンドル — `ui.autoModeAcknowledged` の読み書きに使う） */
  settings?: LoadedSettings;
  addItem?: (item: HistoryItemWithoutId, timestamp: number) => void;
  onApprovalModeChange?: (mode: ApprovalMode) => void;
  shouldBlockTab?: () => boolean;
  /** When true, the keyboard handler is disabled (e.g. agent tab is active). （true ならキーボード処理を無効にする（エージェントタブ表示中など）） */
  disabled?: boolean;
}

export function useAutoAcceptIndicator({
  config,
  settings,
  addItem,
  onApprovalModeChange,
  shouldBlockTab,
  disabled,
}: UseAutoAcceptIndicatorArgs): ApprovalMode {
  // 【補足】Config 側の値が他経路（/approval-mode コマンド等）で変わった場合も、再レンダー時に読み直して
  // 表示用の state を同期する。
  const currentConfigValue = config.getApprovalMode();
  const [showAutoAcceptIndicator, setShowAutoAcceptIndicator] =
    useState(currentConfigValue);

  useEffect(() => {
    setShowAutoAcceptIndicator(currentConfigValue);
  }, [currentConfigValue]);

  // Mount-time AUTO entry notice: when the session starts already in AUTO
  // (`--approval-mode auto` flag or `tools.approvalMode: "auto"` in
  // settings.json), the keypress / slash-command handlers below never fire,
  // so the first-time information message + stripped-rules notice are
  // missing on startup. Run them once on mount. The `acknowledged` flag in
  // emitAutoModeEntryNotices keeps repeated sessions silent.
  //
  // Read the initial mode from the already-captured `currentConfigValue`
  // closure rather than calling `config.getApprovalMode()` again so we
  // don't inflate the spy-count tests further down the file.
  //
  // 日本語
  // マウント時の AUTO 開始案内: セッションが最初から AUTO で始まった場合（`--approval-mode auto` フラグや
  // settings.json の `tools.approvalMode: "auto"`）、下のキー入力やスラッシュコマンドのハンドラは発火しないので、
  // 起動時に初回案内メッセージと「無効化したルール」の通知が出ない。そこでマウント時に一度だけ実行する。
  // emitAutoModeEntryNotices 内の `acknowledged` フラグにより、2 回目以降のセッションでは表示されない。
  //
  // 初期モードは `config.getApprovalMode()` を再度呼ぶのではなく、既に取得済みの `currentConfigValue`
  // （クロージャ）から読む。テストファイル後半のスパイ呼び出し回数を検証するテストの回数を増やさないため。
  useEffect(() => {
    if (currentConfigValue === ApprovalMode.AUTO) {
      emitAutoModeEntryNotices({ config, settings, addItem });
    }
    // Intentionally mount-only — subsequent mode changes are handled by
    // the Shift+Tab handler below and by the `/approval-mode` slash
    // command, which both call emitAutoModeEntryNotices on AUTO entry.
    // 意図的にマウント時のみ — 以降のモード変更は下の Shift+Tab ハンドラと `/approval-mode` スラッシュ
    // コマンドが処理し、どちらも AUTO に入るときに emitAutoModeEntryNotices を呼ぶ。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useKeypress(
    (key) => {
      // Handle Shift+Tab to cycle through all modes
      // On Windows, Shift+Tab is indistinguishable from Tab (\t) in some terminals,
      // so we allow Tab to switch modes as well to support the shortcut.
      // Shift+Tab ですべてのモードを順に切り替える。
      // Windows の一部の端末では Shift+Tab と Tab（\t）を区別できないので、このショートカットを
      // 使えるよう Tab でもモードを切り替えられるようにしている。
      const isShiftTab = key.shift && key.name === 'tab' && !key.ctrl;
      const isWindowsTab =
        process.platform === 'win32' &&
        key.name === 'tab' &&
        !key.ctrl &&
        !key.meta;

      if (isShiftTab || isWindowsTab) {
        // On Windows, check if we should block Tab key when autocomplete is active
        // Windows では、補完候補の表示中に Tab キーをブロックすべきか確認する
        if (isWindowsTab && shouldBlockTab?.()) {
          // Don't cycle approval mode when autocomplete is showing
          // 補完候補の表示中は承認モードを切り替えない
          return;
        }

        // 【補足】APPROVAL_MODES は ApprovalMode の全値の配列（Object.values）。現在値の次へ循環して進める。
        // 信頼されていないフォルダで特権モードにしようとした場合など、setApprovalMode が例外を投げたら
        // そのメッセージを INFO として表示する。
        const currentMode = config.getApprovalMode();
        const currentIndex = APPROVAL_MODES.indexOf(currentMode);
        const nextIndex =
          currentIndex === -1 ? 0 : (currentIndex + 1) % APPROVAL_MODES.length;
        const nextApprovalMode = APPROVAL_MODES[nextIndex];

        try {
          config.setApprovalMode(nextApprovalMode);
          // Update local state immediately for responsiveness
          // 応答性のため、ローカル state を即座に更新する
          setShowAutoAcceptIndicator(nextApprovalMode);

          // On AUTO entry: first-time info message + stripped-rules notice.
          // AUTO に入るとき: 初回の案内メッセージと、無効化したルールの通知を出す。
          if (
            nextApprovalMode === ApprovalMode.AUTO &&
            currentMode !== ApprovalMode.AUTO
          ) {
            emitAutoModeEntryNotices({ config, settings, addItem });
          }

          // Notify the central handler about the approval mode change
          // 承認モードの変更を中央のハンドラへ通知する
          onApprovalModeChange?.(nextApprovalMode);
        } catch (e) {
          addItem?.(
            {
              type: MessageType.INFO,
              text: (e as Error).message,
            },
            Date.now(),
          );
        }
      }
    },
    { isActive: !disabled },
  );

  return showAutoAcceptIndicator;
}

/**
 * Emit the first-time AUTO mode information message and (if any rules were
 * stripped) a notice listing them. Idempotent across calls thanks to the
 * `ui.autoModeAcknowledged` flag persisted to user settings.
 *
 * Exported so the `/approval-mode` slash command can fire the same notices
 * when the user switches into AUTO via the command (rather than Shift+Tab).
 *
 * 日本語
 * AUTO モードの初回案内メッセージと、（無効化されたルールがあれば）その一覧の通知を出す。
 * ユーザー設定に保存される `ui.autoModeAcknowledged` フラグにより、何度呼んでも初回案内は一度だけ。
 *
 * ユーザーが（Shift+Tab ではなく）`/approval-mode` スラッシュコマンドで AUTO に切り替えたときにも
 * 同じ通知を出せるよう export している。
 *
 * 【補足】「無効化されたルール（stripped rules）」とは、許可ルール（allow rule）のうち、AUTO モードの
 * 分類器を素通りさせてしまう危険なものを PermissionManager が一時的に外したもの。
 */
export function emitAutoModeEntryNotices(opts: {
  config: Config;
  settings?: LoadedSettings;
  addItem?: (item: HistoryItemWithoutId, timestamp: number) => void;
}): void {
  const { config, settings, addItem } = opts;
  if (!addItem) return;
  const now = Date.now();

  // First-time information message.
  // 初回の案内メッセージ。
  const acknowledged = settings?.merged.ui?.autoModeAcknowledged === true;
  if (!acknowledged) {
    addItem(
      { type: MessageType.INFO, text: getAutoModeFirstTimeMessage() },
      now,
    );
    if (settings) {
      try {
        settings.setValue(SettingScope.User, 'ui.autoModeAcknowledged', true);
      } catch {
        // Persistence failure shouldn't break the UX; the user will just see
        // the notice again next session.
        // 保存に失敗しても UX を壊すべきではない。ユーザーには次のセッションでもう一度案内が出るだけ。
      }
    }
  }

  // Stripped-rules notice.
  // 無効化したルールの通知。
  const pm = config.getPermissionManager?.();
  const stripped = pm?.getStrippedDangerousRules?.();
  if (
    stripped &&
    (stripped.persistent.length > 0 || stripped.session.length > 0)
  ) {
    // Intentionally untranslated operational notice: rule text is copied from
    // user/session allow-rule configuration and may contain command syntax.
    // 意図的に翻訳しない運用上の通知: ルールの文字列はユーザー／セッションの許可ルール設定から
    // そのままコピーしたもので、コマンド構文を含むことがあるため。
    // 【補足】now + 1 のタイムスタンプにして、初回案内の後に並ぶようにしている【推測】。
    const lines = [
      'ℹ Auto mode temporarily disabled these allow rules',
      '   (they would bypass the classifier):',
      ...stripped.persistent.map((r) => `   - ${r.raw} (from user settings)`),
      ...stripped.session.map((r) => `   - ${r.raw} (session)`),
      '   These will be restored when leaving auto mode.',
    ];
    addItem({ type: MessageType.INFO, text: lines.join('\n') }, now + 1);
  }
}
