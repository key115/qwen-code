/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import type { WorktreeCreationSettings } from './contracts.js';

// 【補足】このファイルの役割: ユーザー設定（settings.json の `worktree` セクション）から読んだ型の
// 不確かな値を検証し、WorktreeCreationSettings に変換する。不正な値は警告ログを出して無視する。
// worktreeService.ts から再エクスポートされ、packages/harness/cli/src/config/config.ts の設定読み込みで
// `normalizeWorktreeCreationSettings(settings.worktree)` として呼ばれる。

// 【補足】unknown 型の値を「文字列配列」に絞り込む。配列でなければ undefined、文字列以外の要素は除外して警告する。
// `(entry): entry is string => ...` は型ガード（type predicate）で、filter の結果を string[] 型として扱える。
// 空配列になった場合も undefined を返し、「設定なし」と同じ扱いにする。
function asStringArray(value: unknown, key: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    runLogger.warn(
      `Ignoring worktree.${key}: expected an array of strings, got ${typeof value}.`,
    );
    return undefined;
  }
  const entries = value.filter(
    (entry): entry is string => typeof entry === 'string',
  );
  if (entries.length !== value.length) {
    runLogger.warn(
      `Ignoring ${value.length - entries.length} non-string entr${
        value.length - entries.length === 1 ? 'y' : 'ies'
      } in worktree.${key}.`,
    );
  }
  return entries.length > 0 ? entries : undefined;
}

/**
 * Convert loosely typed settings into `WorktreeCreationSettings`.
 *
 * Settings arrive from user-authored JSON, so `baseRef` can hold any string. An
 * unrecognized value falls back to the default instead of reaching Git, where
 * it would surface as a confusing revision-parsing failure.
 *
 * 日本語
 * 型の緩い設定値を `WorktreeCreationSettings` に変換する。
 *
 * 設定はユーザーが書いた JSON から来るので、`baseRef` には任意の文字列が入りうる。認識できない値は
 * Git まで渡さずに既定値へフォールバックする。Git に渡すと、分かりにくいリビジョン解析エラーとして表面化するため。
 * 【補足】`raw as Record<string, unknown>` は型アサーション（Java のキャストに近いが実行時チェックはない）。
 * 直前の typeof チェックでオブジェクトであることは確認済み。
 */
export function normalizeWorktreeCreationSettings(
  raw: unknown,
): WorktreeCreationSettings {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;

  const normalized: WorktreeCreationSettings = {};

  const baseRef = source['baseRef'];
  if (baseRef === 'fresh' || baseRef === 'head') {
    normalized.baseRef = baseRef;
  } else if (typeof baseRef === 'string' && baseRef.trim() !== '') {
    runLogger.warn(
      `Ignoring unsupported worktree.baseRef ${JSON.stringify(baseRef)}; expected "fresh" or "head".`,
    );
  }

  const sparsePaths = asStringArray(source['sparsePaths'], 'sparsePaths');
  if (sparsePaths) normalized.sparsePaths = sparsePaths;

  const symlinkDirectories = asStringArray(
    source['symlinkDirectories'],
    'symlinkDirectories',
  );
  if (symlinkDirectories) normalized.symlinkDirectories = symlinkDirectories;

  return normalized;
}
