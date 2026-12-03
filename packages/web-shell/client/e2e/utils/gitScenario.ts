/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createWebShellDaemonScenario,
  type WebShellDaemonScenario,
} from './mockDaemon';

// 【補足】このファイルの役割: Git ブランチ情報を返す信頼済みワークスペースを持つ
// モックデーモンのシナリオを作る小さなヘルパー。web-shell.git-mode.spec.ts、
// web-shell.git-remotes.spec.ts、web-shell.composer-context.spec.ts などの spec と、
// capture-git-mode-screenshots.ts（スクリーンショット撮影スクリプト）から使われる。

const GIT_WORKSPACE_CWD = '/tmp/qwen-web-shell-e2e';

/**
 * A scenario with a trusted primary workspace that reports a git branch, so
 * the composer git chip and the sidebar git pill render. Shared by the git
 * specs and the git screenshot script so the workspace/gitStatus shape
 * cannot drift between them.
 *
 * 日本語
 * Git ブランチを報告する信頼済みのプライマリワークスペースを持つシナリオ。これによりコンポーザーの
 * Git チップとサイドバーの Git ピルが描画される。Git 関連の spec とスクリーンショットスクリプトで
 * 共有し、ワークスペースや gitStatus の形が両者の間で食い違わないようにしている。
 * 【補足】overrides で任意の項目を上書きできる。`Parameters<typeof f>[0]` は関数 f の
 * 第 1 引数の型を取り出すユーティリティ型。
 */
export function createGitWorkspaceScenario(
  overrides: Parameters<typeof createWebShellDaemonScenario>[0] = {},
): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    capabilities: {
      workspaces: [
        {
          id: 'primary',
          cwd: GIT_WORKSPACE_CWD,
          primary: true,
          trusted: true,
        },
      ],
    },
    gitStatus: { v: 2, workspaceCwd: GIT_WORKSPACE_CWD, branch: 'main' },
    ...overrides,
  });
}
