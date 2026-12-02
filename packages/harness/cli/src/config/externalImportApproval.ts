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
