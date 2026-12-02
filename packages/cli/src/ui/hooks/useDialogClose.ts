/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Ctrl+C（およびグローバルな Esc 経路）が押されたとき、
// 開いているダイアログがあればそれを 1 つ閉じる closeAnyOpenDialog() を提供するフック。
// 戻り値 true なら「ダイアログを閉じたので、終了確認や実行中リクエストのキャンセルには進まない」ことを意味する。
// 主な呼び出し元: ui/AppContainer.tsx（Ctrl+C ハンドラ）。Arena ダイアログの型 ArenaDialogType は ui/hooks/useArenaCommand.ts から import している。
// 各ダイアログの開閉フラグとクローズ関数は AppContainer がまとめて DialogCloseOptions として渡す。
import { useCallback } from 'react';
import { SettingScope } from '../../config/settings.js';
import type {
  AuthType,
  ApprovalMode,
  ReasoningEffort,
} from '@qwen-code/qwen-code-core';
import type { ArenaDialogType } from './useArenaCommand.js';

export interface DialogCloseOptions {
  // Theme dialog
  // テーマ選択ダイアログ
  isThemeDialogOpen: boolean;
  handleThemeSelect: (theme: string | undefined, scope: SettingScope) => void;

  // Approval mode dialog
  // 承認モード（ツール実行の自動承認レベル）ダイアログ
  isApprovalModeDialogOpen: boolean;
  handleApprovalModeSelect: (
    mode: ApprovalMode | undefined,
    scope: SettingScope,
  ) => void;

  // Reasoning effort dialog
  // 推論の強さ（reasoning effort）ダイアログ
  isEffortDialogOpen: boolean;
  handleEffortSelect: (effort: ReasoningEffort | undefined) => void;

  // Output style dialog
  // 出力スタイルダイアログ
  isOutputStyleDialogOpen: boolean;
  handleOutputStyleSelect: (styleName: string | undefined) => void;

  // Auth dialog
  // 認証ダイアログ
  // 【補足】isAuthDialogOpen / closeAuthDialog / pendingAuthType は受け取るが、
  // 下の closeAnyOpenDialog では参照していない（認証ダイアログは Ctrl+C で閉じない）。
  isAuthDialogOpen: boolean;
  closeAuthDialog: () => void;
  pendingAuthType: AuthType | undefined;

  // Editor dialog
  // エディタ選択ダイアログ
  isEditorDialogOpen: boolean;
  exitEditorDialog: () => void;

  // Settings dialog
  // 設定ダイアログ
  isSettingsDialogOpen: boolean;
  closeSettingsDialog: () => void;

  // Status line dialog
  // ステータスライン設定ダイアログ
  isStatusLineDialogOpen: boolean;
  closeStatusLineDialog: () => void;

  // Memory dialog
  // メモリ（QWEN.md 等）ダイアログ
  isMemoryDialogOpen: boolean;
  closeMemoryDialog: () => void;

  // Arena dialogs
  // Arena 関連のダイアログ（null なら未表示）
  activeArenaDialog: ArenaDialogType;
  closeArenaDialog: () => void;

  // Folder trust dialog
  // フォルダ信頼ダイアログ
  isFolderTrustDialogOpen: boolean;

  // Welcome back dialog
  // 「おかえりなさい」（前回セッション再開案内）ダイアログ
  showWelcomeBackDialog: boolean;
  handleWelcomeBackClose: () => void;

  // Help dialog
  // ヘルプダイアログ
  isHelpDialogOpen?: boolean;
  closeHelpDialog?: () => void;

  // Skill review dialog
  // スキルレビューダイアログ
  isSkillReviewDialogOpen: boolean;
  dismissSkillReviewDialog: () => void;

  // Background tasks dialog
  // バックグラウンドタスクダイアログ
  isBackgroundTasksDialogOpen: boolean;
  closeBackgroundTasksDialog: () => void;

  // Diff dialog
  // 差分（/diff）ダイアログ
  isDiffDialogOpen?: boolean;
  closeDiffDialog?: () => void;

  isStatsDialogOpen?: boolean;
  closeStatsDialog?: () => void;

