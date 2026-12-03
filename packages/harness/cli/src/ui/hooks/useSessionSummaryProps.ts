/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 終了時（/quit など）に会話履歴へ表示される「セッションのまとめ」
// （ui/components/SessionSummaryDisplay.tsx → StatsDisplay）に渡す props（タイトル、所要時間、フッター）を作るフック。
// フッターには「このセッションを再開するコマンド」（例: qwen --resume <ID>）を表示し、
// worktree（git worktree で作った別作業ディレクトリ）で動いていた場合は、その場所へ戻るコマンドと削除方法も案内する。
import { useSessionStats } from '../contexts/SessionContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import {
  escapeShellArg,
  getShellConfiguration,
  BRAND_CLI_BIN,
  hasResumableTranscriptMessages,
  isValidSessionIdUuid,
  ownsWorktreeLifecycle,
} from '@qwen-code/core';

export function useSessionSummaryProps(duration: string) {
  const { stats } = useSessionStats();
  const config = useConfig();
  const { shell } = getShellConfiguration();

  const worktreeSettings = config.getWorktreeSettings();
  const currentPermissionMode = config.getPermissionMode();
  // 【補足】YOLO モード（ツール実行を自動承認するモード）で動いていたなら、再開コマンドにも --yolo を付けて同じ状態で戻れるようにする。
  const resumeModeFlag = currentPermissionMode === 'yolo' ? ' --yolo' : '';

  // UUIDs need no quoting in any shell. The tool shell may differ from the
  // terminal where users paste this command (e.g. PowerShell versus CMD).
  // UUID はどのシェルでも引用符で囲む必要がない。
  // ツールで使うシェルと、ユーザーがこのコマンドを貼り付ける端末のシェルは異なることがある（PowerShell と CMD など）。
  const escapedSessionId = isValidSessionIdUuid(stats.sessionId)
    ? stats.sessionId
    : escapeShellArg(stats.sessionId, shell);
  const resumeCommand = `${BRAND_CLI_BIN} --resume ${escapedSessionId}${resumeModeFlag}`;
  // A fresh session (including after /clear) has an ID before it has any
  // resumable history. Use the same content check as session discovery, not
  // promptCount: restored sessions can have history without any new prompts.
  // 新規セッションは /clear の直後も含め、再開可能な履歴ができる前から ID を持つ。
  // 復元したセッションには新しいプロンプトがなくても履歴があり得るため、promptCount ではなく、セッション検出と同じ内容チェックを用いる。
  const hasResumableHistory = hasResumableTranscriptMessages(
    config.getConversationMessages(),
  );
  let footer = hasResumableHistory
    ? `To resume this session: ${resumeCommand}`
    : undefined;

  // 【補足】このセッションが worktree の作成・削除を管理している場合だけ、worktree 用の案内に差し替える。
  // 再開可能な履歴があれば「cd <元の場所> && 再開コマンド」と削除方法、なければ削除方法だけを表示する。
  // パスは escapeShellArg で、使用中のシェルに合わせてエスケープ（空白や記号を含むパス対策）する。
  if (worktreeSettings && ownsWorktreeLifecycle(worktreeSettings)) {
    const resumeCwd = worktreeSettings.originalCwd ?? worktreeSettings.path;
    const cleanupHint = `To remove manually: git worktree remove ${escapeShellArg(worktreeSettings.path, shell)}`;
    footer = hasResumableHistory
      ? `To resume work in this worktree: cd ${escapeShellArg(resumeCwd, shell)} && ${resumeCommand}\n${cleanupHint}`
      : cleanupHint;
  }

  return { title: 'Agent powering down. Goodbye!', duration, footer };
}
