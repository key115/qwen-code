/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the NotebookEdit tool.
 *
 * The input carries `notebook_path`. The judgement is the write-shaped flow
 * shared with Write and Edit (`file-check-flow.ts`); each tool keeps its own
 * entry so every checker is a standalone file.
 *
 * 日本語
 * NotebookEdit ツール（Jupyter ノートブックの編集）の権限チェック。
 *
 * 入力は `notebook_path` を持つ。判定は Write・Edit と共通の書き込み型の流れ
 * （`file-check-flow.ts`）を使う。各ツールは独立したファイルとして自分のエントリーを持つ。
 */

import { checkWriteToolInput, logCheckedPaths } from '../file-check-flow.js';
import type { HostToolChecker } from '../rule-precedence.js';
import { NOTEBOOK_EDIT_TOOL_NAME } from '../../tool-names.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../filesystem-permissions/internal-path-deps.js';

// 【補足】このファイルの役割: NotebookEdit 用のチェッカーを作る。checker-registry.ts で登録される。
// 内部パス情報を補い、判定根拠をログに出してから checkWriteToolInput() に委ねる。
export function createNotebookEditToolChecker(
  deps: InternalPathDeps = qwenInternalPathDeps,
): HostToolChecker {
  return {
    check: (input, context) => {
      const ctx = {
        ...context,
        internalPaths:
          context.internalPaths ?? deps.resolve({ cwd: context.cwd }),
      };
      logCheckedPaths(
        NOTEBOOK_EDIT_TOOL_NAME,
        input,
        ctx,
        ['notebook_path'],
        'notebook_path',
      );
      return checkWriteToolInput(input, ctx);
    },
  };
}
// 【補足】既定の依存で作った共有インスタンス。
export const notebookEditToolChecker = createNotebookEditToolChecker();
