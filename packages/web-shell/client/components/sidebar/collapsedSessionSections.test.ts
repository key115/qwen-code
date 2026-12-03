// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
  readWorkspaceCollapsedGroupIds,
  replaceOwnedCollapsedSessionSectionIds,
  writeWorkspaceCollapsedGroupIds,
} from './collapsedSessionSections';

// 【補足】このファイルの役割: collapsedSessionSections.ts（サイドバーのセクション折りたたみ状態を
// localStorage に保存するヘルパー）の単体テスト。プライマリサイドバー（WebShellSidebar.tsx）と
// ワークスペースごとのセクション（WorkspaceSection.tsx）が同じ 1 つのキーを共有しても、
// 互いの状態を消さないことを検証する。jsdom 環境なので window.localStorage が使える。
//
// 【補足】各テストの後で localStorage を空にし、テスト間で保存状態が漏れないようにする。
afterEach(() => {
  window.localStorage.clear();
});

describe('collapsedSessionSections helpers', () => {
  // 【補足】プライマリ側（`ws:` で始まらない id を所有）が自分の分だけを置き換えたとき、
  // 1) 自分の古い id（'recent'）は消え、2) 新しい id（'color:red'）が加わり、
  // 3) ワークスペース側の id（'ws:...'）は残ることを確認する。保存時はソートされるので期待値もソート順。
  it('merges owned ids without removing other owners', () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify([
        'group:primary',
        'recent',
        'ws:alpha|group:g1',
        'ws:beta|ungrouped',
      ]),
    );

    replaceOwnedCollapsedSessionSectionIds(
      new Set(['group:primary', 'color:red']),
      (id) => !id.startsWith('ws:'),
    );

    expect(
      JSON.parse(
        window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual([
      'color:red',
      'group:primary',
      'ws:alpha|group:g1',
      'ws:beta|ungrouped',
    ]);
  });

  // 【補足】ワークスペース単位の書き込み/読み出しが往復（round-trip）で一致し、
  // 実際の保存形式は `ws:<workspaceId>|group:<id>` / `ws:<workspaceId>|ungrouped` の名前空間付き id
  // になっていること、ワークスペース同士（ws-1 と ws-2）が混ざらないことを確認する。
  it('round-trips workspace-local group ids through namespaced storage', () => {
    writeWorkspaceCollapsedGroupIds('ws-1', new Set(['group-a', 'ungrouped']));
    writeWorkspaceCollapsedGroupIds('ws-2', new Set(['group-b']));

    expect(Array.from(readWorkspaceCollapsedGroupIds('ws-1')).sort()).toEqual([
      'group-a',
      'ungrouped',
    ]);
    expect(Array.from(readWorkspaceCollapsedGroupIds('ws-2')).sort()).toEqual([
      'group-b',
    ]);
    expect(
      JSON.parse(
        window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual([
      'ws:ws-1|group:group-a',
      'ws:ws-1|ungrouped',
      'ws:ws-2|group:group-b',
    ]);
  });
});
