/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workflow-failure-lines.ts（ワークフロー実行で「どのエージェントが・なぜ失敗したか」を
// 上限付きの行一覧に整形する処理）の単体テスト。
// ワークフローは JS スクリプトを node:vm のサンドボックスで実行し、複数のサブエージェントを並列に
// 起動 (dispatch) する仕組み。失敗一覧は packages/core/src/tools/workflow/workflow.ts（ツール結果）、
// workflow-run-registry.ts、packages/cli/src/ui/commands/workflowsCommand.ts（/workflows 表示）などで共有される。
// - buildFailureLines: ランタイムが把握している dispatch 失敗を 1 件 1 行（上限 MAX_FAILURE_LINES）にする
// - reportedFailureLines: スクリプトが結果オブジェクトの failed / errors / error キーで自己申告した失敗を行にする
// 【補足】node:vm の runInContext は別の「レルム」（独立したグローバル環境）でコードを評価する。そこで作った
// Error は、こちら側の Error とはコンストラクタが別物なので `instanceof Error` が false になる。
// サンドボックス由来の値でも正しく扱えるかを確かめるために使っている。
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  buildFailureLines,
  reportedFailureLines,
  MAX_FAILURE_LINE_CHARS,
  MAX_FAILURE_LINES,
} from './workflow-failure-lines.js';

describe('buildFailureLines', () => {
  // 【補足】検証内容: 1 行の文字数上限で切り詰めるとき、絵文字のようなサロゲートペア（UTF-16 で 2 単位の文字）を
  // 途中で分断しないこと。正規表現で「後ろに下位サロゲートが続かない上位サロゲート」が無いことを確認する。
  it('keeps a dispatch failure Unicode pair intact at the line limit', () => {
    const [line] = buildFailureLines({
      runId: 'wf_reporting',
      dispatches: [
        { status: 'failed', label: 'a', error: 'x'.repeat(395) + '🙂' },
      ],
    });
    expect(line.length).toBeLessThanOrEqual(MAX_FAILURE_LINE_CHARS);
    expect(line).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(line).toContain('… (truncated)');
  });

  // 【補足】検証内容: 失敗が上限 + 2 件あるとき、上限件数の行（各行は最大文字数に切り詰め）と、
  // 「… and 2 more failures omitted」という正確な省略件数の行を返すこと。
  it('bounds each rendered failure and reports an honest omitted count', () => {
    const lines = buildFailureLines({
      runId: 'wf_1',
      dispatches: Array.from({ length: MAX_FAILURE_LINES + 2 }, (_, index) => ({
        status: 'failed',
        label: `agent-${index}`,
        error: 'x'.repeat(4_096),
      })),
    });

    expect(lines).toHaveLength(MAX_FAILURE_LINES + 1);
    expect(
      lines
        .slice(0, MAX_FAILURE_LINES)
        .every((line) => line.length === MAX_FAILURE_LINE_CHARS),
    ).toBe(true);
    expect(lines.at(-1)).toBe('… and 2 more failures omitted');
  });

  // 【補足】検証内容: ラベルの ANSI エスケープシーケンス（端末の色指定）や NUL などの制御文字を除去し、
  // タブは空白に置き換えること（端末表示を乱したり偽装したりできないようにする）。
  it('sanitizes labels and errors before rendering', () => {
    expect(
      buildFailureLines({
        runId: 'wf_1',
        dispatches: [
          {
            status: 'failed',
            label: '\u001b[31mbad',
            error: 'boom\n\tat run\u0000',
          },
        ],
      }),
    ).toEqual(['[bad] boom\n  at run']);
  });

  // 【補足】検証内容: 双方向テキスト制御文字（U+202E 等、文字の表示順を反転させる）をラベルから除くこと。
  // 残すと表示上の文字列と実際の文字列が異なって見える偽装（Trojan Source 型の攻撃）が可能になる。
  it('strips bidi controls from labels', () => {
    const [line] = buildFailureLines({
      runId: 'wf_1',
      dispatches: [
        { status: 'failed', label: 'build\u202ekcab\u2066', error: 'HTTP 400' },
      ],
    });
    expect(line).toBe('[buildkcab] HTTP 400');
  });
});

