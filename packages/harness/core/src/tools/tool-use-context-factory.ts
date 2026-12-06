/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Factory for constructing ToolUseContext instances from pipeline values.
 *
 * Centralises context construction so callers (ToolExecutor,
 * executeToolWithHooks, tests) don't need to remember which fields
 * to thread through.
 *
 * 日本語
 * パイプラインの値から ToolUseContext インスタンスを組み立てるファクトリ。
 *
 * コンテキストの構築を一か所に集約し、呼び出し側（ToolExecutor、executeToolWithHooks、
 * テスト）がどのフィールドを引き回すべきかを覚えておかなくて済むようにする。
 *
 * 【補足】このファイルの役割: ToolUseContext は 1 回のツール実行に付随する文脈
 * （中断シグナル、権限情報など。定義は tool-types.ts）。主な呼び出し元は
 * packages/harness/core/src/tool-executor/streaming/tool-call-runner.ts の createToolUseContext()。
 */

import type { ToolUseContext } from './tool-types.js';
import { createChildAbortController } from './abort-utils.js';

/**
 * Builds a frozen ToolUseContext. Callers that need child-controller
 * support should include `abortController` in the input.
 *
 * 日本語
 * 凍結（freeze）された ToolUseContext を組み立てる。子コントローラーを使いたい呼び出し側は、
 * 入力に `abortController` を含めること。
 * 【補足】Object.freeze で凍結するため、ツール側が誤ってコンテキストを書き換えることを防げる
 * （ただし浅い凍結なので、ネストしたオブジェクトの中身までは凍結されない）。
 */
export function createToolUseContext(opts: ToolUseContext): ToolUseContext {
  return Object.freeze({ ...opts });
}

/**
 * Creates a child ToolUseContext with its own AbortController linked to
 * the parent's signal. Aborting the child does not affect siblings or parent.
 *
 * 日本語
 * 親のシグナルと連動する独自の AbortController を持つ、子の ToolUseContext を作成する。
 * 子を中断しても兄弟や親には影響しない（親が中断されると子も中断される）。
 *
 * @returns `{ ctx, cleanup }` — call `cleanup()` when the tool finishes
 *   to remove the parent→child abort listener.
 * （戻り値: `{ ctx, cleanup }`。ツールが終了したら `cleanup()` を呼び、
 *   親→子の中断リスナーを取り除くこと。呼ばないとリスナーが残りメモリリークの原因になる。）
 */
export function createChildToolUseContext(parent: ToolUseContext): {
  ctx: ToolUseContext;
  cleanup: () => void;
} {
  const { controller, cleanup } = createChildAbortController(parent.signal);

  const childCtx: ToolUseContext = Object.freeze({
    ...parent,
    // 【補足】拡張機能（extension）用の記録は子ごとに独立させるため、空の値でリセットしている。
    extensionExecutionRawRecord: {},
    extensionStartedAtMonotonicMs: undefined,
    signal: controller.signal,
    abortController: controller,
  });

  return { ctx: childCtx, cleanup };
}
