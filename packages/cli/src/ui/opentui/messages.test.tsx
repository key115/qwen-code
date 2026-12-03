/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI message meta helpers: the tool-card naming/status
 * parity with the original ToolMessage (`Shell echo X (Echo X)` — display
 * name from the shared map, description reconstructed from the invocation
 * args, no generic `· ok` suffix) and the user/assistant/thinking glyphs.
 *
 * 日本語
 * OpenTUI のメッセージ表示用メタ情報ヘルパーを検証する。対象は、ツールカードの名前・状態表示が
 * 元の ToolMessage（Ink 版）と同じになること（`Shell echo X (Echo X)` — 表示名は共通の対応表から取り、
 * 説明は呼び出し引数から再構成し、汎用的な `· ok` 接尾辞は付けない）と、
 * ユーザー/アシスタント/思考（thinking）の各記号。
 */
// 【補足】このファイルの役割: messages.tsx に定義された「描画前の純粋関数」群の単体テスト。
// 大きく分けて次を検証する:
//  1. ツールカードの表示名・説明・要約接尾辞（toolCardName / toolCardDescription / toolCardSummarySuffix）
//  2. 長い出力の切り詰め（maxHistoryItemRows / pendingCardMaxRows / tailWindow / headWindowPhysical 等）
//     — 全角文字は 2 列、サロゲートペアは分断しない、といった表示幅の扱いが要点
//  3. ユーザー/アシスタント/思考メッセージの記号とラベル、ツール状態の記号（toolStatusMeta）
//  4. ANSI トークン行の幅による切り詰め（truncateTokenLine）
// 実際の描画は transcript-view.tsx などが行い、ここでは数値・文字列の結果だけを固定する。

import { describe, it, expect, vi } from 'vitest';

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
//
// 日本語
// theme.ts はモジュール読み込み時に SyntaxStyle を生成するが、それには OpenTUI のネイティブ FFI
// （Zig 製ネイティブライブラリの呼び出し）が必要で、テスト実行環境では使えない。そこで描画系の
// API をスタブに置き換える。
// 【補足】vi.mock は import より前に巻き上げ（hoist）られて実行されるため、下の import で
// messages.js → theme.js が読み込まれる時点で既に @opentui/core は偽物になっている。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  GENERIC_TOOL_SUMMARIES,
  MAX_RESULT_DISPLAY_CHARACTERS,
  TOOL_CARD_DESCRIPTION_ROWS,
  assistantMessageMeta,
  capToolCardDescription,
  headWindowPhysical,
  hiddenLinesLabel,
  hiddenTailLinesLabel,
  maxHistoryItemRows,
  pendingCardMaxRows,
  tailWindow,
  tailWindowPhysical,
  thinkingMeta,
  toolCardDescription,
  toolCardName,
  toolCardSummarySuffix,
  toolCardText,
  toolStatusMeta,
  truncateResultDisplayChars,
  truncateTokenLine,
  userMessageMeta,
  STATUS_INDICATOR_WIDTH,
} from './messages.js';
import { toCodePoints } from '../utils/textUtils.js';
import { TOOL_STATUS } from '../constants.js';
import { C } from './theme.js';
import type { AnsiToken } from '@qwen-code/qwen-code-core';
import type { LiveToolItem } from './live-session-model.js';

// 【補足】装飾なしの ANSI トークン（色付きテキストの 1 断片）を作るヘルパー。fg は前景色。
const ansiToken = (text: string, fg = ''): AnsiToken => ({
  text,
  bold: false,
  italic: false,
  underline: false,
  dim: false,
  inverse: false,
  fg,
  bg: '',
});

// 【補足】内部のツール名（LLM が Tool Calling で使う名前）を、画面表示用の名前に変換できるか。
// 対応表に無い名前（MCP ツールなど）はそのまま表示する。
describe('toolCardName (ink ToolDisplayNames parity)', () => {
  it('maps internal tool names to their display names', () => {
    expect(toolCardName('run_shell_command')).toBe('Shell');
    expect(toolCardName('read_file')).toBe('ReadFile');
    expect(toolCardName('write_file')).toBe('WriteFile');
    expect(toolCardName('grep_search')).toBe('Grep');
    expect(toolCardName('glob')).toBe('Glob');
    expect(toolCardName('edit')).toBe('Edit');
  });

  it('passes unknown names through unchanged', () => {
    expect(toolCardName('mcp__server__tool')).toBe('mcp__server__tool');
    expect(toolCardName('Read')).toBe('Read');
  });
});

