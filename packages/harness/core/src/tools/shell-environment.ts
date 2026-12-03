/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェル系ツール（shell.ts の ShellTool、powerShell.ts の PowerShellTool）が
// コマンドを起動（spawn）する直前に、環境変数などの実行環境を差し込むためのフック関数の型を定義する。
// ShellTool.prepareEnvironment()（既定実装は undefined を返すだけ。サブクラスで上書き可能）が
// 各 Invocation のコンストラクタ引数 `prepareEnvironment` として渡され、実行直前に呼ばれる。
// ここは型定義だけで、実行コードは持たない（`import type` は Java の import と違い、
// コンパイル後の JavaScript からは完全に消える＝型チェック専用の import）。
import type { ShellEnvironmentPreparation, ShellSpawnPreparationConfig } from '../services/shellSpawnPreparation.js';
import type { ToolUseContext } from './tool-types.js';

// 【補足】環境準備フックに渡される「今回どのコマンドを実行しようとしているか」の情報。
// - command: 実行予定のコマンド文字列
// - pty: 疑似端末（pseudo-terminal）で実行するかどうか（`?` は省略可能なプロパティ）
// - context: ツール呼び出しのコンテキスト（中断シグナル等を含む）
export interface ShellEnvironmentInvocation {
  command: string;
  pty?: boolean;
  context?: ToolUseContext;
}

// 【補足】環境準備フックの関数型（Java の関数型インターフェースに相当）。
// 戻り値が undefined の場合は、設定（config）側にある既定の environmentPreparation が使われる
// （shell.ts 側で `?? contextualShellExecutionConfig.environmentPreparation` としている）。
export type PrepareShellEnvironment = (
  config: ShellSpawnPreparationConfig,
  invocation?: ShellEnvironmentInvocation,
) => Promise<ShellEnvironmentPreparation | undefined>;
