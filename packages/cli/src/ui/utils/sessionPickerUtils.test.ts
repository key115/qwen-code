/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./sessionPickerUtils.ts の単体テスト。
// セッション再開（/resume）用のセッション選択画面（ui/components/SessionPicker.tsx）で使う
// truncateText()（1 行目だけを表示幅で切り詰める）と filterSessions()（ブランチ・検索語で絞り込む）を検証する。
import { describe, it, expect } from 'vitest';
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import { filterSessions, truncateText } from './sessionPickerUtils.js';
import { getCachedStringWidth } from './textUtils.js';

// 【補足】テスト用の SessionListItem を作るファクトリ関数。Partial<T> は T の全プロパティを
// 省略可能にした型で、指定したフィールドだけ上書きし残りは既定値で埋める（スプレッド構文 ...overrides）。
function s(overrides: Partial<SessionListItem>): SessionListItem {
  return {
    sessionId: overrides.sessionId ?? 'id',
    cwd: '/cwd',
    startTime: '2025-01-01T00:00:00.000Z',
    mtime: 0,
    prompt: '',
    filePath: '/cwd/x.jsonl',
    messageCount: 1,
    ...overrides,
  };
}

describe('sessionPickerUtils', () => {
  describe('truncateText', () => {
    // 【補足】maxWidth は文字数ではなく端末上の表示幅（全角文字は幅 2）。
    // 幅を超える場合は末尾を '...' にし、幅が 3 以下なら '...' を付ける余地がないので単純に切る。
    it('returns the original text when it fits and has no newline', () => {
      expect(truncateText('hello', 10)).toBe('hello');
    });

    it('truncates long text with ellipsis', () => {
      expect(truncateText('hello world', 5)).toBe('he...');
    });

    it('truncates without ellipsis when maxWidth <= 3', () => {
      expect(truncateText('hello', 3)).toBe('hel');
      expect(truncateText('hello', 2)).toBe('he');
    });

    it('breaks at newline and returns only the first line', () => {
      // 【補足】一覧は 1 行表示なので、プロンプトが複数行でも最初の行だけを出す（\r\n にも対応）。
      expect(truncateText('hello\nworld', 20)).toBe('hello');
      expect(truncateText('hello\r\nworld', 20)).toBe('hello');
    });

    it('breaks at newline and still truncates the first line when needed', () => {
      expect(truncateText('hello\nworld', 2)).toBe('he');
      expect(truncateText('hello\nworld', 3)).toBe('hel');
      expect(truncateText('hello\nworld', 4)).toBe('h...');
    });

    it('does not add ellipsis when the string ends at a newline', () => {
      expect(truncateText('hello\n', 20)).toBe('hello');
      expect(truncateText('hello\r\n', 20)).toBe('hello');
    });

    it('returns only the first line even if there are multiple line breaks', () => {
      expect(truncateText('hello\n\nworld', 20)).toBe('hello');
    });

    it('truncates CJK text by display width', () => {
      // 【補足】中国語などの全角文字は 1 文字で幅 2 を占める。文字数で切ると表示が枠からはみ出すため、
      // getCachedStringWidth（表示幅計算）で幅 20 以内に収まることを確認する。
      const result = truncateText('修复登录问题'.repeat(8), 20);
      expect(getCachedStringWidth(result)).toBeLessThanOrEqual(20);
      expect(result).toBe('修复登录问题修复...');
    });

    it('does not split complex emoji grapheme clusters', () => {
      // 【補足】国旗・肌色修飾・家族絵文字は複数のコードポイントから成る 1 つの書記素クラスタ
      // （grapheme cluster）。途中で切ると文字化けするため、クラスタ単位で切り詰めることを検証する。
      expect(truncateText('🇨🇳abcdef', 2)).toBe('🇨🇳');
      expect(truncateText('👩🏽abcdef', 6)).toBe('👩🏽a...');
      expect(truncateText('👨‍👩‍👧‍👦abcdef', 6)).toBe('👨‍👩‍👧‍👦a...');
    });

    it('returns an empty string for non-positive widths', () => {
      expect(truncateText('abcdef', 0)).toBe('');
      expect(truncateText('abcdef', -1)).toBe('');
    });
  });

  describe('filterSessions', () => {
    // 【補足】filterSessions(sessions, ブランチ絞り込み有効か, 現在のブランチ, 検索語) の組み合わせを検証する。
    const sessions: SessionListItem[] = [
      s({ sessionId: 'a', prompt: 'fix login bug', gitBranch: 'main' }),
      s({ sessionId: 'b', customTitle: 'Add OAuth flow', gitBranch: 'feat' }),
      s({ sessionId: 'c', prompt: 'random work', gitBranch: 'hotfix/login' }),
      s({ sessionId: 'd', prompt: 'unrelated', gitBranch: 'main' }),
      s({ sessionId: 'e', goalObjective: 'Ship release notes' }),
    ];

    it('passes everything through when no filter is set', () => {
      // 【補足】ブランチ絞り込みが無効かつ検索語が空なら、入力をそのまま返す。
      expect(filterSessions(sessions, false)).toEqual(sessions);
      expect(filterSessions(sessions, false, 'main', '')).toEqual(sessions);
    });

    it('matches the query against prompt, customTitle, and gitBranch', () => {
      const result = filterSessions(sessions, false, undefined, 'login');
      expect(result.map((x) => x.sessionId)).toEqual(['a', 'c']);
    });

    it('is case-insensitive and trims surrounding whitespace', () => {
      const result = filterSessions(sessions, false, undefined, '  OAUTH  ');
      expect(result.map((x) => x.sessionId)).toEqual(['b']);
    });

    it('matches the query against the Goal objective', () => {
      const result = filterSessions(sessions, false, undefined, 'release');
      expect(result.map((x) => x.sessionId)).toEqual(['e']);
    });

    it('composes branch filter and query as AND', () => {
      // Branch filter narrows to main; query then drops the unrelated row
      // even though 'unrelated' is on main.
      // 日本語
      // ブランチフィルタで main に絞り込み、さらに検索語によって、main 上にある
      // 'unrelated' の行も除外される（両条件の AND）。
      const result = filterSessions(sessions, true, 'main', 'login');
      expect(result.map((x) => x.sessionId)).toEqual(['a']);
    });

    it('returns empty when the query matches nothing', () => {
      expect(
        filterSessions(sessions, false, undefined, 'definitelynotpresent'),
      ).toEqual([]);
    });
  });
});