// 【補足】ツール呼び出しの引数（JSON 文字列）から、カードに出す 1 行説明を組み立てる。
// 本来は各ツールの getDescription() が作る文字列と同じになることが目的（Ink と表示を揃えるため）。
describe('toolCardDescription (invocation getDescription parity)', () => {
  it('renders shell cards as `command (description)`', () => {
    const args = JSON.stringify({
      command: 'echo PARITY-OK',
      description: 'Echo PARITY-OK',
    });
    expect(toolCardDescription('run_shell_command', args)).toBe(
      'echo PARITY-OK (Echo PARITY-OK)',
    );
  });

  it('renders shell cards without a description as the bare command', () => {
    const args = JSON.stringify({ command: 'git status' });
    expect(toolCardDescription('run_shell_command', args)).toBe('git status');
  });

  // 【補足】カードは 1 行表示なので、改行を含むコマンドや説明は空白で連結して 1 行にする。
  it('collapses multi-line commands and descriptions to one line', () => {
    const args = JSON.stringify({
      command: 'echo a\necho b',
      description: 'line one\nline two',
    });
    expect(toolCardDescription('run_shell_command', args)).toBe(
      'echo a echo b (line one line two)',
    );
  });

  it('renders file tools with their path argument', () => {
    expect(
      toolCardDescription(
        'read_file',
        JSON.stringify({ file_path: '/a/b.ts' }),
      ),
    ).toBe('/a/b.ts');
    expect(
      toolCardDescription('edit', JSON.stringify({ file_path: '/a/b.ts' })),
    ).toBe('/a/b.ts');
  });

  it('renders grep with its pattern', () => {
    expect(
      toolCardDescription('grep_search', JSON.stringify({ pattern: 'foo.*' })),
    ).toBe('foo.*');
  });

  // 【補足】引数なし・JSON として壊れている・未知のツールのどれでも例外を投げず空文字を返す。
  it('returns empty without args or for unknown tools', () => {
    expect(toolCardDescription('run_shell_command')).toBe('');
    expect(toolCardDescription('run_shell_command', 'not json')).toBe('');
    expect(toolCardDescription('some_other_tool', '{}')).toBe('');
  });
});

// 【補足】カードに出す文字列の無害化（サニタイズ）。LLM やツールが返した文字列に ANSI エスケープが
// 含まれていると、ターミナルの色やカーソルを勝手に操作されてしまうため、見える文字に変換する。
describe('toolCardText (card one-liner sanitize, R1-105)', () => {
  it('collapses newlines and surrounding whitespace to single spaces', () => {
    expect(toolCardText('line one\n  line two\n')).toBe('line one line two');
  });

  it('neutralizes ANSI escapes and control bytes into inert text', () => {
    // Escapes become visible \uXXXX sequences, never live control bytes.
    // エスケープは目に見える \uXXXX 表記になり、有効な制御バイトとしては決して出力されない。
    expect(toolCardText('run\u001b[31m red\u001b[0m')).toBe(
      'run\\u001b[31m red\\u001b[0m',
    );
    expect(toolCardText('a\u0007b')).toBe('a\\u0007b');
  });
});

// 【補足】カード末尾の ` · 要約` 接尾辞。ok/error などは状態記号で既に分かるので出さず、
// 「4779 lines」のような情報のある要約だけを出す。実行中（done=false）は何も出さない。
describe('toolCardSummarySuffix (status format parity)', () => {
  it('suppresses the generic summaries the glyph already conveys', () => {
    expect(GENERIC_TOOL_SUMMARIES.has('ok')).toBe(true);
    expect(toolCardSummarySuffix(true, 'ok')).toBe('');
    expect(toolCardSummarySuffix(true, 'error')).toBe('');
    expect(toolCardSummarySuffix(true, 'skipped')).toBe('');
    expect(toolCardSummarySuffix(true, 'interrupted')).toBe('');
  });

  it('keeps informative custom summaries', () => {
    expect(toolCardSummarySuffix(true, '4779 lines')).toBe(' · 4779 lines');
  });

  it('shows nothing while the tool is still running', () => {
    expect(toolCardSummarySuffix(false, 'anything')).toBe('');
    expect(toolCardSummarySuffix(true, undefined)).toBe('');
  });
});

