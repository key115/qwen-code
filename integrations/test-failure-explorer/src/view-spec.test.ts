/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_VIEW_CHARS,
  viewSpecSchema,
  type ViewSpecV1,
} from './view-spec.js';

// 【補足】このファイルの役割: view-spec.ts の viewSpecSchema（zod スキーマ）のテスト。
// ViewSpec は「テスト失敗レポートをどんな画面構成で表示するか」を AI エージェント等が
// 指定する JSON で、summary / status-counts / failure-list / evidence / hypothesis-groups の
// 5 種類のセクションだけを許す「限定されたカタログ（bounded catalog）」になっている。
// 任意 HTML・URL・コマンド等を入れられると UI 側で危険なので、スキーマで厳しく弾く。
// app-contract.ts / report-query.ts がこのスキーマで外部入力を検証する。
// ここでは「許すべきもの」「拒否すべきもの」「サイズ上限の境界値」「正規化された直列化順」を確認する。

// 【補足】テスト用の共通データ。reportId は 'r1_' + 64 桁の16進風文字列という正規の形式。
// `as const` はリテラル型として固定する TypeScript 構文（Java の final より強く、値の型自体が 'failure-list' 等になる）。

const reportId = `r1_${'a'.repeat(64)}`;
const list = {
  kind: 'failure-list',
  groupBy: 'file',
  columns: ['path', 'title', 'status', 'duration'],
} as const;
// 【補足】5 種類すべてのセクションを含む妥当な ViewSpec を毎回新しく作る（テスト間で破壊的変更が漏れないように関数にしている）。
function view(): ViewSpecV1 {
  return {
    schemaVersion: 1,
    reportId,
    sections: [
      { kind: 'summary' },
      { kind: 'status-counts' },
      { ...list, columns: [...list.columns], initialTextFilter: 'timeout' },
      { kind: 'evidence', initialFailureId: 'f0:error' },
      {
        kind: 'hypothesis-groups',
        groups: [
          {
            label: 'Possible setup failure',
            hypothesis: 'The collection error may explain both failures.',
            failureIds: ['f0:error', 'f1:a0'],
          },
        ],
      },
    ],
  };
}

