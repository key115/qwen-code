/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workflow-result-preview.ts（ワークフロー実行の最終結果を、長さ制限付きの
// 表示用テキスト＝プレビューに変換し、実行スナップショットに保存する処理）の単体テスト。
// スナップショットの生の結果は通常の JSON で保存されるため Error/Map/Set が {} に化けるが、プレビューは
// 生きた値から先に作るので、再起動後に見ても完了時と同じ表示になる。表示専用で、再開や状態判定には使わない。
// - buildWorkflowResultPreview: packages/core/src/agents/workflow-snapshot.ts がスナップショット作成時に呼ぶ
// - isWorkflowResultPreview: スナップショットをディスクから読み戻すときの形式検証（workflow-snapshot.ts）
import { describe, it, expect, vi } from 'vitest';
import vm from 'node:vm';
import {
  buildWorkflowResultPreview,
  isWorkflowResultPreview,
  MAX_WORKFLOW_RESULT_PREVIEW_CHARS,
} from './workflow-result-preview.js';
import {
  MAX_FAILURE_LINE_CHARS,
  REPORTED_FAILURE_KEYS,
} from './workflow-failure-lines.js';
import { sanitizeWorkflowText } from './workflow-result-format.js';

// 【補足】sanitizeWorkflowText を「本物の実装を呼びつつ呼び出しを記録するスパイ」(vi.fn(actual...)) に
// 差し替える。巨大な結果のうち一部しか整形しないこと（性能対策）を、渡された文字列の長さで確認するために使う。
vi.mock('./workflow-result-format.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./workflow-result-format.js')>();
  return {
    ...actual,
    sanitizeWorkflowText: vi.fn(actual.sanitizeWorkflowText),
  };
});

// 【補足】切り詰め時に末尾へ付くマーカー。本体の truncateWorkflowText と同じ文字列。
const MARKER = '… (truncated)';

