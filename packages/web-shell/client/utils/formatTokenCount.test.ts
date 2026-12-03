import { describe, expect, it } from 'vitest';
import { formatContextTokens } from './formatTokenCount';

// 【補足】このファイルの役割: utils/formatTokenCount.ts の formatContextTokens() の単体テスト。
// コンテキスト使用量のトークン数を UI 表示用の短い文字列（512 / 47.9k / 1.2M）に整形する。
// 1000 未満はそのまま、千単位は k、百万単位は M で小数 1 桁に丸めることを確認している。

describe('formatContextTokens', () => {
  it('renders k/M units with one decimal', () => {
    expect(formatContextTokens(512)).toBe('512');
    expect(formatContextTokens(47_851)).toBe('47.9k');
    expect(formatContextTokens(1_000_000)).toBe('1.0M');
    expect(formatContextTokens(1_234_567)).toBe('1.2M');
  });
});
