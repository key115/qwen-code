/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 音声入力中に表示されるインジケーター（VoiceIndicator.tsx）のテスト。
// 状態（idle / recording / transcribing / refining）に応じて、録音中の音量メーター（16 マスのバー）や
// 文字起こし途中のテキスト（interimText）を表示する部品。
// 検証観点: (1) 文字起こし結果に混入した制御文字の無害化、(2) 異常な音量値でもメーターが壊れない、
// (3) 状態ごとの表示、(4) 狭い幅での折り返し・切り詰め、(5) テキストの色指定。
import { describe, expect, it } from 'vitest';
import { render } from 'ink-testing-library';
import { Box } from 'ink';
import { type ReactElement, type ReactNode } from 'react';
import { VoiceIndicator } from './VoiceIndicator.js';

describe('<VoiceIndicator />', () => {
  // 【補足】文字起こし途中のテキストに ANSI エスケープシーケンス（\x1b[8m = 文字を隠す 等）が含まれていても、
  // 端末に解釈させず「\u001b」という見える文字列に置き換えて表示することを確認。
  // 外部（音声認識サービス）由来の文字列で端末表示を改ざんされないためのセキュリティ対策。
  it('sanitizes streaming interim transcript text', () => {
    const { lastFrame } = render(
      <VoiceIndicator
        status="recording"
        interimText={'partial\x1b[8m hidden\x1b[0m'}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('partial\\u001b[8m hidden\\u001b[0m');
    expect(frame).not.toContain('\x1b[8m');
  });

  // 【補足】音量（audioLevel）が NaN でもメーターを空の状態（░ × 16）で描画し、例外や表示崩れを起こさないことを確認。
  it('renders the meter when audioLevel is NaN', () => {
    const { lastFrame } = render(
      <VoiceIndicator status="recording" audioLevel={Number.NaN} />,
    );

    expect(lastFrame()).toContain('░'.repeat(16));
  });

  // 【補足】音量の各種入力値（未指定・0・負数・NaN・±Infinity・半分・最大・最大超過）に対するメーター表示を表形式で確認。
  // 範囲外の値は 0〜1 に丸められる（クランプ）。$name はテスト名に各ケースの name を埋め込む vitest の書式。
  it.each([
    { name: 'absent', level: undefined, expected: '░░░░░░░░░░░░░░░░' },
    { name: 'zero', level: 0, expected: '░░░░░░░░░░░░░░░░' },
    { name: 'negative', level: -1, expected: '░░░░░░░░░░░░░░░░' },
    { name: 'NaN', level: Number.NaN, expected: '░░░░░░░░░░░░░░░░' },
    {
      name: 'positive infinity',
      level: Infinity,
      expected: '░░░░░░░░░░░░░░░░',
    },
    {
      name: 'negative infinity',
      level: -Infinity,
      expected: '░░░░░░░░░░░░░░░░',
    },
    { name: 'half', level: 0.041666666666666664, expected: '████████░░░░░░░░' },
    { name: 'full', level: 1, expected: '████████████████' },
    { name: 'above full', level: 2, expected: '████████████████' },
  ])('shows the independent $name meter expectation', ({ level, expected }) => {
    const { lastFrame } = render(
      <VoiceIndicator status="recording" audioLevel={level} />,
    );
    expect(lastFrame()).toContain(expected);
    expect(lastFrame()).toContain('listening…');
  });

  // 【補足】待機中（idle）は何も表示しないことを確認。
  it('renders nothing when idle', () => {
    const { lastFrame } = render(<VoiceIndicator status="idle" />);
    expect(lastFrame() ?? '').toBe('');
  });

  // 【補足】文字起こし中（transcribing）・整形中（refining）は録音中とは別の表示（◆ と状態名）になり、
  // 「listening…」が出ないことを確認。
  it.each([
    { status: 'transcribing', expected: '◆ transcribing…' },
    { status: 'refining', expected: '◆ refining…' },
  ] as const)(
    'distinguishes $status from recording',
    ({ status, expected }) => {
      const { lastFrame } = render(<VoiceIndicator status={status} />);
      expect(lastFrame()).toContain(expected);
      expect(lastFrame()).not.toContain('listening…');
    },
  );

  // 【補足】幅 12 列の親 Box の中で、状態表示の実際の折り返し位置がどうなるかを固定する（transcribing は 2 行に折り返す）。
  it.each([
    { status: 'transcribing', expected: ' ◆ transcrib\n ing…' },
    { status: 'refining', expected: ' ◆ refining…' },
  ] as const)(
    'keeps the actual $status line boundaries at 12 columns',
    ({ status, expected }) => {
      const { lastFrame } = render(
        <Box width={12} flexDirection="column">
          <VoiceIndicator status={status} />
        </Box>,
      );
      expect(lastFrame()).toBe(expected);
    },
  );

  // 【補足】狭い親の幅で、文字起こし途中のテキストが折り返さず末尾に省略記号（…）を付けて切り詰められることを確認。
  it('truncates interim text at the real narrow parent width with an ellipsis', () => {
    const { lastFrame } = render(
      <Box width={12} flexDirection="column">
        <VoiceIndicator
          status="transcribing"
          interimText="ABCDEFGHIJKLMNOPQRST"
        />
      </Box>,
    );
    expect(lastFrame()?.split('\n').at(-1)).toBe(' ABCDEFGHIJ…');
  });

  // 【補足】コンポーネントを関数として直接呼び出し、返された React 要素ツリーの props を検査する。
  // 途中テキストは dimColor（薄い表示）だけを指定し、前景色（color）を固定しないこと（テーマの色を尊重するため）、
  // および wrap='truncate-end'（末尾切り詰め）であることを確認。
  it('dims the interim text without forcing a foreground color', () => {
    const tree = VoiceIndicator({
      status: 'recording',
      interimText: 'OWNED_PARTIAL',
    }) as ReactElement<{ children: ReactNode[] }>;
    const row = tree.props.children[1] as ReactElement<Record<string, unknown>>;
    expect(row.props['children']).toBe('OWNED_PARTIAL');
    expect(row.props['dimColor']).toBe(true);
    expect(row.props['color']).toBeUndefined();
    expect(row.props['wrap']).toBe('truncate-end');
  });
});
