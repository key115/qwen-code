// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import {
  hasWorkspaceExpansionPreference,
  migrateWorkspaceExpansionPreference,
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';

// 【補足】このファイルの役割: workspaceExpansion.ts の単体テスト。サイドバーのワークスペース等の
// 展開/折りたたみ状態を localStorage（キー `qwen.web-shell.sidebar.workspace-expanded:<id>`）に
// 保存・復元・移行する処理を検証する。1 行目の `@vitest-environment jsdom` で window.localStorage が使える。
// 呼び出し元は WebShellSidebar.tsx / WorkspaceSection.tsx / RecentSessions.tsx など。
describe('workspace expansion persistence', () => {
  // 【補足】各テストの前に保存内容を消して、テスト同士が保存値を共有しないようにする。
  beforeEach(() => window.localStorage.clear());

  // 【補足】未保存なら「展開（true）」が既定で、ユーザー設定ありとは見なされない。
  // 折りたたみを保存すると、その値が読み戻され、設定ありと判定されることを確認。
  it('defaults to expanded and restores the user choice', () => {
    expect(readWorkspaceExpanded('workspace')).toBe(true);
    expect(hasWorkspaceExpansionPreference('workspace')).toBe(false);

    writeWorkspaceExpanded('workspace', false);

    expect(readWorkspaceExpanded('workspace')).toBe(false);
    expect(hasWorkspaceExpansionPreference('workspace')).toBe(true);
  });

  // 【補足】プライマリワークスペースの ID は、ワークスペース一覧が届くまで接続時の cwd を使った暫定値になる。
  // 暫定 ID（/tmp/connection）で保存した設定が、確定 ID（/tmp/primary）へ移され、暫定側は消えることを確認。
  it('migrates a preference written under a provisional id', () => {
    writeWorkspaceExpanded('primary:/tmp/connection', false);

    migrateWorkspaceExpansionPreference(
      'primary:/tmp/connection',
      'primary:/tmp/primary',
    );

    expect(readWorkspaceExpanded('primary:/tmp/primary')).toBe(false);
    expect(hasWorkspaceExpansionPreference('primary:/tmp/connection')).toBe(
      false,
    );
  });

  // 【補足】確定 ID 側に既に設定がある場合は、暫定 ID 側の値で上書きせず既存設定を優先する。
  // 暫定側のキーはどちらの場合も削除される。
  it('keeps an existing preference when ids converge', () => {
    writeWorkspaceExpanded('primary:/tmp/connection', false);
    writeWorkspaceExpanded('primary:/tmp/primary', true);

    migrateWorkspaceExpansionPreference(
      'primary:/tmp/connection',
      'primary:/tmp/primary',
    );

    expect(readWorkspaceExpanded('primary:/tmp/primary')).toBe(true);
    expect(hasWorkspaceExpansionPreference('primary:/tmp/connection')).toBe(
      false,
    );
  });
});
