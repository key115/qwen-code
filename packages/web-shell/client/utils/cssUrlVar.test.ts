import { describe, expect, it } from 'vitest';
import { cssUrlValue, cssUrlVar } from './cssUrlVar';

// 【補足】このファイルの役割: utils/cssUrlVar.ts の単体テスト。
// cssUrlValue() は URL を CSS の `url("...")` 文字列に変換し、cssUrlVar() はそれを
// CSS カスタムプロパティ（`--icon-url` など）を持つ React の style オブジェクトにして返す。
// アイコン画像の URL を style 属性経由で CSS に渡すときに使われる。

describe('cssUrlVar', () => {
  // 【補足】URL に `"`・`\`・改行が含まれていても CSS 文字列が途中で閉じないよう
  // エスケープされることを確認する（改行は CSS のエスケープ表記 `\A ` になる）。
  // エスケープしないと CSS が壊れたり、任意の CSS を注入（CSS injection）されたりする恐れがある。
  it('escapes CSS string delimiters in URLs', () => {
    expect(cssUrlValue('https://x.test/a"\\\nb.svg')).toBe(
      'url("https://x.test/a\\"\\\\\\A b.svg")',
    );
  });

  it('returns a CSS custom property style object', () => {
    expect(cssUrlVar('--icon-url', '/icons/table.svg')).toEqual({
      '--icon-url': 'url("/icons/table.svg")',
    });
  });
});
