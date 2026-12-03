/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * External import approval system for AGENTS.md files.
 *
 * When AGENTS.md files contain @import references that point outside
 * the project root, those imports are blocked by default. This module
 * provides persistence for user approval decisions:
 *
 * - Per-project approval (stored in User-scope settings)
 * - Global enable-all flag
 * - Approval status checks
 */
// AGENTS.md の外部インポートの承認を管理する。
// AGENTS.md にプロジェクトルート外を指す @import が
// ある場合、既定ではそのインポートを拒否する。
// このモジュールは、次の利用者の承認判断を永続化する。
// - プロジェクトごとの承認（User スコープの設定に保存）
// - すべてのプロジェクトで一括して許可するフラグ
// - 承認状態の確認

// 【補足】このファイルの役割: AGENTS.md（プロジェクト用のエージェント指示ファイル）の `@import` が
// プロジェクト外のファイルを参照する場合の承認状態を、ユーザー設定（User スコープ）に読み書きする。
// - 判定: config/config.ts の loadCliConfig() 内で isExternalImportApprovedForProject() を呼び、
//   メモリ（AGENTS.md）読み込み時に外部インポートを許すかを決める。
// - 永続化: ui/hooks/useLocalTuiSessionOrchestrator.ts が、TUI で利用者が「常に許可」を選んだ際に
//   approveExternalImportsForProject() を呼ぶ。
// プロジェクト外のファイル読み込みは情報漏えいやプロンプトインジェクションの経路になり得るため、
// 既定で拒否し、利用者の明示的な承認を記録する設計になっている。
// 承認情報をリポジトリ共有の project 設定ではなく User 設定に保存するのは、
// リポジトリ側が自分で承認を書き込めないようにするためと思われる【推測】。

import { coreEvents } from '@qwen-code/core';
import type { MergedSettings } from './settingsSchema.js';
import { SettingScope, type LoadedSettings } from './settings.js';

/**
 * Check whether external imports are approved for the given project directory.
 *
 * Returns true if:
 * 1. The global enableAllExternalImports flag is set, OR
 * 2. The project directory is in the approvedExternalImportProjects list.
 */
// 指定したプロジェクトディレクトリの外部インポートが承認されているかを確認する。
// 次のいずれかに該当すれば true を返す。
// 1. 全体の enableAllExternalImports フラグが設定されている。
// 2. プロジェクトディレクトリが approvedExternalImportProjects の一覧に含まれている。
export function isExternalImportApprovedForProject(
  projectDir: string,
  securitySettings: MergedSettings['security'],
): boolean {
  if (securitySettings?.enableAllExternalImports) {
    return true;
  }

  const approvedProjects =
    securitySettings?.approvedExternalImportProjects ?? [];
  return approvedProjects.some((approved) => approved === projectDir);
}

// 【補足】User 設定ファイルに書き込めるか（読み取り専用でなくパスがあるか）を確認する。
// 書き込めない場合はエラーを通知し、「このセッションだけ許可」を選ぶよう案内して false を返す。
function canPersistUserApproval(loaded: LoadedSettings): boolean {
  if (!loaded.user.readOnly && loaded.user.path) return true;
  coreEvents.emitFeedback(
    'error',
    'Cannot save permanent approval because User settings are not writable. Choose allow for this session instead.',
  );
  return false;
}

/**
 * Approve external imports for a specific project directory.
 * Adds the project to the approvedExternalImportProjects list in User scope.
 */
// 指定したプロジェクトディレクトリの外部インポートを承認する。
// User スコープの approvedExternalImportProjects にプロジェクトを加える。
export function approveExternalImportsForProject(
  projectDir: string,
  loaded: LoadedSettings,
): boolean {
  if (!canPersistUserApproval(loaded)) return false;
  return loaded.updateValue(
    SettingScope.User,
    'security.approvedExternalImportProjects',
    // 【補足】updateValue は現在値を受け取って新しい値を返す更新関数を渡す形式。
    // 現在値が配列でなければ空配列とみなし、文字列以外の要素は捨て、重複しないように追加する。
    (current) => {
      const approved = Array.isArray(current)
        ? current.filter((entry): entry is string => typeof entry === 'string')
        : [];
      return approved.includes(projectDir)
        ? approved
        : [...approved, projectDir];
    },
  );
}

/**
 * Enable all external imports globally (for all projects).
 * Sets enableAllExternalImports to true in User scope.
 */
// すべてのプロジェクトで外部インポートを有効にする。
// User スコープの enableAllExternalImports を true にする。
export function enableAllExternalImports(loaded: LoadedSettings): boolean {
  if (!canPersistUserApproval(loaded)) return false;
  return loaded.setValue(
    SettingScope.User,
    'security.enableAllExternalImports',
    true,
  );
}
