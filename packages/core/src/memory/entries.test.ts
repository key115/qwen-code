/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: entries.ts の parseAutoMemoryEntries() / renderAutoMemoryBody() を検証するテスト。
// 自動メモリの Markdown 本文（箇条書きの要約 + 入れ子の「Why:」「How to apply:」行）をエントリ構造に変換し、
// 再び Markdown に描画できること（往復変換）を確認する。
import { describe, expect, it } from 'vitest';
import { parseAutoMemoryEntries, renderAutoMemoryBody } from './entries.js';

describe('managed auto-memory entries', () => {
  // 【補足】「- 要約」の下の「  - Why: …」「  - How to apply: …」が why / howToApply フィールドとして取り出され、
  // 描画結果にも同じ文言が含まれることを確認する。
  it('parses and renders why/apply fields', () => {
    const body = [
      '# User Memory',
      '',
      '- User prefers terse responses.',
      '  - Why: This reduces back-and-forth.',
      '  - How to apply: Prefer concise summaries first.',
    ].join('\n');

    const entries = parseAutoMemoryEntries(body);
    expect(entries).toEqual([
      {
        summary: 'User prefers terse responses.',
        why: 'This reduces back-and-forth.',
        howToApply: 'Prefer concise summaries first.',
      },
    ]);

    const rendered = renderAutoMemoryBody('# User Memory', entries);
    expect(rendered).toContain('User prefers terse responses.');
    expect(rendered).toContain('Why: This reduces back-and-forth.');
    expect(rendered).toContain('How to apply: Prefer concise summaries first.');
  });
});
