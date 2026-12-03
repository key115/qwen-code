/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeProjectRoot } from '../packages/cli/src/config/approval-project-root.js';
import { readProjectEnvFiles } from '../packages/cli/src/config/environment.js';
import { hashProjectHooks } from '../packages/cli/src/config/hook-approvals.js';

// 【補足】このファイルの役割: 統合テスト用の小さなヘルパー。
// プロジェクトの `.qwen/settings.json` に定義されたフック（hooks）は、セキュリティ上
// ユーザーが対話ダイアログで「承認」するまで実行されない。ACP やヘッドレス実行では
// そのダイアログを出せないため、テストでは承認結果ファイル（QWEN_HOME/hookApprovals.json）を
// CLI 本体と同じ形式で事前に書き込んでおく。
// CLI 側の実装（packages/cli/src/config/hook-approvals.ts など）を直接 import して
// キーとハッシュを計算しているので、本体の形式が変わってもテストが自動的に追従する。

/**
 * Records the approval a user would give in the project hooks dialog, which
 * an ACP or headless run cannot show, keyed and hashed exactly as the CLI
 * reads it.
 *
 * 日本語
 * ユーザーがプロジェクトフック承認ダイアログで与えるはずの「承認」を記録する。
 * ACP やヘッドレス実行ではこのダイアログを表示できないため、CLI が読み取るのと
 * まったく同じキー・ハッシュで書き込む。
 * 【補足】手順:
 *   1. ワークスペースの `.qwen/settings.json` から hooks と env を読む。
 *   2. プロジェクトルートを CLI と同じ方法で正規化する（キーの不一致を防ぐ）。
 *   3. hooks・プロジェクトの .env ファイル内容・settings の env をまとめてハッシュ化し、
 *      `status: 'approved'` として hookApprovals.json に書く。
 *   フックや env が 1 文字でも変わるとハッシュが変わり「未承認」扱いになるため、
 *   テスト側で settings.json を書き終えた後に呼ぶ必要がある。
 */
export function approveProjectHooks(qwenHome: string, workspaceDir: string) {
  const { hooks, env } = JSON.parse(
    readFileSync(join(workspaceDir, '.qwen', 'settings.json'), 'utf8'),
  ) as { hooks: Record<string, unknown>; env?: unknown };
  const root = normalizeProjectRoot(workspaceDir);
  writeFileSync(
    join(qwenHome, 'hookApprovals.json'),
    JSON.stringify({
      [root]: {
        hash: hashProjectHooks({
          hooks,
          env: { files: readProjectEnvFiles({}, root), settings: env ?? null },
        }),
        status: 'approved',
      },
    }),
  );
}