// 【補足】長いツール出力・説明で画面が埋め尽くされないための行数上限まわり。
// Ink の MaxSizedBox と同じ切り詰め方（何行残し、どう「隠れた行」を表示するか）になることを確認する。
describe('long-content caps (ink MaxSizedBox parity)', () => {
  it('caps an item at max(terminalHeight * 4, 100) rows', () => {
    expect(maxHistoryItemRows(24)).toBe(100);
    expect(maxHistoryItemRows(25)).toBe(100);
    expect(maxHistoryItemRows(50)).toBe(200);
  });

  it('budgets a pending card below the inline confirmation footprint', () => {
    // At 80 rows the ink-parity cap is 320 — 4x past the viewport. The
    // pending budget is bounded by the collapsed confirmation footprint, and
    // by the payload it renders expanded: a hook-forced confirmation
    // duplicates the card's description in its body, so a wide payload
    // shrinks the card or ctrl-s expansion pushes the options off screen
    // (mem0 e2e regression).
    //
    // 日本語
    // 80 行の画面では Ink 互換の上限は 320 行で、画面の 4 倍もある。確認待ちカードの予算は、
    // 折りたたみ時の確認ダイアログが占める行数と、展開表示されるペイロードの行数で制限される。
    // フックが強制する確認ではカードの説明が本文にも重複表示されるため、ペイロードが広いときは
    // カードを縮めないと、ctrl-s で展開したときに選択肢が画面外に押し出される（mem0 の E2E で発覚した回帰）。
    expect(maxHistoryItemRows(80)).toBe(320);
    // No payload: the collapsed-confirmation bound (80 - 43) is the tight one.
    // ペイロードなし: 折りたたみ確認の上限（80 - 43 = 37）が最も厳しい。
    expect(pendingCardMaxRows(80, 0, 110)).toBe(37);
    expect(pendingCardMaxRows(100, 0, 110)).toBe(57);
    // A ~3.9k-char payload wraps to ~37 confirmation rows at 110 columns; the
    // expanded bound leaves (80 - 18 - 37) * 0.7 = 17 card rows.
    // 約 3.9k 文字のペイロードは 110 列で約 37 行に折り返される。展開時の上限から
    // カードに残るのは (80 - 18 - 37) * 0.7 ≒ 17 行。
    expect(pendingCardMaxRows(80, 3900, 110)).toBe(17);
  });

  it('falls back to the settled cap on short terminals', () => {
    expect(pendingCardMaxRows(24, 3900, 110)).toBe(TOOL_CARD_DESCRIPTION_ROWS);
    // At 48 the viewport reserve and the floor are the same 5 rows, so this
    // probe also passes with the floor deleted. At 46 the inner bound is 3 and
    // only the floor lifts it, which is what this one pins.
    //
    // 日本語
    // 48 行では「画面 - 予約行」と下限（floor）がどちらも 5 行で同じなので、この確認は下限処理を
    // 消しても通ってしまう。46 行では内側の上限が 3 行になり、下限（TOOL_CARD_DESCRIPTION_ROWS = 5）
    // だけがそれを引き上げる。次の行はまさにその下限処理を固定するためのもの。
    expect(pendingCardMaxRows(48, 0, 110)).toBe(TOOL_CARD_DESCRIPTION_ROWS);
    expect(pendingCardMaxRows(46, 0, 110)).toBe(TOOL_CARD_DESCRIPTION_ROWS);
  });

  it('keeps everything when the content fits', () => {
    const lines = ['a', 'b', 'c'];
    expect(tailWindow(lines, 100)).toEqual({ visible: lines, hiddenCount: 0 });
  });

  // 【補足】上限 5 行なら、1 行を「隠れた行」表示に使うので内容は末尾 4 行、隠れたのは先頭 6 行。
  it('keeps the tail and counts the hidden head', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    const win = tailWindow(lines, 5);
    expect(win.visible).toEqual(['line 6', 'line 7', 'line 8', 'line 9']);
    expect(win.hiddenCount).toBe(6);
  });

  // 【補足】上限に 1 を渡しても最低 2 行（内容 1 行 + 隠れ表示 1 行）に丸められる。
  it('never shrinks below the ink MINIMUM_MAX_HEIGHT of 2', () => {
    const win = tailWindow(['a', 'b', 'c'], 1);
    expect(win.visible).toEqual(['c']);
    expect(win.hiddenCount).toBe(2);
  });

  it('renders the ink hidden-lines indicator', () => {
    expect(hiddenLinesLabel(1)).toBe('... first 1 line hidden ...');
    expect(hiddenLinesLabel(4779)).toBe('... first 4779 lines hidden ...');
  });

  // 【補足】ここから headWindowPhysical（先頭を残す版）。幅 102 → 折り返し列は 102 - 2 = 100。
  // 'a' × 150 は 2 物理行、'b' は 1 物理行で合計 3 行 ≤ 20 なので全部残る。
  it('keeps everything when the physical height fits', () => {
    const rows = ['a'.repeat(150), 'b'];
    expect(headWindowPhysical(rows, 102, 20)).toEqual({
      visible: rows,
      hiddenRows: 0,
    });
  });

  it('caps a single over-long logical row by its wrapped height', () => {
    const win = headWindowPhysical(['head', 'x'.repeat(5000)], 102, 20);
    expect(win.visible[0]).toBe('head');
    expect(win.visible[1]).toBe('x'.repeat(18 * 100));
    expect(win.visible).toHaveLength(2);
    // 1 + 50 physical rows total, 19 budgeted for content.
    // 物理行は合計 1 + 50 = 51 行、内容用の予算は 19 行（20 - 隠れ表示 1 行）。
    // 'head' が 1 行、長い行は残り 18 行分（18 × 100 文字）に切られ、隠れた行は 51 - 19 = 32。
    expect(win.hiddenRows).toBe(32);
  });

  it('keeps whole rows while they fit and slices the overflowing row', () => {
    const rows = Array.from(
      { length: 15 },
      (_, i) => `${i % 10}`.repeat(150), // 2 physical rows each at 100 cols （100 列で各 2 物理行）
    );
    const win = headWindowPhysical(rows, 102, 20);
    expect(win.visible).toHaveLength(10);
    expect(win.visible[9]).toBe('9'.repeat(100));
    // 30 physical rows total, 19 budgeted for content.
    // 物理行は合計 30 行、内容用の予算は 19 行。9 行分（18 物理行）は丸ごと残り、
    // 10 行目は残り 1 物理行分（100 文字）に切り詰められる。隠れた行は 30 - 19 = 11。
    expect(win.hiddenRows).toBe(11);
  });

  it('engages the cap for a wide-character row measured in display columns', () => {
    // 1200 Han characters span 2400 columns: 24 physical rows at 100 cols,
    // not the 12 rows a UTF-16 length estimate would model.
    // 漢字 1200 文字は表示幅 2400 列 → 100 列で 24 物理行になる。UTF-16 の文字数（length）で
    // 見積もると 12 行と誤算してしまい、上限が効かなくなる（それを防ぐ回帰テスト）。
    const win = headWindowPhysical(['汉'.repeat(1200)], 102, 20);
    expect(toCodePoints(win.visible[0])).toHaveLength(950);
    expect(win.hiddenRows).toBe(5);
  });

  // 【補足】'𝕏' は BMP 外の文字で、JavaScript の文字列では 2 つの UTF-16 コード単位（サロゲートペア）。
  // 途中で切ると壊れた文字（孤立サロゲート）になるため、必ずコードポイント境界で切ることを確認する。
  it('cuts a wide-character row on a code-point boundary, never mid-pair', () => {
    const win = headWindowPhysical(['𝕏'.repeat(201)], 103, 1);
    expect(win.visible[0]).toMatch(/𝕏$/);
    expect(toCodePoints(win.visible[0])).toHaveLength(101);
  });

  it('renders the ink bottom-overflow hidden-tail indicator', () => {
    expect(hiddenTailLinesLabel(1)).toBe('... last 1 line hidden ...');
    expect(hiddenTailLinesLabel(4779)).toBe('... last 4779 lines hidden ...');
  });

  // 【補足】ここから tailWindowPhysical（末尾を残す版。ダイアログ本文を展開したとき用）。
  // こちらは隠れ表示の 1 行を差し引かず、予算 = maxRows（20 行）。
  it('keeps everything when the physical height fits the tail budget', () => {
    const rows = ['a'.repeat(150), 'b'];
    expect(tailWindowPhysical(rows, 102, 20)).toEqual({
      visible: rows,
      hiddenRows: 0,
    });
  });

  it('caps a single over-long logical row by its wrapped tail', () => {
    const win = tailWindowPhysical(['head', 'x'.repeat(5000)], 102, 20);
    expect(win.visible).toEqual(['x'.repeat(20 * 100)]);
    // 1 + 50 physical rows total; the mega row's tail fills the budget.
    // 物理行は合計 1 + 50 = 51 行。巨大な行の末尾 20 行分だけで予算が埋まり、'head' は隠れる。
    expect(win.hiddenRows).toBe(31);
  });

  it('keeps the last whole rows whose height fits', () => {
    const rows = Array.from(
      { length: 15 },
      (_, i) => `${i % 10}`.repeat(150), // 2 physical rows each at 100 cols （100 列で各 2 物理行）
    );
    const win = tailWindowPhysical(rows, 102, 20);
    expect(win.visible).toHaveLength(10);
    expect(win.visible[0]).toBe('5'.repeat(150));
    expect(win.visible[9]).toBe('4'.repeat(150));
    expect(win.hiddenRows).toBe(10);
  });

  it('keeps wide-character tails within the display-column budget', () => {
    const win = tailWindowPhysical(['汉'.repeat(1200)], 102, 20);
    expect(toCodePoints(win.visible[0])).toHaveLength(1000);
    expect(win.hiddenRows).toBe(4);
  });

  // 【補足】文字数上限（MAX_RESULT_DISPLAY_CHARACTERS）を超える結果は、末尾側を残して先頭に '...' を付ける。
  it('truncates over-long results to the trailing characters', () => {
    const short = 'short output';
    expect(truncateResultDisplayChars(short)).toBe(short);
    const long = 'x'.repeat(MAX_RESULT_DISPLAY_CHARACTERS + 10);
    const truncated = truncateResultDisplayChars(long);
    expect(truncated.length).toBe(MAX_RESULT_DISPLAY_CHARACTERS + 3);
    expect(truncated.startsWith('...')).toBe(true);
  });
});

