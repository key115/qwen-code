/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the Read tool.
 *
 * The input carries `file_path`. The judgement itself is the read-shaped flow
 * shared with Glob and Grep (`file-check-flow.ts`); each tool keeps its own
 * entry so every checker is a standalone file.
 *
 * 日本語
 * Read ツールの権限チェック。
 *
 * 入力は `file_path` を持つ。判定そのものは Glob・Grep と共通の読み取り型の流れ
 * （`file-check-flow.ts`）を使う。各ツールは独立したファイルとして自分のエントリーを持つ。
 */

import { checkReadToolInput, logCheckedPaths } from '../file-check-flow.js';
import type { HostToolChecker } from '../rule-precedence.js';
import { READ_FILE_TOOL_NAME } from '../../tool-names.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../filesystem-permissions/internal-path-deps.js';

// 【補足】このファイルの役割: Read ツールのチェッカーを作る。checker-registry.ts で登録されるほか、
// fork-restrictions.ts（フォーク用の制限付き表）でも再利用される。内部パス情報（internalPaths）が
// コンテキストになければ deps から補い、判定根拠をログに出してから checkReadToolInput() に委ねる。
export function createReadToolChecker(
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
        READ_FILE_TOOL_NAME,
        input,
        ctx,
        ['file_path'],
        'file_path',
      );
      return checkReadToolInput(input, ctx);
    },
  };
}
// 【補足】既定の依存で作った共有インスタンス。
export const readToolChecker = createReadToolChecker();
