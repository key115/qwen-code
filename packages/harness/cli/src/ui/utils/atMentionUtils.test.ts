/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/atMentionUtils.ts の escapeAtSymbols() のテスト。
// Qwen Code の入力欄では `@path` がファイル参照（ファイル内容を添付する機能）として解釈される。
// クリップボードから貼り付けた文字列（ui/hooks/useClipboardPaste.ts、ui/components/InputPrompt.tsx）に含まれる
// メールアドレスや npm スコープ名の @ が誤って参照扱いされないよう、`\@` にエスケープする関数。
// 期待値の '\\@' は JavaScript の文字列リテラル上の表記で、実際の文字列は「\@」（バックスラッシュ 1 つ）。
import { describe, it, expect } from 'vitest';
import { escapeAtSymbols } from './atMentionUtils.js';

describe('escapeAtSymbols', () => {
  it('escapes a bare @ symbol', () => {
    expect(escapeAtSymbols('test@domain.com')).toBe('test\\@domain.com');
  });

  it('escapes a leading @ symbol', () => {
    expect(escapeAtSymbols('@scope/pkg')).toBe('\\@scope/pkg');
  });

  it('escapes multiple @ symbols', () => {
    expect(escapeAtSymbols('a@b and c@d')).toBe('a\\@b and c\\@d');
  });

  // 【補足】既にエスケープ済みの \@ をさらに \\@ にしないこと（貼り付けを繰り返しても壊れない、冪等性）。
  it('does not double-escape an already escaped @', () => {
    expect(escapeAtSymbols('test\\@domain.com')).toBe('test\\@domain.com');
  });

  it('returns text with no @ unchanged', () => {
    expect(escapeAtSymbols('hello world')).toBe('hello world');
  });

  it('returns empty string unchanged', () => {
    expect(escapeAtSymbols('')).toBe('');
  });
});
