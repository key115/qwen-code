/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the Grep tool.
 *
 * The input carries `pattern` and an optional `path`. The judgement is the
 * read-shaped flow shared with Read and Glob (`file-check-flow.ts`); each tool
 * keeps its own entry so every checker is a standalone file.
 *
 * 日本語
 * Grep ツールの権限チェック。
 *
 * 入力は `pattern` と省略可能な `path` を持つ。判定は Read・Glob と共通の読み取り型の流れ
 * （`file-check-flow.ts`）を使う。各ツールは独立したファイルとして自分のエントリーを持つ。
 */

import { checkReadToolInput, logCheckedPaths } from '../file-check-flow.js';
import type { HostToolChecker } from '../rule-precedence.js';
import { stringField } from '../content-checkers.js';
import { GREP_TOOL_NAME } from '../../tool-names.js';
import { resolveSearchRoot } from '../../../utils/searchPaths.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../filesystem-permissions/internal-path-deps.js';

// 【補足】このファイルの役割: Grep ツールのチェッカーを作る。checker-registry.ts で登録される。
// resolveSearchRoot() で検索ディレクトリを決め（path 未指定ならセッションの検索 cwd）、
// それを path として checkReadToolInput() に渡す。Grep の pattern は内容検索用の正規表現なので
// パスとしては扱わない（Glob との違い）。
export function createGrepToolChecker(
  getSearchCwd?: () => string,
  internalPaths: InternalPathDeps = qwenInternalPathDeps,
): HostToolChecker {
  return {
    check: (input, context) => {
      const ctx = {
        ...context,
        internalPaths:
          context.internalPaths ?? internalPaths.resolve({ cwd: context.cwd }),
      };
      const resolvedInput = {
        ...input,
        path: resolveSearchRoot(
          stringField(input, 'path'),
          getSearchCwd?.() ?? ctx.cwd,
        ),
      };
      logCheckedPaths(
        GREP_TOOL_NAME,
        input,
        ctx,
        ['path', 'pattern'],
        'path',
        resolvedInput.path,
      );
      return checkReadToolInput(resolvedInput, ctx);
    },
  };
}

// 【補足】既定の依存で作った共有インスタンス。
export const grepToolChecker = createGrepToolChecker();
