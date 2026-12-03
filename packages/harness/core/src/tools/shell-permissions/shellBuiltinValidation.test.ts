/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { validateReadOnlyBuiltin } from './shellBuiltinValidation.js';

// 【補足】このファイルの役割: shellBuiltinValidation.ts のテスト。
// validateReadOnlyBuiltin() は、すでにトークン分割済みのシェル組み込みコマンド（echo, printf）が
// 「標準出力に書くだけの読み取り専用か」を判定する。戻り値は次のユニオン型（どれか一方の形を取る型）:
// - { matched: false }: このバリデーターの担当外（他のバリデーターに任せる）
// - { matched: true, readOnly: true/false }: 担当コマンドで、読み取り専用かどうか
// コマンド置換や変数展開、リダイレクトの拒否は呼び出し側で先に済ませている前提。
// 呼び出し元: shellReadOnlyValidation.ts の読み取り専用判定（自動許可の可否に影響）。

describe('validateReadOnlyBuiltin', () => {
  // 【補足】リテラル引数だけの echo は読み取り専用（`---` や `-- -n` のような紛らわしい引数も含む）。
  it('allows echo with literal arguments', () => {
    expect(validateReadOnlyBuiltin(['echo', '---'])).toEqual({
      matched: true,
      readOnly: true,
    });
    expect(validateReadOnlyBuiltin(['echo', '--', '-n'])).toEqual({
      matched: true,
      readOnly: true,
    });
  });

  // 【補足】リテラルのフォーマット文字列と引数の printf は読み取り専用。
  it('allows printf with a literal format and arguments', () => {
    expect(validateReadOnlyBuiltin(['printf', '%s\\n', 'hello'])).toEqual({
      matched: true,
      readOnly: true,
    });
    expect(validateReadOnlyBuiltin(['printf', '--', '%s', '-value'])).toEqual({
      matched: true,
      readOnly: true,
    });
  });

  // 【補足】bash の `printf -v 変数名` は標準出力ではなくシェル変数に書き込むので読み取り専用ではない。
  it('rejects printf options that can mutate shell state', () => {
    expect(
      validateReadOnlyBuiltin(['printf', '-v', 'result', '%s', 'value']),
    ).toEqual({ matched: true, readOnly: false });
  });

  // 【補足】bash は %d などの数値変換の引数を算術式として評価する。`items[index]` のような配列添字は
  // 評価時に別のコード実行の入口になりうるため、数値リテラル以外は拒否する。
  it('requires literal numeric arguments for arithmetic conversions', () => {
    expect(validateReadOnlyBuiltin(['printf', '%d', '42'])).toEqual({
      matched: true,
      readOnly: true,
    });
    expect(validateReadOnlyBuiltin(['printf', '%d', 'items[index]'])).toEqual({
      matched: true,
      readOnly: false,
    });
  });

  // 【補足】%n は「ここまでに出力した文字数を変数に書き込む」変換なので拒否。`%%n` は % のエスケープ＋文字 n なので許可。
  it('rejects the variable-writing %n conversion', () => {
    expect(validateReadOnlyBuiltin(['printf', '%n', 'target'])).toEqual({
      matched: true,
      readOnly: false,
    });
    expect(validateReadOnlyBuiltin(['printf', '%n', '42'])).toEqual({
      matched: true,
      readOnly: false,
    });
    expect(validateReadOnlyBuiltin(['printf', '%%n'])).toEqual({
      matched: true,
      readOnly: true,
    });
  });

  // 【補足】8 進エスケープや \u などの追加解釈が必要なエスケープは、静的に安全と言い切れないので拒否する。
  it('rejects printf format escapes that require extra interpretation', () => {
    expect(validateReadOnlyBuiltin(['printf', '%\\123'])).toEqual({
      matched: true,
      readOnly: false,
    });
    expect(validateReadOnlyBuiltin(['printf', '\\u0041'])).toEqual({
      matched: true,
      readOnly: false,
    });
  });

  // 【補足】echo / printf 以外（help, pwd, type, eval, git など）は担当外として matched: false を返し、
  // 既存の別のバリデーターに判定を委ねる。
  it('delegates commands covered by existing validators', () => {
    expect(validateReadOnlyBuiltin(['help', '-d', 'cd'])).toEqual({
      matched: false,
    });
    expect(validateReadOnlyBuiltin(['pwd'])).toEqual({ matched: false });
    expect(validateReadOnlyBuiltin(['type', 'node'])).toEqual({
      matched: false,
    });
    expect(validateReadOnlyBuiltin(['eval', 'pwd'])).toEqual({
      matched: false,
    });
    expect(validateReadOnlyBuiltin(['git', 'status'])).toEqual({
      matched: false,
    });
  });
});
