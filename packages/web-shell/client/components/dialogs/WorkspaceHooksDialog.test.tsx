// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースの hooks（ツール実行前後などに走るユーザー定義コマンド）を
// 一覧・承認するダイアログ WorkspaceHooksDialog.tsx のコンポーネントテスト。
// プロジェクト由来の hook は信頼されるまで無効（untrusted）で、ユーザーが承認すると有効になる。
// 承認は「どの hook 構成を承認したか」を示すハッシュ（pendingApprovalHash）付きで送られる
// （表示時点から構成が変わっていればサーバー側で承認が通らない設計と思われる【推測】）。
// テストではハッシュ付きで承認が送られることを検証する。呼び出し元は App.tsx。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】daemon クライアントのモック。workspaceByCwd(cwd) でワークスペース単位の API を取り出し、
// workspaceHooks()（hook 一覧取得）と approveWorkspaceHooks()（承認送信）を呼ぶ構造を再現する。
const workspaceHooks = vi.fn();
const approveWorkspaceHooks = vi.fn();
const workspaceByCwd = vi.fn(() => ({
  workspaceHooks,
  approveWorkspaceHooks,
}));
const client = { workspaceByCwd };

// 【補足】useWorkspaceEventSignals はイベント購読による再読み込み用。ここでは無効化（undefined）する。
// 【推測】vi.hoisted を使わずに済むのは、ファクトリが client をフック呼び出し時（遅延）に参照するため。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client,
  }),
  useWorkspaceEventSignals: () => undefined,
}));

const { WorkspaceHooksDialog } = await import('./WorkspaceHooksDialog');

let root: Root;
let container: HTMLDivElement;

// 【補足】各テスト前にモック履歴をクリアし、新しい React ルートを用意する。
beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe('WorkspaceHooksDialog', () => {
  // 【補足】指定ワークスペース（/work/secondary）の hook を読み込み、承認待ちの hook を表示し、
  // 「Approve hooks」押下で ('approve', 'hash-123') が送られ、再読み込み後に承認待ち表示が消えることを検証。
  // mockResolvedValueOnce を連鎖させ、1 回目は承認待ち、2 回目（承認後の再取得）は有効化済みの応答を返す。
  it('loads hooks for the target workspace and submits hash-bound approval', async () => {
    workspaceHooks
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/secondary',
        initialized: true,
        disabled: false,
        pendingApproval: true,
        pendingApprovalHash: 'hash-123',
        pendingApprovalHooks: ['PreToolUse: ./check.sh'],
        hooks: [
          {
            kind: 'hook',
            eventName: 'PreToolUse',
            source: 'project',
            matcher: 'Bash',
            enabled: false,
            disabledReason: 'untrusted',
            config: { type: 'command', command: './check.sh' },
          },
        ],
        events: {},
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/secondary',
        initialized: true,
        disabled: false,
        pendingApproval: false,
        hooks: [
          {
            kind: 'hook',
            eventName: 'PreToolUse',
            source: 'project',
            matcher: 'Bash',
            enabled: true,
            config: { type: 'command', command: './check.sh' },
          },
        ],
        events: {},
      });
    approveWorkspaceHooks.mockResolvedValue({ ok: true });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceHooksDialog workspaceCwd="/work/secondary" />
        </I18nProvider>,
      );
    });

    // 【補足】vi.waitFor は条件が満たされるまでコールバックを再試行する（非同期の state 更新待ち）。
    await vi.waitFor(() => {
      expect(container.textContent).toContain('PreToolUse: ./check.sh');
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/work/secondary');

    const approveButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Approve hooks',
    );
    expect(approveButton).toBeDefined();

    await act(async () => {
      approveButton!.click();
    });

    expect(approveWorkspaceHooks).toHaveBeenCalledWith('approve', 'hash-123');
    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-testid="workspace-hooks-pending-approval"]',
        ),
      ).toBeNull();
    });
  });

  // 【補足】hook が 1 つも無いワークスペースでは空状態のメッセージを表示することを検証。
  it('shows empty state when no hooks are configured', async () => {
    workspaceHooks.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/empty',
      initialized: true,
      disabled: false,
      hooks: [],
      events: {},
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceHooksDialog workspaceCwd="/work/empty" />
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain(
        'No hooks configured for this workspace.',
      );
    });
  });
});
