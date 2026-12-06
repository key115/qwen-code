/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { Writable } from 'node:stream';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import { describe, expect, it } from 'vitest';
import type { Diff, Frame } from './frame.js';
import { LogUpdate } from './log-update.js';
import {
  CellWidth,
  CharPool,
  createScreen,
  HyperlinkPool,
  setCellAt,
  StylePool,
} from './screen.js';
import { writeDiffToTerminal, type Terminal } from './terminal.js';
import { PhysicalTerminalModel } from './testing/physical-terminal-model.js';
import { eraseToEndOfLine } from './termio/csi.js';
import { LINK_END } from './termio/osc.js';

// 【補足】このファイルの役割: log-update.ts の LogUpdate（前フレームと今フレームを比べて、端末へ送る最小限の
// 操作列 Diff を作る差分描画エンジン）のテスト。特に「メイン画面（main screen）」での扱いを検証する。
// メイン画面では、端末の行数を超えた上の行はスクロール履歴（scrollback）に流れ、カーソルで書き換えられない。
// そのため LogUpdate は状況に応じて次の 3 通りを使い分ける。テストはどれが選ばれるかを主に確認している:
//   1. 差分のみ書く（通常）
//   2. eraseViewport: 端末に見えている範囲だけ消して描き直す（スクロール履歴は残す）
//   3. clearTerminal: 画面と履歴を全部消してフレーム全体を描き直す（リサイズ・記録の差し替え時）
// 検証には 2 種類の端末シミュレーターを使う:
//   - @xterm/headless の Terminal（VS Code などが使う xterm.js の画面なし版）: 実際の端末に近い結果を得る
//   - testing/physical-terminal-model.ts の PhysicalTerminalModel: 履歴の各行の同一性（ID）や
//     ユーザーが見ている位置まで追跡できるテスト用モデル

// 【補足】テスト用フレームの生成オプション。height は論理フレーム（描画内容全体）の行数、
// viewportHeight は端末の行数。height > viewportHeight だと上の行がスクロール履歴にあふれた状態を表す。
// backgroundRows / hyperlinkRows で指定した行には背景色・ハイパーリンクを付ける。cursorY の既定値は height（最終行の次）。
type FrameOptions = {
  height: number;
  viewportHeight: number;
  width?: number;
  viewportWidth?: number;
  lines?: string[];
  backgroundRows?: number[];
  hyperlinkRows?: number[];
  cursorX?: number;
  cursorY?: number;
};

// 【補足】テストごとに新しい LogUpdate と、文字列の配列から Frame（Screen + viewport + cursor）を作る frame() を返す。
// StylePool / CharPool / HyperlinkPool は、スタイル・文字・リンクを ID に変換して共有する仕組み（Flyweight パターンに近い）。
// LogUpdate は内部状態（どこまでがスクロール履歴に入ったか等）を持つため、1 つのテスト内で render() を連続で呼ぶ。
function createHarness() {
  const stylePool = new StylePool();
  const charPool = new CharPool();
  const hyperlinkPool = new HyperlinkPool();
  const backgroundStyleId = stylePool.intern([
    {
      type: 'ansi',
      code: '\x1b[48;2;52;56;58m',
      endCode: '\x1b[49m',
    },
  ]);

  const frame = ({
    height,
    viewportHeight,
    width = 10,
    viewportWidth = width,
    lines = [],
    backgroundRows = [],
    hyperlinkRows = [],
    cursorX = 0,
    cursorY = height,
  }: FrameOptions): Frame => {
    const screen = createScreen(
      width,
      height,
      stylePool,
      charPool,
      hyperlinkPool,
    );

    const backgroundRowSet = new Set(backgroundRows);
    const hyperlinkRowSet = new Set(hyperlinkRows);
    for (let y = 0; y < Math.min(lines.length, height); y++) {
      const line = lines[y] ?? '';
      const hasBackground = backgroundRowSet.has(y);
      const columnsToWrite = hasBackground
        ? width
        : Math.min(line.length, width);
      for (let x = 0; x < columnsToWrite; x++) {
        setCellAt(screen, x, y, {
          char: line[x] ?? ' ',
          styleId: hasBackground ? backgroundStyleId : stylePool.none,
          width: CellWidth.Narrow,
          hyperlink: hyperlinkRowSet.has(y)
            ? 'https://example.com/row'
            : undefined,
        });
      }
    }

    return {
      screen,
      viewport: { width: viewportWidth, height: viewportHeight },
      cursor: { x: cursorX, y: cursorY, visible: true },
    };
  };

  return {
    frame,
    log: new LogUpdate({ isTTY: true, stylePool }),
    stylePool,
  };
}

// 【補足】Diff（パッチの配列）に指定した種類のパッチが含まれるか。Diff[number]['type'] は
// 「配列要素の型の type プロパティの型」（ユニオン型の文字列リテラル）を取り出す型レベルの操作。
function hasPatch<T extends Diff[number]['type']>(
  diff: Diff,
  type: T,
): boolean {
  return diff.some((patch) => patch.type === type);
}

// 【補足】Diff のうち、端末に実際に書く文字列（stdout パッチ）だけを連結する。どの行が描き直されたかの確認に使う。
function stdoutContent(diff: Diff): string {
  return diff
    .filter((patch) => patch.type === 'stdout')
    .map((patch) => patch.content)
    .join('');
}

// 【補足】本番と同じ writeDiffToTerminal() で Diff をエスケープシーケンス付きの文字列に変換する。
// 出力先の Writable は受け取ったチャンクを output に溜めるだけのダミー。
function serialize(diff: Diff): string {
  let output = '';
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const terminal: Terminal = { stdout: sink, stderr: new Writable() };
  writeDiffToTerminal(terminal, diff, true);
  return output;
}

// 【補足】xterm の write() は非同期で解析するため、完了コールバックを Promise に包んで await できるようにする。
function writeToHeadlessTerminal(
  terminal: HeadlessTerminal,
  output: string,
): Promise<void> {
  return new Promise((resolve) => terminal.write(output, resolve));
}

// 【補足】xterm のバッファー全体（スクロール履歴＋表示中の行）を行ごとの文字列で取り出す。
function readHeadlessTerminalLines(terminal: HeadlessTerminal): string[] {
  const buffer = terminal.buffer.active;
  return Array.from({ length: buffer.length }, (_, index) =>
    buffer.getLine(index)?.translateToString(true) ?? '',
  );
}

// 【補足】幅変更のテスト用に、指定幅で折り返した長文を含むフレームの行を作る。
// 幅が変わると折り返し位置が変わるため、古い折り返し結果が端末に残っていないかを検出できる。
const RESIZE_REPLAY_TEXT =
  'I need to inspect a long render frame while the terminal repeatedly changes width without retaining stale wrapped snapshots.';

function buildResizeReplayLines(width: number): string[] {
  const contentWidth = Math.max(1, width - 2);
  const wrapped: string[] = [];
  for (let index = 0; index < RESIZE_REPLAY_TEXT.length; index += contentWidth) {
    wrapped.push(RESIZE_REPLAY_TEXT.slice(index, index + contentWidth));
  }

  return [
    ...Array.from({ length: 8 }, (_, index) => `history-${index}`),
    'Thinking',
    ...wrapped,
    'Bash(git diff --stat)',
    'input',
    'status',
  ];
}

