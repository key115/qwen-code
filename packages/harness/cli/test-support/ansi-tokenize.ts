/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト専用の `@alcalzone/ansi-tokenize` 代替実装（スタブ）。
// vitest.config.ts の resolve.alias で、テスト実行時だけ本物のパッケージの代わりにこのファイルが読み込まれる。
// 本物は ANSI エスケープシーケンス（文字色など）付き文字列を「文字＋スタイル」の列に分解するライブラリで、
// Ink（端末 UI フレームワーク）の描画処理が使う。テストでは色付けを扱わないため、
// スタイルなしの単純な実装で同じ関数シグネチャだけを提供している。【推測】本物の ESM 読み込みや
// 処理コストをテストで避ける目的。

// 【補足】1 つの ANSI スタイル。code は開始シーケンス（例: '\x1b[32m'）、endCode は対応する終了シーケンス。
export type AnsiCode = {
  type: 'ansi';
  code: string;
  endCode: string;
};

// 【補足】1 文字とそれに掛かっているスタイルの組。
export type StyledChar = {
  value: string;
  styles: AnsiCode[];
};

// 【補足】2 つのスタイル列が順序も含めて同一か（code と endCode で比較）。
function stylesEqual(left: readonly AnsiCode[], right: readonly AnsiCode[]) {
  return (
    left.length === right.length &&
    left.every(
      (style, index) =>
        style.code === right[index]?.code &&
        style.endCode === right[index]?.endCode,
    )
  );
}

// 【補足】文字列を 1 文字ずつ分解する。本物と違い ANSI シーケンスを解釈せず、スタイルは常に空。
// スプレッド [...value] はサロゲートペア（絵文字など）を 1 文字として扱うため、
// value.split('') より正確に文字単位で分割できる。
export function tokenize(value: string): StyledChar[] {
  return [...value].map((char) => ({
    value: char,
    styles: [],
  }));
}

// 【補足】本物ではトークン列をスタイル付き文字列へ変換するが、スタブでは tokenize の結果がそのまま使えるので素通しする。
export function styledCharsFromTokens(tokens: StyledChar[]): StyledChar[] {
  return tokens;
}

// 【補足】スタイル from から to へ切り替えるのに必要な ANSI コード列を返す。
// 同じなら空。異なれば、from の全スタイルを逆順に閉じ（endCode）、to の全スタイルを開き直す
// （差分を最小化しない単純な方式）。
export function diffAnsiCodes(
  from: readonly AnsiCode[],
  to: readonly AnsiCode[],
): AnsiCode[] {
  if (stylesEqual(from, to)) {
    return [];
  }

  const removals = [...from].reverse().map((style) => ({
    type: 'ansi' as const,
    code: style.endCode,
    endCode: '',
  }));
  const additions = to.map((style) => ({
    type: 'ansi' as const,
    code: style.code,
    endCode: style.endCode,
  }));

  return [...removals, ...additions];
}

// 【補足】ANSI コード列を連結して、端末に書き込める 1 つの文字列にする。
export function ansiCodesToString(codes: readonly AnsiCode[]): string {
  return codes.map((code) => code.code).join('');
}
