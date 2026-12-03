/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the Edit tool.
 *
 * The input carries `file_path`. The judgement is the write-shaped flow shared
 * with Write and NotebookEdit (`file-check-flow.ts`); each tool keeps its own
 * entry so every checker is a standalone file.
 *
 * 日本語
 * Edit ツールの権限チェック。
 *
 * 入力は `file_path` を持つ。判定は Write・NotebookEdit と共通の書き込み型の流れ
 * （`file-check-flow.ts`）を使う。各ツールは独立したファイルとして自分のエントリーを持つ。
 */

import { checkWriteToolInput, logCheckedPaths } from '../file-check-flow.js';
import type { HostToolChecker } from '../rule-precedence.js';
import { EDIT_TOOL_NAME } from '../../tool-names.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../filesystem-permissions/internal-path-deps.js';

// 【補足】このファイルの役割: Edit ツールのチェッカーを作る。checker-registry.ts で登録される。
// 内部パス情報（internalPaths）を補い、判定根拠をログに出してから checkWriteToolInput() に委ねる。
// 実際のパス判定（ワークスペース内か、危険なファイルか等）は filesystem-permissions/filesystem.ts。
export function createEditToolChecker(
  deps: InternalPathDeps = qwenInternalPathDeps,
): HostToolChecker {
  return {
    check: (input, context) => {
      const ctx = {
        ...context,
        internalPaths:
          context.internalPaths ?? deps.resolve({ cwd: context.cwd }),
      };
      logCheckedPaths(EDIT_TOOL_NAME, input, ctx, ['file_path'], 'file_path');
      return checkWriteToolInput(input, ctx);
    },
  };
}
// 【補足】既定の依存で作った共有インスタンス。
export const editToolChecker = createEditToolChecker();
