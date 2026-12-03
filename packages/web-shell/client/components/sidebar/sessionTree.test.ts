// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  buildSessionTree,
  readSessionTreeExpanded,
  writeSessionTreeExpanded,
} from './sessionTree';

// 【補足】このファイルの役割: sessionTree.ts の単体テスト。
// - buildSessionTree: 派生セッション（parentSessionId を持つ子セッション）を親の直下に並べる
//   「セッションツリー」の行配列を作る処理（展開/折りたたみ、親がページ外にいる子の扱い）
// - read/writeSessionTreeExpanded: 展開中の親 id 集合を localStorage に保存・復元する処理
// 1 行目の `@vitest-environment jsdom` はブラウザ相当の DOM 環境（window.localStorage を含む）で
// このテストを動かすための指定。
//
// 【補足】テスト用セッションを作るヘルパー。parentSessionId を渡したときだけそのプロパティを持たせる
// （`...(条件 ? {...} : {})` はオブジェクトに条件付きでプロパティを足す TypeScript/JS の定番イディオム）。
function session(
  sessionId: string,
  parentSessionId?: string,
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/w',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    displayName: sessionId,
    ...(parentSessionId ? { parentSessionId } : {}),
  };
}

// 【補足】結果の行を "sessionId:depth" 形式の文字列配列に変換し、並び順と深さをまとめて比較しやすくする。
// `ReturnType<typeof f>` は関数 f の戻り値の型を取り出す型演算子。
const ids = (rows: ReturnType<typeof buildSessionTree>) =>
  rows.map((row) => `${row.session.sessionId}:${row.depth}`);

// 【補足】localStorage はテスト間で共有されるので、毎回クリアしてテスト同士が影響し合わないようにする。
afterEach(() => {
  window.localStorage.clear();
});

// 【補足】ツリー構築のテスト。第 2 引数のオプションで展開中の親（expandedParentIds）や
// 強制展開の親（forceExpandedParentIds）を指定する。
describe('buildSessionTree', () => {
  // 【補足】親子関係が無ければ全行が depth 0 のまま、子数 0・未展開になる。
  it('keeps a page without lineage flat', () => {
    const rows = buildSessionTree([session('a'), session('b')]);

    expect(ids(rows)).toEqual(['a:0', 'b:0']);
    expect(rows.every((row) => row.childCount === 0)).toBe(true);
    expect(rows.every((row) => !row.expanded)).toBe(true);
  });

  // 【補足】親が折りたたまれている（既定）場合、子行は出力されないが、親行の childCount には子の数が入る
  // （UI で「子が 2 件ある」と表示するため）。
  it('hides children under a collapsed parent', () => {
    const rows = buildSessionTree([
      session('parent'),
      session('child-1', 'parent'),
      session('child-2', 'parent'),
      session('other'),
    ]);

    expect(ids(rows)).toEqual(['parent:0', 'other:0']);
    expect(rows[0]!.childCount).toBe(2);
    expect(rows[0]!.expanded).toBe(false);
  });

  // 【補足】親が展開中なら、入力順が親より前・後ろにばらけていても、子は親の直後に depth 1 で並ぶ。
  // ルート同士（parent, other）の順は入力順を保つ。
  it('emits children directly after their expanded parent', () => {
    const rows = buildSessionTree(
      [
        session('child-1', 'parent'),
        session('parent'),
        session('other'),
        session('child-2', 'parent'),
      ],
      { expandedParentIds: new Set(['parent']) },
    );

    expect(ids(rows)).toEqual([
      'parent:0',
      'child-1:1',
      'child-2:1',
      'other:0',
    ]);
    expect(rows[0]!.expanded).toBe(true);
    expect(rows[1]!.expanded).toBe(false);
    expect(rows[1]!.childCount).toBe(0);
  });

  // 【補足】forceExpandedParentIds（例: 現在開いている子セッションの親）は保存された展開状態に関係なく展開される。
  it('lets a forced parent expand over the stored toggle', () => {
    const rows = buildSessionTree(
      [session('parent'), session('child', 'parent')],
      { forceExpandedParentIds: new Set(['parent']) },
    );

    expect(ids(rows)).toEqual(['parent:0', 'child:1']);
  });

  // 【補足】親がこのページ（読み込み済み一覧）に無い子は、隠さずに depth 0 の通常行として残す。
  it('keeps a child flat when its parent is outside the page', () => {
    const rows = buildSessionTree([
      session('before'),
      session('orphan', 'missing'),
      session('a'),
    ]);

    // No sidebar list would show an unarchived child whose parent left the
    // active catalog, so a missing anchor must not hide the row.
    // 親がアクティブなカタログから外れた（アーカイブ等）未アーカイブの子を表示するサイドバー一覧は他に無いので、
    // 親（アンカー）が見つからないことを理由にこの行を隠してはいけない（隠すと二度と辿れなくなる）。
    expect(ids(rows)).toEqual(['before:0', 'orphan:0', 'a:0']);
    expect(rows[1]!.childCount).toBe(0);
  });

  // 【補足】親がアーカイブされてページから消えたケースも同様にフラット表示。
  it('keeps a child flat when its parent was archived out of the page', () => {
    const rows = buildSessionTree([session('child', 'archived-parent')]);

    expect(ids(rows)).toEqual(['child:0']);
  });

  // 【補足】ネストは 1 段まで。親自身がページ外の親を持つ（= ルートでない）場合、その子は 2 段目に
  // ネストせずフラットに並ぶ。
  it('leaves a child of an unanchored parent ungrouped instead of nesting it', () => {
    const rows = buildSessionTree([
      session('middle', 'missing'),
      session('leaf', 'middle'),
    ]);

    expect(ids(rows)).toEqual(['middle:0', 'leaf:0']);
  });
});

// 【補足】展開状態の localStorage 永続化のテスト。
describe('session tree expansion storage', () => {
  // 【補足】書いた値を読み戻せること、また storageId（ワークスペース等）ごとに保存先が分かれていることを確認。
  it('round-trips expanded parent ids per storage id', () => {
    writeSessionTreeExpanded('ws-a', new Set(['p1', 'p2']));

    expect([...readSessionTreeExpanded('ws-a')].sort()).toEqual(['p1', 'p2']);
    expect([...readSessionTreeExpanded('ws-b')]).toEqual([]);
  });

  // 【補足】保存値が配列でない等の壊れたデータなら例外にせず空集合を返す（手動改変や旧形式への耐性）。
  it('ignores malformed stored values', () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.session-tree-expanded:ws-a',
      '{"not":"an array"}',
    );

    expect([...readSessionTreeExpanded('ws-a')]).toEqual([]);
  });
});
