/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MarkdownDisplay.tsx の <MarkdownDisplay />（LLM の応答 Markdown を
// ターミナル向けに整形表示する Ink コンポーネント）の単体テスト。見出し・リスト・コードブロック・表・
// 数式・Mermaid 図・タスクリスト・引用などの描画をスナップショットや部分文字列で検証する。
// 特に重要なのはストリーミング中（isPending=true）の振る舞いで、
//   1. 端末の高さ（availableTerminalHeight）を超える部分を切り詰めて画面のちらつき・再描画の暴走を防ぐ
//   2. 書きかけの表の行やヘッダーを「保留（hold back）」して、生の `| a | b |` が一瞬表示される点滅を防ぐ
//   3. 書きかけのコードフェンス・数式ブロック内の `|` 行は表と誤認せずそのまま表示する
// といった細かな表示制御を多数のケースで固定している。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import stripAnsi from 'strip-ansi';
import {
  MarkdownDisplay,
  countMarkdownSourceBlocks,
} from './MarkdownDisplay.js';
import { LoadedSettings } from '../../config/settings.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { renderMermaidVisual } from './mermaidVisualRenderer.js';
import { RenderModeProvider } from '../contexts/RenderModeContext.js';
import { getScreenBuffer } from '../selection/screen-buffer.js';
import { getSelectedText } from '../selection/selection-text.js';
import { splitFencedMarkdown } from './markdown-utilities.js';

// 【補足】描画済み画面のバッファ全体をマウス選択した場合にコピーされるテキストを返すヘルパー。
// 表の罫線やリスト記号などがコピー結果にどう含まれるかを検証するために使う。
function copiedFrame(stdout: NodeJS.WriteStream): string {
  const frame = getScreenBuffer(stdout)!.frame!;
  return getSelectedText(frame, {
    sx: 0,
    sy: 0,
    ex: frame.width - 1,
    ey: frame.height - 1,
  });
}

