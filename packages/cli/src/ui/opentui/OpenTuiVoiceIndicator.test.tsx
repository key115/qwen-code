/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI 版の音声入力インジケーター OpenTuiVoiceIndicator
// （./OpenTuiVoiceIndicator.tsx）のテスト。録音中（recording）は音量メーターと「listening…」と
// 途中の文字起こし（interimText）を、文字起こし中・整形中は「◆ transcribing…」等を表示する。
// 「declaration parity」= Ink 版の表示と同じ見た目・改行・色の意図を宣言（React 要素ツリー）の段階で
// 再現できているかを確かめる、という意味。実際の描画はせず、コンポーネント関数を直接呼んで
// 返った React 要素ツリーを走査して検査する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createElement,
  isValidElement,
  type ReactNode,
  type ReactElement,
} from 'react';
import { RGBA, TextAttributes } from '@opentui/core';
import { OpenTuiVoiceIndicator } from './OpenTuiVoiceIndicator.js';

// 【補足】端末サイズを返すフックをモック化し、幅をテストごとに変えられるようにする。
const viewport = vi.hoisted(() => ({ width: 80, height: 24 }));
vi.mock('@opentui/react', () => ({ useTerminalDimensions: () => viewport }));
beforeEach(() => {
  viewport.width = 80;
});

// 【補足】OpenTUI の JSX ランタイムを React.createElement で要素を作るだけの実装に置き換える。
// これにより OpenTuiVoiceIndicator() の戻り値を、そのまま検査できる素の React 要素ツリーにする。
const buildJsxRuntime = vi.hoisted(() => async () => {
  const React = await import('react');
  const jsx = (
    type: unknown,
    props: Record<string, unknown> | null,
    key?: React.Key,
  ) =>
    React.createElement(
      type as React.ElementType,
      key === undefined ? props : { ...props, key },
    );
  return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
});
vi.mock('@opentui/react/jsx-runtime', buildJsxRuntime);
vi.mock('@opentui/react/jsx-dev-runtime', buildJsxRuntime);

type NativeElement = ReactElement<Record<string, unknown>>;

// 【補足】要素ツリーを深さ優先で平らな配列にする（子要素を再帰的にたどる）。
function elements(node: ReactNode): NativeElement[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props['children'] as ReactNode)];
}

// 【補足】要素ツリー内の文字列を連結して、表示されるテキストを得る。
function text(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  return isValidElement<Record<string, unknown>>(node)
    ? text(node.props['children'] as ReactNode)
    : '';
}

// 【補足】コンポーネントを関数として直接呼び、要素ツリーを得る（フック呼び出しはモック済み）。
// Parameters<typeof F>[0] は「関数 F の第 1 引数の型」を取り出す型演算。
function project(
  props: Parameters<typeof OpenTuiVoiceIndicator>[0],
): ReactNode {
  return OpenTuiVoiceIndicator(props) as unknown as ReactNode;
}

// 【補足】前景色 fg が RGB 近似値ではなく、端末パレットの番号指定（indexed、slot 番号）であることを確認する。
function indexedColor(node: NativeElement | undefined, slot: number) {
  expect(node).toBeDefined();
  const color = node!.props['fg'];
  expect(color).toBeInstanceOf(RGBA);
  expect((color as RGBA).intent).toBe('indexed');
  expect((color as RGBA).slot).toBe(slot);
}

