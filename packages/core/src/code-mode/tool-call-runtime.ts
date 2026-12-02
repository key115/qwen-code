/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { FunctionResponsePart, Part } from '@google/genai';
import type { ToolCallResponseInfo } from '../core/turn.js';

// 【補足】このファイルの役割: コードモード（exec ツール）の中から入れ子でツールを呼ぶための
// 「実行時コンテキスト」を AsyncLocalStorage で受け渡す仕組みを提供する。
// AsyncLocalStorage（node:async_hooks）は、async/await をまたいで値を引き継げるスレッドローカル的な仕組み
// （Java の ThreadLocal に近いが、スレッドではなく非同期の呼び出し連鎖単位で値が伝播する）。
// 流れ:
//   1. packages/core/src/core/coreToolScheduler.ts（CLI 側は acp-integration/session/Session.ts）が
//      exec ツール実行時に runWithToolCallRuntime(runtime, ...) で dispatch 関数を登録する
//   2. packages/core/src/tools/exec.ts が getToolCallRuntime() でそれを取り出し、host-client.ts へ渡す
//   3. サンドボックス内のゲストコードが tools.xxx() を呼ぶと、dispatch 経由で実ツールが実行される
// また ToolCallSource は「このツール呼び出しはコードモード経由か」を個々のツール
// （shell.ts / read-file.ts / skill.ts など）が知るために使われる。

// 【補足】ターン（モデルとの 1 往復）自体が終了した時に dispatch が投げる例外。
// host-client.ts はこれを受け取ると、子プロセスに terminate を送ってゲスト実行を打ち切る。
export class CodeModeTurnTerminated extends Error {}

export interface CodeModeImageContent {
  type: 'image';
  mimeType: string;
  data: string;
}

export interface CodeModeToolResult {
  callId: string;
  name: string;
  status: 'success';
  output: string;
  content?: CodeModeImageContent[];
}

// 【補足】ツール結果（Gemini 形式の Part 配列）から画像データ（inlineData）だけを抽出する。
// トップレベルの Part と、functionResponse.parts に入れ子になった Part の両方を走査する。
// 画像が 1 つも無ければ undefined を返す（空配列ではなく undefined にして「なし」を明示）。
// 呼び出し元: coreToolScheduler.ts、cli の Session.ts（入れ子ツール結果をゲストへ返す前に使用）。
export function extractCodeModeImageContent(
  parts: Part[],
): CodeModeImageContent[] | undefined {
  const content: CodeModeImageContent[] = [];
  const appendImage = (part: Part | FunctionResponsePart): void => {
    const inlineData = part.inlineData;
    if (
      inlineData?.mimeType?.toLowerCase().startsWith('image/') &&
      inlineData.data
    ) {
      content.push({
        type: 'image',
        mimeType: inlineData.mimeType,
        data: inlineData.data,
      });
    }
  };

  for (const part of parts) {
    appendImage(part);
    for (const nested of part.functionResponse?.parts ?? []) {
      appendImage(nested);
    }
  }
  return content.length > 0 ? content : undefined;
}

// 【補足】入れ子ツール実行のための実行時コンテキスト。
//   - parentCallId: 親である exec ツール呼び出しの ID
//   - allowedToolNames: コードモードから呼んでよいツール名（tool-search.ts が検索結果の絞り込みに使う）
//   - dispatch: 実ツールを実行して結果を返す関数（AbortSignal で個別にキャンセル可能）
export interface ToolCallRuntimeContext {
  parentCallId: string;
  allowedToolNames?: readonly string[];
  dispatch(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    onResult?: (response: ToolCallResponseInfo) => void,
  ): Promise<CodeModeToolResult>;
}

const context = new AsyncLocalStorage<ToolCallRuntimeContext>();

// 【補足】fn の実行中（およびそこから派生する非同期処理すべて）で runtime を有効にする。
export function runWithToolCallRuntime<T>(
  runtime: ToolCallRuntimeContext,
  fn: () => T,
): T {
  return context.run(runtime, fn);
}

// 【補足】fn をランタイム無しの状態で実行する（context.exit）。coreToolScheduler.ts と cli の Session.ts が
// 入れ子ツールを実行するときに使い、外側の exec のランタイムが入れ子ツールへ引き継がれないようにする。
export function runWithoutToolCallRuntime<T>(fn: () => T): T {
  return context.exit(fn);
}

export function getToolCallRuntime(): ToolCallRuntimeContext | undefined {
  return context.getStore();
}

// 【補足】ツール呼び出しの発生源情報。kind が 'code_mode' なら exec 内からの入れ子呼び出し。
// signal はそのときのキャンセル用シグナル（skill.ts などが利用）。
interface ToolCallSource {
  kind: 'code_mode';
  signal?: AbortSignal;
}

const sourceStorage = new AsyncLocalStorage<ToolCallSource>();

export function runWithToolCallSource<T>(
  source: ToolCallSource,
  callback: () => T,
): T {
  return sourceStorage.run(source, callback);
}

export function getCurrentToolCallSource(): ToolCallSource | undefined {
  return sourceStorage.getStore();
}
