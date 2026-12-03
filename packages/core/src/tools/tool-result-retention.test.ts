/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-result-retention.ts の analyzeToolResultRetention() の単体テスト。
// この関数は会話履歴（Content[]）に残っているツール結果（functionResponse Part）の件数・合計文字数・
// 最大サイズ・「予算を大きく超えたまま残っている件数（oversizedResultCount）」を集計する診断用関数で、
// packages/cli/src/ui/commands/doctorCommand.ts（/doctor コマンド）から呼ばれる。
// テストでは主に次を確認する:
//   1. サイズは JSON 文字列化後ではなく「生の文字数 + Part ごとの固定ラッパー分（64 文字）」で測ること
//   2. 「過大」判定は 予算 × 2 + スラック を厳密に超えた（>）ものだけで、切り詰め済みの目印付き結果は除外すること
//   3. ツールごとの予算解決関数・Infinity 予算・画像 Part・循環参照などの境界ケースで壊れないこと
// Vitest の describe/it/expect は JUnit の @Nested クラス / @Test メソッド / assertThat に相当する。
import { describe, it, expect } from 'vitest';
import type { Content } from '@google/genai';
import {
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  TOKEN_TO_CHAR_RATIO,
} from '../services/compactionInputSlimming.js';
import {
  TOOL_OUTPUT_TRUNCATED_PREFIX,
  TRUNCATION_FALLBACK_ENVELOPE_SLACK,
} from './truncation.js';
import {
  OVERSIZED_TOOL_RESULT_THRESHOLD_CHARS,
  analyzeToolResultRetention,
} from './tool-result-retention.js';
import { content, fnResponse } from '../test-utils/model-fixtures.js';

// Mirrors `createFunctionResponsePart`: results keep media on nested parts.
// `createFunctionResponsePart` と同じ形にそろえる: ツール結果は画像などのメディアを入れ子の parts に持つ。
// 【補足】キー名を定数にしているのは、functionResponse の型定義に無い `parts` キーを
// 計算プロパティ名（[PARTS_KEY]）で入れて型チェックを通すため【推測】。
const PARTS_KEY = 'parts';
// `estimatePartChars` adds a fixed wrapper floor per functionResponse part.
// `estimatePartChars` は functionResponse Part 1 つごとに固定のラッパー分（最低文字数）を加算する。
// 【補足】そのため期待値は「出力文字数 + 64 × ツール結果の数」の形になる。
const WRAPPER_FLOOR_CHARS = 64;

// 【補足】テスト用ヘルパー: 指定した出力文字列を持つツール結果（role: 'user' の functionResponse）を作る。
// Gemini 形式の会話履歴では、ツールの実行結果は user ロールの Content として LLM に返される。
function toolResultContent(output: string, name = 'shell'): Content {
  return content('user', { functionResponse: { name, response: { output } } });
}

// 【補足】ツール結果ではない普通のテキスト（モデル発言）を作るヘルパー。集計対象外であることの確認に使う。
function textContent(text: string): Content {
  return { role: 'model', parts: [{ text }] };
}

