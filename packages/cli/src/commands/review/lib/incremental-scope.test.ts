/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The widening is pure but for one injected reader, which is what makes it
// testable without a repository. The selection it widens comes from the real
// `selectNarrowing`, so these exercise the pair as the command wires it.
// 範囲の拡張は外部から渡される 1 つの読み取り関数以外では外部状態に依存せず、実際のリポジトリなしでテストできる。
// 拡張前の選択には本物の selectNarrowing を使い、コマンドと同じ組み合わせを検証する。
//
// 【補足】このファイルの役割: incremental-scope.ts の widenScope() のユニットテスト。
// 増分レビュー（前回ラウンド以降の差分だけを見るレビュー）では、変更されたファイルだけに範囲を絞ると、
// 変更されたファイルをインポートしている「未変更の呼び出し側」が再確認されない。widenScope() は
// インポート関係を 1 段だけたどり、そうしたソースファイルを範囲に戻す。
// readWorktree はファイル内容を返す関数を外から注入（依存性注入）する口で、テストではオブジェクトから返すスタブにしている。
// 本番の呼び出し元は packages/cli/src/commands/review/fetch-pr.ts（lib/worktree-reader.ts を reader として渡す）。

import { describe, it, expect } from 'vitest';
import { widenScope } from './incremental-scope.js';
import { assembleSections, selectNarrowing } from './narrow-diff.js';

/** A one-hunk section for `path`, as `parseDiff` reads it. */
// parseDiff が読み取る形式で、path にハンクを 1 個持つ差分セクション。
function section(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,1 +1,2 @@',
    ' keep',
    '+added',
    '',
  ].join('\n');
}

// 【補足】PR 全体の差分（fullPaths）と増分差分（deltaPaths）から、本物の selectNarrowing() で
// 絞り込み結果を作るヘルパー。null（絞り込み不可）ならテストの前提が崩れているので例外にする。
function selectionOf(fullPaths: string[], deltaPaths: string[]) {
  const sel = selectNarrowing(
    Buffer.from(fullPaths.map(section).join(''), 'utf8'),
    Buffer.from(deltaPaths.map(section).join(''), 'utf8'),
  );
  if (sel === null) throw new Error('the narrowing refused this fixture');
  return sel;
}

// 【補足】1 段のインポートをたどって範囲を広げる / 何もなければ広げない / テストファイルは追わない、の 3 点を検証する。
describe('widenScope', () => {
  // 【補足】imp.ts は changed.ts をインポートしているので範囲に追加され、その理由が scope.interaction に記録されることを確認する。
  it('pulls in a still-clean importer, and publishes its section', () => {
    // `imp.ts` is untouched since the anchor, so no delta capture can show it
    // — but the round before cleared it against `changed.ts`'s OLD shape, and
    // (importer@head × callee@head) is a pairing no round has seen.
    // imp.ts は起点から変更されておらず、増分差分には現れない。
    // しかし前のラウンドで確認されたのは changed.ts の以前の仕様との組み合わせであり、HEAD におけるインポート側と呼び出し先の組み合わせはまだどのラウンドでも確認されていない。
    const selection = selectionOf(
      ['src/changed.ts', 'src/imp.ts', 'src/other.ts'],
      ['src/changed.ts'],
    );
    const sources: Record<string, string> = {
      'src/imp.ts': `import './changed.js';\n`,
      'src/other.ts': `import './unrelated.js';\n`,
    };

    const { paths, scope } = widenScope({
      anchor: 'a'.repeat(40),
      selection,
      readWorktree: (rel) => sources[rel] ?? null,
    });

    expect([...paths].sort()).toEqual(['src/changed.ts', 'src/imp.ts']);
    expect(scope.deltaFiles).toEqual(['src/changed.ts']);
    expect(scope.interaction).toEqual([
      { path: 'src/imp.ts', importsChanged: ['src/changed.ts'] },
    ]);
    // `other.ts` was weighed and passed over — it imports nothing that moved.
    // other.ts も検討したが、変更されたものをインポートしないため追加しなかった。
    expect(scope.contextFileCount).toBe(1);

    // The published bytes are the PR's own sections, both of them.
    // 公開される 2 つのセクションは、どちらも PR 自身の差分とバイト単位で一致する。
    const diff = assembleSections(selection, paths);
    expect(diff?.toString('utf8')).toContain('b/src/changed.ts');
    expect(diff?.toString('utf8')).toContain('b/src/imp.ts');
  });

  it('returns exactly the narrowing when nothing imports what moved', () => {
    // The floor: with no edge to follow the widened round must be the
    // unwidened one, not a second path that could disagree with it.
    // たどる依存関係がなければ、範囲拡張の結果は拡張前のラウンドと同一でなければならない。
    // 別の経路で選び直すと、元の対象範囲と食い違うおそれがある。
    const selection = selectionOf(
      ['src/changed.ts', 'src/other.ts'],
      ['src/changed.ts'],
    );
    const { paths, scope } = widenScope({
      anchor: 'a'.repeat(40),
      selection,
      readWorktree: () => `import './unrelated.js';\n`,
    });

    expect([...paths]).toEqual(['src/changed.ts']);
    expect(scope.interaction).toEqual([]);
    expect(scope.contextFileCount).toBe(1);
    expect(assembleSections(selection, paths)?.toString('utf8')).toBe(
      assembleSections(selection, selection.touched)?.toString('utf8'),
    );
  });

  it('does not follow a test file into scope', () => {
    // Re-running tests is `build-test`'s job; a test importing what moved is
    // not a seam a reading agent owes a second look.
    // テストの再実行は build-test が担う。
    // テストが変更箇所をインポートしていても、コードを読む担当者が再確認する連携箇所にはしない。
    const selection = selectionOf(
      ['src/changed.ts', 'src/changed.test.ts'],
      ['src/changed.ts'],
    );
    const { paths, scope } = widenScope({
      anchor: 'a'.repeat(40),
      selection,
      readWorktree: () => `import './changed.js';\n`,
    });

    expect([...paths]).toEqual(['src/changed.ts']);
    expect(scope.interaction).toEqual([]);
  });
});
