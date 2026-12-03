/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <AnsiOutputText />（AnsiOutput.tsx）のテスト。
// AnsiOutputText は、シェルコマンドの出力を端末エミュレーターで解析した結果（AnsiOutput = 行の配列、
// 各行は色・太字などのスタイル付きトークン AnsiToken の配列）を Ink（React で端末 UI を作るライブラリ）で描画する。
// ink-testing-library の render() で仮想端末に描画し、lastFrame()（最後に描画された画面の文字列）を検証する。
// 主な検証点: テキストの連結、空行の保持、高さ制限時の末尾行の表示、幅（maxWidth）を超える行の切り詰め、
// 画面バッファからのコピー（テキスト選択）で行の区切りが保たれること。
import { render } from 'ink-testing-library';
import { AnsiOutputText } from './AnsiOutput.js';
import type { AnsiOutput, AnsiToken } from '@qwen-code/qwen-code-core';
import { getScreenBuffer } from '../selection/screen-buffer.js';
import { getSelectedText } from '../selection/selection-text.js';

// Helper to create a valid AnsiToken with default values
// 既定値を持つ正しい AnsiToken を作るヘルパー。
const createAnsiToken = (overrides: Partial<AnsiToken>): AnsiToken => ({
  text: '',
  bold: false,
  italic: false,
  underline: false,
  dim: false,
  inverse: false,
  fg: '#ffffff',
  bg: '#000000',
  ...overrides,
});

