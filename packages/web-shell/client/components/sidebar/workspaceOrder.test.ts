// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  moveWorkspace,
  orderWorkspaces,
  reorderWorkspace,
  readWorkspaceOrder,
  writeWorkspaceOrder,
} from './workspaceOrder';

// 【補足】このファイルの役割: workspaceOrder.ts の純粋関数の単体テスト。
// - read/writeWorkspaceOrder: ワークスペース表示順（cwd 配列）の localStorage 読み書き
//   （デーモンがサーバー側保存に未対応の場合のフォールバック）
// - orderWorkspaces: 保存済み順序の適用、moveWorkspace / reorderWorkspace: 上下移動・ドラッグ＆ドロップ
// 主な利用者は useWorkspaceOrder.ts と WebShellSidebar.tsx。
//
// 【補足】保存キーのスコープ（接続先デーモンの origin）。接続先ごとに順序を分けて保存する。
const SCOPE = 'http://localhost:4170';

// 【補足】テスト用の最小ワークスペースオブジェクト（cwd と id だけ）。
function workspace(cwd: string) {
  return { cwd, id: cwd };
}

beforeEach(() => {
  window.localStorage.clear();
});

// 【補足】localStorage への保存・復元と、壊れた保存値への耐性のテスト。
describe('workspace order storage', () => {
  // 【補足】未保存なら空配列（= 並べ替え無し）。
  it('reads an empty order when nothing is stored', () => {
    expect(readWorkspaceOrder(SCOPE)).toEqual([]);
  });

  // 【補足】書いた順序がそのまま読み戻せる。
  it('round-trips a written order', () => {
    writeWorkspaceOrder(SCOPE, ['/b', '/a', '/c']);
    expect(readWorkspaceOrder(SCOPE)).toEqual(['/b', '/a', '/c']);
  });

  // 【補足】接続先（スコープ）が違えば保存値は共有されない。
  it('keeps host scopes apart', () => {
    writeWorkspaceOrder('http://one', ['/a']);
    expect(readWorkspaceOrder('http://two')).toEqual([]);
  });

  // 【補足】数値・空文字・重複など不正な要素は捨て、正しい文字列だけを元の順で残す。
  it('ignores malformed or duplicated stored entries', () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-order:http://localhost:4170',
      JSON.stringify(['/a', 42, '/a', '', '/b']),
    );
    expect(readWorkspaceOrder(SCOPE)).toEqual(['/a', '/b']);
  });

  // 【補足】JSON として壊れた値でも例外を投げず空配列にする。
  it('reads an empty order from invalid JSON', () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-order:http://localhost:4170',
      '{not json',
    );
    expect(readWorkspaceOrder(SCOPE)).toEqual([]);
  });
});

// 【補足】保存済み順序（第 2 引数）をデーモンから届いたワークスペース一覧（第 1 引数）に適用する。
describe('orderWorkspaces', () => {
  // 【補足】順序が空なら並びはそのまま。ただし `not.toBe` で新しい配列（コピー）を返すことも確認する
  // （呼び出し側が結果を変更しても元の一覧を壊さないため）。
  it('returns the incoming order when nothing is stored', () => {
    const list = [workspace('/a'), workspace('/b')];
    expect(orderWorkspaces(list, [])).toEqual(list);
    expect(orderWorkspaces(list, [])).not.toBe(list);
  });

  // 【補足】保存順序に載っているワークスペースはその順位どおりに並ぶ。
  it('sorts listed workspaces by their stored rank', () => {
    const list = [workspace('/a'), workspace('/b'), workspace('/c')];
    expect(orderWorkspaces(list, ['/c', '/a', '/b'])).toEqual([
      workspace('/c'),
      workspace('/a'),
      workspace('/b'),
    ]);
  });

  // 【補足】保存後に追加された（順序に無い）ワークスペースは、保存済みのものの後ろにデーモンの順で並ぶ。
  it('appends unlisted workspaces after the listed ones in daemon order', () => {
    const list = [workspace('/new1'), workspace('/a'), workspace('/new2')];
    expect(orderWorkspaces(list, ['/a'])).toEqual([
      workspace('/a'),
      workspace('/new1'),
      workspace('/new2'),
    ]);
  });

  // 【補足】保存順序にあるが一覧に無い（削除済みの）cwd は無視される。
  it('ignores stored entries absent from the list', () => {
    const list = [workspace('/a'), workspace('/b')];
    expect(orderWorkspaces(list, ['/gone', '/b', '/a'])).toEqual([
      workspace('/b'),
      workspace('/a'),
    ]);
  });
});

// 【補足】メニューの「上へ / 下へ」移動用。第 3 引数 -1 が上、1 が下。
describe('moveWorkspace', () => {
  // 【補足】隣の要素と入れ替えた新しい配列を返す。
  it('swaps a workspace with its neighbour', () => {
    expect(moveWorkspace(['/a', '/b', '/c'], '/b', -1)).toEqual([
      '/b',
      '/a',
      '/c',
    ]);
    expect(moveWorkspace(['/a', '/b', '/c'], '/b', 1)).toEqual([
      '/a',
      '/c',
      '/b',
    ]);
  });

  // 【補足】先頭より上・末尾より下・存在しない cwd への移動は undefined（変更なし）を返す。
  it('refuses moves past either end or for an unknown cwd', () => {
    expect(moveWorkspace(['/a', '/b'], '/a', -1)).toBeUndefined();
    expect(moveWorkspace(['/a', '/b'], '/b', 1)).toBeUndefined();
    expect(moveWorkspace(['/a', '/b'], '/missing', 1)).toBeUndefined();
  });
});

// 【補足】ドラッグ＆ドロップ用。引数は (現在の順序, 動かす cwd, ドロップ先 cwd, after: 後ろに入れるか)。
describe('reorderWorkspace', () => {
  // 【補足】下から上（/d を /b の前へ）、上から下（/a を /c の後ろへ）の両方向で正しく挿入される。
  // 最後の expect で、元の配列を書き換えない（イミュータブル）ことも確認している。
  it('inserts before or after a target in either direction', () => {
    const order = ['/a', '/b', '/c', '/d'];
    expect(reorderWorkspace(order, '/d', '/b', false)).toEqual([
      '/a',
      '/d',
      '/b',
      '/c',
    ]);
    expect(reorderWorkspace(order, '/a', '/c', true)).toEqual([
      '/b',
      '/c',
      '/a',
      '/d',
    ]);
    expect(order).toEqual(['/a', '/b', '/c', '/d']);
  });

  // 【補足】自分自身へのドロップや、一覧に無い cwd が絡む場合は undefined（何もしない）。
  it('ignores self drops and workspaces absent from the current catalog', () => {
    expect(reorderWorkspace(['/a', '/b'], '/a', '/a', true)).toBeUndefined();
    expect(
      reorderWorkspace(['/a', '/b'], '/gone', '/b', false),
    ).toBeUndefined();
    expect(reorderWorkspace(['/a', '/b'], '/a', '/gone', true)).toBeUndefined();
  });
});