describe('analyzeToolResultRetention', () => {
  // 【補足】空の履歴なら全カウントが 0、閾値には既定値（OVERSIZED_TOOL_RESULT_THRESHOLD_CHARS）が入ることを確認する。
  it('returns zeroed stats for an empty history', () => {
    const stats = analyzeToolResultRetention([]);
    expect(stats).toEqual({
      toolResultCount: 0,
      totalChars: 0,
      largestResultChars: 0,
      oversizedResultCount: 0,
      oversizedThresholdChars: OVERSIZED_TOOL_RESULT_THRESHOLD_CHARS,
    });
  });

  // 【補足】テキスト Part（ユーザー入力・モデル発言）はツール結果として数えないことを確認する。
  it('ignores non-tool-result parts', () => {
    const stats = analyzeToolResultRetention([
      textContent('hello'),
      { role: 'user', parts: [{ text: 'a prompt' }] },
    ]);
    expect(stats.toolResultCount).toBe(0);
    expect(stats.totalChars).toBe(0);
  });

  it('aggregates size and counts across tool results', () => {
    // String outputs are measured as raw chars (no JSON-escaping inflation).
    // 文字列の出力は生の文字数で測る（JSON エスケープによる水増しをしない）。
    const small = 'x'.repeat(100);
    const medium = 'y'.repeat(500);
    const stats = analyzeToolResultRetention([
      toolResultContent(small),
      toolResultContent(medium),
      textContent('noise'),
    ]);
    expect(stats.toolResultCount).toBe(2);
    expect(stats.totalChars).toBe(
      small.length + medium.length + 2 * WRAPPER_FLOOR_CHARS,
    );
    expect(stats.largestResultChars).toBe(medium.length + WRAPPER_FLOOR_CHARS);
    expect(stats.oversizedResultCount).toBe(0);
  });

  // 【補足】改行が多い出力でも、JSON 化したサイズではなく生の文字数で測ることを確認する回帰テスト。
  it('measures newline-dense outputs by raw chars, not serialized size', () => {
    // 回帰テスト: JSON.stringify は "\n" をすべて 2 文字（\\n）に倍増させ、さらに枠の文字も足すため、
    // 本来は予算内のシェル出力が閾値を超えたと誤判定されていた（レビュー指摘 R1-2）。
    // Regression: JSON.stringify doubles every "\n" and adds framing, which
    // inflated compliant shell outputs past the threshold (review R1-2).
    const dense = 'line\n'.repeat(5980); // 29_900 raw chars （生の文字数で 29,900 文字）
    const stats = analyzeToolResultRetention([toolResultContent(dense)]);
    expect(stats.largestResultChars).toBe(29_900 + WRAPPER_FLOOR_CHARS);
    expect(stats.oversizedResultCount).toBe(0);
  });

  // 【補足】切り詰められていない結果のうち「予算 × 2 + スラック（TRUNCATION_FALLBACK_ENVELOPE_SLACK）」を
  // 1 文字でも超えたものだけが過大としてカウントされることを確認する。小さい結果は数えない。
  it('counts un-truncated results strictly above 2x their budget', () => {
    const oversized = 'z'.repeat(
      OVERSIZED_TOOL_RESULT_THRESHOLD_CHARS * 2 +
        TRUNCATION_FALLBACK_ENVELOPE_SLACK +
        1,
    );
    const stats = analyzeToolResultRetention([
      toolResultContent(oversized),
      toolResultContent('small'),
    ]);
    expect(stats.oversizedResultCount).toBe(1);
  });

  // 【補足】ちょうど予算の 2 倍のサイズは過大扱いしない（比較が >= ではなく > である）ことの境界値テスト。
  it('does not flag a result measured at exactly 2x the budget (strict >)', () => {
    const exact = 'z'.repeat(OVERSIZED_TOOL_RESULT_THRESHOLD_CHARS * 2);
    const stats = analyzeToolResultRetention([toolResultContent(exact)]);
    expect(stats.oversizedResultCount).toBe(0);
  });

  // 【補足】切り詰め済みの目印（TOOL_OUTPUT_TRUNCATED_PREFIX）で始まる結果は、
  // サイズが大きくても過大カウントから除外されることを確認する。
  it('skips results already carrying the truncation sentinel', () => {
    // A spilled result is bounded by a layer; its retained preview may sit
    // above the raw budget (spill envelope) without signaling a bypass.
    // 一時ファイルへ退避（spill）された結果は、どこかの層で上限が掛かっている。残っているプレビューは
    // （spill 用の包み分だけ）生の予算を超えることがあるが、それは切り詰めの素通り（bypass）を意味しない。
    const spilled = TOOL_OUTPUT_TRUNCATED_PREFIX + '.\n' + 'x'.repeat(100_000);
    const stats = analyzeToolResultRetention([toolResultContent(spilled)]);
    expect(stats.oversizedResultCount).toBe(0);
    // Still measured for totals/largest.
    // 合計・最大サイズの集計にはそれでも含める。
    expect(stats.totalChars).toBe(spilled.length + WRAPPER_FLOOR_CHARS);
  });

  // 【補足】オプション thresholdChars で既定の予算を差し替えられることを確認する。
  it('supports a custom threshold', () => {
    // 511 raw chars > 2x5 + slack.
    // 生の 511 文字 > 5 × 2 + スラック（500）= 510 なので過大になる。
    const stats = analyzeToolResultRetention(
      [toolResultContent('z'.repeat(511))],
      {
        thresholdChars: 5,
      },
    );
    expect(stats.oversizedThresholdChars).toBe(5);
    expect(stats.oversizedResultCount).toBe(1);
  });

  // 【補足】resolveToolBudgetChars（ツール名 → そのツールの出力予算）を渡すと、
  // 結果ごとに「生成元ツール自身の予算」で判定されることを確認する。
  // MCP ツールのように予算が大きいツールの正当な大きい結果を誤って過大扱いしないための仕組み。
  it('compares each result against its own tool budget when a resolver is supplied', () => {
    const budgets: Record<string, number> = {
      big_budget_tool: 500_000,
      small_budget_tool: 100,
    };
    const stats = analyzeToolResultRetention(
      [
        // Compliant high-budget result (e.g. MCP): not flagged.
        // 予算の大きいツール（例: MCP）の予算内の結果: 過大扱いしない。
        toolResultContent('m'.repeat(60_000), 'big_budget_tool'),
        // 801 raw chars > 2x100+slack: flagged under its own small budget.
        // 生の 801 文字 > 100 × 2 + スラック: 自身の小さい予算に照らして過大になる。
        toolResultContent('s'.repeat(801), 'small_budget_tool'),
        // Unknown tool falls back to the default threshold: not flagged.
        // 解決関数が undefined を返す未知のツールは既定の閾値にフォールバック: 過大扱いしない。
        toolResultContent('u'.repeat(500), 'unknown_tool'),
      ],
      { resolveToolBudgetChars: (name) => budgets[name] },
    );
    expect(stats.oversizedResultCount).toBe(1);
  });

  // 【補足】予算が Infinity（出力を自前で管理するツール）の結果は、どれだけ大きくても過大扱いしない。
  // ただし合計文字数の集計には含まれる。
  it('never flags results from tools with an infinite budget', () => {
    const huge = 'r'.repeat(100_000);
    const stats = analyzeToolResultRetention([toolResultContent(huge)], {
      resolveToolBudgetChars: () => Infinity,
    });
    expect(stats.oversizedResultCount).toBe(0);
    expect(stats.totalChars).toBe(huge.length + WRAPPER_FLOOR_CHARS);
  });

  // 【補足】response が undefined のツール結果でもクラッシュせず 1 件として数えることを確認する。
  it('handles tool results without a response payload', () => {
    const stats = analyzeToolResultRetention([
      content('user', {
        functionResponse: { name: 'shell', response: undefined },
      }),
    ]);
    expect(stats.toolResultCount).toBe(1);
    // No payload at all: only the wrapper floor counts.
    // ペイロードが全く無い: ラッパー分の最低文字数だけが加算される。
    expect(stats.totalChars).toBe(WRAPPER_FLOOR_CHARS);
  });

  // 【補足】parts プロパティ自体が無い Content が混ざっていても無視して集計を続けることを確認する。
  it('handles contents with no parts', () => {
    const stats = analyzeToolResultRetention([
      { role: 'user' },
      toolResultContent('ok'),
    ]);
    expect(stats.toolResultCount).toBe(1);
  });

  // 【補足】入れ子の画像 Part（inlineData）は base64 文字列の長さではなく、
  // 「画像 1 枚あたりの推定トークン数 × 1 トークンあたりの文字数」で換算されることを確認する。
  // base64 長で数えると画像 1 枚で数十万文字と過大に見積もられてしまうため。
  it('bills nested media parts at the image estimate, not base64 length', () => {
    const stats = analyzeToolResultRetention([
      content('user', {
        functionResponse: {
          name: 'read_file',
          response: { output: 'img' },
          [PARTS_KEY]: [{ inlineData: {} }],
        },
      }),
    ]);
    const imageChars = DEFAULT_IMAGE_TOKEN_ESTIMATE * TOKEN_TO_CHAR_RATIO;
    expect(stats.totalChars).toBe(
      'img'.length + imageChars + WRAPPER_FLOOR_CHARS,
    );
  });

  // 【補足】画像の推定トークン数（imageTokenEstimate）をオプションで変更できることを確認する。
  it('uses a configurable imageTokenEstimate for nested media parts', () => {
    const customEstimate = 800;
    const stats = analyzeToolResultRetention(
      [
        content('user', {
          functionResponse: {
            name: 'read_file',
            response: { output: 'img' },
            [PARTS_KEY]: [{ inlineData: {} }],
          },
        }),
      ],
      { imageTokenEstimate: customEstimate },
    );
    const imageChars = customEstimate * TOKEN_TO_CHAR_RATIO;
    expect(stats.totalChars).toBe(
      'img'.length + imageChars + WRAPPER_FLOOR_CHARS,
    );
  });

  // 【補足】循環参照を含み JSON.stringify できない構造化ペイロード（MCP の結果など）でも例外を投げないことを確認する。
  it('does not throw on unserializable structured payloads', () => {
    const circular: Record<string, unknown> = { content: [{ text: 'data' }] };
    circular['self'] = circular;
    const stats = analyzeToolResultRetention([
      content('user', {
        functionResponse: { name: 'mcp', response: circular },
      }),
    ]);
    // No string output and no nested parts: only the wrapper floor counts.
    // 文字列の出力も入れ子の parts も無い: ラッパー分の最低文字数だけが加算される。
    expect(stats.toolResultCount).toBe(1);
    expect(stats.totalChars).toBe(WRAPPER_FLOOR_CHARS);
  });

  // 【補足】output ではなく error キーに中身を持つ結果でも、<persisted-output> 目印付きなら過大扱いしないことを確認する。
  it('skips error-key results carrying the persisted-output sentinel', () => {
    // Failed/timed-out tools carry content under `error`; the error gate
    // produces <persisted-output> stubs that must be skipped.
    // 失敗・タイムアウトしたツールは中身を `error` に持つ。エラー用のゲート処理が生成する
    // <persisted-output> スタブ（本体はファイルに退避済みという目印）は除外しなければならない。
    const stub =
      '<persisted-output>job-123</persisted-output>' + 'x'.repeat(100_000);
    const stats = analyzeToolResultRetention([
      content('user', fnResponse('shell', { error: stub })),
    ]);
    expect(stats.oversizedResultCount).toBe(0);
  });

  // 【補足】error キーの結果でも目印が無く既定予算（30,000）× 2 + スラックを超えれば過大としてカウントする。
  it('flags oversized error-key results without a sentinel', () => {
    const stats = analyzeToolResultRetention([
      content('user', fnResponse('shell', { error: 'e'.repeat(65_000) })),
    ]);
    expect(stats.oversizedResultCount).toBe(1);
  });

  // 【補足】1 つの Content に複数の functionResponse Part があっても、Part ごとに 1 件として集計されることを確認する。
  it('aggregates multiple functionResponse parts in a single Content', () => {
    const stats = analyzeToolResultRetention([
      content(
        'user',
        fnResponse('shell', { output: 'x'.repeat(100) }),
        fnResponse('shell', { output: 'y'.repeat(200) }),
      ),
    ]);
    expect(stats.toolResultCount).toBe(2);
    expect(stats.totalChars).toBe(100 + 200 + 2 * WRAPPER_FLOOR_CHARS);
    expect(stats.largestResultChars).toBe(200 + WRAPPER_FLOOR_CHARS);
  });

  // 【補足】閾値が Infinity（切り詰め無効）のとき、報告値は 0 に置き換えられることを確認する。
  it('reports oversizedThresholdChars as 0 when truncation is disabled (Infinity)', () => {
    const stats = analyzeToolResultRetention(
      [toolResultContent('x'.repeat(100))],
      { thresholdChars: Infinity },
    );
    expect(stats.oversizedThresholdChars).toBe(0);
    // JSON-serializable: JSON.stringify(Infinity) would drop the key to
    // null, which confuses --json consumers. The guard prevents that.
    // JSON にシリアライズできること: JSON.stringify(Infinity) はキーの値を null にしてしまい、
    // --json 出力の利用者を混乱させる。このガード（0 への置き換え）がそれを防ぐ。
    expect(JSON.parse(JSON.stringify(stats)).oversizedThresholdChars).toBe(0);
  });
});
