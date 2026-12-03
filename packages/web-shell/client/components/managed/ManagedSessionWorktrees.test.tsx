// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type {
  ManagedAgentProvider,
  ManagedSessionWorktree,
} from './managed-agent-provider';
import { ManagedSessionWorktrees } from './ManagedSessionWorktrees';

// 【補足】このファイルの役割: マネージドモードで、セッション用に作られた Git worktree（同じリポジトリを別ディレクトリで
// 別ブランチとして同時に展開する仕組み）をワークスペース単位で一覧・片付けする ManagedSessionWorktrees.tsx のテスト。
// セッション削除後も worktree はワークスペース単位で見えること、片付け（cleanup）はディレクトリだけを削除し
// ブランチは残すこと、事前検査（inspect）で未コミット変更などのブロック理由があれば削除を提示しない（強制削除しない）こと、
// 結果不明の失敗後の再試行で同じ冪等キーを再利用することを検証する。
// 呼び出し元は ManagedSessionsPage.tsx・ManagedSessionNavigationRow.tsx・WorkspaceBindingCreator.tsx。
// 【補足】テスト用の worktree（所属セッションは既に削除済みという想定）。
const worktree: ManagedSessionWorktree = {
  id: 'worktree-a',
  sessionId: 'deleted-session',
  workspaceId: 'ws-a',
  state: 'ready',
  branch: 'worktree-managed-a',
  baseCommit: 'a'.repeat(40),
  cwdRelative: '.qwen-managed-session-worktrees/a',
  operationId: 'op-a',
  revision: 2,
};

describe('ManagedSessionWorktrees', () => {
  let root: Root;
  let container: HTMLDivElement;
  // 【補足】NonNullable<T> は T から null/undefined を除いた型。プロバイダーの省略可能な sessionWorktrees API の型を取り出している。
  let api: NonNullable<ManagedAgentProvider['sessionWorktrees']>;

  // 【補足】連鎖する Promise を進めて非同期の state 更新を反映させる。
  async function flush() {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  }

  async function render() {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionWorktrees
            provider={{
              storageKey: 'host:tenant:actor',
              sessionWorktrees: api,
            }}
            workspaceId="ws-a"
            clientId="client-a"
            open
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }

  // 【補足】指定ダイアログ（既定は role="dialog"、確認時は role="alertdialog"）内のボタンをテキストで探してクリックする。
  async function click(label: string, dialog = '[role="dialog"]') {
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>(`${dialog} button`),
    ].find((item) => item.textContent === label);
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  // 【補足】worktree API のモック: list は 1 件、inspect は片付け可能、cleanup は状態 removing（削除中）を返す。
  beforeEach(() => {
    api = {
      options: vi.fn(),
      list: vi.fn().mockResolvedValue({ data: [worktree] }),
      inspect: vi.fn().mockResolvedValue({ worktree, canCleanup: true }),
      cleanup: vi
        .fn()
        .mockResolvedValue({ ...worktree, state: 'removing', revision: 3 }),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  // 【補足】削除済みセッションの worktree も一覧に表示し、ブランチは残る旨を示すこと、inspect は明示操作時のみ呼ぶこと、
  // 削除ボタンは確認ダイアログ（alertdialog）を経てから冪等キー付きで cleanup を呼ぶことを検証。
  it('keeps deleted-session worktrees accessible at Workspace scope and confirms directory-only cleanup', async () => {
    await render();
    expect(document.body.textContent).toContain('deleted-session');
    expect(document.body.textContent).toContain('keeps the branch');
    expect(document.body.textContent).toContain('worktree-managed-a');
    expect(document.body.textContent).toContain('Base commit: aaaaaaaaaaaa');
    expect(api.inspect).not.toHaveBeenCalled();
    await click('Inspect cleanup');
    expect(api.inspect).toHaveBeenCalledWith(
      'ws-a',
      'worktree-a',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    await click('Remove worktree directory');
    expect(api.cleanup).not.toHaveBeenCalled();
    expect(
      document.querySelector('[role="alertdialog"]')?.textContent,
    ).toContain('Git branch will be retained');
    await click('Remove worktree directory', '[role="alertdialog"]');
    expect(api.cleanup).toHaveBeenCalledWith(
      'ws-a',
      'worktree-a',
      expect.objectContaining({
        clientId: 'client-a',
        idempotencyKey: expect.any(String),
      }),
    );
  });

  // 【補足】inspect が片付け不可（worktree_dirty: 未コミット・未追跡・無視ファイルあり）を返したら理由を表示し、
  // 削除ボタン自体を出さない（強制削除の手段を提供しない）ことを検証。データ消失を防ぐ設計。
  it('shows cleanup blockers and never offers force deletion', async () => {
    vi.mocked(api.inspect).mockResolvedValue({
      worktree,
      canCleanup: false,
      cleanupBlocker: 'worktree_dirty',
    });
    await render();
    await click('Inspect cleanup');
    expect(document.body.textContent).toContain('worktree_dirty');
    expect(document.body.textContent).toContain(
      'uncommitted changes, untracked files or ignored files',
    );
    expect(
      [...document.querySelectorAll('button')].some(
        (item) => item.textContent === 'Remove worktree directory',
      ),
    ).toBe(false);
    expect(api.cleanup).not.toHaveBeenCalled();
  });

  // 【補足】cleanup の応答が失われた（TypeError）後に再試行すると、1 回目と同じ冪等キーを使うことを検証
  // （サーバー側で既に削除が進んでいても二重実行にならない）。
  it('reuses the cleanup request key after an uncertain response', async () => {
    vi.mocked(api.cleanup).mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render();
    await click('Inspect cleanup');
    await click('Remove worktree directory');
    await click('Remove worktree directory', '[role="alertdialog"]');
    expect(
      document.querySelector('[role="alertdialog"]')?.textContent,
    ).toContain('Lost response');
    await click('Remove worktree directory', '[role="alertdialog"]');
    expect(vi.mocked(api.cleanup).mock.calls[1]![2].idempotencyKey).toBe(
      vi.mocked(api.cleanup).mock.calls[0]![2].idempotencyKey,
    );
  });
});
