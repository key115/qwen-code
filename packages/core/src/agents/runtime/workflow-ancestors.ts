/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { WorkflowAncestorTrustProvider } from '../../config/config.js';

// 【補足】このファイルの役割: 保存済みワークフロー（.qwen/workflows/*.js）を探す際、対象ディレクトリから
// Git リポジトリのルートまでの「祖先ディレクトリ」のうち、ホスト側が信頼すると判断したものを返す。
// 信頼された祖先のワークフローも探索対象にできる（モノレポのサブディレクトリで作業する場合など）。
// 主な呼び出し元:
// - packages/core/src/agents/runtime/workflow-saved.ts（config.getWorkflowAncestorTrustProvider?.() を渡して呼ぶ）
// - packages/cli/src/serve/workflow-ancestor-trust.ts
// provider（信頼判定関数）の実装: packages/cli/src/config/trustedFolders.ts の
// createLocalWorkflowAncestorTrustProvider()、ACP 経由なら packages/cli/src/acp-integration/workflow-ancestor-trust.ts の
// createParentWorkflowAncestorTrustProvider()。

// 【補足】処理手順:
// 1. provider が無ければ祖先は一切使わない（空配列）。
// 2. canonicalTarget から親へ 1 段ずつ上り、`.git` が見つかるまで親ディレクトリを ancestors に積む
//    （近い順）。`.git` がシンボリックリンクや特殊ファイルなら安全のため空を返す。ファイルシステムの
//    ルートまで `.git` が無い（Git 管理外）なら空を返す。対象自身に `.git` があれば祖先は無い。
// 3. provider(ancestors, canonicalTarget) に各祖先の可否（boolean 配列）を問い合わせる。
// 4. 応答が配列でない・長さ不一致・boolean 以外を含む・例外 → すべて拒否（fail closed: 安全側に倒す）。
// 5. 最初に false になった位置より手前（対象に近い側）の連続した祖先だけを返す。
//    途中で信頼が途切れたら、それより上は信頼されていても使わない。
export async function getTrustedWorkflowAncestors(
  canonicalTarget: string,
  provider: WorkflowAncestorTrustProvider | undefined,
): Promise<string[]> {
  if (!provider) return [];
  const ancestors: string[] = [];
  let current = canonicalTarget;
  while (true) {
    try {
      const git = await fs.lstat(path.join(current, '.git'));
      if (git.isSymbolicLink() || (!git.isDirectory() && !git.isFile())) {
        return [];
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return [];
    }
    const parent = path.dirname(current);
    if (parent === current) return [];
    ancestors.push(parent);
    current = parent;
  }
  if (ancestors.length === 0) return [];
  try {
    const decisions = await provider(ancestors, canonicalTarget);
    if (
      !Array.isArray(decisions) ||
      decisions.length !== ancestors.length ||
      Array.from(decisions).some((decision) => typeof decision !== 'boolean')
    ) {
      return [];
    }
    const denied = decisions.indexOf(false);
    return denied === -1 ? ancestors : ancestors.slice(0, denied);
  } catch {
    return [];
  }
}
