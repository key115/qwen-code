/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRemoteWorkerMode, isSDKMode } from '@qwen-code/core';

// 【補足】このファイルの役割: 画面のない実行モード（-p 非対話、SDK、リモートワーカー）で、ツール実行の
// 許可確認を「誰に」問い合わせるかを決める。主な呼び出し元: config/config.ts。
// --permission-prompt-tool オプションの値で分岐する:
//  - 'stdio'        : stdin/stdout の制御プロトコル（can_use_tool リクエスト）で SDK に問い合わせる。
//  - それ以外の名前 : その名前の MCP ツールに許可判断を委ねる。
//  - 未指定         : 入力形式が stream-json なら stdio 方式、そうでなければ外部の許可ハンドラーなし。

export interface HeadlessPermissionPromptOptions {
  inputFormat?: string;
  permissionPromptTool?: string;
}

export interface HeadlessPermissionPromptMode {
  namedPermissionPromptTool?: string;
  useStdioPermissionPrompt: boolean;
  installStdioPermissionHandler: boolean;
  hasExternalPermissionHandler: boolean;
}

export function isStdioPermissionPromptTool(
  permissionPromptTool?: string,
): boolean {
  return permissionPromptTool?.toLowerCase() === 'stdio';
}

// 【補足】戻り値の各フラグ:
// - namedPermissionPromptTool: 許可判断を委ねる MCP ツール名（stdio 以外を指定したときだけ）。
// - useStdioPermissionPrompt: stdio の制御プロトコルで許可を問い合わせるか。
// - installStdioPermissionHandler: 実際に stdio の許可ハンドラーを登録するか（下のコメント参照）。
// - hasExternalPermissionHandler: 何らかの外部の許可判断者がいるか。いなければ確認が必要なツールは
//   自動で拒否される等の扱いになる【推測】。
export function getHeadlessPermissionPromptMode({
  inputFormat,
  permissionPromptTool,
}: HeadlessPermissionPromptOptions): HeadlessPermissionPromptMode {
  const isStdio = isStdioPermissionPromptTool(permissionPromptTool);
  const isNamedPermissionPromptTool =
    Boolean(permissionPromptTool) && !isStdio;
  const namedPermissionPromptTool = isNamedPermissionPromptTool
    ? permissionPromptTool
    : undefined;
  const useStdioPermissionPrompt =
    isStdio ||
    (!isNamedPermissionPromptTool && inputFormat === 'stream-json');

  return {
    namedPermissionPromptTool,
    useStdioPermissionPrompt,
    // SDK 仅在配置 canUseTool 时显式传入 stdio；未配置时由权限 Hook 决策。
    // 保留控制通道的其他能力，避免缺失回调的错误抢先结束 Hook。
    // （訳）SDK は canUseTool コールバックが設定されているときだけ明示的に 'stdio' を渡す。未設定の場合は
    // 許可用の Hook が判断する。制御チャネルのその他の機能は残しつつ、「コールバックが無い」というエラーが
    // Hook より先に処理を終わらせてしまうのを避ける。
    installStdioPermissionHandler:
      useStdioPermissionPrompt && (!isSDKMode() || isStdio),
    hasExternalPermissionHandler:
      useStdioPermissionPrompt ||
      isNamedPermissionPromptTool ||
      isRemoteWorkerMode(),
  };
}