describe('<AnsiOutputText />', () => {
  it('renders a simple AnsiOutput object correctly', () => {
    const data: AnsiOutput = [
      [
        createAnsiToken({ text: 'Hello, ' }),
        createAnsiToken({ text: 'world!' }),
      ],
    ];
    const { lastFrame } = render(<AnsiOutputText data={data} maxWidth={80} />);
    expect(lastFrame()).toBe('Hello, world!');
  });

  it('correctly applies all the styles', () => {
    const data: AnsiOutput = [
      [
        createAnsiToken({ text: 'Bold', bold: true }),
        createAnsiToken({ text: 'Italic', italic: true }),
        createAnsiToken({ text: 'Underline', underline: true }),
        createAnsiToken({ text: 'Dim', dim: true }),
        createAnsiToken({ text: 'Inverse', inverse: true }),
      ],
    ];
    // Note: ink-testing-library doesn't render styles, so we can only check the text.
    // We are testing that it renders without crashing.
    // 日本語
    // 注意: ink-testing-library はスタイルを描画しないので、確認できるのはテキストだけ。
    // ここではクラッシュせずに描画できることを検証している。
    const { lastFrame } = render(<AnsiOutputText data={data} maxWidth={80} />);
    expect(lastFrame()).toBe('BoldItalicUnderlineDimInverse');
  });

  it('correctly applies foreground and background colors', () => {
    const data: AnsiOutput = [
      [
        createAnsiToken({ text: 'Red FG', fg: '#ff0000' }),
        createAnsiToken({ text: 'Blue BG', bg: '#0000ff' }),
      ],
    ];
    // Note: ink-testing-library doesn't render colors, so we can only check the text.
    // We are testing that it renders without crashing.
    // 日本語
    // 注意: ink-testing-library は色を描画しないので、確認できるのはテキストだけ。
    // ここではクラッシュせずに描画できることを検証している。
    const { lastFrame } = render(<AnsiOutputText data={data} maxWidth={80} />);
    expect(lastFrame()).toBe('Red FGBlue BG');
  });

  it('handles empty lines and empty tokens', () => {
    const data: AnsiOutput = [
      [createAnsiToken({ text: 'First line' })],
      [],
      [createAnsiToken({ text: 'Third line' })],
      [createAnsiToken({ text: '' })],
    ];
    const { lastFrame } = render(<AnsiOutputText data={data} maxWidth={80} />);
    const output = lastFrame();
    expect(output).toBeDefined();
    const lines = output!.split('\n');
    expect(lines[0]).toBe('First line');
    // Empty AnsiLines are preserved as blank rows so shell output layout
    // matches the terminal it came from.
    // 日本語
    // 空の行（AnsiLine）は空白行として残し、シェル出力のレイアウトが元の端末と一致するようにする。
    expect(lines[1]).toBe('');
    expect(lines[2]).toBe('Third line');
  });

  // 【補足】描画結果の画面バッファ（screen buffer）から全範囲を選択してコピーしたとき、
  // スタイルが付いていても行ごとに改行で区切られたテキストになることを確認する（マウス選択コピー機能向け）。
  // sx/sy は選択開始の列/行、ex/ey は終了の列/行。
  it('copies styled rows with hard line boundaries', () => {
    const data: AnsiOutput = [
      [createAnsiToken({ text: 'first', bold: true })],
      [createAnsiToken({ text: 'second', fg: '#ff0000' })],
    ];
    const { stdout } = render(<AnsiOutputText data={data} maxWidth={80} />);
    const frame = getScreenBuffer(
      stdout as unknown as NodeJS.WriteStream,
    )!.frame!;

    expect(
      getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      }),
    ).toBe('first\nsecond');
  });

  // 【補足】availableTerminalHeight（使える行数）が 2 なら、最新の末尾 2 行だけを表示する。
  // シェル出力では最新の行が重要なので、先頭側を切り捨てる。
  it('respects the availableTerminalHeight prop and slices the lines correctly', () => {
    const data: AnsiOutput = [
      [createAnsiToken({ text: 'Line 1' })],
      [createAnsiToken({ text: 'Line 2' })],
      [createAnsiToken({ text: 'Line 3' })],
      [createAnsiToken({ text: 'Line 4' })],
    ];
    const { lastFrame } = render(
      <AnsiOutputText data={data} availableTerminalHeight={2} maxWidth={80} />,
    );
    const output = lastFrame();
    expect(output).not.toContain('Line 1');
    expect(output).not.toContain('Line 2');
    expect(output).toContain('Line 3');
    expect(output).toContain('Line 4');
  });

  it('renders a large AnsiOutput object without crashing', () => {
    const largeData: AnsiOutput = [];
    for (let i = 0; i < 1000; i++) {
      largeData.push([createAnsiToken({ text: `Line ${i}` })]);
    }
    const { lastFrame } = render(
      <AnsiOutputText data={largeData} maxWidth={80} />,
    );
    // We are just checking that it renders something without crashing.
    // 何かしら描画され、クラッシュしないことだけを確認している。
    expect(lastFrame()).toBeDefined();
  });

  it('truncates wide lines to fit within maxWidth', () => {
    const wideText = 'A'.repeat(100);
    const data: AnsiOutput = [[createAnsiToken({ text: wideText })]];
    const { lastFrame } = render(<AnsiOutputText data={data} maxWidth={20} />);
    const output = lastFrame()!;
    // The line should be truncated to fit within maxWidth
    // 行は maxWidth 以内に収まるよう切り詰められるべき。
    expect(output.length).toBeLessThanOrEqual(20);
  });

  it('truncates multi-token wide lines (styled-column output) to maxWidth', () => {
    // Mirrors the real-world shape produced by commands like `gh run list`:
    // a single logical row composed of many styled-column tokens whose
    // combined width far exceeds the available box width. This exercises
    // the MaxSizedBox row.segments.length === 0 path, where truncation
    // depends on per-token wrap="truncate" + ink's flex layout rather
    // than MaxSizedBox performing the crop itself.
    // 日本語
    // `gh run list` のようなコマンドが実際に出力する形を再現する: 1 つの論理行が多数のスタイル付き列トークンで
    // 構成され、その合計幅が表示可能な幅を大きく超える。これは MaxSizedBox の
    // row.segments.length === 0 の経路を通す。この経路では MaxSizedBox 自身が切り取るのではなく、
    // トークンごとの wrap="truncate" と Ink の flex レイアウトによって切り詰めが行われる。
    const data: AnsiOutput = [
      [
        createAnsiToken({ text: 'STATUS  ', bold: true }),
        createAnsiToken({ text: 'TITLE  ', bold: true }),
        createAnsiToken({ text: 'WORKFLOW  ', bold: true }),
        createAnsiToken({ text: 'BRANCH  ', bold: true }),
        createAnsiToken({ text: 'EVENT  ', bold: true }),
        createAnsiToken({ text: 'ID  ', bold: true }),
        createAnsiToken({ text: 'ELAPSED  ', bold: true }),
        createAnsiToken({ text: 'AGE', bold: true }),
      ],
    ];
    const maxWidth = 30;
    const { lastFrame } = render(
      <AnsiOutputText data={data} maxWidth={maxWidth} />,
    );
    const output = lastFrame()!;
    for (const line of output.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(maxWidth);
    }
  });
});