describe('<MarkdownDisplay />', () => {
  // 【補足】全テスト共通の既定 props: 確定済み（isPending=false）、幅 80 桁、高さ 40 行。
  const baseProps = {
    isPending: false,
    contentWidth: 80,
    availableTerminalHeight: 40,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders nothing for empty text', () => {
    const { lastFrame } = renderWithProviders(
      <MarkdownDisplay {...baseProps} text="" />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  it('renders a simple paragraph', () => {
    const text = 'Hello, world.';
    const { lastFrame } = renderWithProviders(
      <MarkdownDisplay {...baseProps} text={text} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】Windows（CRLF: \r\n）と Unix（LF: \n）の両方の改行コードで同じテスト群を実行する。
  // describe.each の '$name' は各要素の name プロパティでテスト名を埋める vitest の書式。
  const lineEndings = [
    { name: 'Windows', eol: '\r\n' },
    { name: 'Unix', eol: '\n' },
  ];

  describe.each(lineEndings)('with $name line endings', ({ eol }) => {
    it('renders headers with correct levels', () => {
      const text = `
# Header 1
## Header 2
### Header 3
#### Header 4
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders a fenced code block with a language', () => {
      const text = '```javascript\nconst x = 1;\nconsole.log(x);\n```'.replace(
        /\n/g,
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders a fenced code block without a language', () => {
      const text = '```\nplain text\n```'.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('continues gutter numbering for a fence carrying the start-line directive', () => {
      // A tail produced by splitFencedMarkdown after 16 lines were committed.
      // 16 行がすでに確定（コミット）された後に splitFencedMarkdown が作った残り部分（tail）。
      // 【補足】ストリーミング中は長いコードブロックを途中で分割して確定済み領域へ送るため、
      // 後半のフェンスには 'qwen-code:start-line=17' という内部指示が付き、行番号を続きから振れるようにする。
      const text =
        '```javascript qwen-code:start-line=17\nconst a = 1;\nconst b = 2;\n```'.replace(
          /\n/g,
          eol,
        );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const frame = lastFrame() ?? '';
      // Gutter continues at 17/18 instead of restarting at 1/2.
      // 行番号（ガター）は 1/2 からやり直さず 17/18 から続く。
      expect(frame).toContain('17');
      expect(frame).toContain('18');
      // The internal directive lives on the (unrendered) fence line, so it must
      // never surface on screen.
      // 内部指示は（描画されない）フェンス行にあるので、画面に決して現れてはならない。
      expect(frame).not.toContain('qwen-code');
    });

    // 【補足】以下 3 つは「偽のフェンス」のケース。```text ブロックの中にある '```not-a-close' のように
    // 後ろに文字が続く行はフェンスの終わりではない（CommonMark の規則）。これを閉じフェンスと誤認すると、
    // コードブロック内の $$ や mermaid を本物のブロックとして数えてしまい、/copy の番号がずれる。
    it('keeps the LaTeX source hint on the visible block after a false fence', () => {
      const text = [
        '```text',
        '```not-a-close',
        '$$',
        'hidden',
        '$$',
        '$hidden_inline$',
        '```',
        '$$',
        'visible',
        '$$',
        '$visible_inline$',
      ].join(eol);
      expect(countMarkdownSourceBlocks(text).mathBlockCount).toBe(1);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = stripAnsi(lastFrame() ?? '');
      expect(output).toMatch(
        /LaTeX block · source: \/copy latex 1\n[^\n]*visible/,
      );
      expect(output).not.toContain('/copy latex 2');
    });

    it('keeps the Mermaid source hint on the visible block after a false fence', () => {
      const text = [
        '````text',
        '````not-a-close',
        '```mermaid',
        'flowchart LR',
        '  H[Hidden] --> X[Target]',
        '```',
        '````',
        '```mermaid',
        'flowchart LR',
        '  V[Visible] --> Y[Target]',
        '```',
      ].join(eol);
      expect(
        countMarkdownSourceBlocks(text).codeBlockLanguageCounts.get('mermaid'),
      ).toBe(1);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = stripAnsi(lastFrame() ?? '');
      expect(output).toContain('source: /copy mermaid 1');
      const diagram = output.slice(output.indexOf('Mermaid flowchart'));
      expect(diagram).toContain('Visible');
      expect(diagram).not.toContain('Hidden');
    });

    it('keeps pending pipe content inside code after a false fence', () => {
      const text = ['```md', '```not-a-close', '| A | B |'].join(eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      expect(stripAnsi(lastFrame() ?? '')).toContain('| A | B |');
    });

    it('handles unclosed (pending) code blocks', () => {
      const text = '```typescript\nlet y = 2;'.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    // 【補足】外側と内側でフェンスの種類（``` と ~~~）や長さ、後続文字が異なる場合、内側の行は
    // 外側のブロックを閉じない。全体を描画したとき・ストリーミング分割後の後半だけを描画したとき・
    // 確定済み/ストリーミング中のそれぞれで、内側の行がコードとして扱われ 3 行目に表示されることを確認する。
    it.each([
      ['~~~', '```'],
      ['```', '~~~'],
      ['```', '```not-a-close'],
      ['~~~', '~~~~ still-code'],
      ['```', '```\u00a0'],
    ])(
      'renders %s code across an inner %s line after a streaming split',
      (outer, inner) => {
        const text =
          `${outer}md\nHere:\n${inner}\nstill inside\n${outer}\nAfter.`.replace(
            /\n/g,
            eol,
          );
        const { after } = splitFencedMarkdown(text, text.indexOf('still'));
        for (const renderedText of [text, after]) {
          for (const isPending of [false, true]) {
            const { lastFrame, unmount } = renderWithProviders(
              <MarkdownDisplay
                {...baseProps}
                text={renderedText}
                isPending={isPending}
              />,
            );
            const frame = stripAnsi(lastFrame() ?? '');
            expect(frame).toMatch(/3\s+still inside/);
            expect(frame).toContain('After.');
            expect(frame).not.toContain('qwen-code');
            unmount();
          }
        }
      },
    );

    it('clips a long pending message to availableTerminalHeight', () => {
      // A long streaming message must NOT render all its lines: the live
      // (non-<Static>) frame would exceed the terminal height and ink would
      // clearTerminal + re-stream the whole transcript on every token (the
      // top→bottom "scroll replay" seen on tab-switch in multiplexers). The
      // pending markdown is clipped to availableTerminalHeight.
      //
      // 日本語
      // 長いストリーミング中のメッセージは全行を描画してはならない。動的な（<Static> でない）フレームが
      // 端末の高さを超えると、Ink はトークンが届くたびに clearTerminal して会話全体を再出力してしまう
      // （ターミナルマルチプレクサーでタブを切り替えたときに見える、上から下への「スクロール再生」）。
      // ストリーミング中の Markdown は availableTerminalHeight に収まるよう切り詰める。
      const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join(
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={10}
        />,
      );
      const output = lastFrame() ?? '';
      // Clipped to budget: head lines present, tail dropped. No "generating more"
      // cue — incremental scrollback commit (PR #6170) streams content in
      // real-time, so clipped content is "still streaming" not "delayed output".
      // 予算内に切り詰める: 先頭の行は残り、末尾は落とす。「generating more」の案内は出さない。
      // 逐次的なスクロールバックへの確定（PR #6170）で内容はリアルタイムに流れていくので、
      // 切り詰められた内容は「出力が遅れている」のではなく「まだストリーミング中」だからである。
      expect(output).toContain('line 1');
      expect(output).toContain('line 2');
      // The tail is dropped (budget exceeded), so a late line is absent.
      // 末尾は（予算超過で）落とされるので、後ろの方の行は含まれない。
      expect(output).not.toContain('line 60');
      const lineCount = output.split('\n').length;
      expect(lineCount).toBeLessThanOrEqual(10);
    });

    it('does not pad a short pending message up to availableTerminalHeight', () => {
      // The clip must activate only when content exceeds the budget —
      // a short pending message renders at its natural height, no blank rows.
      // 切り詰めは内容が予算を超えたときにだけ働かなければならない。
      // 短いストリーミング中メッセージは本来の高さで描画し、空行で埋めない。
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text="just one short line"
          isPending={true}
          availableTerminalHeight={20}
        />,
      );
      const output = (lastFrame() ?? '').replace(/\n+$/, '');
      expect(output).toContain('just one short line');
      // Not clipped → no "generating more" cue (a bug that always appends it
      // would fail here).
      // 切り詰めていない → 「generating more」の案内は無い（常に付け足してしまう不具合はここで失敗する）。
      expect(output).not.toContain('generating more');
      const lineCount = output.split('\n').length;
      expect(lineCount).toBeLessThan(20);
    });

    it('does not clip a long committed (non-pending) message', () => {
      // The clip is gated on isPending: committed messages live in <Static> and
      // must render in full. Guards against accidentally dropping the isPending
      // check (which would silently truncate scrollback).
      //
      // 日本語
      // 切り詰めは isPending を条件にしている。確定済みメッセージは <Static> に置かれ、全文を描画しなければならない。
      // isPending の判定がうっかり消える（スクロールバックが黙って切り詰められる）ことを防ぐ。
      // 【補足】<Static> は Ink の「一度描画したら再描画しない」領域で、端末のスクロールバックとして残る。
      const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join(
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={false}
          availableTerminalHeight={10}
        />,
      );
      expect(lastFrame() ?? '').toContain('line 60');
    });

    it('clips a non-pending message when enforceHeightBudget is set (#6867)', () => {
      // Regression for #6867: the `exit_plan_mode` confirmation dialog renders
      // a non-pending plan body inside MainContent's `maxHeight` +
      // `overflow="hidden"` wrapper. Ink clips the BOTTOM (newest content) so
      // without a height-aware pre-slice, a long plan silently loses its tail
      // (including the option buttons rendered after it). `enforceHeightBudget`
      // lets bounded-container callers opt into the same slice the streaming
      // path uses.
      //
      // 日本語
      // #6867 の回帰テスト: `exit_plan_mode` の確認ダイアログは、確定済み（非ストリーミング）の計画本文を
      // MainContent の `maxHeight` + `overflow="hidden"` のラッパー内に描画する。Ink は下側（最新の内容）を
      // 切り落とすので、高さを考慮した事前の切り出しが無いと、長い計画は末尾（その後に描画される選択肢ボタンを含む）
      // を黙って失ってしまう。`enforceHeightBudget` を使うと、高さ制限のあるコンテナの呼び出し側も
      // ストリーミング経路と同じ切り出しを選べる。
      const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join(
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={false}
          availableTerminalHeight={10}
          enforceHeightBudget
        />,
      );
      const output = lastFrame() ?? '';
      const lineCount = output.split('\n').length;
      // Budget = availableTerminalHeight - 2 headroom = 8; the slice keeps
      // roughly that many content lines and a single truncation-cue row is
      // appended, so the total stays within the terminal's row budget. Without
      // the fix this would render all 60 lines.
      // 予算 = availableTerminalHeight - 余白 2 = 8。切り出しはおよそその行数の内容を残し、
      // 切り詰め案内の行を 1 行付け加えるので、合計は端末の行数予算に収まる。修正前は 60 行すべてを描画していた。
      expect(lineCount).toBeLessThanOrEqual(10);
      // Head of the plan is preserved.
      // 計画の先頭は保持される。
      expect(output).toContain('line 1');
      // Tail is dropped.
      // 末尾は落とされる。
      expect(output).not.toContain('line 60');
    });

    it('shows a truncation cue when a non-streaming plan is clipped (#6867)', () => {
      // Without a visible cue, a model-authored plan could hide dangerous
      // steps past the viewport budget and users would approve them blind.
      // For a COMPLETE plan (enforceHeightBudget + !isPending), the cue must
      // appear so approvers know content is missing.
      //
      // 日本語
      // 目に見える案内が無いと、モデルが書いた計画がビューポートの予算より後ろに危険な手順を隠し、
      // ユーザーがそれを知らずに承認してしまいかねない。完成した計画（enforceHeightBudget かつ !isPending）では、
      // 承認者が内容の欠落に気づけるよう案内を必ず表示する。
      const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join(
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={false}
          availableTerminalHeight={10}
          enforceHeightBudget
        />,
      );
      const output = lastFrame() ?? '';
      // Cue names the count of dropped source lines and the reason.
      // 案内には、表示されなかった元の行数と理由が含まれる。
      expect(output).toMatch(/\d+ more lines? not shown/);
      expect(output).toContain('viewport too small');
    });

    it('does not show a truncation cue when streaming (isPending=true)', () => {
      // While streaming, the tail IS still on its way (incremental commit
      // pushes it into <Static> in real time). Emitting "N more lines not
      // shown" during streaming would be misleading — content is not missing,
      // just not here yet. Guards against the cue leaking into the streaming
      // path.
      //
      // 日本語
      // ストリーミング中は末尾がまだ届く途中である（逐次確定でリアルタイムに <Static> へ送られる）。
      // ストリーミング中に「N more lines not shown」と出すと誤解を招く。内容は欠けているのではなく、
      // まだここに来ていないだけだからである。案内がストリーミング経路に漏れ出すのを防ぐ。
      const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join(
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={10}
        />,
      );
      const output = lastFrame() ?? '';
      expect(output).not.toMatch(/more lines? not shown/);
    });

    it('does not show a truncation cue when nothing was actually dropped', () => {
      // A short plan that fits under the budget must not display the cue.
      // 予算内に収まる短い計画では案内を表示してはならない。
      const text = 'a short plan line';
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={false}
          availableTerminalHeight={10}
          enforceHeightBudget
        />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('a short plan line');
      expect(output).not.toMatch(/more lines? not shown/);
    });

    it('leaves a non-pending message full when enforceHeightBudget is false', () => {
      // Committed non-pending renders (transcript, tool result markdown) must
      // stay uncapped. Guards against enforceHeightBudget defaulting to true
      // or the isPending gate being accidentally dropped.
      //
      // 日本語
      // 確定済みの非ストリーミング描画（会話履歴、ツール結果の Markdown）は上限なしのままでなければならない。
      // enforceHeightBudget の既定値が true になったり、isPending の条件がうっかり消えたりするのを防ぐ。
      const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join(
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={false}
          availableTerminalHeight={10}
          enforceHeightBudget={false}
        />,
      );
      expect(lastFrame() ?? '').toContain('line 60');
    });

    it('handles a code fence spanning the clip boundary', () => {
      // The head-slice can cut between an opening fence and its close; the
      // parser's EOF inCodeBlock flush then renders the (unclosed) block. The
      // frame must still stay within the budget.
      //
      // 日本語
      // 先頭からの切り出しは、開きフェンスと閉じフェンスの間で切れることがある。その場合パーサーは
      // 入力終端（EOF）で inCodeBlock 状態のブロックを吐き出し、（閉じていない）ブロックとして描画する。
      // それでもフレームは予算内に収まらなければならない。
      const text = [
        'intro line',
        '',
        '```ts',
        ...Array.from({ length: 50 }, (_, i) => `code ${i}`),
        '```',
      ].join(eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={10}
        />,
      );
      const output = lastFrame() ?? '';
      expect(output.split('\n').length).toBeLessThanOrEqual(10);
      // No "generating more" cue — all cues removed (PR #6170 incremental commit
      // handles real-time streaming).
      // 「generating more」の案内は無い。案内はすべて削除された（PR #6170 の逐次確定がリアルタイムのストリーミングを担う）。
      expect(output.match(/generating more/g) ?? []).toHaveLength(0);
    });

    it('does not stack a double cue for a math block near the clip boundary', () => {
      // No "generating more" cue — all cues removed (PR #6170 incremental commit
      // handles real-time streaming).
      // 「generating more」の案内は無い。案内はすべて削除された（PR #6170 の逐次確定がリアルタイムのストリーミングを担う）。
      const text = [
        '$$',
        ...Array.from({ length: 40 }, (_, i) => `x_{${i}} +`),
        '$$',
      ].join(eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={8}
        />,
      );
      const output = lastFrame() ?? '';
      expect(output.match(/generating more/g) ?? []).toHaveLength(0);
      expect(output.split('\n').length).toBeLessThanOrEqual(8);
    });

    it('does not clip a pending message when no height budget is given', () => {
      // The clip is gated on availableTerminalHeight !== undefined; without a
      // budget the full message renders (no clip, no cue).
      // 切り詰めは availableTerminalHeight !== undefined を条件にしている。予算が無ければ
      // メッセージ全体を描画する（切り詰めも案内も無し）。
      const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join(
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={undefined}
        />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('line 60');
      expect(output).not.toContain('generating more');
    });

    it('applies the minimum floor at a degenerate budget of 1', () => {
      // Math.max(MIN_PENDING_CONTENT_LINES, 1 - 2) = 1 (floored): keep one
      // content line, never 0 or negative. No "generating more" cue.
      // Math.max(MIN_PENDING_CONTENT_LINES, 1 - 2) = 1（下限で底上げ）: 内容は 1 行残し、
      // 0 行や負の値には決してしない。「generating more」の案内も無い。
      const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join(
        eol,
      );
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={1}
        />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('line 1');
      expect(output).not.toContain('line 2');
      expect(output).not.toContain('generating more');
    });

    it('renders unordered lists with different markers', () => {
      const text = `
- item A
* item B
+ item C
`.replace(/\n/g, eol);
      const { lastFrame, stdout } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
      expect(copiedFrame(stdout as unknown as NodeJS.WriteStream)).toContain(
        '- item A\n* item B\n+ item C',
      );
    });

    it('renders nested unordered lists', () => {
      const text = `
* Level 1
  * Level 2
    * Level 3
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders ordered lists', () => {
      const text = `
1. First item
2. Second item
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders horizontal rules', () => {
      const text = `
Hello
---
World
***
Test
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    // 【補足】表は罫線付きの箱で描画され、コピー時もセル区切り（│）や配置（中央揃え）を含んだ形になる。
    it('renders tables correctly', () => {
      const text = `
| Header 1 | Header 2 |
|----------|:--------:|
| Cell 1   | Cell 2   |
| Cell 3   | Cell 4   |
`.replace(/\n/g, eol);
      const { lastFrame, stdout } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
      expect(copiedFrame(stdout as unknown as NodeJS.WriteStream)).toContain(
        '│ Cell 1   │  Cell 2  │',
      );
    });

    it('handles a table at the end of the input', () => {
      const text = `
Some text before.
| A | B |
|---|
| 1 | 2 |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    // 【補足】ここから「ストリーミング中の表の保留（hold back）」のテスト群。LLM の応答は 1 トークンずつ届くため、
    // 表の行が `| three | fo` のように書きかけの瞬間がある。それをそのまま描くと、普通のテキスト行と表の行の
    // 間で表示が行き来してちらつく。そこで、最後の（まだ伸びている＝frontier）行や、区切り行がまだ無いヘッダーは
    // 完成するまで描画を保留する。一方で、表ではない `|` 始まりの行（シェルのパイプやログ）やコード/数式内の行まで
    // 保留して消してしまわないよう、多くの境界ケースを検証している。
    it('holds back an unterminated trailing table row while streaming', () => {
      const text = `| A | B |
|---|---|
| one | two |
| three | fo`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      // The completed row renders inside the table…
      // 完成した行は表の中に描画される…
      expect(output).toContain('one');
      expect(output).toContain('two');
      // …but the still-typing frontier row is held back until its closing `|`,
      // so it never flips between a stray text line and a table row (the source
      // of per-token footer jitter).
      // …しかしまだ入力中の最前線（frontier）の行は閉じ `|` が来るまで保留される。
      // そのため、はぐれたテキスト行と表の行の間で切り替わることが無い（トークンごとにフッターが揺れる原因だった）。
      expect(output).not.toContain('three');
      expect(output).toContain('│');
    });

    it('holds back a frontier row that is closed but missing columns', () => {
      // `| four | five |` on a 3-column table is an intermediate state of
      // `| four | five | six |` still being typed: it matches the row regex but
      // has too few cells, so it must not render (and fill in cell by cell)
      // until every column has arrived.
      //
      // 日本語
      // 3 列の表に対する `| four | five |` は、`| four | five | six |` を入力している途中の状態である。
      // 行の正規表現には一致するがセルが足りないので、すべての列が届くまで描画してはならない
      // （さもないとセルが 1 つずつ埋まっていくように見える）。
      const text = `| A | B | C |
|---|---|---|
| one | two | three |
| four | five |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('one');
      expect(output).toContain('three');
      expect(output).not.toContain('four');
    });

    it('renders the previously-held frontier row once it terminates', () => {
      const text = `| A | B |
|---|---|
| one | two |
| three | four |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('three');
      expect(output).toContain('four');
    });

    it('holds back a partial first row, then pops the table in once it terminates', () => {
      // Header + separator present but the first data row is still being typed.
      // The partial row is held back and the table is not drawn yet, so there is
      // no header+separator with a stray partial line flashing beneath it.
      //
      // 日本語
      // ヘッダーと区切り行はあるが、最初のデータ行がまだ入力中。書きかけの行は保留され、表もまだ描かない。
      // そのため、ヘッダー+区切り行の下に書きかけの行がちらつくことが無い。
      const partial = `| A | B |
|---|---|
| one | tw`.replace(/\n/g, eol);
      const { lastFrame: partialFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={partial} isPending={true} />,
      );
      expect(partialFrame() ?? '').not.toContain('one');

      // Once the row terminates, the table appears complete.
      // 行が完成したら、表が完成した状態で現れる。
      const complete = `| A | B |
|---|---|
| one | two |`.replace(/\n/g, eol);
      const { lastFrame: completeFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={complete} isPending={true} />,
      );
      const out = completeFrame() ?? '';
      expect(out).toContain('one');
      expect(out).toContain('two');
    });

    it('renders a tall-wrapping table the same way streaming and committed (no flip)', () => {
      // The horizontal-vs-vertical decision is identical while pending and once
      // committed, so a table never flips format mid-stream (which reads as a
      // jump). A tall cell trips the vertical fallback in BOTH renders.
      //
      // 日本語
      // 横型か縦型かの判定はストリーミング中も確定後も同じなので、表の形式がストリーミング途中で切り替わる
      // （画面が跳ねて見える）ことは無い。背の高いセルがあると、どちらの描画でも縦型へのフォールバックが発動する。
      // 【補足】縦型（vertical）は、列幅が足りないときに各行を「列名: 値」の形で縦に並べる代替表示。
      const tallCell = Array.from({ length: 80 }, (_, i) => `w${i}`).join(' ');
      const text = `| Col |
|---|
| ${tallCell} |`.replace(/\n/g, eol);

      const streaming =
        renderWithProviders(
          <MarkdownDisplay
            {...baseProps}
            text={text}
            isPending={true}
            contentWidth={60}
          />,
        ).lastFrame() ?? '';
      const committed =
        renderWithProviders(
          <MarkdownDisplay
            {...baseProps}
            text={text}
            isPending={false}
            contentWidth={60}
          />,
        ).lastFrame() ?? '';

      // Both vertical (no box border) — same format, no flip between the two.
      // どちらも縦型（箱の罫線なし）。同じ形式であり、両者の間で切り替わらない。
      expect(stripAnsi(streaming)).not.toContain('┌');
      expect(stripAnsi(committed)).not.toContain('┌');
    });

    it('does not hold back a partial row in committed (non-pending) output', () => {
      const text = `| A | B |
|---|---|
| one | two |
| three | fo`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={false} />,
      );
      // Committed transcript is final, not a streaming frontier — render as-is.
      // 確定済みの会話履歴は最終形であり、ストリーミングの最前線ではないので、そのまま描画する。
      expect(lastFrame() ?? '').toContain('three');
    });

    it('still closes a streaming table when a non-pipe line follows', () => {
      const text = `| A | B |
|---|---|
| one | two |
Done.`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('one');
      expect(output).toContain('Done');
    });

    it('holds back a forming table header until its separator arrives', () => {
      // Header present but no separator yet — must not flash as raw `| a | b |`
      // text (streaming in char by char) before the table box appears.
      // ヘッダーはあるが区切り行がまだ無い。表の箱が現れる前に、生の `| a | b |` テキストが
      // （1 文字ずつ流れながら）点滅して見えてはならない。
      const text = `intro line
| Alpha | Beta |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('intro line');
      expect(output).not.toContain('Alpha');
    });

    it('holds back a multi-column header still being typed (no cell-by-cell flash)', () => {
      // Incomplete header (no closing `|` yet) but already ≥2 columns: it must
      // be held, not rendered as raw pipe text, so it does not flash in.
      // ヘッダーが未完成（閉じ `|` がまだ無い）でもすでに 2 列以上ある場合は、生のパイプ文字として描画せず
      // 保留しなければならない。そうすれば点滅しながら現れることが無い。
      const text = `intro line
| Alpha | Bet`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('intro line');
      expect(output).not.toContain('Alpha');
    });

    it('does not hold back non-table pipe-leading text', () => {
      // A trailing pipe-line that is not a complete table header (e.g. a shell
      // pipeline or pipe-prefixed log line) must still render, not vanish.
      // 完全な表ヘッダーではない末尾のパイプ行（例: シェルのパイプラインや `|` で始まるログ行）は
      // 消さずに描画しなければならない。
      const text = `run:
| grep foo`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      expect(lastFrame() ?? '').toContain('grep foo');
    });

    it('releases multi-cell non-table pipe content once a non-separator line follows', () => {
      // A log excerpt / multi-pipe shell output has ≥2 cells per line, so the
      // header heuristic alone would hold it for the whole stream. But the line
      // after the "header" is not a separator, so it is not a forming table and
      // must render live, not vanish until commit.
      //
      // 日本語
      // ログの抜粋や複数パイプのシェル出力は 1 行に 2 つ以上のセルがあるので、ヘッダー判定だけだと
      // ストリーム中ずっと保留されてしまう。しかし「ヘッダー」の次の行が区切り行でなければ、形成途中の表ではないので、
      // 確定を待って消えるのではなく、その場で描画しなければならない。
      const text = `logs:
| 200 | OK | GET /a
| 500 | ERR | GET /b`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('200');
      expect(output).toContain('500');
    });

    it('releases an options table whose first data cell starts with a dash', () => {
      // `| --verbose | … |` after a header looks separator-ish to a naive
      // "starts with a dash" check and would be held all stream. It is not a
      // real separator (trailing letters), so it must render live.
      //
      // 日本語
      // ヘッダーの後の `| --verbose | … |` は、単純な「ダッシュで始まる」判定では区切り行っぽく見え、
      // ストリーム中ずっと保留されてしまう。後ろに文字が続くので本物の区切り行ではなく、その場で描画しなければならない。
      const text = `flags:
| Flag | Description |
| --verbose | Enable verbose output |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      expect(lastFrame() ?? '').toContain('--verbose');
    });

    it('does not hold back a header with an empty-named column once its separator matches', () => {
      // `| A || B |` is a 3-column table to the renderer (the empty middle cell
      // counts). The hold-back must count columns the same way, or it never
      // finds the matching 3-column separator and hides the table all stream.
      //
      // 日本語
      // `| A || B |` は描画側にとって 3 列の表である（空の中央セルも数える）。保留判定も同じ数え方をしないと、
      // 一致する 3 列の区切り行を見つけられず、ストリーム中ずっと表を隠してしまう。
      const text = `intro line
| A || B |
| - | - | - |
| x || y |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('x');
      expect(output).toContain('y');
    });

    it('keeps holding the header while its separator is still being typed', () => {
      // A partial separator whose column count does not yet match the header is
      // not enough to recognize the table, so the header stays held.
      // 列数がまだヘッダーと一致しない書きかけの区切り行では表と認識するには不十分なので、ヘッダーは保留したままにする。
      const text = `intro line
| Alpha | Beta |
|--`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      expect((lastFrame() ?? '').includes('Alpha')).toBe(false);
    });

    it('releases a mismatched separator once a line follows it (no longer growing)', () => {
      // Header has 3 columns, the separator has only 2 AND a further line follows
      // it — so the separator is committed (it will not gain a third column) and
      // can never become a matching separator. The main parser treats it as plain
      // text, so it must render, not be held for the stream.
      //
      // 日本語
      // ヘッダーは 3 列、区切り行は 2 列しかなく、しかもその後に別の行が続いている。つまり区切り行は確定しており
      // （3 列目が増えることはない）、一致する区切り行には決してならない。メインのパーサーはこれを普通のテキストとして
      // 扱うので、ストリーム中保留せずに描画しなければならない。
      const text = `| A | B | C |
| --- | --- |
next paragraph`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      expect(lastFrame() ?? '').toContain('A');
    });

    it('releases a separator with too many columns (overshot the header)', () => {
      // Header has 2 columns, the trailing separator already has 3 — it overshot
      // and can only gain more, so it can never match. Release it as plain text
      // rather than holding the run for the rest of the stream.
      //
      // 日本語
      // ヘッダーは 2 列だが、末尾の区切り行はすでに 3 列ある。ヘッダーを超えてしまっており、列は増える一方なので
      // 決して一致しない。ストリームの残りの間保留し続けるのではなく、普通のテキストとして解放する。
      const text = `| A | B |
| --- | --- | --- |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      expect(lastFrame() ?? '').toContain('A');
    });

    it('keeps holding while a short separator is still the trailing line (may gain columns)', () => {
      // Regression: a 7-column header whose separator is mid-type momentarily ends
      // with `|` at an intermediate count (`| --- | --- |` on the way to seven).
      // That is NOT a final mismatch — the separator can still gain columns — so
      // the header must stay held, not flash as raw `| … |` text on every
      // closed-group frame while the separator streams in.
      //
      // 日本語
      // 回帰テスト: 7 列のヘッダーに対して入力途中の区切り行が、一時的に途中の列数で `|` で終わることがある
      // （7 列へ向かう途中の `| --- | --- |`）。これは最終的な不一致ではなく、区切り行はまだ列を増やせる。
      // そのため、区切り行が流れてくる間、閉じたグループごとのフレームでヘッダーが生の `| … |` テキストとして
      // 点滅しないよう、保留したままにしなければならない。
      const text = `intro
| C1 | C2 | C3 | C4 | C5 | C6 | C7 |
| --- | --- |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('intro');
      expect(output).not.toContain('C1');
    });

    it('keeps holding the header while the separator is just a bare pipe', () => {
      // The frame between the header's newline and the separator's first dash: the
      // trailing line is a bare `|` (a valid separator prefix, no dash yet). The
      // header must stay held rather than flashing raw for that one frame.
      //
      // 日本語
      // ヘッダーの改行から区切り行の最初のダッシュまでの間のフレーム: 末尾の行はただの `|`
      // （区切り行の正しい先頭部分で、ダッシュはまだ無い）。その 1 フレームの間もヘッダーは生のまま点滅させず保留する。
      const text = `intro
| C1 | C2 | C3 | C4 | C5 | C6 | C7 |
|`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('intro');
      expect(output).not.toContain('C1');
    });

    it('does not hold a pipe line inside a nested (longer) code fence', () => {
      // A ```` fence is still open; an inner ``` (shorter) does NOT close it, so a
      // `| … |` line after it is code content and must render. A naive fence
      // toggle would treat the inner ``` as a close and hold the pipe line back.
      //
      // 日本語
      // ```` フェンス（4 つ）がまだ開いている。内側の ```（短い）はそれを閉じないので、その後の `| … |` 行は
      // コードの内容であり描画しなければならない。フェンスを単純に開閉トグルする実装だと、内側の ``` を閉じと
      // みなしてパイプ行を保留してしまう。
      const text = `\`\`\`\`
| code example |
\`\`\`
| ZZZ | YYY |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={20}
        />,
      );
      expect(stripAnsi(lastFrame() ?? '')).toContain('ZZZ');
    });

    it('does not let a backtick fence close an open tilde fence', () => {
      // An open ~~~ fence must not be closed by an inner ``` (different char), so
      // the `| … |` line after it stays code content. Guards the fence-char check
      // for tilde fences (existing tests only cover backticks).
      //
      // 日本語
      // 開いている ~~~ フェンスは、内側の ```（異なる文字）では閉じてはならないので、その後の `| … |` 行は
      // コードの内容のまま。チルダのフェンスに対するフェンス文字の判定を守る（既存のテストはバッククォートしか扱っていない）。
      const text = `~~~
| code |
\`\`\`
| ZZZ | YYY |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={20}
        />,
      );
      expect(stripAnsi(lastFrame() ?? '')).toContain('ZZZ');
    });

    it('does not hold a pipe line inside an open display-math block', () => {
      // Inside a `$$ … $$` block the main parser pushes every line verbatim as
      // math content, never as a table. The hold-back must mirror that: a `| … |`
      // line (a norm/matrix row) while the math block is still open is NOT a
      // forming table and must render, not be blanked until the block closes.
      //
      // 日本語
      // `$$ … $$` ブロックの中では、メインのパーサーはすべての行を数式の内容としてそのまま積み、表としては扱わない。
      // 保留判定もそれに合わせる必要がある。数式ブロックがまだ開いている間の `| … |` 行（ノルムや行列の行）は
      // 形成途中の表ではないので、ブロックが閉じるまで空白にするのではなく描画しなければならない。
      const text = `$$
| ZZZ | YYY |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={20}
        />,
      );
      expect(stripAnsi(lastFrame() ?? '')).toContain('ZZZ');
    });

    it('renders the table once the separator matches the header columns', () => {
      const text = `| Alpha | Beta |
|---|---|
| 1 | 2 |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('Alpha');
      expect(output).toContain('│'); // drawn as a table box, not raw text （生のテキストではなく表の箱として描かれる）
    });

    it('defers the table while it has no complete data row (no empty header box)', () => {
      // Header + separator recognized but the first row is still being typed. A
      // zero-row table can only render horizontally, so drawing the empty box now
      // and flipping to vertical once a long first row lands is a visible format
      // change. Defer instead: nothing is drawn until the first row completes.
      //
      // 日本語
      // ヘッダーと区切り行は認識されたが、最初の行はまだ入力中。データ行が 0 行の表は横型でしか描画できないので、
      // 今空の箱を描き、長い最初の行が届いた時点で縦型に切り替えると、目に見える形式変更になってしまう。
      // 代わりに描画を遅らせる: 最初の行が完成するまで何も描かない。
      const text = `| Alpha | Beta |
|---|---|
| 1`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).not.toContain('Alpha'); // table not drawn yet （表はまだ描かれない）
      expect(output).not.toContain('│');
    });

    it('draws the table once its first row completes', () => {
      // The deferred table appears — already in its final format — as soon as the
      // first data row terminates.
      // 遅らせていた表は、最初のデータ行が完成した時点で、すでに最終的な形式で現れる。
      const text = `| Alpha | Beta |
|---|---|
| 1 | 2 |`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('Alpha');
      expect(output).toContain('│');
    });

    it('uses the final (all-rows) format for a completed mid-content table while streaming', () => {
      // A table CLOSED by a following line is complete even while the message
      // streams on, so its format is decided from all rows now — it must not
      // render horizontal and then flip to vertical at commit. Short first row +
      // a tall later row → vertical (no box border), not a horizontal grid.
      //
      // 日本語
      // 後続の行で閉じられた表は、メッセージのストリーミングが続いていても完成しているので、形式は今すぐ
      // 全行から決める。横型で描画してから確定時に縦型へ切り替えてはならない。最初の行が短くても、後の行が
      // 背の高い行なら → 縦型（箱の罫線なし）であり、横型のグリッドではない。
      const tall = Array.from({ length: 80 }, (_, i) => `w${i}`).join(' ');
      const text = `| A | B |
|---|---|
| x | y |
| ${tall} | y |
trailing text`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={40}
        />,
      );
      const output = stripAnsi(lastFrame() ?? '');
      expect(output).toContain('trailing text'); // the table is mid-content （表は内容の途中にある）
      expect(output).not.toContain('┌'); // vertical, no horizontal box （縦型。横型の箱は無い）
    });

    it('does not hold back pipe lines inside a pending code block', () => {
      // A `|`-leading line that is fenced code-block content must still render.
      // コードブロック内の内容である `|` 始まりの行は、描画しなければならない。
      const text = '```\n| Alpha | Beta |'.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={20}
        />,
      );
      expect(stripAnsi(lastFrame() ?? '')).toContain('Alpha');
    });

    it('renders a single-column table', () => {
      const text = `
| Name |
|---|
| Alice |
| Bob |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('Name');
      expect(output).toContain('Alice');
      expect(output).toContain('Bob');
      expect(output).toContain('┌');
      expect(output).toContain('└');
      expect(output).toMatchSnapshot();
    });

    it('renders a single-column table with center alignment', () => {
      const text = `
| Name |
|:---:|
| Alice |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toContain('Alice');
      expect(lastFrame()).toMatchSnapshot();
    });

    it('handles escaped pipes in table cells', () => {
      const text = `
| Name | Value |
|---|---|
| A \\| B | C |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('A | B');
      expect(output).toContain('C');
    });

    it('does not treat a lone table-like line as a table', () => {
      const text = `
| just text |
next line
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('| just text |');
      expect(output).not.toContain('┌');
    });

    it('does not treat invalid separator as a table separator', () => {
      const text = `
| A | B |
| x | y |
| 1 | 2 |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('| A | B |');
      expect(output).not.toContain('┌');
    });

    it('does not treat separator with mismatched column count as a table', () => {
      const text = `
| A | B |
|---|
| 1 | 2 |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('| A | B |');
      expect(output).not.toContain('┌');
    });

    it('does not treat a horizontal rule after a pipe line as a table separator', () => {
      const text = `
| Header |
---
data
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';
      // `---` without any `|` is a horizontal rule, not a table separator
      // `|` を含まない `---` は水平線であり、表の区切り行ではない
      expect(output).toContain('| Header |');
      expect(output).not.toContain('┌');
    });

    it('ends a table when a blank line appears', () => {
      const text = `
| A | B |
|---|---|
| 1 | 2 |

After
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('┌');
      expect(output).toContain('After');
    });

    it('does not treat separator-only text without header row as a table', () => {
      const text = `
|---|---|
plain
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('|---|---|');
      expect(output).not.toContain('┌');
    });

    it('does not crash on uneven escaped pipes near row edges', () => {
      const text = `
| A | B |
|---|---|
| \\| edge | ok |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toContain('| edge');
    });

    it('inserts a single space between paragraphs', () => {
      const text = `Paragraph 1.

Paragraph 2.`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('correctly parses a mix of markdown elements', () => {
      const text = `
# Main Title

Here is a paragraph.

- List item 1
- List item 2

\`\`\`
some code
\`\`\`

Another paragraph.
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    // 【補足】LoadedSettings はシステム・システム既定・ユーザー・ワークスペースの各スコープの設定を
    // まとめたもの（引数順は config/settings.ts のコンストラクター定義どおり。5 番目は信頼済みフラグ）。
    // ここでは 3 番目のユーザースコープで ui.showLineNumbers=false を指定し、コードブロックの行番号が消えることを確認する。
    it('hides line numbers in code blocks when showLineNumbers is false', () => {
      const text = '```javascript\nconst x = 1;\n```'.replace(/\n/g, eol);
      const settings = new LoadedSettings(
        { path: '', settings: {}, originalSettings: {} },
        { path: '', settings: {}, originalSettings: {} },
        {
          path: '',
          settings: { ui: { showLineNumbers: false } },
          originalSettings: { ui: { showLineNumbers: false } },
        },
        { path: '', settings: {}, originalSettings: {} },
        true,
        new Set(),
      );

      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
        { settings },
      );
      expect(lastFrame()).toMatchSnapshot();
      expect(lastFrame()).not.toContain(' 1 ');
    });

    it('shows line numbers in code blocks by default', () => {
      const text = '```javascript\nconst x = 1;\n```'.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      expect(lastFrame()).toMatchSnapshot();
      expect(lastFrame()).toContain(' 1 ');
    });

    it('renders task list items with checkbox markers', () => {
      const text = `
- [x] Done
- [ ] Todo
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('✓ Done');
      expect(output).toContain('○\uFE0E Todo');
    });

    it('keeps pipes inside markdown table code spans in the same cell', () => {
      const text = `
| Expr | Meaning |
|------|---------|
| \`a|b\` | code pipe |
| escaped\\|pipe | literal pipe |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();

      expect(output).toContain('a|b');
      expect(output).toContain('escaped|pipe');
      expect(output).toContain('code pipe');
      expect(output).toContain('literal pipe');
    });

    it('renders inline math inside markdown table cells', () => {
      const text = `
| Symbol | Meaning |
|--------|---------|
| $\\alpha$ | alpha |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();

      expect(output).toContain('α');
      expect(output).toContain('alpha');
      expect(output).not.toContain('$\\alpha$');
    });

    it('renders escaped dollars in table prose and keeps code spans verbatim', () => {
      const text = `
| Formula | Literal | Code | Mixed |
|---------|---------|------|-------|
| $x$ | \\$xy$ | \`\`a \`$zz$\` b\`\` | $x + \\$5$ |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = stripAnsi(lastFrame() ?? '');

      expect(output).toContain('│ x');
      expect(output).toContain('$xy$');
      expect(output).not.toContain('\\$xy$');
      expect(output).toContain('a `$zz$` b');
      expect(output).toContain('x + $5');
      expect(output).not.toContain('$x$');
    });

    it('keeps pipes inside markdown table math spans in the same cell', () => {
      const text = `
| Expression | Meaning |
|------------|---------|
| $|x|$ | absolute value |
| $P(A|B)$ | conditional probability |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();

      expect(output).toContain('|x|');
      expect(output).toContain('P(A|B)');
      expect(output).toContain('absolute value');
      expect(output).toContain('conditional probability');
    });

    it('does not treat table dollar amounts as inline math', () => {
      const text = `
| Item | Price |
|------|-------|
| range | $5 and $10 later |
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );

      expect(lastFrame()).toContain('$5 and $10 later');
    });

    it('renders blockquotes as quoted text', () => {
      const text = '> Important **note**'.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('│');
      expect(output).toContain('Important note');
    });

    it('renders inline and block math with unicode substitutions', () => {
      const text = `
Inline math: $x^2 + \\alpha$

$$
\\sum_{i=1}^{n} x_i
$$
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('x² + α');
      expect(output).toContain('LaTeX block · source: /copy latex 1');
      expect(output).toContain('Σᵢ₌₁ⁿ xᵢ');
    });

    it('does not treat ordinary dollar amounts as inline math', () => {
      const text = 'The cost is $5 and $10 later.'.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );

      expect(lastFrame()).toContain('The cost is $5 and $10 later.');
    });

    // 【補足】ここから Mermaid 関連のテスト。```mermaid ブロックは、ソースのままではなく
    // テキストのワイヤーフレーム（ノードや矢印 ▶ を並べたプレビュー）として描画され、
    // 'source: /copy mermaid N' でソースをコピーするコマンドの案内が付く。
    it('renders mermaid flowcharts as a visual preview', () => {
      const text = `
\`\`\`mermaid
flowchart LR
  A[Client] --> B[API]
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('Mermaid flowchart (LR)');
      expect(output).toContain('source: /copy mermaid 1');
      expect(output).toContain('Client');
      expect(output).toContain('API');
      expect(output).toContain('▶');
      expect(output).not.toContain('flowchart LR');
    });

    it('renders mermaid fences with info-string metadata as a visual preview', () => {
      const text = `
\`\`\`mermaid title="Flow"
flowchart LR
  A[Client] --> B[API]
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('Mermaid flowchart (LR)');
      expect(output).toContain('source: /copy mermaid 1');
      expect(output).toContain('Client');
      expect(output).toContain('API');
      expect(output).not.toContain('flowchart LR');
    });

    it('labels mermaid source hints with language-specific numbering', () => {
      const text = `
\`\`\`ts
const before = true;
\`\`\`

\`\`\`mermaid
flowchart LR
  A[Client] --> B[API]
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('source: /copy mermaid 1');
      expect(output).not.toContain('source: /copy code 2');
    });

    // 【補足】RenderModeProvider で表示モードを 'raw' にすると、Mermaid・表・数式・タスクリスト・引用などの
    // 装飾を一切行わず Markdown ソースのまま表示する（コピー用途などで生の Markdown を見たい場合）。
    it('can render mermaid fences as source when raw mode is active', () => {
      const text = `
\`\`\`mermaid
flowchart LR
  A[Client] --> B[API]
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <RenderModeProvider
          value={{
            renderMode: 'raw',
            setRenderMode: () => undefined,
          }}
        >
          <MarkdownDisplay {...baseProps} text={text} />
        </RenderModeProvider>,
      );
      const output = lastFrame();
      expect(output).toContain('flowchart LR');
      expect(output).toContain('A[Client] --> B[API]');
      expect(output).not.toContain('Mermaid flowchart');
    });

    it('keeps enhanced markdown blocks as markdown source in raw mode', () => {
      const text = `
| Name | Value |
|------|-------|
| Alpha | $x^2$ |

$$
\\alpha + \\beta
$$

- [x] Done
> Important
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <RenderModeProvider
          value={{
            renderMode: 'raw',
            setRenderMode: () => undefined,
          }}
        >
          <MarkdownDisplay {...baseProps} text={text} />
        </RenderModeProvider>,
      );

      const output = lastFrame();
      expect(output).toContain('| Name | Value |');
      expect(output).toContain('|------|-------|');
      expect(output).toContain('$x^2$');
      expect(output).toContain('$$');
      expect(output).toContain('\\alpha + \\beta');
      expect(output).toContain('- [x] Done');
      expect(output).toContain('> Important');
      expect(output).not.toContain('┌');
      expect(output).not.toContain('x²');
      expect(output).not.toContain('α + β');
      expect(output).not.toContain('✓ Done');
      expect(output).not.toContain('│ Important');
    });

    // 【補足】1 つの応答が複数チャンクに分割表示される場合、前のチャンクにあったブロック数を
    // sourceCopyIndexOffsets で引き継ぎ、/copy の番号が応答全体で通し番号になることを確認する。
    it('applies source copy offsets from previous assistant chunks', () => {
      const text = `
\`\`\`mermaid
sequenceDiagram
  A->>B: hello
\`\`\`

$$
\\gamma + \\delta
$$
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          sourceCopyIndexOffsets={{
            codeBlockLanguageCounts: new Map([['mermaid', 1]]),
            mathBlockCount: 2,
          }}
        />,
      );

      const output = lastFrame();
      expect(output).toContain('source: /copy mermaid 2');
      expect(output).toContain('source: /copy latex 3');
    });

    it('reuses mermaid node labels when later edges reference node ids', () => {
      const text = `
\`\`\`mermaid
flowchart TD
  A[Developer writes code] --> B{Tests pass?}
  B -->|Yes| C[Create Pull Request]
  B -->|No| D[Fix failing tests]
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('Developer writes code');
      expect(output).toContain('Tests pass?');
      expect(output).toContain('Create Pull Request');
      expect(output).toContain('Fix failing tests');
      expect(output).toContain('Yes');
      expect(output).toContain('No');
      expect(output).toContain('▼');
      expect(output.match(/Tests pass\?/g)?.length).toBe(1);
      expect(output.match(/Create Pull Request/g)?.length).toBe(1);
      expect(output.match(/Fix failing tests/g)?.length).toBe(1);
      expect(output).not.toContain('│ B ');
    });

    it('does not duplicate branch nodes when a mermaid flowchart loops back', () => {
      const text = `
\`\`\`mermaid
flowchart TD
  A[Start] --> B{Is it working?}
  B -->|Yes| C[Great!]
  B -->|No| D[Debug]
  D --> B
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('No');
      expect(output).toContain('Debug');
      expect(output).toContain('↩');
      expect(output).toContain('Cycles:');
      expect(output).toContain('Debug ↩ to Is it working?');
      expect(output.match(/│ Debug │/g)?.length).toBe(1);
    });

    it('resizes mermaid flowchart wireframes to the available width', () => {
      const source = `
flowchart TD
  A[Start] --> B{Is it working?}
  B -->|Yes| C[Great!]
  B -->|No| D[Debug]
  D --> B
`;
      const narrow = renderMermaidVisual(source, 44).lines;
      const wide = renderMermaidVisual(source, 72).lines;
      const narrowOutput = narrow.join('\n');
      const wideOutput = wide.join('\n');

      expect(narrowOutput).toContain('◇ Is it working? ◇');
      expect(narrowOutput).toContain('↩');
      expect(narrowOutput).toContain('Cycles:');
      expect(narrow.every((line) => line.length <= 44)).toBe(true);
      expect(wide.every((line) => line.length <= 72)).toBe(true);
      expect(wideOutput).not.toBe(narrowOutput);
    });

    it('bounds large mermaid flowchart previews before layout', () => {
      const source = [
        'flowchart TD',
        ...Array.from({ length: 200 }, (_, index) => {
          const next = index + 1;
          return `N${index}[Node ${index}] --> N${next}[Node ${next}]`;
        }),
      ].join('\n');

      const preview = renderMermaidVisual(source, 80);

      expect(preview.warning).toContain('Preview limited');
      expect(preview.lines.length).toBeLessThanOrEqual(80);
    });

    it('renders mermaid sequence diagrams as a visual preview', () => {
      const text = `
\`\`\`mermaid
sequenceDiagram
  participant U as User
  participant A as API
  U->>A: request
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame();
      expect(output).toContain('Mermaid sequence diagram');
      expect(output).toContain('Participants: User | API');
      expect(output).toContain('User → API: request');
      expect(output).not.toContain('sequenceDiagram');
    });

    it('renders common non-flowchart mermaid diagrams as readable previews', () => {
      const classPreview = renderMermaidVisual(
        `
classDiagram
  Animal <|-- Duck
  Animal: +int age
  Duck: +swim()
`,
        80,
      );
      const erPreview = renderMermaidVisual(
        `
erDiagram
  CUSTOMER ||--o{ ORDER : places
  CUSTOMER {
    string name
  }
`,
        80,
      );
      const piePreview = renderMermaidVisual(
        `
pie title Pets
  "Dogs" : 40
  "Cats" : 60
`,
        80,
      );

      expect(classPreview.title).toBe('Mermaid class diagram');
      expect(classPreview.lines.join('\n')).toContain('Animal');
      expect(classPreview.lines.join('\n')).toContain('Duck');
      expect(erPreview.title).toBe('Mermaid ER diagram');
      expect(erPreview.lines.join('\n')).toContain('CUSTOMER');
      expect(erPreview.lines.join('\n')).toContain('ORDER');
      expect(piePreview.title).toBe('Mermaid pie chart');
      expect(piePreview.lines.join('\n')).toContain('Dogs');
      expect(piePreview.lines.join('\n')).toContain('Cats');
    });

    it('renders additional basic mermaid diagram families as readable previews', () => {
      const statePreview = renderMermaidVisual(
        `
stateDiagram-v2
  [*] --> Idle
  Idle --> Running : start
`,
        80,
      );
      const ganttPreview = renderMermaidVisual(
        `
gantt
  title Release
  section Build
  Bundle :done, 2026-01-01, 1d
`,
        80,
      );
      const journeyPreview = renderMermaidVisual(
        `
journey
  title Signup
  section Start
  Open app: 5: User
`,
        80,
      );
      const mindmapPreview = renderMermaidVisual(
        `
mindmap
  Root
    Child
`,
        80,
      );
      const gitPreview = renderMermaidVisual(
        `
gitGraph
  commit
  branch feature
`,
        80,
      );
      const requirementPreview = renderMermaidVisual(
        `
requirementDiagram
  requirement login {
    id: 1
  }
`,
        80,
      );

      expect(statePreview.title).toBe('Mermaid state diagram');
      expect(statePreview.lines.join('\n')).toContain('Idle → Running');
      expect(ganttPreview.title).toBe('Mermaid gantt chart');
      expect(ganttPreview.lines.join('\n')).toContain('Bundle');
      expect(journeyPreview.title).toBe('Mermaid journey diagram');
      expect(journeyPreview.lines.join('\n')).toContain('Open app');
      expect(mindmapPreview.title).toBe('Mermaid mindmap');
      expect(mindmapPreview.lines.join('\n')).toContain('Child');
      expect(gitPreview.title).toBe('Mermaid git graph');
      expect(gitPreview.lines.join('\n')).toContain('branch feature');
      expect(requirementPreview.title).toBe('Mermaid requirement diagram');
      expect(requirementPreview.lines.join('\n')).toContain('id: 1');
    });

    it('falls back to mermaid source for unsupported diagrams', () => {
      const text = `
\`\`\`mermaid
timeline
  title History
  2024 : Start
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} />,
      );
      const output = lastFrame() ?? '';

      expect(output).toContain('Mermaid source (timeline)');
      expect(output).toContain('```mermaid');
      expect(output).toContain('timeline');
      expect(output).toContain('2024 : Start');
      expect(output).not.toContain('Visual preview unavailable');
    });

    it('falls back to mermaid source when a known diagram cannot be previewed', () => {
      const preview = renderMermaidVisual(
        `
stateDiagram-v2
  note right of StillReadable
    Notes are not parsed by the text preview yet.
  end note
`,
        80,
      );
      const output = preview.lines.join('\n');

      expect(preview.title).toBe('Mermaid source (stateDiagram)');
      expect(output).toContain('```mermaid');
      expect(output).toContain('stateDiagram-v2');
      expect(output).toContain('Notes are not parsed');
      expect(output).not.toContain('No previewable');
    });

    it('does not leave mermaid image rendering placeholders in finalized output', () => {
      const text = `
\`\`\`mermaid
flowchart TD
  A[Start] --> B[End]
\`\`\`
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={false} />,
      );
      const output = lastFrame() ?? '';

      expect(output).not.toContain('Rendering Mermaid image');
      expect(output).not.toContain('Image rendering unavailable');
      expect(output).toContain('Start');
      expect(output).toContain('End');
    });

    it('does not fully render mermaid diagrams while the code block is pending', () => {
      const text = `
\`\`\`mermaid
flowchart TD
  A[Start] --> B[End]
`.replace(/\n/g, eol);
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={text} isPending={true} />,
      );
      const output = lastFrame() ?? '';

      expect(output).toContain('Mermaid diagram is being written');
      expect(output).not.toContain('Mermaid flowchart');
    });
  });

  it('correctly splits lines using \\n regardless of platform EOL', () => {
    // Test that the component uses \n for splitting, not EOL
    // このコンポーネントが行分割に（OS 依存の）EOL ではなく \n を使っていることを検証する
    const textWithUnixLineEndings = 'Line 1\nLine 2\nLine 3';

    const { lastFrame } = renderWithProviders(
      <MarkdownDisplay {...baseProps} text={textWithUnixLineEndings} />,
    );

    const output = lastFrame();
    expect(output).toContain('Line 1');
    expect(output).toContain('Line 2');
    expect(output).toContain('Line 3');
    expect(output).toMatchSnapshot();
  });

  // 【補足】ストリーミング中の描画高さに関する安全網（safety net）のテスト群。表を「generating table」のような
  // プレースホルダーで隠さずにその場で描きつつ、背の高い表や全角（CJK）文字の折り返しを含めても
  // availableTerminalHeight を超えないこと（超えると前述の全画面再描画が起きる）を検証する。
  describe('pending render-height safety net', () => {
    const tableText = [
      '| A | B |',
      '| --- | --- |',
      '| 1 | one |',
      '| 2 | two |',
    ].join('\n');

    it('draws a streaming table live (no placeholder) when it fits the viewport', () => {
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay {...baseProps} text={tableText} isPending={true} />,
      );
      const output = lastFrame() ?? '';
      expect(output).not.toContain('generating table');
      expect(output).toContain('┌'); // real table drawn while streaming （ストリーミング中も本物の表が描かれる）
      expect(output).toContain('one');
    });

    it('clamps a tall streaming table to the viewport instead of locking', () => {
      const rows = Array.from({ length: 30 }, (_, i) => `| r${i} | v${i} |`);
      const text = ['| A | B |', '| --- | --- |', ...rows].join('\n');
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={10}
        />,
      );
      const output = (lastFrame() ?? '').replace(/\n+$/, '');
      expect(output.split('\n').length).toBeLessThanOrEqual(10);
    });

    it('renders a completed (closed) table in full even while pending', () => {
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={`${tableText}\n\nDone.`}
          isPending={true}
        />,
      );
      const output = lastFrame() ?? '';
      expect(output).not.toContain('generating table');
      expect(output).toContain('┌');
      expect(output).toContain('one');
      expect(output).toContain('Done.');
    });

    it('keeps a completed table + trailing text within the viewport (no overflow)', () => {
      const rows = Array.from({ length: 8 }, (_, i) => `| r${i} | v${i} |`);
      const text = [
        '| A | B |',
        '| --- | --- |',
        ...rows,
        '',
        'Conclusion.',
      ].join('\n');
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          availableTerminalHeight={12}
        />,
      );
      const output = (lastFrame() ?? '').replace(/\n+$/, '');
      expect(output.split('\n').length).toBeLessThanOrEqual(12);
    });

    it('counts wide/CJK wrapping so a pending block stays within the viewport', () => {
      const wide = '一二三四五六七八九十'.repeat(6); // ~120 display cols （表示幅およそ 120 桁。全角文字は 1 文字 2 桁）
      const text = Array.from({ length: 20 }, () => wide).join('\n');
      const { lastFrame } = renderWithProviders(
        <MarkdownDisplay
          {...baseProps}
          text={text}
          isPending={true}
          contentWidth={20}
          availableTerminalHeight={10}
        />,
      );
      const output = (lastFrame() ?? '').replace(/\n+$/, '');
      expect(output.split('\n').length).toBeLessThanOrEqual(10);
    });
  });
});
