/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: parseModelPromptPatches（./model-prompt-patches.ts）のテスト。
// SDK の initialize リクエストで「モデル（ルートキー、例: g51）ごとにシステムプロンプトを差し替える
// パッチ」を受け取ることができ、この関数はその値（型不明の unknown）を検証して安全なコピーを作る。
// 外部入力なので、不正な形は例外 'invalid modelRequestPatches' で拒否し、
// 未知のフィールドは捨てる（コピーに含めない）ことが重要。
import { describe, expect, it } from 'vitest';
import { parseModelPromptPatches } from './model-prompt-patches.js';

describe('parseModelPromptPatches', () => {
  // 【補足】正しいパッチは action と content だけが残り、余分なフィールド（ignored）は除去される。
  it('validates and clones supported prompt patches', () => {
    expect(
      parseModelPromptPatches({
        g51: [
          {
            action: 'edit_system_prompt',
            content: 'Use the g51 prompt.',
            ignored: true,
          },
        ],
      }),
    ).toEqual({
      g51: [
        {
          action: 'edit_system_prompt',
          content: 'Use the g51 prompt.',
        },
      ],
    });
  });

  // 【補足】中身が空のパッチは undefined に正規化し、モデルリクエストに空の patches を送らないようにする。
  it('normalizes empty patch maps away', () => {
    expect(parseModelPromptPatches({})).toBeUndefined();
    expect(parseModelPromptPatches({ g51: [] })).toBeUndefined();
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // null・配列・値が配列でない・未対応の action・content が文字列でない、の各ケースで例外になることを確認する。
  // テスト名の %j は値を JSON 形式で埋め込む書式指定子。
  it.each([
    [null],
    [[]],
    [{ g51: 'not-an-array' }],
    [{ g51: [{ action: 'replace_tools', content: 'invalid' }] }],
    [{ g51: [{ action: 'edit_system_prompt', content: 1 }] }],
  ])('rejects invalid patch input: %j', (value) => {
    expect(() => parseModelPromptPatches(value)).toThrow(
      'invalid modelRequestPatches',
    );
  });
});
