/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import stripAnsi from 'strip-ansi';

// 【補足】このファイルの役割: ツールの実行結果テキストが JSON かどうかを判定し、JSON なら
// パースしたオブジェクトを返す。主な呼び出し元: ui/components/messages/ToolResultDisplay.tsx
// （JSON の結果を整形表示するために使う）。

// 【補足】JSON として解析を試みる価値があるかの事前チェック。null/空文字/空白のみ、先頭が '[' か '{' でない、
// ANSI エスケープシーケンス（端末の色付け制御文字）を含む場合は false。高コストな JSON.parse を避けるための早期判定。

export function checkInput(input: string | null | undefined): boolean {
  if (input === null || input === undefined) {
    return false;
  }

  const trimmed = input.trim();
  if (!trimmed) {
    return false;
  }

  if (!/^(?:\[|\{)/.test(trimmed)) {
    return false;
  }

  if (stripAnsi(trimmed) !== trimmed) return false;

  return true;
}

// 【補足】JSON のオブジェクトまたは配列として解析できれば返し、それ以外は null。
// プリミティブ値（"abc" や 123）、空配列 []、空オブジェクト {} も null 扱い（整形表示する意味が無いため）。
export function tryParseJSON(input: string): object | null {
  if (!checkInput(input)) return null;
  const trimmed = input.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object') {
      return null;
    }
    if (Array.isArray(parsed) && parsed.length === 0) {
      return null;
    }

    if (!Array.isArray(parsed) && Object.keys(parsed).length === 0) return null;

    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return parsed;
  } catch {
    return null;
  }
}