// 【補足】MCP ツールの引数 JSON のような巨大な説明で、トランスクリプト（会話履歴表示）が
// 埋め尽くされないよう、カードの説明を一定行数で打ち切る処理の検証。
describe('capToolCardDescription (transcript card flood bound)', () => {
  it('leaves a description that fits the card budget untouched', () => {
    const desc = 'Save this exact content to the bound memory?';
    expect(
      capToolCardDescription(
        desc,
        'mcp__mem0',
        110,
        TOOL_CARD_DESCRIPTION_ROWS,
      ),
    ).toEqual({ description: desc, hiddenRows: 0 });
  });

  it('keeps the head of an over-long description and counts the hidden rows', () => {
    const desc = 'x'.repeat(1000);
    const cols = 110 - STATUS_INDICATOR_WIDTH;
    const cap = capToolCardDescription(
      desc,
      'mcp__mem0',
      110,
      TOOL_CARD_DESCRIPTION_ROWS,
    );
    // The label row shares the budget: 4 description rows, the first one
    // hosting the name inline.
    // 「隠れた行」ラベルの行も予算を共有するので説明は 4 行。その 1 行目には名前（mcp__mem0 + 空白）も並ぶ。
    const rows = Math.ceil(('mcp__mem0'.length + 1 + desc.length) / cols);
    expect(cap.description).toBe('x'.repeat(4 * cols - 'mcp__mem0'.length - 1));
    expect(cap.hiddenRows).toBe(rows - 4);
    expect(cap.hiddenRows).toBeGreaterThan(0);
  });

  it('measures wide-character descriptions in display columns', () => {
    // 1000 Han characters span 2000 columns: 19 rows at 108 cols, not the
    // 10 rows a UTF-16 length estimate would model.
    // 漢字 1000 文字は表示幅 2000 列 → 108 列で 19 行。UTF-16 の文字数で見積もる 10 行ではない。
    const cap = capToolCardDescription(
      '汉'.repeat(1000),
      'mcp__mem0',
      110,
      TOOL_CARD_DESCRIPTION_ROWS,
    );
    expect(toCodePoints(cap.description)).toHaveLength(211);
    expect(cap.hiddenRows).toBe(15);
  });
});