// 【補足】スクリプトが結果として返したオブジェクトから、失敗の自己申告を読み取る関数のテスト群。
describe('reportedFailureLines', () => {
  // 【補足】検証内容: 別レルム (VM) で作られた Error でも、メッセージ ("disk full") が失われないこと。
  // JSON.stringify(Error) は通常 {} になってしまうため、特別扱いが必要。
  it('retains a VM Error message in the reported failure field', () => {
    const failure: unknown = runInContext(
      'new Error("disk full")',
      createContext({}),
    );
    expect(reportedFailureLines({ error: failure })[0]).toContain('disk full');
    expect(reportedFailureLines({ errors: [failure] })[0]).toContain(
      'disk full',
    );
  });

  // 【補足】検証内容: VM 由来の Error の配列も、各メッセージを "Error: ..." 形式で残して 1 行にまとめること。
  it('retains each VM Error reason within the failure-field budget', () => {
    const errors: unknown = runInContext(
      `['agent A: rate limited', 'agent B: timeout', 'agent C: oom'].map(message => new Error(message))`,
      createContext({}),
    );
    expect(reportedFailureLines({ errors })).toEqual([
      'Reported errors: ["Error: agent A: rate limited","Error: agent B: timeout","Error: agent C: oom"]',
    ]);
  });

  // 【補足】検証内容（テーブル駆動）: VM 由来の Map / Set も中身を JSON 配列形式で表示すること
  // （JSON.stringify では Map/Set が {} になるため）。
  it.each([
    [
      'Map',
      `new Map([['agent-1', 'rate limited']])`,
      '[["agent-1","rate limited"]]',
    ],
    ['Set', `new Set(['agent-1: rate limited'])`, '["agent-1: rate limited"]'],
  ])(
    'retains a populated VM %s failure value',
    (_name, expression, expected) => {
      const failure: unknown = runInContext(expression, createContext({}));
      expect(reportedFailureLines({ failed: failure })).toEqual([
        `Reported failed: ${expected}`,
      ]);
    },
  );

  // 【補足】検証内容: 空のオブジェクト・null プロトタイプのオブジェクト・空の Map/Set は失敗の申告とみなさず無視すること。
  it.each([
    ['plain object', {}],
    ['null-prototype object', Object.create(null) as object],
    ['Map', new Map()],
    ['Set', new Set()],
  ])('omits an empty %s failure value', (_name, failure) => {
    expect(reportedFailureLines({ rows: 1, failed: failure })).toEqual([]);
  });

  // 【補足】検証内容: ANSI・改行・ベルなど、除去すると何も残らない値は失敗行を出さないこと。
  it.each([
    ['ANSI', '\u001b[31m\u001b[0m'],
    ['newline', '\n'],
    ['bell', '\u0007'],
  ])('omits a %s-only error value', (_name, error) => {
    expect(reportedFailureLines({ error })).toEqual([]);
  });

  // 【補足】検証内容: あるキーが空でも、他のキーの申告は残すこと（キーごとに独立して判定する）。
  it('keeps nonempty failures when another field has no visible content', () => {
    expect(reportedFailureLines({ failed: ['fr'], error: '\n' })).toEqual([
      'Reported failed: ["fr"]',
    ]);
  });

  // 【補足】検証内容: スタックトレースの改行は保持し、タブは空白 2 つに置き換えること。
  it('retains stack-trace line breaks and separates tabbed columns', () => {
    expect(
      reportedFailureLines({ error: 'Error: boom\nat run (wf.js:3)\na\tb' }),
    ).toEqual(['Reported error: Error: boom\nat run (wf.js:3)\na  b']);
  });

  // 【補足】検証内容: toJSON を持つクラスのインスタンスはその結果で表示し、文字列 '{}' は
  // 空オブジェクトとは違い「文字列そのもの」として残すこと。
  it('retains serialized failure details and literal JSON-looking strings', () => {
    class FailureRecord {
      toJSON() {
        return { reason: 'disk full' };
      }
    }
    expect(
      reportedFailureLines({ errors: new FailureRecord(), error: '{}' }),
    ).toEqual([
      'Reported errors: {"reason":"disk full"}',
      'Reported error: {}',
    ]);
  });

  // 【補足】検証内容: 巨大な申告値（200 文字 × 5,000 件）でも 1 行・最大文字数に切り詰めること。
  it('bounds script-reported failures inside the shared formatter', () => {
    const lines = reportedFailureLines({
      failed: Array(5_000).fill('x'.repeat(200)),
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Reported failed:');
    expect(lines[0]).toContain('… (truncated)');
    expect(lines[0].length).toBeLessThanOrEqual(MAX_FAILURE_LINE_CHARS);
  });

  // 【補足】検証内容: getter が例外を投げるキー (errors) があっても他のキーの申告は残り、
  // 端末制御文字は除去されること。スクリプトが返す値は信頼できないので、読み取り時の例外も握りつぶす設計。
  it('preserves the other fields when a getter throws and escapes terminal controls', () => {
    expect(
      reportedFailureLines({
        failed: ['fr'],
        get errors() {
          throw new Error('unreadable');
        },
        error: '\u001b[31mboom\u001b[0m\u0007',
      }),
    ).toEqual(['Reported failed: ["fr"]', 'Reported error: boom']);
  });
});
