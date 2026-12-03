/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isShellResultDisplay as isCoreShellResult } from '@qwen-code/qwen-code-core/shellResult';

// 【補足】このファイルの役割:
// シェルコマンド実行ツールの結果表示データ（ShellResultDisplay）の型と、その判定関数を SDK 利用者向けに公開する。
// 判定ロジック自体は core の `@qwen-code/qwen-code-core/shellResult` に任せ、SDK 側では
// 型だけを独自に定義している（core の型を公開 API に直接出さないため【推測】）。
// 呼び出し元: daemon/ui/toolPreview.ts（ツール出力がシェル結果ならシェル用のプレビューを作る）、
// daemon/index.ts から公開 export される。

// 【補足】シェル実行結果の表示用データ。exitCode/signal/pid は該当しなければ null。
// outcome は 完了 / 失敗 / キャンセル / タイムアウト。truncated は出力が長すぎて切り詰められたか、
// outputFiles は全文を書き出したファイルのパス一覧【推測】。

export interface ShellResultDisplay {
  type: 'shell_result';
  version: 1;
  text: string;
  output: string;
  directory: string;
  exitCode: number | null;
  signal: number | null;
  pid: number | null;
  error: string | null;
  outcome: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  notices: string[];
  truncated: boolean;
  outputFiles: string[];
}

// 【補足】unknown な値が ShellResultDisplay かを判定する型ガード。core 側の判定をそのまま使い、
// 戻り値の型だけ SDK の ShellResultDisplay に読み替えている。
export function isShellResultDisplay(
  value: unknown,
): value is ShellResultDisplay {
  return isCoreShellResult(value);
}