describe('buildWorkflowResultPreview', () => {
  // 【補足】検証内容: undefined / null / false / 0 / 空文字 / 文字列が、互いに区別できる表示になること
  // （例: 空文字は '""'、undefined は専用の文言）。偽値 (falsy) を一律に「値なし」と扱わないことの確認。
  it.each([
    [undefined, '(workflow returned no value)'],
    [null, 'null'],
    [false, 'false'],
    [0, '0'],
    ['', '""'],
    ['plain text', 'plain text'],
  ])('keeps %j distinct', (value, text) => {
    expect(buildWorkflowResultPreview(value)).toEqual({
      text,
      truncated: false,
      reportedFailures: [],
    });
  });

  // 【補足】検証内容: オブジェクトは 2 スペースインデントの複数行 JSON で表示すること。
  it('pretty-prints objects across lines', () => {
    expect(buildWorkflowResultPreview({ a: 1, b: [2] }).text).toBe(
      '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}',
    );
  });

  // 【補足】検証内容: 別コンテキスト (vm.runInNewContext) で作られた Error/Map/Set を正しく表示し、
  // errors キーは失敗の自己申告 (reportedFailures) としても抽出すること。
  // Workflow scripts run in their own VM context, where instanceof fails.
  //
  // 日本語
  // ワークフローのスクリプトは独自の VM コンテキストで動作するため、instanceof による判定は通りません。
  it('keeps the name and message of Errors and the contents of Maps and Sets from another context', () => {
    const value = vm.runInNewContext(
      '({ err: new TypeError("boom"), map: new Map([["k", 1]]), set: new Set(["v"]), errors: [new Error("lost")] })',
    );
    const preview = buildWorkflowResultPreview(value);
    expect(JSON.parse(preview.text)).toEqual({
      err: 'TypeError: boom',
      map: [['k', 1]],
      set: ['v'],
      errors: ['Error: lost'],
    });
    expect(preview.reportedFailures).toEqual([
      'Reported errors: ["Error: lost"]',
    ]);
  });

  // 【補足】検証内容: 循環参照で JSON 化できない値でも、本文は代替文言にしつつ、失敗の申告行は抽出すること。
  it('still extracts reported failures from a value it cannot stringify', () => {
    const value = vm.runInNewContext(
      'const o = { errors: [new Error("cycle")], failed: ["a"] }; o.self = o; o',
    );
    const preview = buildWorkflowResultPreview(value);
    expect(preview.text).toMatch(/non-JSON-serializable/);
    expect(preview.reportedFailures).toEqual([
      'Reported failed: ["a"]',
      'Reported errors: ["Error: cycle"]',
    ]);
  });

  // 【補足】検証内容: BigInt (10n) を含む値は JSON 化できないので代替文言になること。
  it('degrades a BigInt to a placeholder', () => {
    expect(buildWorkflowResultPreview({ n: 10n }).text).toMatch(
      /non-JSON-serializable/,
    );
  });

  // 【補足】検証内容: 取り消し済み Proxy（どんな操作も TypeError を投げる）や、toJSON・getter が例外を投げる
  // 敵対的な値でも、プレビュー作成自体は例外を投げず代替の結果を返すこと。
  // スクリプトの戻り値は信頼できないため、表示処理が実行全体を落とさないようにしている。
  it('degrades a value whose formatting throws instead of throwing', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(buildWorkflowResultPreview(proxy)).toEqual({
      text: expect.any(String),
      truncated: false,
      reportedFailures: [],
    });
    const hostile = {
      toJSON() {
        throw new Error('no');
      },
      get failed() {
        throw new Error('no');
      },
    };
    expect(buildWorkflowResultPreview(hostile)).toEqual({
      text: expect.stringMatching(/non-JSON-serializable/),
      truncated: false,
      reportedFailures: [],
    });
  });

  // 【補足】検証内容: ANSI エスケープ・ベル・双方向制御文字を除去し、改行は残し、タブは空白 2 つにすること。
  it('removes terminal and bidi controls but keeps lines and indentation', () => {
    expect(
      buildWorkflowResultPreview('\x1b[31mred\x1b[0m\ttab‮bidi\nline2\x07')
        .text,
    ).toBe('red  tabbidi\nline2');
  });

  // 【補足】検証内容: ちょうど上限の長さは切り詰めずそのまま、1 文字超えると truncated: true になり
  // マーカー込みで上限ちょうどの長さに収まること（境界値テスト）。
  it('keeps a result at the limit whole and bounds one past it, marker included', () => {
    const exact = 'a'.repeat(MAX_WORKFLOW_RESULT_PREVIEW_CHARS);
    expect(buildWorkflowResultPreview(exact)).toMatchObject({
      text: exact,
      truncated: false,
    });
    const over = buildWorkflowResultPreview(`${exact}b`);
    expect(over.truncated).toBe(true);
    expect(over.text).toHaveLength(MAX_WORKFLOW_RESULT_PREVIEW_CHARS);
    expect(over.text.endsWith(MARKER)).toBe(true);
  });

  // 【補足】検証内容: 切断位置に絵文字（サロゲートペア）がかかる場合、その文字ごと落として
  // 片割れのサロゲートを残さないこと。
  it('does not split a surrogate pair at the cut', () => {
    const cut = MAX_WORKFLOW_RESULT_PREVIEW_CHARS - MARKER.length;
    const preview = buildWorkflowResultPreview(
      `${'a'.repeat(cut - 1)}😀${'b'.repeat(100)}`,
    );
    expect(preview.text).toBe(`${'a'.repeat(cut - 1)}${MARKER}`);
    expect(preview.text).not.toMatch(/[\uD800-\uDFFF]/);
  });

  // 【補足】検証内容: 500 万文字の結果でも、整形 (sanitize) に渡すのは上限の 4 倍以内の部分だけであること。
  // 整形は 1 文字ずつ処理するため、全体を整形すると遅くなる。`vi.mocked` はモック関数として型付けするヘルパーで、
  // mock.calls に記録された各呼び出しの引数から最大長を求めている。
  it('cleans only a bounded slice of a huge result', () => {
    const sanitize = vi.mocked(sanitizeWorkflowText);
    sanitize.mockClear();
    const preview = buildWorkflowResultPreview('x'.repeat(5_000_000));
    expect(preview.truncated).toBe(true);
    expect(preview.text).toHaveLength(MAX_WORKFLOW_RESULT_PREVIEW_CHARS);
    expect(preview.text.endsWith(MARKER)).toBe(true);
    const cleaned = Math.max(...sanitize.mock.calls.map(([t]) => t.length));
    expect(cleaned).toBeLessThanOrEqual(MAX_WORKFLOW_RESULT_PREVIEW_CHARS * 4);
  });

  // 【補足】検証内容: タブが空白 2 つに広がって整形後の文字列が長くなっても、プレビューは上限まで埋まること。
  it('still fills the preview when cleaning widens tabs', () => {
    const preview = buildWorkflowResultPreview('a\t'.repeat(1_000_000));
    expect(preview.truncated).toBe(true);
    expect(preview.text).toHaveLength(MAX_WORKFLOW_RESULT_PREVIEW_CHARS);
  });

  // 【補足】検証内容: 制御文字だけの先頭部分が整形で消えて短くなっても、元が切り詰められた事実は
  // truncated: true とマーカーで伝えること。
  it('reports a cut even when cleaning leaves the slice short', () => {
    const preview = buildWorkflowResultPreview(`${'\x07'.repeat(200_000)}tail`);
    expect(preview).toMatchObject({ text: MARKER, truncated: true });
  });
});

