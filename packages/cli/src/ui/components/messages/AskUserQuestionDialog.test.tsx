/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM が ask_user_question ツールでユーザーに選択式の質問をしたときに
// 表示される確認ダイアログ（AskUserQuestionDialog.tsx）のテスト。
// - computeHeaderCap(): 複数質問のタブ行で、各見出し（header）を何セルまで表示するかを決める純粋関数
// - 描画: 質問文・選択肢・「Type something...」（自由入力）・ヘルプ文・タブ・チェックボックス
// - 単一選択/複数選択/複数質問のキー操作と、onConfirm に渡る結果（ToolConfirmationOutcome と answers）
// - isFocused=false のときキー入力に反応しないこと
// onConfirm は core 側のツール実行フローへ回答を返すコールバックで、ProceedOnce なら回答付きで続行、
// Cancel ならツール呼び出しが取り消される。
// キー入力は ink-testing-library の stdin.write() に生の端末シーケンスを書き込んで再現している。
import { describe, it, expect, vi } from 'vitest';
import {
  AskUserQuestionDialog,
  computeHeaderCap,
} from './AskUserQuestionDialog.js';
import type { ToolAskUserQuestionConfirmationDetails } from '@qwen-code/qwen-code-core';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core';
import { renderWithProviders } from '../../../test-utils/render.js';
import stripAnsi from 'strip-ansi';

// 【補足】Ink はキー入力や再描画を非同期に処理するため、入力後に少し待ってから検証するヘルパー群。
// - wait: 指定ミリ秒待つ
// - writeText: 文字列を入力して待つ
// - clean: ANSI エスケープ（色などの制御文字）を除去して文字列比較しやすくする
const wait = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
const writeText = async (
  stdin: { write: (input: string) => unknown },
  text: string,
) => {
  stdin.write(text);
  await wait();
};
const clean = (value: string | undefined) => stripAnsi(value ?? '');
// 【補足】predicate（中で expect を呼ぶ関数）が例外を投げなくなるまで interval ごとに再試行する。
// 固定時間の wait だけでは CI の負荷次第で描画が間に合わず不安定（flaky）になるため、
// 「条件が満たされるまで待つ」方式にしている。timeout を超えたら最後の失敗をそのまま投げる。
const waitForFrame = async (
  predicate: () => void,
  options: { timeout?: number; interval?: number } = {},
) => {
  const { timeout = 3000, interval = 10 } = options;
  const start = Date.now();
  let lastError: unknown;

  while (Date.now() - start < timeout) {
    try {
      predicate();
      return;
    } catch (error) {
      lastError = error;
    }
    await wait(interval);
  }

  if (lastError) {
    throw lastError;
  }
  throw new Error('waitForFrame timed out');
};

// 【補足】テスト用の質問 1 件を作るファクトリ。3 つの選択肢（Red/Blue/Green）を持つ単一選択の質問。
// `ToolAskUserQuestionConfirmationDetails['questions'][0]` は「questions 配列の要素の型」を
// 取り出すインデックスアクセス型（Java にはない TypeScript の型演算）。
const createSingleQuestion = (
  overrides: Partial<
    ToolAskUserQuestionConfirmationDetails['questions'][0]
  > = {},
): ToolAskUserQuestionConfirmationDetails['questions'][0] => ({
  question: 'What is your favorite color?',
  header: 'Color',
  options: [
    { label: 'Red', description: 'A warm color' },
    { label: 'Blue', description: 'A cool color' },
    { label: 'Green', description: '' },
  ],
  multiSelect: false,
  ...overrides,
});

// 【補足】ダイアログに渡す確認詳細（core のツールが作るオブジェクト）を作るファクトリ。既定は質問 1 件。
const createConfirmationDetails = (
  overrides: Partial<ToolAskUserQuestionConfirmationDetails> = {},
): ToolAskUserQuestionConfirmationDetails => ({
  type: 'ask_user_question',
  title: 'Question',
  questions: [createSingleQuestion()],
  onConfirm: vi.fn(),
  ...overrides,
});

