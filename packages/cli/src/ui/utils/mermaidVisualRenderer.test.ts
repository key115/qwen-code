/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { renderMermaidVisual } from './mermaidVisualRenderer.js';

// 【補足】このファイルの役割: mermaidVisualRenderer.ts の renderMermaidVisual(source, width) の単体テスト。
// この関数は Mermaid 記法の図（flowchart など）を、画像を使わず端末の文字（罫線・テキスト）で
// 描いたプレビュー { title, lines } に変換する。呼び出し元は ui/utils/MermaidDiagram.tsx。
// 第 2 引数は描画に使える幅（列数）。出力は lines を改行で結合して文字列として検証する。

describe('mermaid visual renderer', () => {
  // 【補足】`A --> B --> C` のような連鎖エッジを A→B、B→C の個別エッジに展開できること。
  // 展開に失敗すると "Middle] --> C" のような生の記法がラベルとして残ってしまう。
  it('expands chained flowchart edges into adjacent edges', () => {
    const preview = renderMermaidVisual(
      `
flowchart TD
  A[Start] -->|Go| B[Middle] --> C[End]
`,
      80,
    );
    const output = preview.lines.join('\n');

    expect(preview.title).toBe('Mermaid flowchart (TD)');
    expect(output).toContain('Start');
    expect(output).toContain('Middle');
    expect(output).toContain('End');
    expect(output).toContain('Go');
    expect(output).not.toContain('Middle] --> C');
  });

  // 【補足】CJK（中国語・日本語・韓国語）文字は端末上で 2 列幅を占める。2 列目の「ゴーストセル」
  // （全角文字の右半分のダミーセル）を他の要素との衝突と誤判定せず、ラベルが欠けずに描けることを確認する。
  it('keeps CJK labels aligned without treating ghost cells as collisions', () => {
    const preview = renderMermaidVisual(
      `
flowchart TD
  A[用户登录] --> B{是否登录?}
  B -->|是| C[显示主页]
  B -->|否| D[显示登录页]
`,
      60,
    );
    const output = preview.lines.join('\n');

    expect(preview.title).toBe('Mermaid flowchart (TD)');
    expect(output).toContain('用户登录');
    expect(output).toContain('是否登录?');
    expect(output).toContain('显示主页');
    expect(output).toContain('显示登录页');
    expect(output).toContain('是');
    expect(output).toContain('否');
  });

  // 【補足】セキュリティ上のテスト。LLM 出力の Mermaid ラベルに ESC（\x1b）や C1 制御文字（0x9b = CSI）を
  // 含むエスケープシーケンスが混入すると、画面消去（[2J）や色変更（[31m）などで端末を操作されうる。
  // 描画結果からそれらが除去され、ラベルの文字だけが残ることを確認する。
  it('strips terminal control sequences from rendered labels', () => {
    const escape = String.fromCharCode(27);
    const c1Control = `${String.fromCharCode(0x9b)}31m`;
    const preview = renderMermaidVisual(
      `
flowchart TD
  A[${escape}[2J${c1Control}Start] -->|${escape}[31mYes${escape}[0m| B[Done]
`,
      80,
    );
    const output = preview.lines.join('\n');

    expect(output).toContain('Start');
    expect(output).toContain('Yes');
    expect(output).toContain('Done');
    expect(output).not.toContain(escape);
    expect(output).not.toContain(c1Control);
    expect(output).not.toContain('[2J');
    expect(output).not.toContain('[31m');
  });

  // 【補足】未対応の図種別ではソースをそのまま表示するフォールバック（title は "Mermaid source (...)"）になる。
  // その経路でも制御シーケンスが除去されることを確認する。
  it('strips terminal control sequences from source fallback', () => {
    const escape = String.fromCharCode(27);
    const c1Control = `${String.fromCharCode(0x9b)}31m`;
    const preview = renderMermaidVisual(
      `
unknownDiagram
  ${escape}[2J${c1Control}unsafe fallback
`,
      80,
    );
    const output = preview.lines.join('\n');

    expect(preview.title).toBe('Mermaid source (unknownDiagram)');
    expect(output).toContain('unsafe fallback');
    expect(output).not.toContain(escape);
    expect(output).not.toContain(c1Control);
    expect(output).not.toContain('[2J');
  });
});
