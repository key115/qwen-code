import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

// 【補足】このファイルの役割: shadcn/ui 系 UI 部品（client/components/ui 配下など）で使う
// クラス名結合ヘルパー cn() を提供する。
// - clsx: 条件付きのクラス名（文字列・配列・{ 'a': true } 形式など）を 1 つの文字列にまとめる。
// - twMerge: Tailwind CSS の競合クラス（例: 'p-2 p-4'）を後勝ちで 1 つに整理する。
// 例: cn('p-2', isActive && 'p-4', 'text-sm') → 'p-4 text-sm'（isActive が true の場合）
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