// 【補足】computeHeaderCap(widths, available) は、各見出しの自然な表示幅 widths を
// 合計 available セル以内に収めるための「1 見出しあたりの上限幅（cap）」を返す。
// 「water-filling（水を注ぐように短いものから満たす）」方式で、短い見出しの余り幅を長い見出しに回す。
// 例: widths=[2, 19], available=30 → 2 + 19 = 21 ≤ 30 なので切り詰め不要（NO_CLIP）。
// 切り詰めが不要なときは Number.MAX_SAFE_INTEGER（実質無制限）を返す。
describe('computeHeaderCap', () => {
  const NO_CLIP = Number.MAX_SAFE_INTEGER;

  it('does not clip when every header fits at its natural width', () => {
    expect(computeHeaderCap([5, 8, 3], 100)).toBe(NO_CLIP);
  });

  it("reclaims a short header's slack so a longer one stays full", () => {
    // An equal split of 30 across two headers would cap at 15 and clip the
    // 19-wide header; water-filling gives the short header only 2 and lets the
    // long one keep all 19.
    // 30 を 2 つの見出しで均等に分けると上限 15 になり、幅 19 の見出しが切られてしまう。
    // water-filling なら短い見出しには 2 だけ与え、長い見出しは 19 すべてを保てる。
    expect(computeHeaderCap([2, 19], 30)).toBe(NO_CLIP);
  });

  it('clips so that the clipped headers fit the available width', () => {
    const widths = [20, 18, 22];
    const cap = computeHeaderCap(widths, 30);
    const used = widths.reduce((sum, w) => sum + Math.min(w, cap), 0);
    expect(cap).toBeLessThan(Math.max(...widths));
    expect(used).toBeLessThanOrEqual(30);
  });

  // 【補足】cap が「収まる範囲で最大」であること（必要以上に削っていないこと）を、
  // cap+1 にすると予算を超えることで確認する。
  it('is maximal — one more cell of cap would overflow the budget', () => {
    const widths = [20, 18, 22];
    const available = 30;
    const cap = computeHeaderCap(widths, available);
    const usedAt = (c: number) =>
      widths.reduce((sum, w) => sum + Math.min(w, c), 0);
    expect(usedAt(cap)).toBeLessThanOrEqual(available);
    expect(usedAt(cap + 1)).toBeGreaterThan(available);
  });

  it('does not clip an empty or all-zero header set', () => {
    expect(computeHeaderCap([], 0)).toBe(NO_CLIP);
    expect(computeHeaderCap([0, 0], 0)).toBe(NO_CLIP);
  });

  it('gives a one-cell budget to the only header that needs clipping', () => {
    expect(computeHeaderCap([0, 100], 1)).toBe(1);
  });

  // 【補足】幅が 0 や負数（極端に狭い端末）でも負の cap を返さない防御的な挙動の確認。
  it('never returns a negative cap when there is no room', () => {
    expect(computeHeaderCap([10, 10], 0)).toBe(0);
    expect(computeHeaderCap([10, 10], -5)).toBe(0);
  });
});