  // Worktree exit dialog (Phase C)
  // worktree 終了ダイアログ（フェーズ C で追加）
  showWorktreeExitDialog?: boolean;
  closeWorktreeExitDialog?: () => void;
}

/**
 * Hook that handles closing dialogs when Ctrl+C is pressed.
 * This mimics the ESC key behavior by calling the same handlers that ESC uses.
 * Returns true if a dialog was closed, false if no dialogs were open.
 *
 * 日本語
 * Ctrl+C が押されたときにダイアログを閉じる処理を担うフック。
 * ESC キーが使うのと同じハンドラを呼ぶことで、ESC キーの挙動を再現する。
 * ダイアログを閉じたら true、開いているダイアログがなければ false を返す。
 */
export function useDialogClose(options: DialogCloseOptions) {
  // 【補足】依存配列が [options] なので、呼び出し側が毎レンダリングで新しいオブジェクトを渡すと
  // この関数も毎回作り直される（メモ化の効果は限定的）。動作上の問題はない。
  const closeAnyOpenDialog = useCallback((): boolean => {
    // Check each dialog in priority order and close using the same logic as ESC key
    // 優先順位の順に各ダイアログを確認し、ESC キーと同じロジックで閉じる。
    // 【補足】最初に見つかった 1 つだけを閉じて return する（複数同時には閉じない）。

    if (options.isThemeDialogOpen) {
      // Mimic ESC behavior: onSelect(undefined, selectedScope) - keeps current theme
      // ESC の挙動を再現: onSelect(undefined, selectedScope) を呼び、現在のテーマを維持する。
      options.handleThemeSelect(undefined, SettingScope.User);
      return true;
    }

    if (options.isApprovalModeDialogOpen) {
      // Mimic ESC behavior: onSelect(undefined, selectedScope) - keeps current mode
      // ESC の挙動を再現: onSelect(undefined, selectedScope) を呼び、現在のモードを維持する。
      options.handleApprovalModeSelect(undefined, SettingScope.User);
      return true;
    }

    if (options.isEffortDialogOpen) {
      // Mimic ESC behavior: onSelect(undefined) - keeps the current effort.
      // ESC の挙動を再現: onSelect(undefined) を呼び、現在の推論強度を維持する。
      options.handleEffortSelect(undefined);
      return true;
    }

    if (options.isOutputStyleDialogOpen) {
      // Mimic ESC behavior: onSelect(undefined) - keeps the current style.
      // ESC の挙動を再現: onSelect(undefined) を呼び、現在のスタイルを維持する。
      options.handleOutputStyleSelect(undefined);
      return true;
    }

    if (options.isEditorDialogOpen) {
      // Mimic ESC behavior: call onExit() directly
      // ESC の挙動を再現: onExit() を直接呼ぶ。
      options.exitEditorDialog();
      return true;
    }

    if (options.isSettingsDialogOpen) {
      // Mimic ESC behavior: onSelect(undefined, selectedScope)
      // ESC の挙動を再現: onSelect(undefined, selectedScope)
      // 【注意: 実装との差異】コメントは onSelect(undefined, selectedScope) とあるが、
      // 実際には closeSettingsDialog() を呼んでいるだけである。
      options.closeSettingsDialog();
      return true;
    }

    if (options.isStatusLineDialogOpen) {
      options.closeStatusLineDialog();
      return true;
    }

    if (options.isHelpDialogOpen && options.closeHelpDialog) {
      options.closeHelpDialog();
      return true;
    }

    if (options.isMemoryDialogOpen) {
      options.closeMemoryDialog();
      return true;
    }

    if (options.activeArenaDialog !== null) {
      options.closeArenaDialog();
      return true;
    }

    if (options.isFolderTrustDialogOpen) {
      // FolderTrustDialog doesn't expose close function, but ESC would prevent exit
      // We follow the same pattern - prevent exit behavior
      //
      // 日本語
      // FolderTrustDialog は close 関数を公開していないが、ESC は終了を防ぐ。
      // ここでも同じ方針に従い、閉じずに true を返して終了処理に進ませない。
      return true;
    }

    if (options.showWelcomeBackDialog) {
      // WelcomeBack has its own close handler
      // WelcomeBack ダイアログには専用のクローズハンドラがある。
      options.handleWelcomeBackClose();
      return true;
    }

    // Scoped invariant: the diff-dialog branch MUST sit above the
    // background-tasks branch because `DialogManager` renders the diff
    // dialog over `BackgroundTasksDialog` when both flags are true (see
    // `DialogManager.tsx` — diff block at the `BackgroundTasksDialog`
    // fall-through). The rest of this hook's ordering is **not** a
    // mirror of `DialogManager` and isn't intended to be: most higher-
    // priority dialogs in `DialogManager` (theme, auth, settings, …)
    // already appear above this block in their own priority order. Only
    // the diff-vs-background pair previously matched the wrong way.
    //
    // 日本語
    // 局所的な不変条件: diff ダイアログの分岐は、background-tasks の分岐より上に置かなければならない。
    // 両方のフラグが true のとき、`DialogManager` は diff ダイアログを `BackgroundTasksDialog` の上に描画するため
    // （`DialogManager.tsx` の、`BackgroundTasksDialog` へのフォールスルー部分にある diff ブロックを参照）。
    // このフックの他の並び順は `DialogManager` の写しではなく、そうする意図もない。`DialogManager` で
    // 優先度の高いダイアログ（theme、auth、settings など）の大半は、既にこのブロックより上に独自の優先順で並んでいる。
    // 以前は diff と background の組だけが逆の順で対応していた。
    // 【補足】このコメントは直後の stats ダイアログではなく、その下の diff 分岐と background-tasks 分岐の順序についての説明。
    if (options.isStatsDialogOpen && options.closeStatsDialog) {
      options.closeStatsDialog();
      return true;
    }

    if (options.isDiffDialogOpen && options.closeDiffDialog) {
      // /diff dialog — same rationale as the background-tasks dialog:
      // Ctrl+C should dismiss the dialog rather than fall through to the
      // exit-prompt path or cancel the (non-existent) request.
      //
      // 日本語
      // /diff ダイアログ — background-tasks ダイアログと同じ理由で、Ctrl+C は終了確認の経路に落ちたり
      // （存在しない）リクエストをキャンセルしたりせず、ダイアログを閉じるべきである。
      options.closeDiffDialog();
      return true;
    }

    if (options.isSkillReviewDialogOpen) {
      // Skill-review dialog: Ctrl+C defers it (same as Esc "decide later").
      // Must call dismiss (not close) so the batch is recorded in the dismissed
      // set — otherwise the idle effect immediately reopens it.
      //
      // 日本語
      // スキルレビューダイアログ: Ctrl+C は判断を保留する（Esc の「後で決める」と同じ）。
      // close ではなく dismiss を呼ぶ必要がある。そうしないと対象バッチが「却下済み」集合に記録されず、
      // アイドル時の effect がすぐにダイアログを開き直してしまう。
      options.dismissSkillReviewDialog();
      return true;
    }

    if (options.isBackgroundTasksDialogOpen) {
      // Background tasks dialog — routed through closeAnyOpenDialog so
      // Ctrl+C and the global escape path dismiss it without escalating
      // to exit prompts.
      //
      // 日本語
      // バックグラウンドタスクダイアログ — closeAnyOpenDialog を経由させることで、
      // Ctrl+C とグローバルな Esc 経路が終了確認に進まずにダイアログを閉じられるようにしている。
      options.closeBackgroundTasksDialog();
      return true;
    }

    if (options.showWorktreeExitDialog && options.closeWorktreeExitDialog) {
      // WorktreeExitDialog: Ctrl+C / global escape dismisses it (same
      // semantics as picking Cancel in the dialog). Without this entry
      // the dialog was only escapable via the Escape key, inconsistent
      // with the rest of the dialog surface. (PR #4174 review.)
      //
      // 日本語
      // WorktreeExitDialog: Ctrl+C／グローバルな Esc で閉じる（ダイアログで Cancel を選ぶのと同じ意味）。
      // このエントリがないと Escape キーでしか閉じられず、他のダイアログと挙動が一致しなかった（PR #4174 のレビュー指摘）。
      options.closeWorktreeExitDialog();
      return true;
    }

    // No dialog was open
    // 開いているダイアログはなかった。
    return false;
  }, [options]);

  return { closeAnyOpenDialog };
}