// 【補足】各メッセージの先頭記号・色・ラベルが Ink 版と同じになることの検証。
describe('message meta (ink glyph/color parity)', () => {
  // ink's ICON table appends U+FE0E to force the text presentation; the
  // selector is invisible in source, so it must not be stripped as a typo.
  //
  // 日本語
  // Ink の ICON 表は U+FE0E（異体字セレクタ）を付けて、記号を絵文字ではなくテキスト表示に強制している。
  // このセレクタはソース上では見えないので、タイプミスと勘違いして消してはいけない。
  it('keeps the user/assistant prefixes', () => {
    expect(userMessageMeta().glyph).toBe('>');
    expect(assistantMessageMeta().glyph).toBe('◆\uFE0E');
  });

  // 【補足】thinkingMeta(collapsed, ...) の引数: 第 1 引数が折りたたみ状態、第 4 引数が
  // マウス追跡（mouseTracking）の有効/無効。折りたたみ時は ∴、展開/ライブ時は ∵ を使う。
  it('keeps the thinking collapse hint semantics', () => {
    const live = thinkingMeta(false, false);
    expect(live.icon).toBe('∵\uFE0E');
    expect(live.collapsed).toBe(false);
    const collapsed = thinkingMeta(true, false);
    expect(collapsed.icon).toBe('∴\uFE0E');
    expect(collapsed.hint).toContain('ctrl+o');
    // ink offers the click half only while the pointer is captured, so
    // ui.mouseTracking: false must drop it rather than advertise a dead click.
    // Ink はマウスを捕捉しているときだけ「クリックで展開」の案内を出す。ui.mouseTracking: false
    // のときは、効かないクリックを案内しないよう、その部分を省かなければならない。
    expect(collapsed.hint).toContain('click');
    expect(thinkingMeta(true, false, undefined, false).hint).toBe(
      '(ctrl+o to expand)',
    );
  });

  it('labels a committed thought with ink’s duration wording', () => {
    expect(thinkingMeta(true, false, 400).label).toBe('Thought briefly');
    expect(thinkingMeta(true, false, 12_000).label).toBe('Thought for 12s');
    expect(thinkingMeta(true, true, 12_000).label).toBe('Thought for 12s');
    // No duration stamped: ink falls back to the pending wording rather than
    // naming a time it never measured.
    // 所要時間が記録されていない場合、Ink は測っていない時間を表示せず、進行中の文言にフォールバックする。
    expect(thinkingMeta(true, false).label).toBe('Thinking');
  });

  it('suffixes the live label with the elapsed time', () => {
    expect(thinkingMeta(false, false).label).toBe('Thinking…');
    expect(thinkingMeta(false, false, 12_000).label).toBe('Thinking… 12s');
  });

  // 【補足】キャンセルされたツールは取り消し線で表示する。`as unknown as LiveToolItem` は
  // テストに必要なフィールドだけ持つオブジェクトを型に合わせるための二段キャスト。
  it('marks canceled tools for strikethrough', () => {
    const item = {
      kind: 'tool',
      id: 't',
      tool: 'run_shell_command',
      title: 'run_shell_command',
      output: '',
      done: true,
      success: false,
      summary: 'canceled',
    } as unknown as LiveToolItem;
    expect(toolStatusMeta(item).strikethrough).toBe(true);
  });

  it('marks the producers. two-L cancelled spelling for strikethrough too (R2-4)', () => {
    // Both real producers (event adapter tool_call_response and the client
    // tool-run) emit 'cancelled'; the CANCELED glyph must not fall through
    // to the red ERROR glyph for them.
    //
    // 日本語
    // 実際に要約を生成する 2 箇所（event-adapter の tool_call_response と client-tool-run）は
    // どちらも 'cancelled'（L が 2 つの綴り）を出す。この綴りでも CANCELED 記号になり、
    // 赤い ERROR 記号に落ちないことを確認する（綴りの違いで判定漏れしていた不具合の回帰テスト）。
    const item = {
      kind: 'tool',
      id: 't',
      tool: 'run_shell_command',
      title: 'run_shell_command',
      output: '',
      done: true,
      success: false,
      summary: 'cancelled',
    } as unknown as LiveToolItem;
    const meta = toolStatusMeta(item);
    expect(meta.strikethrough).toBe(true);
    expect(meta.glyph).toBe(TOOL_STATUS.CANCELED);
    expect(meta.color).not.toBe(C.red);
  });

  it("shows an approved call that has not started with ink's pending glyph", () => {
    // The scheduler holds an approved call in 'scheduled' while a sibling
    // still awaits its own approval; ink draws that as pending, not running.
    //
    // 日本語
    // 同時に要求された別のツール呼び出しがまだ承認待ちの間、スケジューラーは承認済みの呼び出しを
    // 'scheduled' 状態で待たせる。Ink はこれを「実行中」ではなく「保留中（pending）」として描く。
    // 【補足】queued: true なら PENDING 記号、false に戻すと EXECUTING 記号になることを確認している。
    const item = {
      kind: 'tool',
      id: 't',
      tool: 'run_shell_command',
      title: 'Shell touch a',
      output: '',
      done: false,
      confirm: 'approved',
      queued: true,
    } as unknown as LiveToolItem;
    const queued = toolStatusMeta(item);
    expect(queued.glyph).toBe(TOOL_STATUS.PENDING);
    expect(queued.color).toBe(C.green);
    expect(toolStatusMeta({ ...item, queued: false }).glyph).toBe(
      TOOL_STATUS.EXECUTING,
    );
  });
});

