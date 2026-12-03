/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MessageType, type HistoryItemWithoutId } from '../types.js';

// 【補足】このファイルの役割: スラッシュコマンド（/model, /peers など）をローカルで実行した
// 結果を、画面の履歴に積む 1 件のメッセージ（HistoryItemWithoutId）に変換する。
// 呼び出し元: ui/hooks/slashCommandProcessor.ts、ui/commands/modelCommand.ts、
// ui/commands/peersCommand.ts など。
// transcriptSubtype: 'local_command_output' を付けることで、モデルへの応答ではなく
// 「ローカルコマンドの出力」であることを後段（トランスクリプト保存・表示）で区別できる。

export type LocalCommandResultSeverity = 'info' | 'error';

export function createLocalCommandResultItem(
  text: string,
  severity: LocalCommandResultSeverity = 'info',
): HistoryItemWithoutId {
  // 【補足】エラーなら ERROR 型（赤系表示）、それ以外は INFO 型のメッセージにする。
  if (severity === 'error') {
    return {
      type: MessageType.ERROR,
      text,
      transcriptSubtype: 'local_command_output',
    };
  }

  return {
    type: MessageType.INFO,
    text,
    transcriptSubtype: 'local_command_output',
  };
}
