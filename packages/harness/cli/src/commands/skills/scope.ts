/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Option } from '@commander-js/extra-typings';

/**
 * Scope values accepted on the `skills` command line.
 *
 * `project` is an accepted alias of `workspace` so the repository-level scope
 * can be spelled the same way as in the `plugins` and `mcp` commands, which
 * both use `project`. `workspace` stays supported for backward compatibility.
 */
// `skills` コマンドで指定できるスコープ値。
// `project` は `workspace` の別名。リポジトリ単位のスコープを、
// `project` を使う `plugins` や `mcp` と同じ表記で
// 指定できる。従来との互換性のため `workspace` も引き続き受け付ける。
export const SKILL_SCOPE_CHOICES = ['user', 'workspace', 'project'] as const;

/** Raw scope value as parsed from the command line. */
// コマンドラインで指定された、変換前のスコープ値。
export type SkillScopeInput = (typeof SKILL_SCOPE_CHOICES)[number];

/** Scope value used by the skill install/link/uninstall/settings helpers. */
// スキルのインストール、リンク、アンインストール、設定の補助関数が使うスコープ値。
export type SkillScope = 'user' | 'workspace';

/** Maps a command-line scope value onto the internal scope value. */
// コマンドラインで指定したスコープ値を、内部で使う値に変換する。
export function normalizeSkillScope(scope?: string): SkillScope {
  return scope === 'workspace' || scope === 'project' ? 'workspace' : 'user';
}

/**
 * Builds the shared `-s, --scope` option so every `skills` subcommand exposes
 * the same short flag and the same set of accepted values.
 */
// `skills` の全サブコマンドで短縮フラグと選択肢をそろえるため、
// 共通の `-s, --scope` オプションを作る。
export function createSkillScopeOption(
  description: string,
  defaultScope: SkillScopeInput = 'user',
) {
  return new Option('-s, --scope <scope>', description)
    .choices(SKILL_SCOPE_CHOICES)
    .default(defaultScope);
}
