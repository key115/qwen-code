/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 任意の値が「ツール」（LLM が Tool Calling で呼び出せる宣言的ツール）かを
// 実行時に判定する型ガードを提供する。
// - 主な呼び出し元: packages/core/src/tools/tools.ts、./shell-utils.ts。
// - `import type` は型情報だけを読み込み、コンパイル後の JavaScript には残らない（循環 import を避けやすい）。
import type { AnyDeclarativeTool } from '../tools/tools.js';

/**
 * Type guard to check if an object is a Tool.
 *
 * 日本語
 * オブジェクトがツールかどうかを確認する型ガード。
 * 【補足】戻り値の型 `obj is AnyDeclarativeTool` は「型述語（type predicate）」。true を返した
 * 分岐では、TypeScript が obj を AnyDeclarativeTool 型として扱う（Java の instanceof による
 * スマートキャストに近いが、ここではクラスではなく name と build() の有無という「形」で判定している）。
 * @param obj The object to check.（確認するオブジェクト）
 * @returns True if the object is a Tool, false otherwise.（ツールなら true、そうでなければ false）
 */
export function isTool(obj: unknown): obj is AnyDeclarativeTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'name' in obj &&
    'build' in obj &&
    typeof (obj as AnyDeclarativeTool).build === 'function'
  );
}