describe('LogUpdate main-screen scrollback protocol', () => {
  // 【補足】長い差分（440 行）を表示する承認ダイアログを閉じてフレームが短くなったとき、
  // 既に履歴に入った会話（WELCOME_HEADER など）を再出力して重複させないことを検証する長いシナリオ。
  // 明示的なリセット（forceReset）の有無 × 履歴の長短の 4 パターン。流れ:
  //   1. シェルの履歴 → 初期フレーム → 承認ダイアログ（大きくあふれる）を描画
  //   2. ダイアログを閉じる: eraseViewport（見える範囲のみ再描画）で、clearTerminal は使わない
  //   3. 続けて描画・復旧リセットしても、見出しは 1 回だけ
  //   4. 履歴に入った行（先頭行）の変更は書かない（空の Diff）
  //   5. 再び伸ばしてもカーソルがずれず末尾 41 行が正しい
  //   6. 明示的な記録の差し替え（forceTranscriptReplacement）では古い内容を全部消す
  it.each([
    { explicitReset: false, longHistory: false },
    { explicitReset: true, longHistory: false },
    { explicitReset: false, longHistory: true },
    { explicitReset: true, longHistory: true },
  ])(
    'does not replay committed history when a tall approval closes (reset: $explicitReset, long history: $longHistory)',
    async ({ explicitReset, longHistory }) => {
      const { frame, log } = createHarness();
      const width = 80;
      const rows = 30;
      const terminal = new HeadlessTerminal({
        cols: width,
        rows,
        allowProposedApi: true,
        scrollback: 2000,
      });
      const history = [
        'WELCOME_HEADER', '/goal snake', 'Thinking',
        ...(longHistory ? Array.from({ length: 56 }, (_, i) => `COMMITTED_REPLY_${i}`) : []),
        'Bash(ls)',
      ];
      const options = { viewportHeight: rows, width };
      const before = frame({ ...options, height: history.length + 1, lines: [...history, 'input'] });
      const approvalLines = [
        ...history,
        ...Array.from({ length: 440 }, (_, i) => `DIFF_LINE_${i + 1}`),
        'Apply this change?',
      ];
      const approval = frame({
        ...options,
        height: approvalLines.length,
        lines: approvalLines,
      });
      const afterLines = [...history, 'Write(index.html) running', 'input'];
      const after = frame({ ...options, height: afterLines.length, lines: afterLines });
      try {
        await writeToHeadlessTerminal(terminal, 'SHELL_HISTORY\r\n');
        await writeToHeadlessTerminal(terminal, serialize(log.render(
          frame({ ...options, height: 0 }), before,
        )));
        await writeToHeadlessTerminal(terminal, serialize(log.render(before, approval)));
        if (explicitReset) log.forceReset('recovery');
        const diff = log.render(approval, after);
        expect(hasPatch(diff, 'eraseViewport')).toBe(true);
        expect(hasPatch(diff, 'clearTerminal')).toBe(false);
        expect(stdoutContent(diff)).not.toContain('WELCOME_HEADER');
        expect(stdoutContent(diff)).not.toContain('Bash(ls)');
        await writeToHeadlessTerminal(terminal, serialize(diff));

        let lines = readHeadlessTerminalLines(terminal).filter(Boolean);
        expect(lines.filter((line) => line === 'WELCOME_HEADER')).toHaveLength(1);
        expect(lines.filter((line) => line === 'Bash(ls)')).toHaveLength(1);
        expect(lines).toContain('SHELL_HISTORY');
        expect(lines).toContain('DIFF_LINE_400');
        expect(lines.slice(-2)).toEqual(['Write(index.html) running', 'input']);

        // Keep rendering after the shortened logical frame. Its committed
        // prefix still lives in scrollback, not at the top of the viewport.
        // 論理フレームを短くした後も描画を続ける。
        // 既に確定した先頭部分はスクロール履歴にあり、表示領域の先頭にはない。
        const continuedLines = [
          ...history,
          'Write(index.html) done',
          'The snake game is ready.',
          'input',
        ];
        const continued = frame({
          ...options, height: continuedLines.length, lines: continuedLines,
        });
        await writeToHeadlessTerminal(terminal, serialize(log.render(after, continued)));
        log.forceReset('recovery');
        await writeToHeadlessTerminal(terminal, serialize(log.render(continued, continued)));
        lines = readHeadlessTerminalLines(terminal).filter(Boolean);
        expect(lines.filter((line) => line === 'WELCOME_HEADER')).toHaveLength(1);
        expect(lines.slice(-3)).toEqual(continuedLines.slice(-3));
        expect(log.render(continued, continued)).toEqual([]);

        const offscreenChanged = frame({
          ...options,
          height: continuedLines.length,
          lines: ['UPDATED_HEADER', ...continuedLines.slice(1)],
        });
        expect(log.render(continued, offscreenChanged)).toEqual([]);

        // Grow past a full viewport again. The logical and physical cursors
        // must stay aligned when the shortened frame resumes normal scrolling.
        // 再び表示領域全体を超えるまで伸ばす。
        // 短くしたフレームから通常のスクロールに戻る時も、論理カーソルと物理カーソルが一致しなければならない。
        const grownLines = [
          'UPDATED_HEADER', ...history.slice(1),
          ...Array.from({ length: 40 }, (_, i) => `REPLY_LINE_${i}`),
          'input',
        ];
        const grown = frame({
          ...options, height: grownLines.length, lines: grownLines,
        });
        await writeToHeadlessTerminal(terminal, serialize(log.render(offscreenChanged, grown)));
        lines = readHeadlessTerminalLines(terminal).filter(Boolean);
        expect(lines.filter((line) => line === 'WELCOME_HEADER')).toHaveLength(1);
        expect(lines).not.toContain('UPDATED_HEADER');
        expect(lines.slice(-41)).toEqual(grownLines.slice(-41));

        // An explicit transcript replacement still clears the old transcript.
        // 明示的に記録を置き換える場合は、従来どおり以前の記録を消去する。
        const replacementLines = ['NEW_SESSION', 'input'];
        const replacement = frame({
          ...options, height: replacementLines.length, lines: replacementLines,
        });
        log.forceTranscriptReplacement();
        await writeToHeadlessTerminal(terminal, serialize(log.render(grown, replacement)));
        expect(readHeadlessTerminalLines(terminal).filter(Boolean)).toEqual(replacementLines);
      } finally {
        terminal.dispose();
      }
    },
  );

  // 【補足】「retained origin」は、LogUpdate が覚えている「論理フレームの何行目から端末に見えているか」
  // （log-update.ts の viewportStart）。承認ダイアログを閉じた後にフレームが 0 / 2 / 6 行まで縮んだら
  // その記憶を手放し、続く描画（status:0 → status:1）が正しい位置に上書きされることを確認する。
  it.each([0, 2, 6])(
    'releases the retained origin when the logical frame shrinks to %i rows',
    async (remainingRows) => {
      const { frame, log } = createHarness();
      const width = 24;
      const viewportHeight = 5;
      const makeFrame = (lines: string[]) => frame({
        width, viewportHeight, height: lines.length, lines,
      });
      const history = Array.from({ length: 6 }, (_, i) => `history-${i}`);
      const empty = makeFrame([]);
      const approval = makeFrame([
        ...history,
        ...Array.from({ length: 20 }, (_, i) => `diff-${i}`),
      ]);
      const closed = makeFrame([...history, 'ready', 'input']);
      const shortenedLines = history.slice(0, remainingRows);
      const shortened = makeFrame(shortenedLines);
      const resumedLines = [...shortenedLines, 'input', 'status:0'];
      const resumed = makeFrame(resumedLines);
      const updatedLines = [...shortenedLines, 'input', 'status:1'];
      const updated = makeFrame(updatedLines);
      const terminal = new HeadlessTerminal({
        cols: width, rows: viewportHeight, allowProposedApi: true,
      });
      try {
        for (const [prev, next] of [
          [empty, approval], [approval, closed], [closed, shortened],
          [shortened, resumed], [resumed, updated],
        ]) {
          await writeToHeadlessTerminal(terminal, serialize(log.render(prev, next)));
        }
        const buffer = terminal.buffer.active;
        const activeLines = Array.from({ length: viewportHeight }, (_, i) =>
          buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '',
        );
        expect(activeLines).toContain('input');
        expect(activeLines).toContain('status:1');
        expect(activeLines).not.toContain('status:0');
      } finally {
        terminal.dispose();
      }
    },
  );

  // 【補足】リサイズや記録の差し替えで clearTerminal（全消去）した後は、retained origin も捨てて 0 行目から
  // 数え直すこと。そうしないと次の差分が古い位置基準で書かれ、表示が崩れる。
  it.each(['resize', 'transcript'] as const)(
    'drops the retained origin on a destructive %s reset',
    async (kind) => {
      const { frame, log } = createHarness();
      const width = 24;
      let viewportHeight = 5;
      const makeFrame = (lines: string[]) => frame({
        width, viewportHeight, height: lines.length, lines,
      });
      const history = Array.from({ length: 6 }, (_, i) => `history-${i}`);
      const empty = makeFrame([]);
      const approval = makeFrame([
        ...history,
        ...Array.from({ length: 20 }, (_, i) => `diff-${i}`),
      ]);
      const closedLines = [...history, 'ready', 'input'];
      const closed = makeFrame(closedLines);
      const terminal = new HeadlessTerminal({
        cols: width, rows: viewportHeight, allowProposedApi: true,
      });
      try {
        await writeToHeadlessTerminal(terminal, serialize(log.render(empty, approval)));
        await writeToHeadlessTerminal(terminal, serialize(log.render(approval, closed)));
        if (kind === 'resize') {
          viewportHeight = 10;
          terminal.resize(width, viewportHeight);
        } else {
          log.forceTranscriptReplacement();
        }
        const resetLines = kind === 'resize' ? closedLines : ['new-session', 'input'];
        const resetFrame = makeFrame(resetLines);
        const diff = log.render(closed, resetFrame);
        expect(hasPatch(diff, 'clearTerminal')).toBe(true);
        await writeToHeadlessTerminal(terminal, serialize(diff));
        const changed = makeFrame(['updated-header', ...resetLines.slice(1)]);
        await writeToHeadlessTerminal(terminal, serialize(log.render(resetFrame, changed)));
        expect(readHeadlessTerminalLines(terminal).filter(Boolean)).toEqual([
          'updated-header', ...resetLines.slice(1),
        ]);
      } finally {
        terminal.dispose();
      }
    },
  );

  // 【補足】承認ダイアログを閉じて基準位置が再設定された後、表示する履歴の範囲が 2 行ずれて
  // 下に rail（補助表示）が増えても、入力欄・ステータスなどの操作部分が端末の見える範囲に正しく出ること。
  it('keeps controls reachable when a history-window shift follows an approval rebase', async () => {
    const { frame, log } = createHarness();
    const width = 24;
    const viewportHeight = 5;
    const makeFrame = (lines: string[]) => frame({
      width, viewportHeight, height: lines.length, lines,
    });
    const history = Array.from({ length: 6 }, (_, i) => `history-${i}`);
    const empty = makeFrame([]);
    const approval = makeFrame([
      ...history,
      ...Array.from({ length: 20 }, (_, i) => `diff-${i}`),
    ]);
    const closed = makeFrame([...history, 'mode', 'input', 'status']);
    const shifted = makeFrame([
      ...history.slice(2), 'mode', 'input', 'status', 'rail-0', 'rail-1',
    ]);
    const terminal = new HeadlessTerminal({
      cols: width, rows: viewportHeight, allowProposedApi: true,
    });
    try {
      for (const [prev, next] of [
        [empty, approval], [approval, closed], [closed, shifted],
      ]) {
        await writeToHeadlessTerminal(terminal, serialize(log.render(prev, next)));
      }
      const buffer = terminal.buffer.active;
      const activeLines = Array.from({ length: viewportHeight }, (_, i) =>
        buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '',
      );
      expect(activeLines).toEqual(['input', 'status', 'rail-0', 'rail-1', '']);
    } finally {
      terminal.dispose();
    }
  });

  // 【補足】高さ 8・端末 5 行なので先頭行は履歴側にある。その行だけが変わっても書けないので、何も出力しない。
  it('skips a stable offscreen change while advancing the logical frame', () => {
    const { frame, log } = createHarness();
    const prev = frame({
      height: 8,
      viewportHeight: 5,
      lines: ['old'],
    });
    const next = frame({
      height: 8,
      viewportHeight: 5,
      lines: ['new'],
    });

    const diff = log.render(prev, next);

    expect(diff).toEqual([]);
  });

  // 【補足】あふれていても、見えている行（6 行目）の変更は通常の差分として書く（再構築はしない）。
  it('still writes a visible change in an overflowing frame', () => {
    const { frame, log } = createHarness();
    const lines = Array.from({ length: 8 }, () => '');
    lines[6] = 'old';
    const nextLines = [...lines];
    nextLines[6] = 'new';

    const diff = log.render(
      frame({ height: 8, viewportHeight: 5, lines }),
      frame({ height: 8, viewportHeight: 5, lines: nextLines }),
    );

    expect(hasPatch(diff, 'eraseViewport')).toBe(false);
    expect(stdoutContent(diff)).toContain('new');
  });

  // 【補足】行が増えるときも、見えない先頭行の変更（old → new）は書かず、追加された行だけ書く。
  it('skips offscreen rewrites while appending newly grown rows', () => {
    const { frame, log } = createHarness();
    const prevLines = ['old', '', '', '', '', '', '', 'tail'];
    const nextLines = ['new', '', '', '', '', '', '', 'tail', 'append'];

    const diff = log.render(
      frame({ height: 8, viewportHeight: 5, lines: prevLines }),
      frame({ height: 9, viewportHeight: 5, lines: nextLines }),
    );

    expect(hasPatch(diff, 'eraseViewport')).toBe(false);
    expect(stdoutContent(diff)).not.toContain('new');
    expect(stdoutContent(diff)).toContain('append');
  });

  // 【補足】/quit 時に入力欄などが終了メッセージに置き換わり行数が増えても、再構築や全消去をせず
  // 差分で書くこと（終了後もユーザーが会話をスクロールして読めるように履歴を残す）。
  it('keeps an overflowing conversation reachable when quit output replaces controls', () => {
    const { frame, log } = createHarness();
    const history = Array.from(
      { length: 8 },
      (_, index) => `history-${index}`,
    );
    const previousLines = [...history, 'mode', 'input', 'status'];
    const quittingLines = [
      ...history,
      '/quit',
      'goodbye',
      'session',
      'resume',
    ];

    const diff = log.render(
      frame({
        height: previousLines.length,
        viewportHeight: 5,
        lines: previousLines,
      }),
      frame({
        height: quittingLines.length,
        viewportHeight: 5,
        lines: quittingLines,
      }),
    );

    expect(hasPatch(diff, 'eraseViewport')).toBe(false);
    expect(hasPatch(diff, 'clearTerminal')).toBe(false);
    expect(stdoutContent(diff)).toContain('/quit');
    expect(stdoutContent(diff)).toContain('resume');
  });

  // 【補足】縮小と同時に見えない行も変わった場合は差分では追い切れないので、eraseViewport で見える範囲を作り直す。
  // ただしスクロール履歴は消さない（clearTerminal ではない）。
  it('resets the viewport when an offscreen change accompanies shrink', () => {
    const { frame, log } = createHarness();
    const prev = frame({ height: 8, viewportHeight: 5, lines: ['old'] });
    const next = frame({ height: 7, viewportHeight: 5, lines: ['new'] });

    const diff = log.render(prev, next);

    expect(hasPatch(diff, 'eraseViewport')).toBe(true);
    expect(hasPatch(diff, 'clearTerminal')).toBe(false);
  });

  // 【補足】あふれていたフレームが端末に収まる高さまで縮んだら、eraseViewport で全行を描き直す。
  it('resets when an overflowing frame shrinks back into the viewport', () => {
    const { frame, log } = createHarness();
    const restoredLines = [
      'history-0',
      'history-1',
      'prompt',
      'status',
    ];

    const diff = log.render(
      frame({ height: 8, viewportHeight: 5 }),
      frame({
        height: restoredLines.length,
        viewportHeight: 5,
        lines: restoredLines,
      }),
    );

    expect(hasPatch(diff, 'eraseViewport')).toBe(true);
    expect(stdoutContent(diff)).toContain('history-0');
    expect(stdoutContent(diff)).toContain('status');
  });

  // 【補足】末尾 1 行が消えるだけで、その行がカーソルの届く範囲なら、clear パッチで行単位に消す（再構築しない）。
  it('uses incremental clearing for a reachable tail shrink', () => {
    const { frame, log } = createHarness();
    const prevLines = Array.from({ length: 8 }, () => '');
    prevLines[7] = 'remove';

    const diff = log.render(
      frame({ height: 8, viewportHeight: 5, lines: prevLines }),
      frame({ height: 7, viewportHeight: 5 }),
    );

    expect(hasPatch(diff, 'eraseViewport')).toBe(false);
    expect(hasPatch(diff, 'clear')).toBe(true);
  });

  // 【補足】入力補完の候補（suggest-0〜5）が閉じて 5 行縮んでもまだあふれている場合、
  // 末尾 5 行を clear で消し、履歴部分（history-*）は再出力しないこと。
  it('keeps incremental tail clearing when the closed frame still overflows', () => {
    const { frame, log } = createHarness();
    const history = Array.from({ length: 8 }, (_, index) => `history-${index}`);
    const previousLines = [
      ...history,
      'prompt',
      'suggest-0',
      'suggest-1',
      'suggest-2',
      'suggest-3',
      'suggest-4',
      'suggest-5',
    ];
    const nextLines = [...history, 'prompt', 'status'];

    const diff = log.render(
      frame({
        height: previousLines.length,
        viewportHeight: 8,
        lines: previousLines,
      }),
      frame({
        height: nextLines.length,
        viewportHeight: 8,
        lines: nextLines,
      }),
    );

    expect(diff).toContainEqual({ type: 'clear', count: 5 });
    expect(hasPatch(diff, 'eraseViewport')).toBe(false);
    expect(hasPatch(diff, 'clearTerminal')).toBe(false);
    expect(stdoutContent(diff)).not.toBe('');
    expect(stdoutContent(diff)).not.toContain('history-');
  });

  // 【補足】縮む行数（10 行）が端末の行数（5 行）を超える場合は、行単位の消去では届かないので再構築する。
  it('resets when a tail shrink exceeds the viewport', () => {
    const { frame, log } = createHarness();

    const diff = log.render(
      frame({ height: 20, viewportHeight: 5 }),
      frame({ height: 10, viewportHeight: 5 }),
    );

    expect(hasPatch(diff, 'eraseViewport')).toBe(true);
  });

  // 【補足】端末の幅・高さが変わったら（内容が収まっていても）、clearTerminal で全消去して描き直す。
  // 幅が変わると端末側が既存の行を折り返し直してしまい、位置の追跡が信用できなくなるため。
  it('uses destructive resets when resized frames stay fully visible', () => {
    const widthHarness = createHarness();
    const widthDiff = widthHarness.log.render(
      widthHarness.frame({
        height: 3,
        viewportHeight: 5,
        width: 10,
      }),
      widthHarness.frame({
        height: 3,
        viewportHeight: 5,
        width: 12,
      }),
    );
    expect(hasPatch(widthDiff, 'clearTerminal')).toBe(true);
    expect(hasPatch(widthDiff, 'eraseViewport')).toBe(false);

    const heightHarness = createHarness();
    const heightDiff = heightHarness.log.render(
      heightHarness.frame({ height: 3, viewportHeight: 5 }),
      heightHarness.frame({ height: 3, viewportHeight: 4 }),
    );
    expect(hasPatch(heightDiff, 'clearTerminal')).toBe(true);
    expect(hasPatch(heightDiff, 'eraseViewport')).toBe(false);

    const heightGrowHarness = createHarness();
    const heightGrowDiff = heightGrowHarness.log.render(
      heightGrowHarness.frame({ height: 3, viewportHeight: 4 }),
      heightGrowHarness.frame({ height: 3, viewportHeight: 5 }),
    );
    expect(hasPatch(heightGrowDiff, 'clearTerminal')).toBe(true);
    expect(hasPatch(heightGrowDiff, 'eraseViewport')).toBe(false);
  });

  // 【補足】あふれているフレームのリサイズでも、全消去してフレーム全体（履歴部分を含む）を出し直す。
  // 幅と高さが同時に変わる場合、新たにあふれる場合、同時に縮む場合も同様。
  it('replays the full frame for overflowing resize changes', () => {
    const widthHarness = createHarness();
    const widthDiff = widthHarness.log.render(
      widthHarness.frame({
        height: 6,
        viewportHeight: 5,
        width: 10,
        lines: ['history-0'],
      }),
      widthHarness.frame({
        height: 6,
        viewportHeight: 5,
        width: 12,
        lines: ['history-0'],
      }),
    );
    expect(hasPatch(widthDiff, 'clearTerminal')).toBe(true);
    expect(hasPatch(widthDiff, 'eraseViewport')).toBe(false);
    expect(stdoutContent(widthDiff)).toContain('history-0');

    const heightHarness = createHarness();
    const heightDiff = heightHarness.log.render(
      heightHarness.frame({ height: 6, viewportHeight: 5 }),
      heightHarness.frame({ height: 6, viewportHeight: 4 }),
    );
    expect(hasPatch(heightDiff, 'clearTerminal')).toBe(true);
    expect(hasPatch(heightDiff, 'eraseViewport')).toBe(false);

    const newlyOverflowingHarness = createHarness();
    const newlyOverflowingDiff = newlyOverflowingHarness.log.render(
      newlyOverflowingHarness.frame({
        height: 4,
        viewportHeight: 5,
        width: 12,
      }),
      newlyOverflowingHarness.frame({
        height: 6,
        viewportHeight: 5,
        width: 8,
      }),
    );
    expect(hasPatch(newlyOverflowingDiff, 'clearTerminal')).toBe(true);

    const simultaneousShrinkHarness = createHarness();
    const simultaneousShrinkDiff = simultaneousShrinkHarness.log.render(
      simultaneousShrinkHarness.frame({
        height: 8,
        viewportHeight: 10,
      }),
      simultaneousShrinkHarness.frame({
        height: 4,
        viewportHeight: 5,
      }),
    );
    expect(hasPatch(simultaneousShrinkDiff, 'clearTerminal')).toBe(true);
  });

  // 【補足】幅を何度も変えても、古い幅で折り返したフレームが履歴に溜まらず、最終的な端末の内容が
  // 最後の幅のフレームと完全に一致すること（'Thinking' が 1 回だけ）。
  it('does not accumulate stale wrapped frames across repeated width changes', async () => {
    const { frame, log } = createHarness();
    const rows = 10;
    const initialWidth = 40;
    const terminal = new HeadlessTerminal({
      cols: initialWidth,
      rows,
      allowProposedApi: true,
      scrollback: 200,
    });
    const initialLines = buildResizeReplayLines(initialWidth);
    let previousFrame = frame({
      height: 0,
      viewportHeight: rows,
      width: initialWidth,
    });
    let nextFrame = frame({
      height: initialLines.length,
      viewportHeight: rows,
      width: initialWidth,
      lines: initialLines,
    });
    await writeToHeadlessTerminal(
      terminal,
      serialize(log.render(previousFrame, nextFrame)),
    );
    previousFrame = nextFrame;

    let finalLines = initialLines;
    for (const width of [32, 48, 26, 44]) {
      terminal.resize(width, rows);
      finalLines = buildResizeReplayLines(width);
      nextFrame = frame({
        height: finalLines.length,
        viewportHeight: rows,
        width,
        lines: finalLines,
      });
      const diff = log.render(previousFrame, nextFrame);
      expect(hasPatch(diff, 'clearTerminal')).toBe(true);
      expect(hasPatch(diff, 'eraseViewport')).toBe(false);
      await writeToHeadlessTerminal(terminal, serialize(diff));
      previousFrame = nextFrame;
    }

    const nonEmptyLines = readHeadlessTerminalLines(terminal).filter(
      (line) => line.length > 0,
    );
    expect(nonEmptyLines).toEqual(finalLines);
    expect(nonEmptyLines.filter((line) => line === 'Thinking')).toHaveLength(1);
    expect(log.render(previousFrame, previousFrame)).toEqual([]);
  });

  // 【補足】メイン会話 ⇔ サブエージェントの記録のように表示する記録を切り替えるとき、
  // 先頭パッチが clearTerminal（reason: 'transcript-switch'）になり、もう一方の内容が履歴にも残らないこと。
  it('replaces the complete terminal history when switching transcripts', async () => {
    const { frame, log } = createHarness();
    const width = 24;
    const rows = 5;
    const terminal = new HeadlessTerminal({
      cols: width,
      rows,
      allowProposedApi: true,
      scrollback: 200,
    });
    const emptyFrame = frame({
      height: 0,
      viewportHeight: rows,
      width,
    });
    const mainLines = Array.from(
      { length: 8 },
      (_, index) => `main-only-${index}`,
    );
    const mainFrame = frame({
      height: mainLines.length,
      viewportHeight: rows,
      width,
      lines: mainLines,
    });
    await writeToHeadlessTerminal(
      terminal,
      serialize(log.render(emptyFrame, mainFrame)),
    );

    const agentLines = Array.from(
      { length: 7 },
      (_, index) => `agent-only-${index}`,
    );
    const agentFrame = frame({
      height: agentLines.length,
      viewportHeight: rows,
      width,
      lines: agentLines,
    });
    log.forceTranscriptReplacement();
    const agentDiff = log.render(mainFrame, agentFrame);
    expect(agentDiff[0]).toEqual({
      type: 'clearTerminal',
      reason: 'transcript-switch',
    });
    expect(hasPatch(agentDiff, 'eraseViewport')).toBe(false);
    expect(stdoutContent(agentDiff)).toContain('agent-only-0');
    await writeToHeadlessTerminal(terminal, serialize(agentDiff));

    const agentBuffer = readHeadlessTerminalLines(terminal).filter(
      (line) => line.length > 0,
    );
    expect(agentBuffer).toEqual(agentLines);
    expect(agentBuffer.some((line) => line.includes('main-only'))).toBe(false);
    expect(log.render(agentFrame, agentFrame)).toEqual([]);

    log.forceTranscriptReplacement();
    const mainDiff = log.render(agentFrame, mainFrame);
    expect(mainDiff[0]).toEqual({
      type: 'clearTerminal',
      reason: 'transcript-switch',
    });
    await writeToHeadlessTerminal(terminal, serialize(mainDiff));

    const mainBuffer = readHeadlessTerminalLines(terminal).filter(
      (line) => line.length > 0,
    );
    expect(mainBuffer).toEqual(mainLines);
    expect(mainBuffer.some((line) => line.includes('agent-only'))).toBe(false);
    expect(log.render(mainFrame, mainFrame)).toEqual([]);
  });

  // 【補足】記録の差し替え直後に「読み込み中」を表示し、後から非同期に本体が届いた場合でも、
  // 追加の全消去なしに、元のメイン会話や「読み込み中」の表示が端末に残らないこと。
  it('keeps an asynchronously loaded transcript isolated after replacement', async () => {
    const { frame, log } = createHarness();
    const width = 24;
    const rows = 5;
    const terminal = new HeadlessTerminal({
      cols: width,
      rows,
      allowProposedApi: true,
      scrollback: 200,
    });
    const mainLines = Array.from(
      { length: 8 },
      (_, index) => `main-before-load-${index}`,
    );
    const mainFrame = frame({
      height: mainLines.length,
      viewportHeight: rows,
      width,
      lines: mainLines,
    });
    const emptyFrame = frame({
      height: 0,
      viewportHeight: rows,
      width,
    });
    await writeToHeadlessTerminal(
      terminal,
      serialize(log.render(emptyFrame, mainFrame)),
    );

    const loadingLines = ['Loading transcript...', 'input', 'rail'];
    const loadingFrame = frame({
      height: loadingLines.length,
      viewportHeight: rows,
      width,
      lines: loadingLines,
    });
    log.forceTranscriptReplacement();
    await writeToHeadlessTerminal(
      terminal,
      serialize(log.render(mainFrame, loadingFrame)),
    );

    const agentLines = Array.from(
      { length: 7 },
      (_, index) => `loaded-agent-${index}`,
    );
    const agentFrame = frame({
      height: agentLines.length,
      viewportHeight: rows,
      width,
      lines: agentLines,
    });
    const loadedDiff = log.render(loadingFrame, agentFrame);
    expect(hasPatch(loadedDiff, 'clearTerminal')).toBe(false);
    await writeToHeadlessTerminal(terminal, serialize(loadedDiff));

    const agentBuffer = readHeadlessTerminalLines(terminal).filter(
      (line) => line.length > 0,
    );
    expect(agentBuffer).toEqual(agentLines);
    expect(agentBuffer.some((line) => line.includes('main-before-load'))).toBe(
      false,
    );
    expect(agentBuffer).not.toContain('Loading transcript...');
    expect(log.render(agentFrame, agentFrame)).toEqual([]);
  });

  // 【補足】「読み込み中」の仮表示自体があふれていた場合は、読み込み完了時にもう一度
  // forceTranscriptReplacement() で全消去し、仮表示の行が履歴に残らないようにする。
  it('replaces an overflowing loading transcript when lazy loading settles', async () => {
    const { frame, log } = createHarness();
    const width = 28;
    const rows = 5;
    const terminal = new HeadlessTerminal({
      cols: width,
      rows,
      allowProposedApi: true,
      scrollback: 200,
    });
    const emptyFrame = frame({
      height: 0,
      viewportHeight: rows,
      width,
    });
    const loadingLines = Array.from({ length: 9 }, (_, index) =>
      index === 1 ? 'Loading transcript...' : `fallback-row-${index}`,
    );
    const loadingFrame = frame({
      height: loadingLines.length,
      viewportHeight: rows,
      width,
      lines: loadingLines,
    });
    log.forceTranscriptReplacement();
    await writeToHeadlessTerminal(
      terminal,
      serialize(log.render(emptyFrame, loadingFrame)),
    );

    const loadedLines = Array.from(
      { length: 13 },
      (_, index) => `complete-agent-row-${index}`,
    );
    const loadedFrame = frame({
      height: loadedLines.length,
      viewportHeight: rows,
      width,
      lines: loadedLines,
    });
    log.forceTranscriptReplacement();
    const loadedDiff = log.render(loadingFrame, loadedFrame);
    expect(hasPatch(loadedDiff, 'clearTerminal')).toBe(true);
    await writeToHeadlessTerminal(terminal, serialize(loadedDiff));

    const terminalLines = readHeadlessTerminalLines(terminal).filter(
      (line) => line.length > 0,
    );
    expect(terminalLines).toEqual(loadedLines);
    expect(terminalLines).not.toContain('Loading transcript...');
    expect(terminalLines.some((line) => line.includes('fallback-row'))).toBe(
      false,
    );
  });

  // 【補足】あふれていた状態から端末の高さを広げた場合。clearTerminal でフレーム全体を出し直すので、
  // 結果として端末上の内容（履歴を含む）は全行がそのまま揃っていることを確認する。
  it('keeps viewport growth scrollback-preserving after an overflowing frame', async () => {
    const { frame, log } = createHarness();
    const width = 20;
    const initialRows = 5;
    const expandedRows = 8;
    const lines = Array.from({ length: 8 }, (_, index) => `row-${index}`);
    const terminal = new HeadlessTerminal({
      cols: width,
      rows: initialRows,
      allowProposedApi: true,
      scrollback: 200,
    });
    const emptyFrame = frame({
      height: 0,
      viewportHeight: initialRows,
      width,
    });
    const overflowingFrame = frame({
      height: lines.length,
      viewportHeight: initialRows,
      width,
      lines,
    });
    await writeToHeadlessTerminal(
      terminal,
      serialize(log.render(emptyFrame, overflowingFrame)),
    );

    terminal.resize(width, expandedRows);
    const expandedFrame = frame({
      height: lines.length,
      viewportHeight: expandedRows,
      width,
      lines,
    });
    const diff = log.render(overflowingFrame, expandedFrame);
    expect(hasPatch(diff, 'clearTerminal')).toBe(true);
    expect(hasPatch(diff, 'eraseViewport')).toBe(false);
    await writeToHeadlessTerminal(terminal, serialize(diff));

    const nonEmptyLines = readHeadlessTerminalLines(terminal).filter(
      (line) => line.length > 0,
    );
    expect(nonEmptyLines).toEqual(lines);
    expect(log.render(expandedFrame, expandedFrame)).toEqual([]);
  });

  // 【補足】端末の高さが増える場合も、あふれの有無にかかわらず clearTerminal を使う。
  it('uses destructive resets for viewport growth', () => {
    const overflowHarness = createHarness();
    const overflowDiff = overflowHarness.log.render(
      overflowHarness.frame({ height: 8, viewportHeight: 5 }),
      overflowHarness.frame({ height: 8, viewportHeight: 6 }),
    );
    expect(hasPatch(overflowDiff, 'clearTerminal')).toBe(true);
    expect(hasPatch(overflowDiff, 'eraseViewport')).toBe(false);

    const visibleHarness = createHarness();
    const visibleDiff = visibleHarness.log.render(
      visibleHarness.frame({ height: 3, viewportHeight: 5 }),
      visibleHarness.frame({ height: 3, viewportHeight: 6 }),
    );
    expect(hasPatch(visibleDiff, 'clearTerminal')).toBe(true);
    expect(hasPatch(visibleDiff, 'eraseViewport')).toBe(false);
  });

  // 【補足】引数なしの forceReset()（復旧要求）では、メイン画面なら eraseViewport（reason: 'recovery'）で作り直す。
  it('uses the same viewport reset builder for explicit recovery', () => {
    const { frame, log } = createHarness();
    const current = frame({ height: 8, viewportHeight: 5 });
    log.forceReset();

    const diff = log.render(current, current);

    expect(diff[0]).toEqual({
      type: 'eraseViewport',
      rows: 5,
      reason: 'recovery',
    });
  });

  // 【補足】代替画面（render の第 3 引数 altScreen = true）では履歴が無いので、復旧は clearTerminal で全消去する。
  it('keeps full clear for alternate-screen recovery', () => {
    const { frame, log } = createHarness();
    const current = frame({ height: 8, viewportHeight: 5 });
    log.forceReset();

    const diff = log.render(current, current, true);

    expect(diff[0]).toEqual({
      type: 'clearTerminal',
      reason: 'recovery',
    });
  });

  // 【補足】縮小で再構築する場合も、見えている末尾（d〜g）だけを描き、画面消去（ESC[2J）や
  // 履歴消去（ESC[3J）を出さないこと。PhysicalTerminalModel で、ユーザーが履歴をスクロールして見ていても
  // 履歴の行 ID と見ている先頭行が変わらない（読んでいる位置が飛ばない）ことまで確認する。
  it('repaints only the visible tail and preserves scrollback identity', () => {
    const { frame, log } = createHarness();
    const prev = frame({
      height: 8,
      viewportHeight: 5,
      lines: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
    });
    const next = frame({
      height: 7,
      viewportHeight: 5,
      lines: ['x', 'b', 'c', 'd', 'e', 'f', 'g'],
    });

    const diff = log.render(prev, next);
    const painted = stdoutContent(diff);
    const output = serialize(diff);
    expect(output).not.toContain('\x1b[2J');
    expect(output).not.toContain('\x1b[3J');
    expect(painted).not.toContain('x');
    expect(painted).not.toContain('b');
    expect(painted).not.toContain('c');
    expect(painted).toContain('d');
    expect(painted).toContain('g');

    const terminal = new PhysicalTerminalModel(10, 5);
    terminal.write('history-1\r\nhistory-2\r\nold-1\r\nold-2\r\nold-3\r\nold-4');
    terminal.scrollViewportToScrollbackRow(0);
    const scrollbackIds = terminal.scrollbackRowIds;
    const viewedTopIdentity = terminal.viewedTopIdentity;

    terminal.write(serialize(diff));

    expect(terminal.scrollbackRowIds).toEqual(scrollbackIds);
    expect(terminal.viewedTopIdentity).toBe(viewedTopIdentity);
    expect(terminal.activeLines).toEqual(['d', 'e', 'f', 'g', '']);
    expect(terminal.cursor).toEqual({ x: 0, y: 4 });
  });

  // 【補足】表示する履歴の上限（cap）が進んで先頭が切り替わるのと、ストリーミング中の応答更新
  // （stream-v1 → stream-v2）が同じフレームで起きた場合。eraseViewport で見える範囲だけ作り直し、
  // 履歴の同一性を保つこと。
  it('preserves scrollback identity when a cap advance and stream update share a frame', () => {
    const { frame, log } = createHarness();
    const previousLines = [
      ...Array.from({ length: 11 }, (_, index) => `old-${index}`),
      'context',
      'stream-v1',
      'tool',
      'input',
      'status',
      'footer',
    ];
    const nextLines = [
      'window-start',
      'context-a',
      'context-b',
      'stream-v2',
      'input',
      'status',
      'footer',
    ];

    const previousFrame = frame({
      height: previousLines.length,
      viewportHeight: 5,
      lines: previousLines,
    });
    const nextFrame = frame({
      height: nextLines.length,
      viewportHeight: 5,
      lines: nextLines,
    });
    const diff = log.render(previousFrame, nextFrame);

    expect(hasPatch(diff, 'eraseViewport')).toBe(true);
    expect(hasPatch(diff, 'clearTerminal')).toBe(false);
    expect(stdoutContent(diff)).not.toContain('window-start');
    expect(stdoutContent(diff)).toContain('stream-v2');

    const terminal = new PhysicalTerminalModel(10, 5);
    terminal.write('history-1\r\nhistory-2\r\nold-a\r\nold-b\r\nold-c\r\nold-d');
    terminal.scrollViewportToScrollbackRow(0);
    const scrollbackIds = terminal.scrollbackRowIds;
    const viewedTopIdentity = terminal.viewedTopIdentity;

    terminal.write(serialize(diff));

    expect(terminal.scrollbackRowIds).toEqual(scrollbackIds);
    expect(terminal.viewedTopIdentity).toBe(viewedTopIdentity);
    expect(terminal.activeLines).toEqual([
      'stream-v2',
      'input',
      'status',
      'footer',
      '',
    ]);
    expect(log.render(nextFrame, nextFrame)).toEqual([]);
  });

  // 【補足】同じく cap が進むフレームで、実行中のサブエージェント表示（agent-rail）が消える場合も、
  // 履歴を消さずに見える範囲から取り除けること。
  it('removes a live rail during a cap advance without clearing scrollback', () => {
    const { frame, log } = createHarness();
    const previousLines = [
      ...Array.from({ length: 11 }, (_, index) => `old-${index}`),
      'stream',
      'agent-rail',
      'input',
      'status',
      'footer',
    ];
    const nextLines = [
      'window-start',
      'context-a',
      'context-b',
      'stream',
      'input',
      'status',
      'footer',
    ];

    const previousFrame = frame({
      height: previousLines.length,
      viewportHeight: 5,
      lines: previousLines,
    });
    const nextFrame = frame({
      height: nextLines.length,
      viewportHeight: 5,
      lines: nextLines,
    });
    const diff = log.render(previousFrame, nextFrame);
    const output = serialize(diff);

    expect(hasPatch(diff, 'eraseViewport')).toBe(true);
    expect(hasPatch(diff, 'clearTerminal')).toBe(false);
    expect(output).not.toContain('\x1b[2J');
    expect(output).not.toContain('\x1b[3J');
    expect(stdoutContent(diff)).not.toContain('agent-rail');

    const terminal = new PhysicalTerminalModel(10, 5);
    terminal.write('history-1\r\nhistory-2\r\nstream\r\nagent-rail\r\ninput\r\nstatus');
    terminal.scrollViewportToScrollbackRow(0);
    const scrollbackIds = terminal.scrollbackRowIds;
    const viewedTopIdentity = terminal.viewedTopIdentity;

    terminal.write(output);

    expect(terminal.scrollbackRowIds).toEqual(scrollbackIds);
    expect(terminal.viewedTopIdentity).toBe(viewedTopIdentity);
    expect(terminal.activeLines).toEqual([
      'stream',
      'input',
      'status',
      'footer',
      '',
    ]);
    expect(log.render(nextFrame, nextFrame)).toEqual([]);
  });

  // 【補足】背景色付きの行（input）を短い文字列（ok、リンク付き）に置き換えるとき、
  // 行末消去（CSI K）は 1 回だけで、その前にリンク終了（LINK_END）と背景色リセット（ESC[49m）を出すこと。
  // 順序が逆だと、消去した部分が背景色やリンク付きで塗られてしまう。
  it('erases a removed styled tail once with the default rendition', () => {
    const { frame, log } = createHarness();
    const width = 8;
    const viewportHeight = 5;
    const emptyFrame = frame({ height: 0, viewportHeight, width });
    const previousFrame = frame({
      height: 1,
      viewportHeight,
      width,
      lines: ['input'],
      backgroundRows: [0],
    });
    const nextFrame = frame({
      height: 1,
      viewportHeight,
      width,
      lines: ['ok'],
      hyperlinkRows: [0],
    });
    const terminal = new PhysicalTerminalModel(width, viewportHeight);

    terminal.write(serialize(log.render(emptyFrame, previousFrame)));
    const diff = log.render(previousFrame, nextFrame);
    const output = serialize(diff);
    terminal.write(output);

    expect(output.split(eraseToEndOfLine())).toHaveLength(2);
    expect(output.indexOf(LINK_END)).toBeLessThan(
      output.indexOf(eraseToEndOfLine()),
    );
    expect(output.indexOf('\x1b[49m')).toBeLessThan(
      output.indexOf(eraseToEndOfLine()),
    );
    expect(terminal.activeLines[0]).toBe('ok');
    expect(terminal.activeBackgroundMask[0]).toBe('');
  });

  // 【補足】全角文字（'你'、2 セル幅）が末尾から消える場合、行末消去 1 回で消し、
  // 全角文字の 2 セル目に置かれる詰め物（spacer）セルを文字として出力しないこと。
  it('erases a removed wide-character tail without rendering its spacer', () => {
    const { frame, log, stylePool } = createHarness();
    const previousFrame = frame({
      height: 1,
      viewportHeight: 5,
      lines: ['ab'],
    });
    setCellAt(previousFrame.screen, 2, 0, {
      char: '你',
      styleId: stylePool.none,
      width: CellWidth.Wide,
      hyperlink: undefined,
    });
    const nextFrame = frame({
      height: 1,
      viewportHeight: 5,
      lines: ['ab'],
    });

    const diff = log.render(previousFrame, nextFrame);
    const output = serialize(diff);

    expect(output.split(eraseToEndOfLine())).toHaveLength(2);
    expect(stdoutContent(diff)).not.toContain('你');
    expect(hasPatch(diff, 'eraseViewport')).toBe(false);
  });

  // 【補足】同じ行の離れた 2 か所の変更では、2 か所目へ列の絶対指定（cursorTo、CHA）で移動し、
  // 横方向の相対移動（cursorMove）を使わないこと。相対移動は全角文字などで列の計算がずれやすい【推測】。
  it('uses an absolute column for separated changes on the same row', () => {
    const { frame, log } = createHarness();
    const previousFrame = frame({
      height: 1,
      viewportHeight: 5,
      lines: ['aXaaaY'],
    });
    const nextFrame = frame({
      height: 1,
      viewportHeight: 5,
      lines: ['aPaaaQ'],
    });

    const diff = log.render(previousFrame, nextFrame);

    expect(diff).toContainEqual({ type: 'cursorTo', col: 6 });
    expect(
      diff.some(
        (patch) =>
          patch.type === 'cursorMove' && patch.y === 0 && patch.x !== 0,
      ),
    ).toBe(false);
  });

  // 【補足】複雑な回帰シナリオ: rail が一度隠れて高さが 22 → 18 に縮み、次のフレームで履歴の基準（anchor）が
  // 4 行進むと同時に rail が再表示されて高さは 18 のまま、というケース。高さが変わらないので変化が
  // 見えにくいが、見える範囲（入力欄の枠 ▄ / ▀ や背景色付きの入力行を含む）を正しく修復し、
  // 再構築や全消去なしで履歴の同一性も保つことを確認する。activeBackgroundMask の '#' は背景色付きのセル。
  it('repairs the active tail when an anchor advance is masked by transient growth', () => {
    const { frame, log } = createHarness();
    const width = 12;
    const viewportHeight = 8;
    const topEdge = '▄'.repeat(width);
    const bottomEdge = '▀'.repeat(width);
    const history = Array.from(
      { length: 13 },
      (_, index) => `history-${index + 2}`,
    );
    const emptyFrame = frame({ height: 0, viewportHeight, width });
    const previousFrame = frame({
      height: 22,
      viewportHeight,
      width,
      lines: [
        ...history,
        'mode',
        topEdge,
        'input',
        bottomEdge,
        'status',
        'rail-0',
        'rail-1',
        'rail-2',
        'rail-3',
      ],
      backgroundRows: [15],
    });
    const railHiddenFrame = frame({
      height: 18,
      viewportHeight,
      width,
      lines: [
        ...history,
        'mode',
        topEdge,
        'input',
        bottomEdge,
        'status',
      ],
      backgroundRows: [15],
    });
    const anchorAdvancedFrame = frame({
      height: 18,
      viewportHeight,
      width,
      lines: [
        ...Array.from(
          { length: 11 },
          (_, index) => `history-${index + 6}`,
        ),
        'mode',
        topEdge,
        'input',
        bottomEdge,
        'status',
        'rail-0',
        'rail-1',
      ],
      backgroundRows: [13],
    });
    const terminal = new PhysicalTerminalModel(width, viewportHeight);

    terminal.write(serialize(log.render(emptyFrame, previousFrame)));
    terminal.scrollViewportToScrollbackRow(0);
    const scrollbackIds = terminal.scrollbackRowIds;
    const viewedTopIdentity = terminal.viewedTopIdentity;
    terminal.write(serialize(log.render(previousFrame, railHiddenFrame)));
    const diff = log.render(railHiddenFrame, anchorAdvancedFrame);
    const output = serialize(diff);
    terminal.write(output);

    expect(anchorAdvancedFrame.screen.height).toBe(
      railHiddenFrame.screen.height,
    );
    expect(hasPatch(diff, 'eraseViewport')).toBe(false);
    expect(hasPatch(diff, 'clearTerminal')).toBe(false);
    expect(output).not.toContain('\x1b[2J');
    expect(output).not.toContain('\x1b[3J');
    expect(terminal.scrollbackRowIds).toEqual(scrollbackIds);
    expect(terminal.viewedTopIdentity).toBe(viewedTopIdentity);
    expect(terminal.activeLines).toEqual([
      'mode',
      topEdge,
      'input',
      bottomEdge,
      'status',
      'rail-0',
      'rail-1',
      '',
    ]);
    expect(terminal.activeBackgroundMask).toEqual([
      '',
      '',
      '############',
      '',
      '',
      '',
      '',
      '',
    ]);
    expect(log.render(anchorAdvancedFrame, anchorAdvancedFrame)).toEqual([]);
  });

  // 【補足】リセット後、端末の実際のカーソル位置と LogUpdate が追跡する仮想カーソルが一致すること
  // （frame の cursor (2,1) に置かれる）。ずれると以降の相対移動がすべて狂う。
  it('keeps the physical and virtual cursor aligned after reset', () => {
    const { frame, log } = createHarness();
    const current = frame({
      height: 3,
      viewportHeight: 5,
      lines: ['one', 'two', 'three'],
      cursorX: 2,
      cursorY: 1,
    });
    log.forceReset();

    const terminal = new PhysicalTerminalModel(10, 5);
    terminal.write(serialize(log.render(current, current)));

    expect(terminal.activeLines.slice(0, 3)).toEqual(['one', 'two', 'three']);
    expect(terminal.cursor).toEqual({ x: 2, y: 1 });
  });

  // 【補足】変化の無いフレームでは何も出力しない（無駄な書き込みでちらつかせない）。
  it('produces no repeated output for an unchanged post-reset frame', () => {
    const { frame, log } = createHarness();
    const current = frame({
      height: 8,
      viewportHeight: 5,
      lines: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
    });

    expect(log.render(current, current)).toEqual([]);
  });
});
