// 【補足】このファイルの役割: スラッシュコマンド（/xxx）の補完候補を
// 「カスタム」「スキル」「システム（組み込み）」の分類ごとに並べるためのヘルパー。
// 主な呼び出し元: completions/slashCompletion.ts（候補一覧のソート）。
import type { CommandInfo } from '../adapters/types';

export type CommandDisplayCategory = 'custom' | 'skill' | 'system';
export type CommandDisplayCategoryOrder = readonly CommandDisplayCategory[];

export const DEFAULT_COMMAND_CATEGORY_ORDER: CommandDisplayCategoryOrder = [
  'custom',
  'skill',
  'system',
];

// 【補足】コマンドの分類を決める。サーバーが displayCategory を明示していればそれを優先し、
// なければ source から推定する（組み込み → system、スキル → skill、それ以外 → custom）。
export function getCommandDisplayCategory(
  command: CommandInfo,
): CommandDisplayCategory {
  if (command.displayCategory) return command.displayCategory;
  if (command.source === 'builtin-command') return 'system';
  if (command.source === 'bundled-skill' || command.source === 'skill') {
    return 'skill';
  }
  return 'custom';
}

// 【補足】Array.prototype.sort に渡す比較関数（Java の Comparator.compare と同じく負/0/正を返す）。
// 分類の順位だけで比べるので、同じ分類内の順序は元の順序が保たれる（JS の sort は安定ソート）。
export function compareCommandsByCategory(
  a: CommandInfo,
  b: CommandInfo,
  order: CommandDisplayCategoryOrder = DEFAULT_COMMAND_CATEGORY_ORDER,
): number {
  return (
    getCategoryRank(getCommandDisplayCategory(a), order) -
    getCategoryRank(getCommandDisplayCategory(b), order)
  );
}

// 【補足】分類の並び順上の位置を返す。渡された order に含まれない分類は、
// order の後ろ（既定順での位置を足した値）に回す。
export function getCategoryRank(
  category: CommandDisplayCategory,
  order: CommandDisplayCategoryOrder = DEFAULT_COMMAND_CATEGORY_ORDER,
): number {
  const rank = order.indexOf(category);
  return rank >= 0
    ? rank
    : order.length + DEFAULT_COMMAND_CATEGORY_ORDER.indexOf(category);
}
