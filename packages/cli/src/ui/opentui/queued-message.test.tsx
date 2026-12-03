/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * ink `QueuedMessageDisplay` parity: the queued prompts, their three-row cap,
 * the overflow row, the hint that fades after three reveals, and the
 * single-line truncation ink gets from `wrap="truncate"`.
 *
 * 日本語
 * ink 版 `QueuedMessageDisplay` との同等性（parity）テスト。キュー待ちのプロンプト表示、
 * 最大 3 行の上限、あふれた件数を示す行、3 回表示されると消えるヒント、そして ink が
 * `wrap="truncate"` で行っている 1 行への切り詰め、を検証する。
 */

// 【補足】このファイルの役割: queued-message.tsx（OpenTuiQueuedMessageDisplay）のテスト。
// 「キュー待ちメッセージ」とは、エージェントの応答中にユーザーが入力して送信待ちになった
// プロンプトのこと。OpenTUI 版の UI が、従来の ink 版 UI と同じ見た目・挙動になるかを確かめる。
// OpenTUI の box/text 要素を jsdom 上の div/span に置き換えて @testing-library/react で描画し、
// DOM のテキストを検査する方式をとっている。

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';

// 【補足】vi.hoisted() 内の値は vi.mock() のファクトリより先に評価されるため、モックから参照できる。
// buildJsxRuntime() は OpenTUI の JSX ランタイムの代用品で、'box' → div、'text' → span に変換し
// （props は捨てて key と children だけ渡す）、それ以外（関数コンポーネント等）は普通に React 要素を作る。
// state.dimensions は useTerminalDimensions() が返す端末サイズで、テストごとに書き換えられる。
const mocks = vi.hoisted(() => {
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return {
    buildJsxRuntime,
    state: { dimensions: { width: 100, height: 40 } },
  };
});

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
// theme.ts はモジュール読み込み時に SyntaxStyle を作るが、それには OpenTUI のネイティブ FFI が
// 必要で、テスト実行環境では使えない。そのため描画まわりの API をスタブ化する。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

vi.mock('@opentui/react', () => ({
  useTerminalDimensions: () => mocks.state.dimensions,
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

import { OpenTuiQueuedMessageDisplay } from './queued-message.js';

const queueRows = (messageQueue: readonly string[]): ReactElement => (
  <OpenTuiQueuedMessageDisplay messageQueue={messageQueue} />
);

describe('OpenTuiQueuedMessageDisplay', () => {
  it('renders nothing while the queue is empty', () => {
    const { container } = render(queueRows([]));
    expect(container.textContent).toBe('');
  });

  // 【補足】改行・タブ・連続空白を 1 つの空白に潰して 1 行で表示し、最後にヒント行が付くことを確認。
  // 複数行のプロンプトがそのまま出るとキュー表示の行数が崩れるため。
  it('shows each queued prompt on one flattened line', () => {
    const { container } = render(
      queueRows(['first\n  line\ttabbed', 'second']),
    );
    const rows = [...container.querySelectorAll('div > span')];
    expect(rows.map((row) => row.textContent)).toEqual([
      'first line tabbed',
      'second',
      'Ctrl+Q to queue · ↑ to edit queued messages',
    ]);
  });

  // 【補足】4 件あっても表示は 3 件までで、残りは「... (+1 more)」と件数だけ出ることを確認。
  it('caps the list at three rows and counts what it folds away', () => {
    const { container } = render(queueRows(['one', 'two', 'three', 'four']));
    const text = container.textContent ?? '';
    expect(text).toContain('three');
    expect(text).not.toContain('four');
    expect(text).toContain('... (+1 more)');
  });

  it('drops the hint once it has been shown three times', () => {
    // ink counts reveals, not renders: the hint fades once the user has seen
    // the queue appear three times.
    // ink は描画回数ではなく「表示された回数」を数える。キューが空→非空になるのを
    // 3 回見たら、ヒントは表示されなくなる。
    // 【補足】oneReveal() は「空 → 1 件 → 空」と再描画して 1 回分の出現を作り、その時ヒントが出ていたかを返す。
    const { container, rerender } = render(queueRows([]));
    const oneReveal = () => {
      rerender(queueRows(['queued']));
      const shown = (container.textContent ?? '').includes('Ctrl+Q');
      rerender(queueRows([]));
      return shown;
    };
    expect([1, 2, 3, 4].map(oneReveal)).toEqual([true, true, true, false]);
  });

  // 【補足】端末幅 22 のとき、80 文字のプロンプトが 19 文字 + 「…」に切り詰められることを確認。
  // （行頭の記号・余白の分だけ端末幅より短くなる。）try/finally で端末幅を必ず元に戻し、
  // 後続テストに影響させない。
  it("truncates a prompt to the row's own width, like ink's wrap=truncate", () => {
    mocks.state.dimensions = { width: 22, height: 40 };
    try {
      const { container } = render(queueRows(['q'.repeat(80)]));
      const row = container.querySelector('div > span');
      expect(row?.textContent).toBe(`${'q'.repeat(19)}…`);
    } finally {
      mocks.state.dimensions = { width: 100, height: 40 };
    }
  });

  it('strips terminal escapes from a queued prompt before it reaches the screen', () => {
    // UserRow prints this same string through sanitizeTerminalText once the
    // queue is consumed; the waiting row must not write escapes raw first.
    // キューが消費された後、UserRow はこの文字列を sanitizeTerminalText で無害化して表示する。
    // 待機中の行が先に生のエスケープシーケンスを書き出してはならない。
    // 【補足】ESC（\u001b）を含む文字列がそのまま端末に出ると、色変更や画面操作など
    // 意図しない端末制御が起きうる（セキュリティ・表示崩れの両面で問題）。
    const { container } = render(queueRows(['\u001b[31mred\u001b[0m']));
    const row = container.querySelector('div > span');
    expect(row?.textContent ?? '').not.toContain('\u001b');
  });
});