describe('bounded view catalog', () => {
  // 【補足】正常系: セクション順の入れ替え、列順の入れ替え、同じ失敗 ID を複数の仮説グループが参照すること
  // （仮説は排他的でなくてよい）がすべて許可されることを確認する。
  it('allows all five sections, reordered columns and overlapping hypotheses', () => {
    const value = view();
    value.sections.reverse();
    const groups = value.sections.find(
      (section) => section.kind === 'hypothesis-groups',
    )!;
    groups.groups.push({
      label: 'Alternative explanation',
      hypothesis: 'The assertion may be independent of the collection error.',
      failureIds: ['f1:a0'],
    });
    expect(viewSpecSchema.parse(value)).toEqual(value);
    expect(
      viewSpecSchema.parse({
        schemaVersion: 1,
        reportId,
        sections: [{ ...list, columns: ['duration', 'title'] }],
      }),
    ).toMatchObject({ sections: [{ columns: ['duration', 'title'] }] });
  });

  // 【補足】異常系の表駆動テスト（it.each）。妥当な view() に変更を上書きし、すべて拒否されることを確認する。
  // 例: 未知バージョン、不正な reportId、未知キー（url / command / html）、空セクション、
  // failure-list が無い構成、同種セクションの重複、空・重複・未知の列、未知の groupBy、
  // 512 文字超のフィルタ、形式不正の失敗 ID（'f00' のような先頭ゼロ）、空の仮説グループ。
  // 【補足】'%j' はテスト名に引数を JSON で埋め込む vitest の書式指定。
  it.each([
    { schemaVersion: 2 },
    { reportId: 'not-a-report' },
    { url: 'https://example.test' },
    { sections: [] },
    { sections: [{ kind: 'summary' }] },
    { sections: [list, list] },
    { sections: [list, { kind: 'html', html: '<script>alert(1)</script>' }] },
    { sections: [{ ...list, command: 'run tests' }] },
    { sections: [{ ...list, columns: [] }] },
    { sections: [{ ...list, columns: ['path', 'path'] }] },
    { sections: [{ ...list, columns: ['diagnostics'] }] },
    { sections: [{ ...list, groupBy: 'root-cause' }] },
    { sections: [{ ...list, initialTextFilter: 'x'.repeat(513) }] },
    { sections: [list, { kind: 'evidence', initialFailureId: 'f00:a0' }] },
    { sections: [list, { kind: 'hypothesis-groups', groups: [] }] },
  ])('rejects unsupported, duplicate or incomplete layouts: %j', (changes) => {
    expect(viewSpecSchema.safeParse({ ...view(), ...changes }).success).toBe(
      false,
    );
  });

  // 【補足】仮説グループ単体の異常系: 空/空白のみ/長すぎるラベル、空/長すぎる仮説文、
  // 空・重複・他レポート参照の failureIds、未知のキー（certainty）をすべて拒否する。
  it.each([
    { label: '' },
    { label: ' ' },
    { label: 'x'.repeat(121) },
    { hypothesis: '' },
    { hypothesis: 'x'.repeat(401) },
    { failureIds: [] },
    { failureIds: ['f0:a0', 'f0:a0'] },
    { failureIds: ['another-report/f0:a0'] },
    { certainty: 'proven' },
  ])('rejects invalid hypothesis groups: %j', (changes) => {
    expect(
      viewSpecSchema.safeParse({
        schemaVersion: 1,
        reportId,
        sections: [
          list,
          {
            kind: 'hypothesis-groups',
            groups: [
              {
                label: 'Hypothesis',
                hypothesis: 'A possible cause.',
                failureIds: ['f0:a0'],
                ...changes,
              },
            ],
          },
        ],
      }).success,
    ).toBe(false);
  });

  // 【補足】参照数の上限（MAX_VIEW_REFERENCES = 128）が全グループ合計で数えられることを確認する。
  // 8 グループ × 16 件 = 128 件は OK、1 件足すと NG。重複 ID も別々に数える。
  // 最後の push はグループ数を 9 にして MAX_HYPOTHESIS_GROUPS（8）超過で拒否されることを見ている。
  it('bounds references across groups, including overlapping IDs', () => {
    const groups = Array.from({ length: 8 }, () => ({
      label: 'Hypothesis',
      hypothesis: 'A possible shared cause.',
      failureIds: Array.from({ length: 16 }, (_, index) => `f0:a${index}`),
    }));
    const value = {
      schemaVersion: 1,
      reportId,
      sections: [list, { kind: 'hypothesis-groups', groups }],
    };
    expect(viewSpecSchema.safeParse(value).success).toBe(true);
    groups[0].failureIds.push('f0:a16');
    expect(viewSpecSchema.safeParse(value).success).toBe(false);
    groups[0].failureIds.pop();
    groups.push(groups[0]);
    expect(viewSpecSchema.safeParse(value).success).toBe(false);
  });

  // 【補足】全体サイズ上限（MAX_VIEW_CHARS = 8000 文字）が「JSON に直列化した後の文字数」で
  // 判定されることを境界値で確認する。'"' は JSON 化すると '\"' の 2 文字になるので、
  // 仮説文の一部を '"' に置き換えてちょうど 8000 文字に調整 → OK、さらに 1 文字分増やす → NG。
  it('counts JSON escaping at the exact serialized character boundary', () => {
    const groups = Array.from({ length: 8 }, () => ({
      label: 'x'.repeat(120),
      hypothesis: 'x'.repeat(400),
      failureIds: ['f0:a0'],
    }));
    const value = {
      schemaVersion: 1,
      reportId,
      sections: [list, { kind: 'hypothesis-groups', groups }],
    };
    let remaining = MAX_VIEW_CHARS - JSON.stringify(value).length;
    for (const group of groups) {
      const escaped = Math.min(remaining, 400);
      group.hypothesis = '"'.repeat(escaped) + 'x'.repeat(400 - escaped);
      remaining -= escaped;
    }
    expect(remaining).toBe(0);
    expect(JSON.stringify(value).length).toBe(MAX_VIEW_CHARS);
    expect(viewSpecSchema.safeParse(value).success).toBe(true);
    groups[0].label = '"' + groups[0].label.slice(1);
    expect(JSON.stringify(value).length).toBe(MAX_VIEW_CHARS + 1);
    expect(viewSpecSchema.safeParse(value).success).toBe(false);
  });

  // 【補足】parse の結果はキー順がスキーマ定義順に正規化される（zod が新しいオブジェクトを作るため）。
  // 入力のキー順が逆でも同じ JSON 文字列になること、ただしセクションの並び順自体は変えないことを確認する。
  // 正規化された直列化が必要なのは、サイズ判定や比較を入力のキー順に左右させないため【推測】。
  it('uses schema key order for canonical serialization without reordering sections', () => {
    const expected = viewSpecSchema.parse(view());
    const reordered = {
      sections: expected.sections.map((section) =>
        Object.fromEntries(Object.entries(section).reverse()),
      ),
      reportId,
      schemaVersion: 1,
    };
    expect(JSON.stringify(viewSpecSchema.parse(reordered))).toBe(
      JSON.stringify(expected),
    );
  });
});
