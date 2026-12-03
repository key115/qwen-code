/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /advisor コマンド（別モデルに現在の作業をレビューさせる機能）の結果を
// 会話履歴に表示するコンポーネント AdvisorMessage.tsx のテスト。
// - ヘッダーに実際に使われたモデル名、本文に Markdown のレビュー内容が出ること
// - 描画幅が親から渡される containerWidth（無ければ端末幅）に従うこと
// - 実行中（isPending）のライブ領域では高さが制限され、残り行が「more lines」として省略されること
// を検証する。
import { describe, expect, it } from 'vitest';
import { renderWithProviders } from '../../../test-utils/render.js';
import { AdvisorMessage } from './AdvisorMessage.js';

describe('AdvisorMessage', () => {
  it('renders the resolved model in the header and the review body', () => {
    const { lastFrame } = renderWithProviders(
      <AdvisorMessage
        text={'## Verdict\nThe approach is sound.'}
        model="qwen3-max"
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('/advisor');
    expect(output).toContain('qwen3-max');
    expect(output).toContain('Verdict');
    expect(output).toContain('The approach is sound.');
  });

  // 【補足】process.stdout.columns（端末の桁数）を一時的に 80 に書き換え、containerWidth=30 を
  // 渡したときに端末幅ではなく 30 桁基準で折り返されるかを確認する。
  // Object.defineProperty で書き換え、finally で元のプロパティ記述子（descriptor）に戻すことで
  // 他のテストに影響を残さない（元々無かった場合は delete する）。
  it('lays out content at containerWidth, not terminal width', () => {
    const original = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    Object.defineProperty(process.stdout, 'columns', {
      value: 80,
      configurable: true,
    });
    try {
      const { lastFrame } = renderWithProviders(
        <AdvisorMessage
          text={'```\n' + 'x'.repeat(80) + '\n```'}
          model="m"
          containerWidth={30}
        />,
      );

      const output = lastFrame() ?? '';
      // contentWidth derives from containerWidth (30 - 4 chrome = 26), so the
      // 80-char code line wraps near 26 chars. Ignoring the prop would lay it
      // out at the 80-column terminal width (76 chars) instead.
      // contentWidth は containerWidth から求まる（30 − 枠などの装飾 4 = 26）ので、
      // 80 文字のコード行は 26 文字前後で折り返される。prop を無視すると
      // 80 桁の端末幅（76 文字）でレイアウトされてしまう。
      // 【補足】そのため「20 文字の連続 x はある / 40 文字の連続 x はない」で判定している。
      expect(output).toContain('x'.repeat(20));
      expect(output).not.toContain('x'.repeat(40));
    } finally {
      if (original) {
        Object.defineProperty(process.stdout, 'columns', original);
      } else {
        delete (process.stdout as unknown as Record<string, unknown>)[
          'columns'
        ];
      }
    }
  });

  it('falls back to terminal width when containerWidth is omitted', () => {
    const original = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    Object.defineProperty(process.stdout, 'columns', {
      value: 40,
      configurable: true,
    });
    try {
      const { lastFrame } = renderWithProviders(
        <AdvisorMessage text={'```\n' + 'x'.repeat(80) + '\n```'} model="m" />,
      );

      const output = lastFrame() ?? '';
      // contentWidth derives from the terminal (40 - 4 chrome = 36), so the
      // 80-char code line wraps well below 40 chars per line. Without the
      // fallback the box would lay out at the full test-stdout width and a
      // single line of x's would far exceed the terminal width.
      // contentWidth は端末幅から求まる（40 − 装飾 4 = 36）ので、80 文字のコード行は
      // 1 行 40 文字を十分下回る位置で折り返される。このフォールバックがないと、
      // テスト用 stdout の全幅でレイアウトされ、x の 1 行が端末幅を大きく超えてしまう。
      expect(output).toContain('x'.repeat(20));
      expect(output).not.toContain('x'.repeat(40));
    } finally {
      if (original) {
        Object.defineProperty(process.stdout, 'columns', original);
      } else {
        delete (process.stdout as unknown as Record<string, unknown>)[
          'columns'
        ];
      }
    }
  });

  // 【補足】isPending（まだ確定履歴に移っていないライブ表示中）では availableTerminalHeight=12 に
  // 収まるよう 20 行の本文を切り詰める。長いレビューで画面がスクロールしてちらつくのを防ぐため。
  it('bounds a completed review while it is in the live tool region', () => {
    const { lastFrame } = renderWithProviders(
      <AdvisorMessage
        text={Array.from({ length: 20 }, (_, index) => `line-${index}`).join(
          '\n',
        )}
        model="qwen3-max"
        containerWidth={80}
        availableTerminalHeight={12}
        isPending
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('line-0');
    expect(output).not.toContain('line-19');
    expect(output).toContain('more lines');
  });
});