describe('OpenTUI voice indicator declaration parity', () => {
  // 【補足】待機中（idle）は何も描画しないことを検証。
  it('renders nothing when idle', () => {
    expect(project({ status: 'idle' })).toBeNull();
  });

  // 【補足】音量レベル（audioLevel）から 16 マスのメーターを作る規則を検証。未指定・0・負・NaN・
  // 無限大は空、上限を超えた値は満杯に丸める。'half' の値は内部の音量スケールで半分になる値【推測】。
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
    const output = text(project({ status: 'recording', audioLevel: level }));
    expect(output).toContain(expected);
    expect(output).toContain('listening…');
  });

  // 【補足】transcribing / refining は録音中とは別の表示（メーターや listening… なし）になることを検証。
  it.each([
    { status: 'transcribing', expected: '◆ transcribing…' },
    { status: 'refining', expected: '◆ refining…' },
  ] as const)(
    'distinguishes $status from recording',
    ({ status, expected }) => {
      const output = text(project({ status }));
      expect(output).toBe(expected);
      expect(output).not.toContain('listening…');
    },
  );

  // 【補足】幅 12 桁のときに Ink 版と同じ位置で改行されることを検証。
  it.each([
    { status: 'transcribing', expected: '◆ transcrib\ning…' },
    { status: 'refining', expected: '◆ refining…' },
  ] as const)(
    'keeps Ink line boundaries for $status at 12 columns',
    ({ status, expected }) => {
      viewport.width = 12;
      expect(text(project({ status }))).toBe(expected);
    },
  );

  // 【補足】途中の文字起こしに含まれる端末制御シーケンス（ESC）を、表示前にエスケープして
  // 無害な文字列にすることを検証（文字を隠す等の端末操作を防ぐセキュリティ対策）。
  it('escapes interim terminal controls before projection', () => {
    const output = text(
      project({
        status: 'recording',
        interimText: 'partial\x1b[8m hidden\x1b[0m',
      }),
    );
    expect(output).toContain('partial\\u001b[8m hidden\\u001b[0m');
    expect(output).not.toContain('\x1b');
  });

  // 【補足】色を RGB 値の近似ではなく、Ink と同じ ANSI パレット番号（9=明るい赤、6=シアン等）で
  // 指定していることを検証。ユーザーの端末テーマに合わせた色になるようにするため。
  it('keeps Ink ANSI palette intent rather than only approximating its RGB values', () => {
    const nodes = elements(
      project({ status: 'recording', interimText: 'OWNED_PARTIAL' }),
    );
    indexedColor(
      nodes.find((node) => node.type === 'span' && text(node) === '● '),
      9,
    );
    indexedColor(
      nodes.find(
        (node) => node.type === 'span' && text(node) === '░░░░░░░░░░░░░░░░',
      ),
      6,
    );
    indexedColor(
      nodes.find(
        (node) => node.type === 'span' && text(node) === '  listening…',
      ),
      8,
    );
    for (const status of ['transcribing', 'refining'] as const) {
      indexedColor(
        elements(project({ status })).find((node) => node.type === 'span'),
        3,
      );
    }
  });

  // 【補足】途中の文字起こしは前景色を指定せず、DIM（薄く表示）属性だけを付けることを検証（Ink と同じ）。
  // attributes はビットフラグなので & で DIM ビットを取り出して比較する。
  it('dims the interim text without forcing a foreground color, like Ink', () => {
    const row = elements(
      project({ status: 'recording', interimText: 'OWNED_PARTIAL' }),
    ).find((node) => node.type === 'text' && text(node) === 'OWNED_PARTIAL');
    expect(row).toBeDefined();
    expect(row!.props['fg']).toBeUndefined();
    expect((Number(row!.props['attributes']) || 0) & TextAttributes.DIM).toBe(
      TextAttributes.DIM,
    );
  });

  // 【補足】スクリーンリーダーモードでは、メーターを出さず、読み上げ用の id を持つ
  // 1 行（状態＋途中テキスト）だけを出すことを検証。
  it.each([
    { status: 'recording', expected: 'listening…' },
    { status: 'transcribing', expected: 'transcribing…' },
    { status: 'refining', expected: 'refining…' },
  ] as const)(
    'speaks $status as a live row without the meter in screen-reader mode',
    ({ status, expected }) => {
      const nodes = elements(
        project({
          status,
          audioLevel: 1,
          interimText: 'hello world',
          screenReader: true,
        }),
      );
      const rows = nodes.filter((node) => node.type === 'text');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.props['id']).toBe('screen-reader-live-voice');
      expect(text(rows[0])).toBe(`${expected}\nhello world`);
      expect(text(rows[0])).not.toContain('█');
      expect(text(rows[0])).not.toContain('░');
    },
  );

  // 【補足】狭い親（幅 12）の下では、途中テキストを折り返さず（wrapMode:'none'）末尾を「…」で省略した
  // 1 行として宣言することを検証。
  it('declares an ellipsized single-line interim row under the same narrow parent', () => {
    viewport.width = 12;
    const long = 'ABCDEFGHIJKLMNOPQRST';
    const parent = createElement(
      'box',
      { width: 12 },
      project({ status: 'transcribing', interimText: long }),
    );
    expect(parent.props.width).toBe(12);
    const row = elements(parent).find(
      (node) => node.type === 'text' && text(node) === 'ABCDEFGHIJ…',
    );
    expect(row).toBeDefined();
    expect(row!.props['wrapMode']).toBe('none');
    // Actual native paint is verified separately; this asserts the row's text.
    // 日本語: 実際のネイティブ描画は別途検証している。ここでは行のテキストだけを確認する。
    expect(text(row)).toBe('ABCDEFGHIJ…');
  });
});