describe('<AskUserQuestionDialog />', () => {
  describe('rendering', () => {
    it('renders single question with options', () => {
      const details = createConfirmationDetails();
      const onConfirm = vi.fn();

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );

      const output = lastFrame();
      expect(output).toContain('What is your favorite color?');
      expect(output).toContain('Red');
      expect(output).toContain('Blue');
      expect(output).toContain('Green');
      expect(output).toContain('A warm color');
      expect(output).toContain('A cool color');
    });

    it('renders header for single question', () => {
      const details = createConfirmationDetails();
      const onConfirm = vi.fn();

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );

      expect(lastFrame()).toContain('Color');
    });

    it('renders "Type something..." custom input option', () => {
      const details = createConfirmationDetails();
      const onConfirm = vi.fn();

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );

      expect(lastFrame()).toContain('Type something...');
    });

    // 【補足】質問が 1 件だけならタブは不要なので「Switch tabs」の案内は出ない。
    it('renders help text for single select', () => {
      const details = createConfirmationDetails();
      const onConfirm = vi.fn();

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );

      expect(lastFrame()).toContain('Enter: Select');
      expect(lastFrame()).toContain('Esc: Cancel');
      expect(lastFrame()).not.toContain('Switch tabs');
    });

    // 【補足】質問が複数あると、各質問の header がタブとして並び、最後に回答確定用の Submit タブが付く。
    it('renders tabs for multiple questions', () => {
      const details = createConfirmationDetails({
        questions: [
          createSingleQuestion({ header: 'Q1' }),
          createSingleQuestion({
            header: 'Q2',
            question: 'Second question?',
          }),
        ],
      });
      const onConfirm = vi.fn();

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );

      const output = lastFrame();
      expect(output).toContain('Q1');
      expect(output).toContain('Q2');
      expect(output).toContain('Submit');
      expect(output).toContain('Switch tabs');
    });

    it('renders an over-length header in full for a single question', () => {
      // Regression: a header longer than the old 12-char cap (e.g.
      // "Target config", 13 chars) must render. For a single question the
      // header is on its own line, so it is shown in full — not truncated.
      // 回帰テスト: 以前の 12 文字上限より長い見出し（例: 13 文字の "Target config"）も表示されること。
      // 質問が 1 件なら見出しは独立した行に出るので、切り詰めずに全文表示する。
      const details = createConfirmationDetails({
        questions: [createSingleQuestion({ header: 'Target config' })],
      });
      const onConfirm = vi.fn();

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );

      expect(lastFrame()).toContain('Target config');
    });

    it('shows an over-length header in full when the tab row has room', () => {
      // The 12-char limit is only guidance. In a normal-width terminal the tab
      // row has ample space, so an over-length header (e.g. "Target config",
      // 13 chars) is shown in full rather than clipped.
      // 12 文字制限はあくまで目安（LLM 向けのガイド）。通常幅の端末ならタブ行に十分な余裕があるので、
      // 長い見出し（例: 13 文字の "Target config"）も切り詰めずに全文表示する。
      const details = createConfirmationDetails({
        questions: [
          createSingleQuestion({ header: 'Target config' }),
          createSingleQuestion({
            header: 'Q2',
            question: 'Second question?',
          }),
        ],
      });

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={100}
          onConfirm={vi.fn()}
        />,
      );

      const output = lastFrame();
      expect(output).toContain('Target config');
      expect(output).not.toContain('Target conf…');
    });

    it('clips an over-length header and keeps the row within width when space is tight', () => {
      // In a narrow terminal the headers cannot all fit, so an over-length
      // header is truncated with an ellipsis and the row stays within width.
      // 狭い端末では見出しがすべては収まらないので、長い見出しは省略記号（…）付きで切り詰められ、
      // 行全体が幅内に収まる。
      const details = createConfirmationDetails({
        questions: [
          createSingleQuestion({ header: 'Target config' }),
          createSingleQuestion({
            header: 'Q2',
            question: 'Second question?',
          }),
        ],
      });

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={28}
          onConfirm={vi.fn()}
        />,
      );

      const output = lastFrame();
      expect(output).not.toContain('Target config'); // clipped （切り詰められている）
      expect(output).toContain('…');
    });

    it('clips a wide CJK header width-aware when space is tight', () => {
      // CJK characters occupy two cells each; the width-aware clip must bound
      // them correctly rather than by character count.
      // CJK（中日韓）文字は 1 文字で 2 セル分の幅を取る。表示幅を考慮した切り詰めは、
      // 文字数ではなくセル幅で正しく上限を判定しなければならない。
      const details = createConfirmationDetails({
        questions: [
          createSingleQuestion({ header: '目标配置参数设置' }),
          createSingleQuestion({
            header: 'Q2',
            question: 'Second question?',
          }),
        ],
      });

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={28}
          onConfirm={vi.fn()}
        />,
      );

      const output = lastFrame();
      expect(output).not.toContain('目标配置参数设置'); // clipped （切り詰められている）
      expect(output).toContain('…');
    });

    it('keeps a long header full when a short neighbor leaves room', () => {
      // Water-filling reclaims a short header's unused width for a longer one:
      // an equal split would clip "Configuration Params" to half the row, but
      // since "Q1" needs almost nothing, the long header stays full.
      // water-filling は短い見出しが使わない幅を長い見出しに回す。均等割りだと
      // "Configuration Params" は行の半分に切られるが、"Q1" はほとんど幅を使わないので
      // 長い見出しは全文表示のままになる。
      const details = createConfirmationDetails({
        questions: [
          createSingleQuestion({ header: 'Q1' }),
          createSingleQuestion({
            header: 'Configuration Params',
            question: 'Second question?',
          }),
        ],
      });

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={50}
          onConfirm={vi.fn()}
        />,
      );

      expect(lastFrame()).toContain('Configuration Params');
    });

    it('clips every header when four long tabs must share a tight row', () => {
      // Overflow protection for the worst case: the maximum number of tabs, each
      // with an over-length header, forces all of them to be clipped so the row
      // still fits.
      // 最悪ケースでのはみ出し防止: タブ数が最大（4 つ）で、どれも見出しが長い場合、
      // 全見出しを切り詰めることで行が幅内に収まることを確認する。
      const availableWidth = 40;
      const details = createConfirmationDetails({
        questions: [
          createSingleQuestion({ header: 'Target config' }),
          createSingleQuestion({ header: 'Primary metric', question: 'Q2?' }),
          createSingleQuestion({ header: 'Output format', question: 'Q3?' }),
          createSingleQuestion({ header: 'Retry policy', question: 'Q4?' }),
        ],
      });

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={availableWidth}
          onConfirm={vi.fn()}
        />,
      );

      const output = lastFrame();
      expect(output).not.toContain('Target config');
      expect(output).not.toContain('Primary metric');
      expect(output).not.toContain('Output format');
      expect(output).not.toContain('Retry policy');
      expect(output).toContain('…');

      // The rendered tab row must actually fit availableWidth. This pins the
      // dialog's rowOverhead accounting to the JSX it mirrors — if the render
      // structure changes without the accounting, this fails. (All-ASCII
      // headers plus one-cell '▸'/'…', so string length equals display width.)
      // 描画されたタブ行が実際に availableWidth に収まっていなければならない。これにより、
      // ダイアログ内の rowOverhead（区切りや記号などの固定幅）の計算が実際の JSX と一致していることを
      // 固定する。描画構造だけ変えて計算を直し忘れると、このテストが失敗する。
      // （見出しはすべて ASCII、'▸'/'…' も 1 セル幅なので、文字列長 = 表示幅とみなせる。）
      const tabRow = clean(output)
        .split('\n')
        .find((line) => line.includes('Submit'));
      expect(tabRow).toBeDefined();
      expect(tabRow!.trimEnd().length).toBeLessThanOrEqual(availableWidth);
    });

    // 【補足】multiSelect: true の質問は各選択肢に [ ] チェックボックスが付き、Space で切り替え、
    // Enter で確定する操作説明が出る。
    it('renders multi-select with checkboxes', () => {
      const details = createConfirmationDetails({
        questions: [createSingleQuestion({ multiSelect: true })],
      });
      const onConfirm = vi.fn();

      const { lastFrame } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );

      const output = lastFrame();
      expect(output).toContain('[ ]');
      expect(output).toContain('Space: Toggle');
      expect(output).toContain('Enter: Confirm');
    });
  });

  describe('single-select interaction', () => {
    it('selects an option with Enter and submits immediately for single question', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Press Enter to select the first option (Red)
      // Enter を押して最初の選択肢（Red）を選ぶ
      // 【補足】'\r' は Enter キーの入力。質問が 1 件の単一選択なら、選んだ時点で即送信される。
      // answers は「質問のインデックス → 回答文字列」のマップ。
      stdin.write('\r');
      await wait();

      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { 0: 'Red' } },
      );
      unmount();
    });
    it('auto-submits when pressing a number key for a predefined option', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Press '2' to select the second option (Blue) — should auto-submit
      // '2' を押して 2 番目の選択肢（Blue）を選ぶ — 自動送信されるはず
      stdin.write('2');
      await wait();

      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { 0: 'Blue' } },
      );
      unmount();
    });

    // 【補足】'\u001B[200~' 〜 '\u001B[201~' はブラケットペースト（bracketed paste）の開始/終了マーカー。
    // 「2x」を貼り付けたとき、先頭の '2' を番号キーと誤認して Blue を自動送信してはいけない。
    it('does not auto-submit pasted numeric prefixes as option numbers', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      stdin.write('\u001B[200~2x\u001B[201~');
      await wait();

      expect(onConfirm).not.toHaveBeenCalled();
      unmount();
    });

    it('does not auto-submit when pressing number key for "Other" custom input', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Press '4' to select the "Other" option (index 3, after 3 predefined options)
      // '4' を押して「その他（Other）」を選ぶ（定義済み 3 選択肢の後ろ、インデックス 3）
      stdin.write('4');
      await wait();

      // Should NOT auto-submit — just highlight "Other" for text input
      // 自動送信してはいけない — 自由入力のために「Other」をハイライトするだけ
      expect(onConfirm).not.toHaveBeenCalled();
      unmount();
    });

    it('cancels with Escape', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      stdin.write('\u001B'); // Escape （Esc キー）
      await wait();

      expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      unmount();
    });

    // 【補足】自由入力欄にフォーカスがないときは、vi 風の j/k でカーソルが上下に動くことを確認する。
    it('navigates with selection shortcuts when custom input is not focused', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      expect(clean(lastFrame())).toContain('❯ 1. Red');

      stdin.write('j');
      await wait();
      expect(clean(lastFrame())).toContain('❯ 2. Blue');

      stdin.write('k');
      await wait();
      expect(clean(lastFrame())).toContain('❯ 1. Red');

      unmount();
    });

    it('navigates with Ctrl+N/P when custom input is not focused', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      expect(clean(lastFrame())).toContain('❯ 1. Red');

      stdin.write('\u000E'); // Ctrl+N （次へ）
      await wait();
      expect(clean(lastFrame())).toContain('❯ 2. Blue');

      stdin.write('\u0010'); // Ctrl+P （前へ）
      await wait();
      expect(clean(lastFrame())).toContain('❯ 1. Red');

      unmount();
    });

    // 【補足】自由入力欄にフォーカスがあるときは j/k は「文字」として入力される必要がある（移動に
    // 横取りされると j や k を含む回答が打てない）。一方 Ctrl+P/N は入力中でも選択肢移動として効く。
    it('keeps bare k/j in custom input while Ctrl+P/N still navigates options', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      stdin.write('4'); // Select "Other" custom input （「Other」の自由入力を選ぶ）
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('❯ 4.');
      });
      await wait();

      stdin.write('j');
      await waitForFrame(() => {
        const frame = clean(lastFrame());
        expect(frame).toContain('❯ 4.');
        expect(frame).toContain('j');
      });

      stdin.write('k');
      await waitForFrame(() => {
        const frame = clean(lastFrame());
        expect(frame).toContain('❯ 4.');
        expect(frame).toContain('jk');
      });

      stdin.write('\u0010'); // Ctrl+P （前へ）
      await wait();
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('❯ 3. Green');
      });

      stdin.write('\u000E'); // Ctrl+N （次へ）
      await wait();
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('❯ 4.');
      });

      unmount();
    });
  });

  describe('multi-select interaction', () => {
    it('does not auto-submit when pressing number key in multi-select mode', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails({
        questions: [createSingleQuestion({ multiSelect: true })],
      });

      const { stdin, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Press '2' — should only move highlight, not submit
      // '2' を押す — ハイライトが移動するだけで送信はしない
      // 【補足】複数選択では 1 つ選んでも回答が確定しないため、番号キーは移動のみ。
      stdin.write('2');
      await wait();

      expect(onConfirm).not.toHaveBeenCalled();
      unmount();
    });

    it('toggles options with Space', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails({
        questions: [createSingleQuestion({ multiSelect: true })],
      });

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Space to toggle first option
      // Space で最初の選択肢を切り替える
      stdin.write(' ');
      await wait();

      // Should show checked state
      // チェック済みの表示になるはず
      expect(lastFrame()).toContain('[✓]');
      unmount();
    });

    it('auto-selects custom input and submits on Enter after typing', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails({
        questions: [createSingleQuestion({ multiSelect: true })],
      });

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Navigate to "Type something..." option (index 3, after 3 predefined options)
      // 「Type something...」の選択肢へ移動する（定義済み 3 選択肢の後ろ、インデックス 3）
      stdin.write('4');
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('❯ [ ] 4.');
      });
      await wait();

      // Type custom text
      // 自由入力のテキストを打つ
      await writeText(stdin, 'My custom answer');
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('My custom answer');
      });

      // Press Enter — should auto-select and submit
      // Enter を押す — 自由入力が自動でチェックされて送信されるはず
      stdin.write('\r');
      await wait();

      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { 0: 'My custom answer' } },
      );
      unmount();
    }, 10000); // 【補足】第 3 引数はこのテストのタイムアウト（ミリ秒）。待機が多いので既定より延ばしている。

    it('does not submit when Enter pressed on empty custom input', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails({
        questions: [createSingleQuestion({ multiSelect: true })],
      });

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Navigate to "Type something..." option
      // 「Type something...」の選択肢へ移動する
      stdin.write('4');
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('❯ [ ] 4.');
      });
      await wait();

      // Press Enter without typing anything — should NOT submit
      // 何も入力せずに Enter — 送信してはいけない（空の回答を防ぐ）
      stdin.write('\r');
      await wait();

      expect(onConfirm).not.toHaveBeenCalled();
      unmount();
    }, 10000);

    it('submits predefined options together with custom input', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails({
        questions: [createSingleQuestion({ multiSelect: true })],
      });

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Space to toggle first option (Red)
      // Space で最初の選択肢（Red）をチェックする
      stdin.write(' ');
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('[✓] 1. Red');
      });

      // Navigate to "Type something..." option
      // 「Type something...」の選択肢へ移動する
      stdin.write('4');
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('❯ [ ] 4.');
      });
      await wait();

      // Type custom text
      // 自由入力のテキストを打つ
      await writeText(stdin, 'Purple');
      await waitForFrame(() => {
        expect(clean(lastFrame())).toContain('Purple');
      });

      // Press Enter — should submit both Red and Purple
      // Enter を押す — Red と Purple の両方が送信されるはず
      // 【補足】複数選択の回答は 1 つの文字列に連結されるため、stringContaining で部分一致を確認している。
      stdin.write('\r');
      await wait();

      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { 0: expect.stringContaining('Red') } },
      );
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { 0: expect.stringContaining('Purple') } },
      );
      unmount();
    }, 10000);
  });

  describe('multiple questions', () => {
    // 【補足】it.skipIf(条件) は条件が true の環境でテストをスキップする。Windows では
    // 矢印キーの入力シーケンスの扱いが不安定なため除外している【推測】。
    it.skipIf(process.platform === 'win32')(
      'does not auto-submit when pressing number key on Submit tab',
      async () => {
        const onConfirm = vi.fn();
        const details = createConfirmationDetails({
          questions: [
            createSingleQuestion({ header: 'Q1' }),
            createSingleQuestion({ header: 'Q2' }),
          ],
        });

        const { stdin, unmount } = renderWithProviders(
          <AskUserQuestionDialog
            confirmationDetails={details}
            availableWidth={80}
            onConfirm={onConfirm}
          />,
        );
        await wait();

        // Navigate to Submit tab
        // Submit タブへ移動する（'\u001B[C' は右矢印キー。Q1 → Q2 → Submit）
        stdin.write('\u001B[C'); // Right （右矢印キー）
        await wait();
        stdin.write('\u001B[C'); // Right （右矢印キー）
        await wait();

        // Press '1' on Submit tab — should only highlight, not submit
        // Submit タブで '1' を押す — ハイライトするだけで送信はしない
        stdin.write('1');
        await wait();

        expect(onConfirm).not.toHaveBeenCalled();
        unmount();
      },
    );

    // TODO(#4036): Ink 7's input throttle merges or drops consecutive arrow
    // keys when run through `ink-testing-library`. The two right-arrow presses
    // below land on Q2 instead of the Submit tab, so the assertion never sees
    // "(not answered)". Re-enable once upstream `ink-testing-library` ships
    // an ink-7-compatible release that flushes input deterministically.
    // TODO(#4036): `ink-testing-library` 経由で動かすと、Ink 7 の入力スロットリング（間引き）により
    // 連続した矢印キーがまとめられたり落とされたりする。下の 2 回の右矢印が Submit タブではなく
    // Q2 で止まるため、"(not answered)" を検証できない。上流の `ink-testing-library` が
    // 入力を確定的に反映する Ink 7 対応版を出したら再有効化する。
    it.skip('shows unanswered questions as (not answered) in Submit tab', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails({
        questions: [
          createSingleQuestion({ header: 'Q1' }),
          createSingleQuestion({ header: 'Q2' }),
        ],
      });

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      // Navigate directly to submit tab without answering anything
      // 何も回答せずに Submit タブへ直接移動する
      stdin.write('\u001B[C'); // Right （右矢印キー）
      await wait();
      stdin.write('\u001B[C'); // Right （右矢印キー）
      await wait();

      expect(lastFrame()).toContain('(not answered)');
      unmount();
    });
  });

  describe('focus behavior', () => {
    // 【補足】画面に複数のダイアログ/入力欄があるとき、フォーカスのないダイアログがキーを奪わないことを確認する。
    it('does not respond to keys when isFocused is false', async () => {
      const onConfirm = vi.fn();
      const details = createConfirmationDetails();

      const { stdin, unmount } = renderWithProviders(
        <AskUserQuestionDialog
          confirmationDetails={details}
          availableWidth={80}
          isFocused={false}
          onConfirm={onConfirm}
        />,
      );
      await wait();

      stdin.write('\r'); // Enter （Enter キー）
      await wait();
      stdin.write('\u001B'); // Escape （Esc キー）
      await wait();

      expect(onConfirm).not.toHaveBeenCalled();
      unmount();
    });
  });
});
