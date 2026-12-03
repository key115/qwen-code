/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: i18n 文言で「数 + 名詞」の複数形を作るヘルパー。
// 英語（1 file / 2 files）とロシア語（3 種類の語形）の規則を扱う。
// 主な呼び出し元: components/message-deletion-messages.ts、
// components/sidebar/archived-sessions-messages.ts、i18n-ru-part3.ts など各言語の文言定義。

// 【補足】数値または数値文字列を安全に数値化する。undefined や NaN / Infinity は 0 にする。
function toCount(count: string | number | undefined): number {
  const value = typeof count === 'number' ? count : Number(count ?? 0);
  return Number.isFinite(value) ? value : 0;
}

/** English count plus its noun, pluralised the regular way. （英語の数と名詞を、規則変化の複数形で組み立てる。例: "1 file" / "3 files"） */
export function plural(
  count: string | number | undefined,
  noun: string,
): string {
  const safe = toCount(count);
  return `${safe} ${noun}${safe === 1 ? '' : 's'}`;
}

/**
 * Russian plural pick: 1 → `one`, 2–4 → `few`, otherwise → `many`, with the
 * 11–14 exception per decade (ход/ходов, токен/токенов, цель/целей).
 *
 * 日本語
 * ロシア語の複数形の選択。下 1 桁が 1 → `one`、2〜4 → `few`、それ以外 → `many`。
 * ただし下 2 桁が 11〜14 のときは例外で常に `many`（例: 11 ходов、21 ход、22 хода）。
 * 【補足】この関数は語形だけを返し、数値は付けない（呼び出し側で組み立てる）。
 */
export function ruPlural(
  count: string | number | undefined,
  one: string,
  few: string,
  many: string,
): string {
  const safe = toCount(count);
  const last = safe % 10;
  const lastTwo = safe % 100;
  if (lastTwo >= 11 && lastTwo <= 14) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}
