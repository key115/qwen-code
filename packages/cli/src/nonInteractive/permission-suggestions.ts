/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行の確認詳細（confirmationDetails）から、SDK クライアントや
// TUI に提示する「許可 / 拒否 / 変更内容の確認」の選択肢（PermissionSuggestion の配列）を組み立てる。
// 主な呼び出し元: packages/cli/src/nonInteractive/control/controllers/permissionController.ts
// （can_use_tool 制御リクエスト送信時）、packages/cli/src/ui/AppContainer.tsx、packages/cli/src/ui/opentui/live-session.ts。
// confirmationDetails の type（exec / edit / plan / mcp / info）ごとにラベルと説明文を切り替える。
import type { PermissionSuggestion } from './types.js';

// 【補足】details.warnings（文字列配列）があれば説明文の先頭に改行区切りで付け加える。
// 例: シェルコマンドの危険性警告などをユーザーに必ず見せるため。
// filter のコールバックは型ガード（`warning is string`）で、結果の配列型を string[] に絞り込む。

function withWarnings(
  description: string,
  details: Record<string, unknown>,
): string {
  const warnings = Array.isArray(details['warnings'])
    ? details['warnings'].filter(
        (warning): warning is string => typeof warning === 'string',
      )
    : [];
  return warnings.length > 0
    ? `${warnings.join('\n')}\n${description}`
    : description;
}

/**
 * 【補足】確認詳細から権限の選択肢を生成する。
 * 引数は unknown（型不明）で受け、オブジェクトかつ type プロパティを持たなければ null を返す。
 * 戻り値: 選択肢の配列。未知の type でも汎用の許可/拒否を返す（default 分岐）。
 */
export function buildPermissionSuggestions(
  confirmationDetails: unknown,
): PermissionSuggestion[] | null {
  if (
    !confirmationDetails ||
    typeof confirmationDetails !== 'object' ||
    !('type' in confirmationDetails)
  ) {
    return null;
  }

  const details = confirmationDetails as Record<string, unknown>;
  const type = String(details['type'] ?? '');
  const title =
    typeof details['title'] === 'string' ? details['title'] : undefined;

  switch (type) {
    case 'exec':
      return [
        {
          type: 'allow',
          label: 'Allow Command',
          description: withWarnings(`Execute: ${details['command']}`, details),
        },
        {
          type: 'deny',
          label: 'Deny',
          description: 'Block this command execution',
        },
      ];
    case 'edit':
      return [
        {
          type: 'allow',
          label: 'Allow Edit',
          description: withWarnings(
            `Edit file: ${details['fileName']}`,
            details,
          ),
        },
        {
          type: 'deny',
          label: 'Deny',
          description: 'Block this file edit',
        },
        // 【補足】hideModify が true のときは「変更内容を確認」の選択肢を出さない。
        // スプレッド構文 `...(cond ? [] : [x])` で要素を条件付きで追加している。
        // `'modify' as const` はリテラル型 'modify' として扱わせ、PermissionSuggestion の type に適合させるため。
        ...(details['hideModify'] === true
          ? []
          : [
              {
                type: 'modify' as const,
                label: 'Review Changes',
                description: 'Review the proposed changes before applying',
              },
            ]),
      ];
    case 'plan':
      return [
        {
          type: 'allow',
          label: 'Approve Plan',
          description: title || 'Execute the proposed plan',
        },
        {
          type: 'deny',
          label: 'Reject Plan',
          description: 'Do not execute this plan',
        },
      ];
    case 'mcp':
      return [
        {
          type: 'allow',
          label: 'Allow MCP Call',
          description: `${details['serverName']}: ${details['toolName']}`,
        },
        {
          type: 'deny',
          label: 'Deny',
          description: 'Block this MCP server call',
        },
      ];
    case 'info':
      return [
        {
          type: 'allow',
          label: 'Allow Info Request',
          description: title || 'Allow information request',
        },
        {
          type: 'deny',
          label: 'Deny',
          description: 'Block this information request',
        },
      ];
    default:
      return [
        {
          type: 'allow',
          label: 'Allow',
          description: title || `Allow ${type} operation`,
        },
        {
          type: 'deny',
          label: 'Deny',
          description: `Block ${type} operation`,
        },
      ];
  }
}
