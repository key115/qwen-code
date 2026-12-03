// 【補足】このファイルの役割: trigger.ts の単体テスト。matchTrigger() はコメント本文がトリガー接頭辞
// （例: "qwen:"）で始まるかを判定し、一致すれば接頭辞を除いた本文をエージェントへのプロンプトとして返す。
// normalizeTriggerPrefixes() は設定値 triggerPrefixes を検証・正規化する（AoneAdapter の connect() 等から使用）。
import { describe, it, expect } from 'vitest';
import { matchTrigger, normalizeTriggerPrefixes } from './trigger.js';

describe('matchTrigger', () => {
  // 【補足】先頭の接頭辞に一致したら、接頭辞を取り除き前後空白を詰めた本文を返すこと。
  it('matches a leading prefix and strips it from the prompt text', () => {
    const match = matchTrigger('qwen: fix the bug', ['qwen:']);
    expect(match).toEqual({ prefix: 'qwen:', text: 'fix the bug' });
  });

  // 【補足】大文字小文字を区別せず一致させ、元の綴りの長さ分だけ取り除くこと。
  it('matches case-insensitively but strips the original spelling length', () => {
    const match = matchTrigger('QWEN: do it', ['qwen:']);
    expect(match?.text).toBe('do it');
  });

  it('trims the body before matching', () => {
    expect(matchTrigger('  \n qwen: go', ['qwen:'])?.text).toBe('go');
  });

  // 【補足】本文の途中に接頭辞があっても一致させない（誤起動防止）。以下、複数接頭辞では最初に一致したもの、
  // 接頭辞だけのコメントは空本文で一致、空リストや空文字の接頭辞は一致なし、を検証する。
  it('does not match a prefix appearing mid-body', () => {
    expect(matchTrigger('please qwen: go', ['qwen:'])).toBeUndefined();
  });

  it('returns the first matching prefix', () => {
    const match = matchTrigger('precheck_all now', ['qwen:', 'precheck_all']);
    expect(match?.prefix).toBe('precheck_all');
    expect(match?.text).toBe('now');
  });

  it('matches a bare prefix with empty remaining text', () => {
    expect(matchTrigger('qwen:', ['qwen:'])).toEqual({
      prefix: 'qwen:',
      text: '',
    });
  });

  it('returns undefined for an empty prefix list', () => {
    expect(matchTrigger('qwen: go', [])).toBeUndefined();
  });

  it('ignores empty-string prefixes', () => {
    expect(matchTrigger('anything', [''])).toBeUndefined();
  });
});

// 【補足】設定の正規化: 各要素の trim と順序維持、未指定・空配列・非文字列・空白のみの要素の拒否。
// 第 2 引数 'ch' はエラーメッセージに含めるチャネル名。
describe('normalizeTriggerPrefixes', () => {
  it('trims entries and keeps order', () => {
    expect(normalizeTriggerPrefixes([' qwen: ', 'go'], 'ch')).toEqual([
      'qwen:',
      'go',
    ]);
  });

  it('rejects a missing or empty list', () => {
    expect(() => normalizeTriggerPrefixes(undefined, 'ch')).toThrow(
      /non-empty array/,
    );
    expect(() => normalizeTriggerPrefixes([], 'ch')).toThrow(/non-empty array/);
  });

  it('rejects non-string and blank entries', () => {
    expect(() => normalizeTriggerPrefixes([42], 'ch')).toThrow(
      /non-empty strings/,
    );
    expect(() => normalizeTriggerPrefixes(['  '], 'ch')).toThrow(
      /non-empty strings/,
    );
  });
});
