// 【補足】このファイルの役割: sidebarToggleShortcut.ts の isSidebarToggleShortcut の単体テスト。
// Cmd+B / Ctrl+B でサイドバーを開閉するショートカット判定が、通常の文字入力や他のキーバインドを
// 誤って横取りしないことを確認する。呼び出し元は client/App.tsx の keydown ハンドラ。
import { describe, expect, it } from 'vitest';
import { isSidebarToggleShortcut } from './sidebarToggleShortcut';

// 【補足】キーイベント相当のオブジェクトを作るヘルパー。既定は修飾キー無しの 'b'。
// `Parameters<typeof f>[0]` は関数 f の第 1 引数の型、`Partial<...>` で全プロパティを省略可能にしている。
const key = (
  overrides: Partial<Parameters<typeof isSidebarToggleShortcut>[0]>,
) => ({
  key: 'b',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...overrides,
});

describe('isSidebarToggleShortcut', () => {
  // 【補足】Cmd（metaKey）でも Ctrl でも、また Caps Lock 等で key が 'B' になっていても一致する。
  it('matches Cmd+B and Ctrl+B, including uppercase', () => {
    expect(isSidebarToggleShortcut(key({ metaKey: true }))).toBe(true);
    expect(isSidebarToggleShortcut(key({ ctrlKey: true }))).toBe(true);
    expect(isSidebarToggleShortcut(key({ ctrlKey: true, key: 'B' }))).toBe(
      true,
    );
  });

  // 【補足】修飾キー無しの B は入力欄（composer）での普通のタイピングなので一致させない。
  it('ignores a bare B keypress (typing in the composer)', () => {
    expect(isSidebarToggleShortcut(key({}))).toBe(false);
  });

  // 【補足】Cmd+K など B 以外のキーは対象外。
  it('ignores other keys with the modifier held', () => {
    expect(isSidebarToggleShortcut(key({ metaKey: true, key: 'k' }))).toBe(
      false,
    );
  });

  // 【補足】Shift や Alt 付きの組み合わせはブラウザや他のショートカットに譲るため一致させない。
  it('leaves Shift/Alt variants to the browser and other bindings', () => {
    expect(
      isSidebarToggleShortcut(key({ metaKey: true, shiftKey: true })),
    ).toBe(false);
    expect(isSidebarToggleShortcut(key({ ctrlKey: true, altKey: true }))).toBe(
      false,
    );
  });

  // 【補足】Cmd と Ctrl の同時押しは意図が曖昧なので拒否する（実装では metaKey !== ctrlKey で判定）。
  it('rejects the ambiguous Cmd+Ctrl combination', () => {
    expect(isSidebarToggleShortcut(key({ metaKey: true, ctrlKey: true }))).toBe(
      false,
    );
  });
});
