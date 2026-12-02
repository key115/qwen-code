/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH ワークスペース（リモートホスト上で実行するセッション）で使える
// 操作を制限するガード群。リモート環境ではローカルファイルや設定を前提とする操作が正しく動かない・
// 安全でないため、許可リスト／拒否リストで絞り込む。
// - SSH_SLASH_COMMAND_POLICY / isSshSessionCommandAllowed: packages/cli/src/nonInteractiveCliCommands.ts が
//   SSH ワークスペースでのスラッシュコマンド実行時に使う。
// - isSshWorkspaceExtMethodAllowed: packages/cli/src/acp-integration/acpAgent.ts の拡張メソッド（extMethod）
//   処理の入口で使われ、false なら 'unsupported_operation' の invalidParams エラーを返す。

import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import {
  CommandKind,
  type NonInteractiveSlashCommandPolicy,
  type SlashCommand,
} from '../ui/commands/types.js';

// 【補足】SSH ワークスペースで非対話スラッシュコマンドを実行するときのポリシー。
// セッションのリセット、ワークスペース設定ファイルへの書き込み、モデル選択の永続化をすべて禁止する
// （リモート側の状態をローカルの設定として保存してしまう事故を防ぐ）。
// nonInteractiveCliCommands.ts ではこのオブジェクトとの参照一致（===）で SSH 用ポリシーかを判定している。
export const SSH_SLASH_COMMAND_POLICY: NonInteractiveSlashCommandPolicy = {
  allowSessionReset: false,
  allowWorkspaceSettingsWrite: false,
  persistModelSelection: false,
  blockedBuiltinCommandNames: [],
};

// 【補足】SSH ワークスペースで許可する組み込みコマンド名の許可リスト（allowlist）。
const sshCommands = new Set(['help', 'model', 'effort', 'compress', 'context']);

// 【補足】組み込み（BUILT_IN）コマンドで、かつ許可リストにある名前だけを許可する。
// ファイルコマンドや MCP プロンプト由来のコマンドは名前が一致しても拒否される。
// `Pick<SlashCommand, 'name' | 'kind'>` は SlashCommand から 2 プロパティだけを持つ型を作るユーティリティ型。
export function isSshSessionCommandAllowed(
  command: Pick<SlashCommand, 'name' | 'kind'>,
): boolean {
  return command.kind === CommandKind.BUILT_IN && sshCommands.has(command.name);
}

// 【補足】SSH ワークスペースでは使えないセッション系拡張メソッドの拒否リスト。
// cwd 変更・ブランチ/フォーク・巻き戻し・メッセージ削除・MCP の実行時追加など、ローカルの
// ファイルシステムや永続化を前提とする操作が中心。'rewindSession' は acpAgent.ts の switch で
// SERVE_CONTROL_EXT_METHODS.sessionRewind と同じ case に振り分けられる別名（旧名【推測】）なので、こちらも塞いでいる。
const unsupportedSessionMethods = new Set<string>([
  SERVE_STATUS_EXT_METHODS.sessionMessageGroups,
  SERVE_CONTROL_EXT_METHODS.sessionCd,
  SERVE_CONTROL_EXT_METHODS.sessionBranch,
  SERVE_CONTROL_EXT_METHODS.sessionSideTask,
  SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
  SERVE_CONTROL_EXT_METHODS.sessionBtw,
  SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist,
  SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete,
  SERVE_CONTROL_EXT_METHODS.sessionRewind,
  SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
  SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
  SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
  SERVE_CONTROL_EXT_METHODS.sessionLanguage,
  SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit,
  SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease,
  'rewindSession',
]);

// 【補足】拡張メソッドが SSH ワークスペースで許可されるかを判定する。次のいずれかなら拒否（false）:
// 1. ワークスペース制御（qwen/control/workspace/）
// 2. スキル管理（qwen/skills/）
// 3. セッションソース（qwen/session/sources/）
// 4. 設定系（qwen/settings/）。ただし読み取り専用の 'qwen/settings/getCore' だけは例外的に許可
// 5. 上の unsupportedSessionMethods に含まれるメソッド
export function isSshWorkspaceExtMethodAllowed(method: string): boolean {
  return !(
    method.startsWith('qwen/control/workspace/') ||
    method.startsWith('qwen/skills/') ||
    method.startsWith('qwen/session/sources/') ||
    (method.startsWith('qwen/settings/') &&
      method !== 'qwen/settings/getCore') ||
    unsupportedSessionMethods.has(method)
  );
}