// 【補足】色付きトークン列を表示幅で切り詰める（Ink の wrap="truncate" と同じ）。
// 省略記号（…）は付けず、全角文字は半分で切らない。
describe('truncateTokenLine (ink wrap="truncate" parity)', () => {
  it('keeps tokens that fit the width budget unchanged', () => {
    const line = [ansiToken('ab'), ansiToken('cd')];
    expect(truncateTokenLine(line, 10)).toEqual(line);
  });

  it('hard-truncates mid-token with no ellipsis', () => {
    const line = [ansiToken('abcdef', 'red'), ansiToken('gh')];
    const out = truncateTokenLine(line, 4);
    expect(out).toEqual([{ ...ansiToken('abcd', 'red') }]);
  });

  it('stops at the first token that exceeds the budget', () => {
    const line = [ansiToken('ab'), ansiToken('cdef'), ansiToken('gh')];
    expect(truncateTokenLine(line, 4)).toEqual([
      ansiToken('ab'),
      ansiToken('cd'),
    ]);
  });

  it('returns an empty line for non-positive budgets', () => {
    expect(truncateTokenLine([ansiToken('ab')], 0)).toEqual([]);
    expect(truncateTokenLine([ansiToken('ab')], -1)).toEqual([]);
  });

  // 【補足】幅 4 に '你你你'（幅 6）を入れると '你你'（幅 4）。幅 5 でも 3 文字目の半分は出さない。
  it('never splits a wide glyph in half', () => {
    const line = [ansiToken('你你你')];
    const out = truncateTokenLine(line, 4);
    expect(out).toEqual([ansiToken('你你')]);
  });
});
