/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ShellCompletionProvider, CompletionResult } from './types.js';
import { gitProvider } from './gitProvider.js';
import { npmProvider } from './npmProvider.js';

// 【補足】このファイルの役割: シェルモード（! で始まる入力）での「コマンド引数」補完の入口。
// - 先頭のコマンド名（git / npm など）に対応するプロバイダーを探し、補完候補の計算を任せる。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useShellCompletion.ts。
// - 新しいコマンドの補完を足すときは、プロバイダーを作ってこの配列に追加する。
const providers: ShellCompletionProvider[] = [gitProvider, npmProvider];

// 【補足】commandToken: コマンド名（例: "git"）、tokens: 入力をトークン分割したもの、
// cursorIndex: カーソルがあるトークンの位置、cwd: 作業ディレクトリ、signal: 入力が変わったときに
// 古い補完計算（子プロセス起動など）を中止するための中断シグナル（AbortSignal）。
// 対応プロバイダーがなければ null（= 引数補完なし）を返す。

export async function getArgumentCompletions(
  commandToken: string,
  tokens: string[],
  cursorIndex: number,
  cwd: string,
  signal?: AbortSignal,
): Promise<CompletionResult | null> {
  const provider = providers.find((p) => p.command === commandToken);
  if (!provider) {
    return null;
  }
  return provider.getCompletions(tokens, cursorIndex, cwd, signal);
}
