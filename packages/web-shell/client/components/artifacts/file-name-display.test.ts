// @vitest-environment jsdom
import { FileTree } from '@pierre/trees';
import { expect, it, vi } from 'vitest';
import { formatFileName } from './file-name-display';

// 【補足】このファイルの役割: file-name-display.ts の formatFileName()（ファイル名の表示用サニタイズ）のテスト。
// formatFileName は WorkspaceFileBrowser.tsx がファイルツリー（@pierre/trees の FileTree）の
// formatItemName として渡しており、見えない制御文字でファイル名を偽装される（例: U+202E の
// 右から左への上書きで拡張子を偽る）のを防ぐ。先頭の `@vitest-environment jsdom` は、
// FileTree が DOM（shadow DOM）を必要とするためブラウザー相当の環境でテストを走らせる指定。

// 【補足】単体の文字列変換を検証する: 書式制御文字・ゼロ幅文字・ANSI エスケープ等は削除し、
// 正規のファイル名として有効な通常スペースや NBSP（\u00a0）は残す（勝手に正規化しない）こと。
// 全部消えて空になった場合は '[invalid]' と表示されることも確認する。

it('removes invisible controls without normalizing legal filename spaces', () => {
  expect(
    formatFileName('a\u00ad\u2060\u034f\u180e\ufff9\u{e0041}\u202eb.ts'),
  ).toBe('ab.ts');
  // Default-ignorable non-Cf characters: Hangul fillers and variation
  // selectors are zero-advance, so they must be stripped as well.
  //
  // 日本語
  // 書式制御（Cf）カテゴリ以外の「既定で無視される」文字: ハングルフィラーや異体字セレクタ
  // （variation selector）は幅ゼロで描画されるため、これらも除去しなければならない。
  expect(formatFileName('admin\u3164.ts')).toBe('admin.ts');
  expect(formatFileName('ad\ufe0fmin.ts')).toBe('admin.ts');
  expect(formatFileName(' notes  draft\u00a0.md ')).toBe(
    ' notes  draft\u00a0.md ',
  );
  expect(formatFileName('\u001b[31mfile\u0001.ts')).toBe('file.ts');
  expect(formatFileName('\u202e')).toBe('[invalid]');
});

// 【補足】実際の FileTree（@pierre/trees）に formatFileName を組み込んだ統合テスト。
// 検証点: (1) 表示行（treeitem）の aria-label・テキストからは制御文字が消えている、
// (2) 一方で data-item-path（内部のパス識別子）は生のパスのまま保たれ、似た名前の
// 'control-file.ts' と区別できる、(3) 検索は表示名でも生パスでもヒットする。
// 表示だけ整形してパスの同一性は崩さない、という設計を保証するためのテスト。
// vi.waitFor() は条件が満たされるまで繰り返し評価する（描画が非同期なため）。
it('formats real Pierre rows and search while retaining raw path identity', async () => {
  const controlled = 'control-\u202e\u0001\u2060file.ts';
  const nested = 'dir-\u2060/child  notes.ts';
  const filler = 'admin\u3164.ts';
  const host = document.createElement('div');
  document.body.append(host);
  const tree = new FileTree({
    paths: [controlled, 'control-file.ts', nested, filler],
    initialExpansion: 'open',
    flattenEmptyDirectories: false,
    formatItemName: formatFileName,
    search: false,
  });
  try {
    tree.render({ containerWrapper: host });
    const root = tree.getFileTreeContainer()!.shadowRoot!;
    await vi.waitFor(() =>
      expect(root.querySelectorAll('[role="treeitem"]')).toHaveLength(5),
    );
    const rows = [...root.querySelectorAll('[role="treeitem"]')];
    const row = rows.find(
      (item) => item.getAttribute('data-item-path') === controlled,
    )!;
    expect(row.getAttribute('aria-label')).toBe('control-file.ts');
    for (const character of ['\u202e', '\u0001', '\u2060'])
      expect(row.textContent).not.toContain(character);
    tree.setSearch('control-file.ts');
    expect(tree.getSearchMatchingPaths()).toEqual(
      expect.arrayContaining([controlled, 'control-file.ts']),
    );
    tree.setSearch('dir-/child  notes.ts');
    expect(tree.getSearchMatchingPaths()).toEqual([nested]);
    tree.setSearch(controlled);
    expect(tree.getSearchMatchingPaths()).toEqual([controlled]);
    // The filler renders as 'admin.ts', so the visible-name query must match.
    // フィラー文字入りの名前は 'admin.ts' と表示されるので、見た目どおりの名前で検索してもヒットしなければならない。
    tree.setSearch('admin.ts');
    expect(tree.getSearchMatchingPaths()).toEqual([filler]);
  } finally {
    tree.cleanUp();
    host.remove();
  }
});
