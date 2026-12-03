/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand } from '../ui/commands/types.js';

// 【補足】このファイルの役割: 入力された `/foo bar` の各区切り（"foo" など）が、どのスラッシュコマンドを
// 指すかを厳密一致で決める（ルーティング用）。サブコマンドを持つコマンドでは階層ごとにこの関数を呼ぶ。
// 主な呼び出し元: ui/hooks/useSlashCompletion.ts、ui/utils/inlineCommandGhost.ts。
// matchedAs により「正式名で一致したのか、別名で一致したのか」を呼び出し側が区別できる。

export type CommandMatchKind = 'name' | 'displayName' | 'altName';

export interface CommandMatchResult {
  cmd: SlashCommand;
  matchedAs: CommandMatchKind;
}

/**
 * Locate the command in a flat list whose canonical name, displayName, or
 * altName is exactly equal to the provided segment. Matching is case-sensitive
 * (`===`) — fuzzy or case-insensitive lookup belongs to the popup search path,
 * not routing.
 *
 * Tier order (each tier returns the first match found):
 *   1. cmd.name === part
 *   2. cmd.displayName === part
 *   3. cmd.altNames includes part
 */
// １段の一覧から、正式名、displayName、altName のいずれかが
// 指定した部分と完全一致するコマンドを探す。比較は大文字・小文字を区別する（`===`）。
// あいまい検索や大文字・小文字を区別しない検索は候補表示用の挙動で、振り分けに
// は使わない。
// 下記の優先順で調べ、各段階では最初に一致したものを返す。
// 1. cmd.name === part の場合
// 2. cmd.displayName === part の場合
// 3. cmd.altNames に part が含まれる場合
// 【補足】段階を分けて全件を走査し直しているのは、例えば「あるコマンドの別名」と「別コマンドの正式名」が
// 同じ文字列だった場合に、必ず正式名の方を優先させるため。
export function findCommandByPart(
  commands: readonly SlashCommand[],
  part: string,
): CommandMatchResult | undefined {
  const byName = commands.find((c) => c.name === part);
  if (byName) {
    return { cmd: byName, matchedAs: 'name' };
  }

  const byDisplay = commands.find((c) => c.displayName === part);
  if (byDisplay) {
    return { cmd: byDisplay, matchedAs: 'displayName' };
  }

  const byAlt = commands.find((c) => c.altNames?.includes(part));
  if (byAlt) {
    return { cmd: byAlt, matchedAs: 'altName' };
  }

  return undefined;
}