// 【補足】isWorkflowResultPreview は、ディスクから読んだスナップショット中のプレビューが正しい形かを確認する
// 型ガード（戻り値 `value is WorkflowResultPreview` で、true の場合に TypeScript が型を絞り込む）。
describe('isWorkflowResultPreview', () => {
  const valid = { text: 'x', truncated: false, reportedFailures: ['r'] };

  // 【補足】検証内容: 生成側が作る値（失敗行が長いものや本文が上限いっぱいのものを含む）を必ず受け入れること。
  // 生成と検証の基準がずれると、自分で保存したスナップショットを読めなくなるため。
  it('accepts what buildWorkflowResultPreview produces', () => {
    expect(isWorkflowResultPreview(valid)).toBe(true);
    expect(
      isWorkflowResultPreview(
        buildWorkflowResultPreview({
          failed: ['x'.repeat(1000)],
          errors: 'y'.repeat(1000),
          error: 'z',
          rest: 'r'.repeat(MAX_WORKFLOW_RESULT_PREVIEW_CHARS),
        }),
      ),
    ).toBe(true);
  });

  // 【補足】検証内容: 失敗申告のキー（failed/errors/error）すべてに 1 行ずつある最大件数のケースを受け入れること。
  it('accepts a failure line for every reported key', () => {
    const preview = buildWorkflowResultPreview(
      Object.fromEntries(REPORTED_FAILURE_KEYS.map((key) => [key, 'x'])),
    );
    expect(preview.reportedFailures).toHaveLength(REPORTED_FAILURE_KEYS.length);
    expect(isWorkflowResultPreview(preview)).toBe(true);
  });

  // 【補足】検証内容（テーブル駆動）: 非オブジェクト・配列・型違い・上限超過・失敗行の件数超過などの
  // 不正な形を拒否すること。改ざんや破損したスナップショットを表示に使わないため。
  it.each([
    ['not an object', 'text'],
    ['an array', []],
    ['a text that is not a string', { ...valid, text: 1 }],
    [
      'a text past the bound',
      { ...valid, text: 'x'.repeat(MAX_WORKFLOW_RESULT_PREVIEW_CHARS + 1) },
    ],
    ['a truncated flag that is not boolean', { ...valid, truncated: 'no' }],
    ['missing failures', { text: 'x', truncated: false }],
    [
      'too many failures',
      {
        ...valid,
        reportedFailures: [...REPORTED_FAILURE_KEYS, 'one more'],
      },
    ],
    ['a failure that is not a string', { ...valid, reportedFailures: [{}] }],
    [
      'a failure past the bound',
      {
        ...valid,
        reportedFailures: ['x'.repeat(MAX_FAILURE_LINE_CHARS + 1)],
      },
    ],
  ])('rejects %s', (_label, value) => {
    expect(isWorkflowResultPreview(value)).toBe(false);
  });
});
