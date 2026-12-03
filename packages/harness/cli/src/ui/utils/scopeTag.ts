/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 権限ルールや信頼済みディレクトリの「どこで設定されたか（出所・スコープ）」を
// 色付きの短いタグ（例: [user]、[project]）にする。呼び出し元: permissions/TrustTab.tsx、
// permissions/PermissionRulesTab.tsx、shared/DirectoryPathInput.tsx、messages/ToolConfirmationMessage.tsx。

import type { PermissionRuleSource } from '@qwen-code/core';
import { ToolConfirmationOutcome } from '@qwen-code/core';
import { theme } from '../semantic-colors.js';

/**
 * Shape of the coloured origin tag rendered next to a workspace directory
 * entry. The `color` is read from the runtime semantic-colour theme so the
 * visual stays consistent across light / dark / no-colour themes without
 * hard-coding hex values at the call site.
 */
// ワークスペースのディレクトリ項目の横に示す、出所を表す色付きタグの形式。
// color は実行時のテーマの意味別の色から取得する。
// 呼び出し側に 16 進色を直書きせず、ライト、ダーク、無彩色の各テーマで表示の一貫性を保つ。
export interface ScopeTag {
  label: string;
  color: string;
}

/**
 * Maps a directory's WorkingDirectorySource to a human-readable scope label
 * plus a semantic theme colour that signals the scope at a glance:
 *
 *   - session / command            → yellow  ("session")
 *   - localSettings                → link    ("project (local)")
 *   - projectSettings              → cyan    ("project")
 *   - userSettings                 → green   ("user")
 *   - cliArg / flagSettings        → purple  ("cli" / "--settings")
 *   - policySettings               → red     ("policy")
 *
 * Returns null only when the source is unknown.
 *
 * Shared between the Trust tab listing (TrustTab.tsx) and the Add-directory
 * candidate dropdown (DirectoryPathInput.tsx) so both surfaces describe the
 * same entry with identical wording and colouring.
 */
// ディレクトリの WorkingDirectorySource を、範囲を示す読みやすいラベルとひと目で区別できるテーマ色に対応付ける。
// session と command は黄の「session」、localSettings はリンク色の「project (local)」、projectSettings はシアンの「project」、userSettings は緑の「user」、cliArg と flagSettings は紫の「cli」と「--settings」、policySettings は赤の「policy」。
// 不明な出所でのみ null を返す。
// 信頼タブの一覧（TrustTab.tsx）と追加するディレクトリの候補（DirectoryPathInput.tsx）で共有し、同じ項目に同じ文言と色を使う。
// 【注意: 実装との差異】上の説明の色・ラベルと実装が一致しない。実装では localSettings は 'local'、
// localSettings/projectSettings/userSettings はすべて theme.status.success（成功色、多くのテーマで緑）、
// cliArg のラベルは '--allowed-tools'、cliArg/flagSettings は theme.text.accent になっている。
// TrustTab.tsx だけでなく PermissionRulesTab.tsx からも使われている。
export function formatScopeTag(
  source: PermissionRuleSource | undefined,
): ScopeTag | null {
  switch (source) {
    case 'session':
    case 'command':
      return { label: 'session', color: theme.status.warning };
    case 'localSettings':
      return { label: 'local', color: theme.status.success };
    case 'projectSettings':
      return { label: 'project', color: theme.status.success };
    case 'userSettings':
      return { label: 'user', color: theme.status.success };
    case 'cliArg':
      return { label: '--allowed-tools', color: theme.text.accent };
    case 'flagSettings':
      return { label: '--settings', color: theme.text.accent };
    case 'policySettings':
      return { label: 'policy', color: theme.status.error };
    default:
      return null;
  }
}

// 【補足】ポリシー設定・--settings フラグ・CLI 引数で与えられたルールは、ファイルやコマンドラインが
// 正本なので UI から編集しても保存先がない。PermissionRulesTab.tsx や RuleDetails.tsx で
// 削除ボタンなどを出さない判断に使う。ReadonlySet は Java の Collections.unmodifiableSet に相当する型。
/** Sources that cannot be added/deleted through the UI. */
// UI で追加・削除できない出所。
const READ_ONLY_SOURCES: ReadonlySet<PermissionRuleSource> = new Set([
  'policySettings',
  'flagSettings',
  'cliArg',
]);

/**
 * Returns true when a permission rule source is read-only (not editable
 * through the /permissions UI).
 */
// 権限ルールの出所が読み取り専用で、/permissions の UI から編集できない場合に true を返す。
export function isReadOnlySource(source: PermissionRuleSource): boolean {
  return READ_ONLY_SOURCES.has(source);
}

/**
 * Maps a ToolConfirmationOutcome to a scope tag indicating where the
 * resulting rule will be stored. Used in permission prompt options.
 */
// 権限プロンプトの選択肢で使用する。
// ToolConfirmationOutcome を、その結果として作られるルールの保存先を示す範囲タグに変換する。
export function formatOutcomeScopeTag(
  outcome: ToolConfirmationOutcome,
): ScopeTag | null {
  // 【補足】「このセッション中は許可」はセッションスコープ、「常に許可（永続化）」はローカル設定
  // （.qwen/settings.local.json 相当【推測】）に保存されることをタグで示す。一回限りの許可などはタグなし。
  switch (outcome) {
    case ToolConfirmationOutcome.ProceedSession:
      return { label: 'session', color: theme.status.warning };
    case ToolConfirmationOutcome.ProceedPersist:
      return { label: 'local', color: theme.status.success };
    default:
      return null;
  }
}
