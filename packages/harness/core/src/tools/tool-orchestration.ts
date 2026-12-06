/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool call batching and orchestration utilities.
 *
 * The primary export is {@link partitionToolCalls}, which groups an array of
 * tool call requests into sequential batches based on concurrency safety:
 *
 * - **Concurrent batch**: consecutive concurrency-safe tool calls that can
 *   execute in parallel (e.g. read-only tools like Glob, Grep, ReadFile).
 * - **Serial batch**: a single tool call that must execute alone because it
 *   may have side effects (e.g. Shell, WriteFile, Edit).
 *
 * This mirrors the sliding-window concurrency model of {@link all} from
 * `utils/generators.ts` — the executor runs concurrent batches through `all()`
 * with a cap and serial batches sequentially.
 *
 * 日本語
 * ツール呼び出しのバッチ化（batching）とオーケストレーションのためのユーティリティ。
 *
 * 主なエクスポートは {@link partitionToolCalls} で、ツール呼び出し要求の配列を、
 * 並行実行の安全性（concurrency safety）に基づいて順番に実行するバッチへ分割する:
 *
 * - **並行バッチ**: 並行実行しても安全な呼び出しが連続しているもの。並列に実行できる
 *   （例: Glob, Grep, ReadFile のような読み取り専用ツール）。
 * - **直列バッチ**: 副作用を持つ可能性があるため単独で実行しなければならない 1 件の呼び出し
 *   （例: Shell, WriteFile, Edit）。
 *
 * これは `utils/generators.ts` の {@link all} のスライディングウィンドウ型並行モデルに対応している。
 * 実行側は並行バッチを上限付きで `all()` に通して実行し、直列バッチは順番に実行する。
 *
 * 【補足】このファイルの役割: LLM は 1 回の応答で複数のツール呼び出しを要求できる。
 * それらを全部並列に走らせると「ファイルを書いてから読む」等の順序が崩れるため、ここで安全な分割を決める。
 * 具体例: [Read, Grep, Edit, Read, Read] → [並行{Read, Grep}] [直列{Edit}] [並行{Read, Read}]
 * 元の順序は保たれ、副作用のある呼び出しの前後で読み取りが入れ替わることはない。
 * パッケージの公開 API として index.ts から再エクスポートされている。
 */

import type { ToolCallRequestInfo } from '../tool-executor/types.js';
import type { AnyDeclarativeTool } from './tools.js';

/**
 * A batch of tool call requests that share the same concurrency disposition.
 * （同じ並行実行の扱いを共有するツール呼び出し要求のまとまり（バッチ）。）
 */
export interface ToolCallBatch {
  /** Whether every request in this batch is concurrency-safe. */
  // （このバッチ内のすべての要求が並行実行しても安全かどうか。）
  readonly isConcurrent: boolean;
  /** The tool call requests in this batch. */
  // （このバッチに含まれるツール呼び出し要求。）
  readonly requests: readonly ToolCallRequestInfo[];
}

/**
 * A function that resolves a tool name to its declarative tool definition.
 * Typically backed by `ToolRegistry.getTool()`.
 * （ツール名を宣言的ツール定義に解決する関数。通常は `ToolRegistry.getTool()` が実体になる。）
 * 【補足】関数そのものを型として定義している（Java の関数型インターフェース Function<String, Tool> に近い）。
 */
export type ToolResolver = (name: string) => AnyDeclarativeTool | undefined;

/**
 * Partition tool calls into sequential batches.
 *
 * Consecutive concurrency-safe calls share one concurrent batch; any unsafe
 * call becomes its own serial batch. Unknown tools are treated as unsafe.
 *
 * @param requests Calls from one model turn.
 * @param resolveTool Resolves a name to its tool definition.
 *
 * 日本語
 * ツール呼び出しを、順番に実行するバッチへ分割する。
 *
 * 並行実行して安全な呼び出しが連続していれば 1 つの並行バッチにまとめ、安全でない呼び出しは
 * それぞれ単独の直列バッチになる。未知のツールは安全でないものとして扱う。
 *
 * （requests: 1 回のモデルターンで要求された呼び出し）
 * （resolveTool: ツール名をツール定義に解決する関数）
 */
export function partitionToolCalls(
  requests: readonly ToolCallRequestInfo[],
  resolveTool: ToolResolver,
): ToolCallBatch[] {
  if (requests.length === 0) {
    return [];
  }

  const batches: ToolCallBatch[] = [];
  let currentConcurrent: ToolCallRequestInfo[] | null = null;
  // 【補足】currentConcurrent は「いま溜めている途中の並行バッチ」。null なら溜めているものはない。

  for (const request of requests) {
    const tool = resolveTool(request.name);

    // Determine concurrency safety.
    // Unknown tools default to non-safe so they run in isolation and the
    // executor can produce a clear "tool not found" error.
    // （日本語）並行実行の安全性を判定する。
    // 未知のツールはデフォルトで安全でない扱いにし、単独で実行させる。そうすれば実行側が
    // 分かりやすい「ツールが見つからない」エラーを生成できる。
    // 【補足】isConcurrencySafe は引数によって結果が変わりうる（例: Shell は読み取り専用コマンドなら安全）。
    // Parameters<typeof fn>[0] は「その関数の第 1 引数の型」を取り出す TS のユーティリティ型。
    const isSafe = tool
      ? tool.isConcurrencySafe(
          request.args as Parameters<typeof tool.isConcurrencySafe>[0],
        )
      : false;

    if (isSafe) {
      // Accumulate into the current concurrent batch, or start a new one.
      // （日本語）現在の並行バッチに追加するか、なければ新しく開始する。
      if (currentConcurrent) {
        currentConcurrent.push(request);
      } else {
        currentConcurrent = [request];
      }
    } else {
      // Flush any accumulated concurrent batch first.
      // （日本語）まず、溜めていた並行バッチを確定（flush）する。
      if (currentConcurrent) {
        batches.push({
          isConcurrent: true,
          requests: currentConcurrent,
        });
        currentConcurrent = null;
      }
      // Non-safe tool gets its own serial batch.
      // （日本語）安全でないツールは単独の直列バッチにする。
      batches.push({
        isConcurrent: false,
        requests: [request],
      });
    }
  }

  // Flush trailing concurrent batch.
  // （日本語）末尾に残った並行バッチを確定する。
  if (currentConcurrent) {
    batches.push({
      isConcurrent: true,
      requests: currentConcurrent,
    });
  }

  return batches;
}
