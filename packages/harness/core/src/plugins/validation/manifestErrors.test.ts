/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { formatZodIssues } from './manifestErrors.js';

// 【補足】このファイルの役割: manifestErrors.ts の formatZodIssues() の単体テスト。
// formatZodIssues() は Zod（スキーマ検証ライブラリ）の検証エラー ZodError を
// 「1 行の人間向けメッセージ」に整形する関数で、plugins/management/marketplaceManager.ts などが
// マーケットプレイスやプラグインのマニフェスト（plugin.json 等）の検証エラー表示に使う。
// ここでは次の 3 点を確認する:
// - 同じ違反を持つ配列要素がインデックス範囲（例: skills[0-9]）に圧縮されること
// - 配列でない項目のパス（例: name）はそのまま残ること
// - 圧縮しても、エラーの並び順（スキーマ上の出現順）が崩れないこと
//
// 【補足】relativePath は「./ で始まる文字列」だけを許すテスト用スキーマ。
// z.string().refine(条件, { message }) は独自の検証条件を追加する Zod の書き方で、
// 条件が false のときに message が issue として記録される。

const relativePath = z.string().refine((path) => path.startsWith('./'), {
  message: 'Path must start with ./',
});

describe('formatZodIssues', () => {
  // 【補足】skills に 10 件の不正パスを渡すと、10 個の issue（skills[0]〜skills[9]）が生じる。
  // それを `skills[0-9]` という 1 つの範囲表記にまとめられるかを検証する。
  // まとめないとエラーメッセージが要素数に比例して長くなり、CLI の 1 行表示が崩れるため。
  it('compacts repeated array issues into precise index ranges', () => {
    const result = z
      .object({
        commands: z.array(relativePath),
        skills: z.array(relativePath),
      })
      .safeParse({
        commands: ['commands/review.md'],
        skills: Array.from({ length: 10 }, (_, i) => `skills/skill-${i}`),
      });

    expect(result.success).toBe(false);
    // 【補足】safeParse() の戻り値は success: true | false の判別可能ユニオン（discriminated union）。
    // この if で success が true の場合を除外すると、以降 TypeScript は result.error が
    // 存在すると型を絞り込む（型ガード）。Java の instanceof による分岐後キャストに近い。
    if (result.success) return;

    expect(formatZodIssues(result.error)).toBe(
      'commands[0]: Path must start with ./; skills[0-9]: Path must start with ./',
    );
  });

  // 【補足】name に数値を渡す（文字列が期待される）→ 配列要素ではない issue。
  // 範囲圧縮の対象外として `name:` というパスがそのまま出力されることを確認する。
  it('preserves non-array issue paths', () => {
    const result = z.object({ name: z.string() }).safeParse({ name: 42 });

    expect(result.success).toBe(false);
    if (result.success) return;

    expect(formatZodIssues(result.error)).toContain('name:');
  });

  // 【補足】commands（配列）→ name（非配列）→ skills（配列）の順で違反がある場合、
  // 配列の issue をグループ化した後でも出力順が commands → name → skills のままであることを検証する。
  // グループ化の実装次第では「配列のグループを末尾にまとめて出す」ような順序崩れが起き得るため。
  it('preserves the position of grouped array issues', () => {
    const result = z
      .object({
        commands: z.array(relativePath),
        name: z.string(),
        skills: z.array(relativePath),
      })
      .safeParse({
        commands: ['commands/review.md'],
        name: 42,
        skills: ['skills/reviewer'],
      });

    expect(result.success).toBe(false);
    if (result.success) return;

    expect(formatZodIssues(result.error)).toMatch(
      /^commands\[0\]: Path must start with \.\/; name: .*; skills\[0\]: Path must start with \.\//,
    );
  });
});
