/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the Glob tool.
 *
 * The input carries `pattern` and an optional `path`. The judgement is the
 * read-shaped flow shared with Read and Grep (`file-check-flow.ts`); each tool
 * keeps its own entry so every checker is a standalone file.
 *
 * 日本語
 * Glob ツールの権限チェック。
 *
 * 入力は `pattern` と省略可能な `path` を持つ。判定は Read・Grep と共通の読み取り型の流れ
 * （`file-check-flow.ts`）を使う。各ツールは独立したファイルとして自分のエントリーを持つ。
 */

import { checkReadToolInput, logCheckedPaths } from '../file-check-flow.js';
import type { HostToolChecker } from '../rule-precedence.js';
import { stringField } from '../content-checkers.js';
import { GLOB_TOOL_NAME } from '../../tool-names.js';
import { resolveSearchRoot } from '../../../utils/searchPaths.js';
import {
  isNetworkPathEnforced,
  isNetworkShapedPath,
} from '../../../utils/pathShape.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../filesystem-permissions/internal-path-deps.js';

// 【補足】このファイルの役割: Glob ツールのチェッカーを作る。checker-registry.ts で登録される。
// 処理の流れ:
// 1. pattern がネットワーク上の場所（例: Windows の `\\server\share` のような UNC パス）を指し、
//    かつネットワークパスの制限が有効なら ask（NTLM 資格情報の漏えい対策。utils/pathShape.ts 参照）
// 2. resolveSearchRoot() で検索の基準ディレクトリを決める（path 未指定ならセッションの検索 cwd、
//    pattern が絶対パスならそこから導く等）
// 3. 判定根拠をログに出し、checkReadToolInput() で通常の読み取り判定を行う
export function createGlobToolChecker(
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
      // Glob patterns can name filesystem locations. Grep patterns are content
      // regular expressions, so this check belongs only to Glob.
      // Glob のパターンはファイルシステム上の場所を指せる。Grep のパターンはファイル内容に対する
      // 正規表現なので、このチェックは Glob にだけ必要。
      const pattern = stringField(input, 'pattern');
      if (pattern && isNetworkPathEnforced() && isNetworkShapedPath(pattern)) {
        return {
          kind: 'ask',
          reason: {
            message: `This search pattern names a network location and requires confirmation: ${pattern}`,
            attribution: {
              type: 'other',
              reason: 'Network glob pattern requires confirmation',
            },
            decisionPoint: 'fs_read.network_glob_pattern.ask',
          },
        };
      }

      const resolvedInput = {
        ...input,
        path: resolveSearchRoot(
          stringField(input, 'path'),
          getSearchCwd?.() ?? ctx.cwd,
          stringField(input, 'pattern'),
        ),
      };
      logCheckedPaths(
        GLOB_TOOL_NAME,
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
export const globToolChecker = createGlobToolChecker();
